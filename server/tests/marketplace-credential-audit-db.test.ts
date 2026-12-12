// Database checks: every save of a marketplace account row (marketplace_credentials) leaves one register_audit_log row
// naming who saved it and what changed (automation mode, approval before submit, auto-prepare, portal URL), and only
// whether the login ID or password changed, never a secret. They run only when TEST_DATABASE_URL is set to a dedicated
// test database whose name contains "test"; otherwise every check is skipped. Every value starts with SYN.
import { after, before, test } from "node:test"
import assert from "node:assert/strict"
import pg from "pg"
import { applySchema, connectionSettingsFor } from "../db.js"
import { ensureReferenceData } from "../reference-data.js"
import { listMarketplaceCredentials, saveMarketplaceCredential } from "../claim-automation-service.js"
import type { Actor } from "../register-service.js"

process.env.AUTOMATION_SECRET_KEY ||= "SYN-TEST-AUTOMATION-KEY-AT-LEAST-32-CHARS"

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

let pool: pg.Pool
let admin: Actor

async function auditRows(credentialId: number): Promise<Array<{ actor_user_id: number; action: string; details: Record<string, unknown>; raw: string }>> {
  const res = await pool.query(
    `SELECT actor_user_id, action, details, details::text AS raw FROM register_audit_log
     WHERE entity_type = 'marketplace_credential' AND entity_id = $1 ORDER BY id`,
    [String(credentialId)],
  )
  return res.rows
}

before(async () => {
  if (skip) return
  const settings = connectionSettingsFor(rawUrl)
  pool = new pg.Pool({ connectionString: settings.connectionString, ssl: settings.ssl, connectionTimeoutMillis: 8000 })
  await applySchema(pool)
  await ensureReferenceData(pool)
  const user = await pool.query(
    `INSERT INTO users (initials, name, email, password_hash, role, sidebar_label, has_all_marketplaces)
     VALUES ('SA', $1, $2, 'SYN-HASH', 'Admin', 'Admin', true) RETURNING id`,
    [`SYN admin ${run}`, `syn-admin-${run}@example.test`],
  )
  admin = { id: Number(user.rows[0].id), name: `SYN admin ${run}` }
})

after(async () => {
  if (pool) await pool.end()
})

test("db: switching an account to autonomous with approval off and a saved login is audited without secrets", { skip: skip || false }, async () => {
  const accountName = `SYN-${run}-AMAZON`
  const id = await saveMarketplaceCredential(pool, admin, {
    accountName,
    portalUrl: "https://syn.example.test/login",
    automationMode: "assisted",
    requireApprovalBeforeSubmit: true,
    autoPrepare: true,
  })
  let rows = await auditRows(id)
  assert.equal(rows.length, 1, "creating the account writes one audit row")
  assert.equal(rows[0].action, "claim.credential_saved")
  assert.equal(Number(rows[0].actor_user_id), admin.id)
  assert.equal(rows[0].details.accountName, accountName)
  assert.equal(rows[0].details.created, true)

  const loginId = `SYN-${run}-LOGIN-ID`
  const password = `SYN-${run}-PASSWORD`
  assert.equal(await saveMarketplaceCredential(pool, admin, {
    id,
    accountName,
    portalUrl: "https://syn.example.test/login",
    username: loginId,
    password,
    automationMode: "autonomous",
    requireApprovalBeforeSubmit: false,
    autoPrepare: true,
  }), id)
  rows = await auditRows(id)
  assert.equal(rows.length, 2, "each save writes one audit row")
  const saved = rows[1]
  assert.equal(Number(saved.actor_user_id), admin.id)
  assert.equal(saved.details.created, false)
  assert.deepEqual(saved.details.changes, {
    automationMode: { from: "assisted", to: "autonomous" },
    requireApprovalBeforeSubmit: { from: true, to: false },
  })
  assert.equal(saved.details.usernameChanged, true)
  assert.equal(saved.details.passwordChanged, true)
  const stored = (await pool.query(`SELECT username_encrypted, password_encrypted FROM marketplace_credentials WHERE id = $1`, [id])).rows[0]
  for (const secret of [loginId, password, stored.username_encrypted, stored.password_encrypted]) {
    assert.ok(!saved.raw.includes(secret), "the audit row must not hold the login ID, the password or their ciphertext")
  }

  // The same login typed again changes nothing; a new portal URL and auto-prepare off are recorded.
  await saveMarketplaceCredential(pool, admin, {
    id,
    accountName,
    portalUrl: "https://syn.example.test/other",
    username: loginId,
    password,
    automationMode: "autonomous",
    requireApprovalBeforeSubmit: false,
    autoPrepare: false,
  })
  rows = await auditRows(id)
  assert.equal(rows.length, 3)
  assert.deepEqual(rows[2].details.changes, {
    portalUrl: { from: "https://syn.example.test/login", to: "https://syn.example.test/other" },
    autoPrepare: { from: true, to: false },
  })
  assert.equal(rows[2].details.usernameChanged, false)
  assert.equal(rows[2].details.passwordChanged, false)

  const listed = (await listMarketplaceCredentials(pool, { all: true })).find((c) => c.id === id)
  assert.ok(listed?.updatedAt, "the credentials list shows when the row last changed")
})
