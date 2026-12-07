// Evidence uploads on one claim must run one after another. The Android client now uploads each evidence file as
// its own background job, so the last two required files can reach addClaimMedia at the same moment. Under READ
// COMMITTED each transaction saw only its own new claim_media row, both found the evidence incomplete, and a claim
// with every required file stayed in pending_evidence with nothing to move it on. addClaimMedia and
// deactivateClaimMedia now lock the scoped claim row (SELECT ... FOR UPDATE) before they write.
//
// The fake-pool checks always run. The database check runs only when TEST_DATABASE_URL points to a dedicated
// database whose name contains "test"; otherwise it is skipped. Every value starts with SYN.
import { after, before, test } from "node:test"
import assert from "node:assert/strict"
import pg from "pg"
import { applySchema, connectionSettingsFor } from "../db.js"
import { ensureReferenceData } from "../reference-data.js"
import { addClaimMedia, deactivateClaimMedia, purgeFiledClaimEvidence } from "../claims-service.js"
import { ServiceError, type Actor } from "../register-service.js"
import type { AccountScope } from "../access.js"

type Captured = { sql: string; params: unknown[] }

function fakePool(claimVisible: boolean): { pool: pg.Pool; queries: Captured[] } {
  const queries: Captured[] = []
  const client = {
    query: async (sql: string, params: unknown[] = []) => {
      queries.push({ sql, params })
      if (sql.includes("FROM claims c WHERE c.id = $1")) {
        return { rows: claimVisible ? [{ id: 5, marketplace_id: 3 }] : [], rowCount: claimVisible ? 1 : 0 }
      }
      if (sql.includes("INSERT INTO claim_media")) return { rows: [{ id: 11 }], rowCount: 1 }
      if (sql.includes("UPDATE claim_media")) return { rows: [{ id: 11, marketplace_id: 3 }], rowCount: 1 }
      return { rows: [], rowCount: 0 }
    },
    release: () => undefined,
  }
  return { pool: { connect: async () => client } as unknown as pg.Pool, queries }
}

const FAKE_ACTOR = { id: 1, name: "SYN actor" } as Actor
const FAKE_SCOPE: AccountScope = { all: false, marketplaceIds: [3] }
const FAKE_MEDIA = {
  fieldKey: "product_images",
  storageObjectPath: "SYN/claims/5/a.jpg",
  contentHash: "SYN-HASH-A",
  sizeBytes: 10,
  mimeType: "image/jpeg",
  originalFilename: "SYN-a.jpg",
  capturedAt: null,
}

function indexOf(queries: Captured[], fragment: string): number {
  return queries.findIndex((q) => q.sql.includes(fragment))
}

test("addClaimMedia locks the scoped claim row before it inserts the media", async () => {
  const { pool, queries } = fakePool(true)
  const result = await addClaimMedia(pool, FAKE_ACTOR, FAKE_SCOPE, 5, FAKE_MEDIA)
  assert.deepEqual(result, { id: 11, marketplaceId: 3 })
  const lock = indexOf(queries, "FROM claims c WHERE c.id = $1")
  assert.ok(lock > 0, "expected a claim read inside the transaction")
  assert.match(queries[lock].sql, /FOR UPDATE$/)
  assert.match(queries[lock].sql, /c\.marketplace_id = ANY\(\$2::integer\[\]\)/)
  assert.deepEqual(queries[lock].params, [5, [3]])
  assert.ok(lock < indexOf(queries, "INSERT INTO claim_media"), "the lock must come before the insert")
})

test("addClaimMedia on a claim outside the scope is 404 and writes nothing", async () => {
  const { pool, queries } = fakePool(false)
  await assert.rejects(addClaimMedia(pool, FAKE_ACTOR, FAKE_SCOPE, 5, FAKE_MEDIA), (err) => err instanceof ServiceError && err.status === 404)
  assert.equal(indexOf(queries, "INSERT INTO claim_media"), -1)
  assert.ok(queries.some((q) => q.sql === "ROLLBACK"))
})

test("deactivateClaimMedia locks the scoped claim row before it switches the media off", async () => {
  const { pool, queries } = fakePool(true)
  await deactivateClaimMedia(pool, FAKE_ACTOR, FAKE_SCOPE, 5, 11)
  const lock = indexOf(queries, "FROM claims c WHERE c.id = $1")
  assert.ok(lock > 0, "expected a claim lock inside the transaction")
  assert.match(queries[lock].sql, /FOR UPDATE$/)
  assert.deepEqual(queries[lock].params, [5, [3]])
  assert.ok(lock < indexOf(queries, "UPDATE claim_media"), "the lock must come before the update")
})

test("deactivateClaimMedia on a claim outside the scope is 404 and writes nothing", async () => {
  const { pool, queries } = fakePool(false)
  await assert.rejects(deactivateClaimMedia(pool, FAKE_ACTOR, FAKE_SCOPE, 5, 11), (err) => err instanceof ServiceError && err.status === 404)
  assert.equal(indexOf(queries, "UPDATE claim_media"), -1)
})

// A pool whose claim has two active files and one the user removed earlier that shares a path with one of them.
// first_filed_at is when the claim first reached a filed status (from claim_status_history).
function purgePool(marketplace: string, status: string, firstFiledAt: Date | null = new Date("2026-12-06T10:00:00Z")): { pool: pg.Pool; queries: Captured[] } {
  const queries: Captured[] = []
  const rows = [
    { id: 21, storage_object_path: "SYN/claims/5/a.jpg", status, marketplace, first_filed_at: firstFiledAt },
    { id: 22, storage_object_path: "SYN/claims/5/b.jpg", status, marketplace, first_filed_at: firstFiledAt },
    { id: 23, storage_object_path: "SYN/claims/5/a.jpg", status, marketplace, first_filed_at: firstFiledAt },
  ]
  const client = {
    query: async (sql: string, params: unknown[] = []) => {
      queries.push({ sql, params })
      const ids = sql.includes("UPDATE claim_media") ? (params[0] as number[]) : []
      return { rows: ids.map((id) => ({ id })), rowCount: ids.length }
    },
    release: () => undefined,
  }
  const pool = {
    query: async (sql: string, params: unknown[] = []) => {
      queries.push({ sql, params })
      return { rows: sql.includes("FROM claim_media cm") ? rows : [], rowCount: 0 }
    },
    connect: async () => client,
  }
  return { pool: pool as unknown as pg.Pool, queries }
}

test("a filed claim's files are deleted once each, and only rows whose file was deleted are marked purged", async () => {
  const { pool, queries } = purgePool("Meesho", "submitted")
  const deleted: string[] = []
  const purged = await purgeFiledClaimEvidence(pool, 5, 1, async (objectPath) => {
    deleted.push(objectPath)
    return objectPath.endsWith("a.jpg") // b.jpg fails, so its row stays active for the next status change to retry
  })
  assert.equal(purged, 2)
  assert.deepEqual(deleted.sort(), ["SYN/claims/5/a.jpg", "SYN/claims/5/b.jpg"])
  const update = queries.find((q) => q.sql.includes("UPDATE claim_media"))
  assert.deepEqual(update?.params, [[21, 23]])
  const audit = queries.find((q) => q.sql.includes("claim.media_purged"))
  assert.equal(audit?.params[0], 1)
  assert.ok(queries.some((q) => q.sql === "COMMIT"))
})

test("an unfiled claim, and a filed Ajio claim before approval, keep their files", async () => {
  for (const [marketplace, status] of [["Meesho", "ready_for_claim"], ["Ajio", "submitted"], ["Ajio", "rejected"]]) {
    const { pool, queries } = purgePool(marketplace, status)
    let calls = 0
    const purged = await purgeFiledClaimEvidence(pool, 5, 1, async () => { calls += 1; return true })
    assert.equal(purged, 0, `${marketplace} ${status}`)
    assert.equal(calls, 0, `${marketplace} ${status} deletes nothing from storage`)
    assert.ok(!queries.some((q) => q.sql.includes("UPDATE claim_media")))
  }
  const { pool } = purgePool("Ajio", "approved")
  assert.equal(await purgeFiledClaimEvidence(pool, 5, 1, async () => true), 3)
})

test("a claim filed before 1.3.38 keeps its files when a later status change or ticket reading runs the purge", async () => {
  for (const firstFiledAt of [new Date("2026-11-20T08:00:00Z"), null]) {
    const { pool, queries } = purgePool("Meesho", "under_review", firstFiledAt)
    let calls = 0
    assert.equal(await purgeFiledClaimEvidence(pool, 5, null, async () => { calls += 1; return true }), 0)
    assert.equal(calls, 0, "nothing is deleted from storage")
    assert.ok(!queries.some((q) => q.sql.includes("UPDATE claim_media")))
  }
  // The filing time comes from the claim's own status history, bound as parameters.
  const { pool, queries } = purgePool("Meesho", "submitted")
  await purgeFiledClaimEvidence(pool, 5, 1, async () => true)
  const select = queries.find((q) => q.sql.includes("FROM claim_media cm"))
  assert.match(select?.sql || "", /FROM claim_status_history h\s+WHERE h\.claim_id = c\.id AND h\.to_status = ANY\(\$2::text\[\]\)/)
  assert.equal(select?.params[0], 5)
  assert.ok(!(select?.params[1] as string[]).includes("reclaim"), "a Reclaim is not a filing")
})

test("a storage failure never throws: the filing it follows has already committed", async () => {
  const { pool } = purgePool("Flipkart", "submitted")
  assert.equal(await purgeFiledClaimEvidence(pool, 5, 1, async () => { throw new Error("SYN storage down") }), 0)
})

// ---- Real PostgreSQL ----

const rawUrl = process.env.TEST_DATABASE_URL?.trim() || ""

function skipReason(): string {
  if (!rawUrl) return "Set TEST_DATABASE_URL to a dedicated test database to run these checks."
  try {
    const name = decodeURIComponent(new URL(rawUrl).pathname.replace(/^\//, ""))
    if (!/test/i.test(name)) return "TEST_DATABASE_URL must point to a database whose name contains 'test'."
  } catch {
    return "TEST_DATABASE_URL is not a valid postgresql:// URL."
  }
  return ""
}

const skip = skipReason()
const run = Date.now().toString(36).toUpperCase()
const raceApp = `SYN-media-race-${run}`
const scope: AccountScope = { all: true }

let pool: pg.Pool
let racePool: pg.Pool
let actor: Actor
let meeshoId = 0

before(async () => {
  if (skip) return
  const settings = connectionSettingsFor(rawUrl)
  pool = new pg.Pool({ connectionString: settings.connectionString, ssl: settings.ssl, connectionTimeoutMillis: 8000 })
  // The uploads run on their own pool, named so the test can see exactly when both of them are waiting on a lock.
  racePool = new pg.Pool({ connectionString: settings.connectionString, ssl: settings.ssl, connectionTimeoutMillis: 8000, application_name: raceApp })
  await applySchema(pool)
  await ensureReferenceData(pool)
  meeshoId = Number((await pool.query(`SELECT id FROM marketplaces WHERE name = 'Meesho'`)).rows[0].id)
  const user = await pool.query(
    `INSERT INTO users (initials, name, email, password_hash, role, sidebar_label, has_all_marketplaces)
     VALUES ('SM', $1, $2, 'SYN-HASH', 'Supervisor', 'Supervisor', true) RETURNING id`,
    [`SYN media race ${run}`, `syn-media-race-${run}@example.test`],
  )
  actor = { id: Number(user.rows[0].id), name: `SYN media race ${run}` } as Actor
})

after(async () => {
  if (racePool) await racePool.end()
  if (pool) await pool.end()
})

// A pending_evidence claim on its own inactive template (so no other claim picks it up) that requires one product
// image and one unboxing video.
async function makePendingClaim(label: string): Promise<number> {
  const template = await pool.query(
    `INSERT INTO claim_templates (marketplace_id, name, is_active) VALUES (NULL, $1, false) RETURNING id`,
    [`SYN-${run}-${label} template`],
  )
  const templateId = Number(template.rows[0].id)
  await pool.query(
    `INSERT INTO claim_template_fields (template_id, field_key, field_label, field_type, required, min_count, max_count, sort_order)
     VALUES ($1, 'product_images', 'SYN product images', 'image', true, 1, 10, 1),
            ($1, 'unboxing_video', 'SYN unboxing video', 'video', true, 1, 1, 2)`,
    [templateId],
  )
  const courier = await pool.query(`INSERT INTO couriers (name) VALUES ($1) RETURNING id`, [`SYN-${run}-${label}-C`])
  const er = await pool.query(
    `INSERT INTO expected_returns (tracking_id, marketplace_id, order_number, courier_id, return_type, matched_from)
     VALUES ($1, $2, $3, $4, 'Customer Return', 'SYN') RETURNING id`,
    [`SYN-${run}-${label}-AWB`, meeshoId, `SYN-${run}-${label}-ORD`, Number(courier.rows[0].id)],
  )
  const scan = await pool.query(
    `INSERT INTO receipt_scans (expected_return_id, scanned_by, scanned_time_label, outcome, issue_label, status)
     VALUES ($1, $2, 'SYN', 'clear', '', 'Clear') RETURNING id`,
    [Number(er.rows[0].id), actor.id],
  )
  const claim = await pool.query(
    `INSERT INTO claims (receipt_scan_id, marketplace_id, claim_template_id, claim_reason, created_by, status)
     VALUES ($1, $2, $3, 'SYN damaged return', $4, 'pending_evidence') RETURNING id`,
    [Number(scan.rows[0].id), meeshoId, templateId, actor.id],
  )
  return Number(claim.rows[0].id)
}

function media(fieldKey: string, label: string) {
  return {
    fieldKey,
    storageObjectPath: `SYN/claims/${run}/${label}`,
    contentHash: `SYN-${run}-${label}`,
    sizeBytes: 1,
    mimeType: fieldKey === "unboxing_video" ? "video/mp4" : "image/jpeg",
    originalFilename: `SYN-${label}`,
    capturedAt: null,
  }
}

test("db: filing a claim deletes its evidence files and keeps the rows as the record", { skip: skip || false }, async () => {
  const claimId = await makePendingClaim("PURGE")
  await addClaimMedia(pool, actor, scope, claimId, media("product_images", "PIMG"))
  await addClaimMedia(pool, actor, scope, claimId, media("unboxing_video", "PVID"))
  const deleted: string[] = []
  const fakeDelete = async (objectPath: string) => { deleted.push(objectPath); return true }

  assert.equal(await purgeFiledClaimEvidence(pool, claimId, actor.id, fakeDelete), 0, "a claim that is not filed keeps its files")
  assert.equal(deleted.length, 0)

  await pool.query(`UPDATE claims SET status = 'submitted' WHERE id = $1`, [claimId])
  // Every real filing path writes this history row in the same transaction; the purge reads the filing time from it.
  await pool.query(
    `INSERT INTO claim_status_history (claim_id, from_status, to_status, reason, changed_by) VALUES ($1, 'ready_for_claim', 'submitted', 'SYN-filed', $2)`,
    [claimId, actor.id],
  )
  assert.equal(await purgeFiledClaimEvidence(pool, claimId, actor.id, fakeDelete), 2)
  assert.equal(deleted.length, 2)
  const rows = await pool.query(`SELECT is_active, purged_at FROM claim_media WHERE claim_id = $1`, [claimId])
  assert.equal(rows.rows.length, 2, "the media rows are kept")
  for (const row of rows.rows) {
    assert.equal(row.is_active, false)
    assert.ok(row.purged_at instanceof Date)
  }
  const audit = await pool.query(
    `SELECT count(*)::int AS n FROM register_audit_log WHERE action = 'claim.media_purged' AND entity_id = $1`,
    [String(claimId)],
  )
  assert.equal(Number(audit.rows[0].n), 1)
  assert.equal(await purgeFiledClaimEvidence(pool, claimId, actor.id, fakeDelete), 0, "a second call finds nothing left")
})

async function waitForLockWaiters(count: number): Promise<void> {
  const deadline = Date.now() + 10_000
  while (Date.now() < deadline) {
    const res = await pool.query(
      `SELECT count(*)::int AS n FROM pg_stat_activity WHERE application_name = $1 AND wait_event_type = 'Lock'`,
      [raceApp],
    )
    if (Number(res.rows[0].n) >= count) return
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  assert.fail(`expected ${count} uploads waiting on a lock`)
}

test("db: the last two uploads finishing together still move the claim to ready_for_claim", { skip: skip || false }, async () => {
  const claimId = await makePendingClaim("RACE")
  // Hold the evidence-readiness query back so both uploads are in flight at once. Without the claim lock both would
  // insert their row and then wait here, and each would see only its own row once released.
  const blocker = await pool.connect()
  let holding = false
  let uploads: Promise<PromiseSettledResult<unknown>[]> | null = null
  try {
    await blocker.query("BEGIN")
    await blocker.query("LOCK TABLE claim_template_fields IN ACCESS EXCLUSIVE MODE")
    holding = true
    uploads = Promise.allSettled([
      addClaimMedia(racePool, actor, scope, claimId, media("product_images", "IMG")),
      addClaimMedia(racePool, actor, scope, claimId, media("unboxing_video", "VID")),
    ])
    await waitForLockWaiters(2)
    await blocker.query("COMMIT")
    holding = false
  } finally {
    if (holding) await blocker.query("ROLLBACK")
    blocker.release()
  }

  assert.ok(uploads)
  const results = await uploads
  for (const result of results) assert.equal(result.status, "fulfilled", String((result as PromiseRejectedResult).reason))
  const claim = await pool.query(`SELECT status FROM claims WHERE id = $1`, [claimId])
  assert.equal(claim.rows[0].status, "ready_for_claim")
  const history = await pool.query(
    `SELECT count(*)::int AS n FROM claim_status_history
     WHERE claim_id = $1 AND from_status = 'pending_evidence' AND to_status = 'ready_for_claim'`,
    [claimId],
  )
  assert.equal(Number(history.rows[0].n), 1)
})
