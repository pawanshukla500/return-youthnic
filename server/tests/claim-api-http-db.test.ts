// HTTP checks of the claim API the Android app calls, against a real PostgreSQL. They run only when TEST_DATABASE_URL is
// set to a dedicated test database whose name contains "test" (CI sets one); otherwise every check is skipped.
// npm test runs it through claim-lookup-db.test.ts: a change to package.json's test list starts a desktop release.
//
// The routes are the real ones (mountRegisterRoutes, mountClaimAutomationRoutes) behind the real session check
// (makeRequireUser, the same middleware index.ts uses), and every request carries "Authorization: Bearer <token>" from
// createDeviceSession, as the app's requests do. Nothing is mocked. All data is synthetic (SYN-) with a per-run suffix.
//
// What these checks cover:
//  - Without a token the routes answer 401 and write nothing.
//  - GET /api/accounts lists only the signed-in user's accounts (rule 1).
//  - GET /api/claims/return-lookup finds the return by AWB, scoped to its account, with the saved bench scan; a return
//    in another account is never found, scoped or not.
//  - POST /api/claims/unified-create with the body the app builds (ClaimPayload.build) files the claim on the saved
//    scan, and the same call again updates that claim; a scan in another account is refused and nothing is written.
//  - A claim re-sent through unified-create after it was filed or closed keeps its register ticket and queues no job; a
//    reclaim is queued and keeps the old ticket until it is filed again; an unfiled claim has its CLM-<id> Draft ticket.
//  - GET /api/automation/agents shows a supervisor scoped to Meesho only the Meesho panel of a desktop's heartbeat.
//  - GET /api/automation/jobs/:id/media/:mediaId answers only the agent that leased the job, for its own claim's files.
//  - POST /api/claims/:id/packet-state records Intact or Tampered on a Meesho claim in scope, audited, and nothing else.
//  - POST /api/claims/:id/flipkart-incident replaces a stored Flipkart Claim ID with the Incident ID on the job, follow-up
//    and register (status kept), audited; refuses an operator, a bad format, another account, a stored Incident ID, Meesho.
//  - GET /api/automation/claim-agent/pending hands ticket readings only to the active filing desktop (C3).
import crypto from "node:crypto"
import { after, before, describe, test } from "node:test"
import assert from "node:assert/strict"
import { once } from "node:events"
import type { Server } from "node:http"
import type { AddressInfo } from "node:net"
import express from "express"
import pg from "pg"
import type { AccountScope } from "../access.js"
import { createDeviceSession } from "../auth.js"
import { mountClaimAutomationRoutes } from "../claim-automation-routes.js"
import { activeFilingAgentId, completeJobSubmission, getJobExecutionBundle, retryAutomationJob, updateJobProgress } from "../claim-automation-service.js"
import { mountClaimsRoutes } from "../claims-routes.js"
import { addClaimMedia, getClaim, isEvidenceStorageConfigured } from "../claims-service.js"
import { applySchema, connectionSettingsFor, getPool } from "../db.js"
import { ensureReferenceData } from "../reference-data.js"
import { mountRegisterRoutes } from "../register-routes.js"
import { recordScan, type Actor } from "../register-service.js"
import { makeRequireUser } from "../session-user.js"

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
// The routes reach the database through getPool(), which reads DATABASE_URL on its first call. Point it at the test
// database; only this test process sees the change.
if (!skip) process.env.DATABASE_URL = rawUrl

// Own prefix: claim-lookup-db.test.ts loads this file into its process, and its names use the bare timestamp.
const run = `HTTP${Date.now().toString(36).toUpperCase()}`
const USER_AGENT = "SYN-claim-api-http-test"

let pool: pg.Pool
let server: Server
let base = ""
let token = ""
let meeshoId = 0
let flipkartId = 0
let meeshoAwb = ""
let meeshoScanId = 0
let flipkartAwb = ""
let flipkartScanId = 0
let courierId = 0
let skuId = 0
let supervisorActor: Actor
let supervisorToken = ""
let scopedSupervisorToken = ""

type Created = { id: number; tracking: string; itemId: number }

async function makeReturn(label: string, marketplaceId: number, courierId: number, skuId: number, qty = 1): Promise<Created> {
  const tracking = `SYN-${run}-${label}-AWB`
  const er = await pool.query(
    `INSERT INTO expected_returns (tracking_id, marketplace_id, order_number, courier_id, return_type, matched_from, lookup_status)
     VALUES ($1, $2, $3, $4, 'Customer Return', 'SYN', 'active') RETURNING id`,
    [tracking, marketplaceId, `SYN-${run}-${label}-ORD`, courierId],
  )
  const id = Number(er.rows[0].id)
  const item = await pool.query(
    `INSERT INTO expected_return_items (expected_return_id, sku_id, qty, sort_order, label)
     VALUES ($1, $2, $3, 1, 'SYN product') RETURNING id`,
    [id, skuId, qty],
  )
  return { id, tracking, itemId: Number(item.rows[0].id) }
}

async function benchScan(ret: Created, actor: Actor, scope: AccountScope, missingPartIds: number[] = []): Promise<number> {
  const receipt = await recordScan(
    pool,
    actor,
    {
      submission: {
        shipmentId: ret.id,
        clientScanKey: `SYN-${run}-${ret.id}`,
        notes: "",
        scannedTracking: ret.tracking,
        items: [{
          itemId: ret.itemId,
          receivedQty: missingPartIds.length ? 0 : 1,
          verified: true,
          issues: missingPartIds.map((subIssueId) => ({ categoryCode: "missing_component", subIssueId, qty: 1, ticketCode: "", notes: "" })),
        }],
      },
      photoCount: 0,
      hasVideo: false,
    },
    scope,
  )
  return receipt.scan.id
}

async function makeUser(label: string, role: string, hasAll: boolean, marketplaceIds: number[]): Promise<Actor> {
  const name = `SYN ${label} ${run}`
  const user = await pool.query(
    `INSERT INTO users (initials, name, email, password_hash, role, sidebar_label, has_all_marketplaces)
     VALUES ('SY', $1, $2, 'SYN-HASH', $3, $3, $4) RETURNING id`,
    [name, `syn-${label.toLowerCase()}-${run}@example.test`, role, hasAll],
  )
  const id = Number(user.rows[0].id)
  for (const marketplaceId of marketplaceIds) {
    await pool.query(`INSERT INTO user_marketplaces (user_id, marketplace_id) VALUES ($1, $2)`, [id, marketplaceId])
  }
  return { id, name }
}

function call(
  path: string,
  init: { method?: string; body?: unknown; auth?: boolean; token?: string; headers?: Record<string, string> } = {},
) {
  const headers: Record<string, string> = { "User-Agent": USER_AGENT, ...init.headers }
  if (init.auth !== false) headers.Authorization = `Bearer ${init.token ?? token}`
  if (init.body !== undefined) headers["Content-Type"] = "application/json"
  return fetch(`${base}${path}`, {
    method: init.method ?? "GET",
    headers,
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  })
}

async function claimsForScan(scanId: number): Promise<number> {
  return Number((await pool.query("SELECT COUNT(*)::int AS n FROM claims WHERE receipt_scan_id = $1", [scanId])).rows[0].n)
}

// The body ClaimPayload.build() sends for a looked-up return (android/.../data/ClaimPayload.kt).
function appClaimBody(lookup: Record<string, any>, issueCode: string, issueLabel: string) {
  return {
    receiptScanId: lookup.scanId,
    expectedReturnId: lookup.expectedReturnId,
    claimReason: issueLabel,
    marketplaceIssueCode: issueCode,
    claimTitle: `SYN claim ${run}`,
    claimDescription: `SYN claim content ${run}`,
    claimContent: `SYN claim content ${run}`,
    remarks: "",
    customerName: "SYN-Customer",
    totalPrice: 0,
    shippedDate: "",
    sku: `SYN-${run}-SKU`,
    subOrderId: lookup.subOrderId || `SYN-${run}-SUB`,
    packetState: "Intact",
    packetId: "NA",
    awb: lookup.awb || lookup.trackingId,
    missingAmount: 0,
  }
}

// A suite, not top-level hooks: a top-level before() starts as soon as it is registered, so next to the host file's
// it would run applySchema at the same time and deadlock. A suite's before() waits for the top-level ones.
describe("http: the phone's claim calls", () => {
  before(async () => {
    if (skip) return
    const settings = connectionSettingsFor(rawUrl)
    pool = new pg.Pool({ connectionString: settings.connectionString, ssl: settings.ssl, connectionTimeoutMillis: 8000 })
    await applySchema(pool)
    await ensureReferenceData(pool)
    meeshoId = Number((await pool.query(`SELECT id FROM marketplaces WHERE name = 'Meesho'`)).rows[0].id)
    flipkartId = Number((await pool.query(`SELECT id FROM marketplaces WHERE name = 'Flipkart'`)).rows[0].id)
    courierId = Number((await pool.query(`INSERT INTO couriers (name) VALUES ($1) RETURNING id`, [`SYN-${run}-COURIER`])).rows[0].id)
    skuId = Number((await pool.query(
      `INSERT INTO skus (code, name, color_name, color_hex, key_detail, brand_label, set_contents, image_url)
       VALUES ($1, 'SYN product', 'SYN', '#000000', '', '', '', '') RETURNING id`,
      [`SYN-${run}-SKU`],
    )).rows[0].id)

    // The phone's user can see Meesho only. A supervisor with every account saves the Flipkart bench scan.
    const operator = await makeUser("Operator", "Operator", false, [meeshoId])
    const supervisor = await makeUser("Supervisor", "Supervisor", true, [])
    const meesho = await makeReturn("MEESHO", meeshoId, courierId, skuId)
    const flipkart = await makeReturn("FLIPKART", flipkartId, courierId, skuId)
    meeshoAwb = meesho.tracking
    flipkartAwb = flipkart.tracking
    meeshoScanId = await benchScan(meesho, operator, { all: false, marketplaceIds: [meeshoId] })
    flipkartScanId = await benchScan(flipkart, supervisor, { all: true })

    token = (await createDeviceSession(pool, operator.id, { rememberDevice: false, userAgent: USER_AGENT })).token
    supervisorActor = supervisor
    supervisorToken = (await createDeviceSession(pool, supervisor.id, { rememberDevice: false, userAgent: USER_AGENT })).token
    const scopedSupervisor = await makeUser("ScopedSupervisor", "Supervisor", false, [meeshoId])
    scopedSupervisorToken = (await createDeviceSession(pool, scopedSupervisor.id, { rememberDevice: false, userAgent: USER_AGENT })).token

    const app = express()
    app.use(express.json({ limit: "2mb" }))
    const requireUser = makeRequireUser(() => "")
    mountRegisterRoutes(app, requireUser)
    mountClaimAutomationRoutes(app, requireUser)
    // POST /api/claims/:id/manual-resolve lives here (the Incident ID test checks its Claim ID refusal).
    mountClaimsRoutes(app, requireUser)
    server = app.listen(0, "127.0.0.1")
    await once(server, "listening")
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })

  after(async () => {
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()))
    if (!skip) await getPool().end()
    if (pool) await pool.end()
  })

  test("http: without a token the claim routes answer 401 and write nothing", { skip: skip || false }, async () => {
    assert.equal((await call("/api/accounts", { auth: false })).status, 401)
    assert.equal((await call(`/api/claims/return-lookup?query=${encodeURIComponent(meeshoAwb)}`, { auth: false })).status, 401)
    const create = await call("/api/claims/unified-create", { method: "POST", auth: false, body: { receiptScanId: meeshoScanId } })
    assert.equal(create.status, 401)
    assert.equal(await claimsForScan(meeshoScanId), 0)
  })

  test("http: a Bearer session lists only the user's accounts", { skip: skip || false }, async () => {
    const res = await call("/api/accounts")
    assert.equal(res.status, 200)
    const body = (await res.json()) as { accounts: { id: number; name: string }[] }
    assert.deepEqual(body.accounts, [{ id: meeshoId, name: "Meesho" }])
  })

  test("http: the return lookup finds the saved scan by AWB in its account, and never another account's", { skip: skip || false }, async () => {
    const res = await call(`/api/claims/return-lookup?query=${encodeURIComponent(meeshoAwb)}&marketplaceId=${meeshoId}`)
    assert.equal(res.status, 200)
    const lookup = (await res.json()) as Record<string, any>
    assert.equal(lookup.found, true)
    assert.equal(lookup.marketplaceId, meeshoId)
    assert.equal(lookup.marketplace, "Meesho")
    assert.equal(lookup.scanId, meeshoScanId)

    // The Flipkart return exists and has a bench scan, but this user cannot see Flipkart.
    const scoped = await call(`/api/claims/return-lookup?query=${encodeURIComponent(flipkartAwb)}&marketplaceId=${flipkartId}`)
    assert.equal(scoped.status, 404)
    const unscoped = await call(`/api/claims/return-lookup?query=${encodeURIComponent(flipkartAwb)}`)
    assert.equal(unscoped.status, 404)
  })

  test("http: unified-create files the app's claim on the saved scan, and the same call updates it", { skip: skip || false }, async () => {
    const lookup = (await (await call(`/api/claims/return-lookup?query=${encodeURIComponent(meeshoAwb)}&marketplaceId=${meeshoId}`)).json()) as Record<string, any>
    const option = Array.isArray(lookup.issueOptions) && lookup.issueOptions[0] ? lookup.issueOptions[0] : { code: "", label: "SYN Wrong Product" }
    const body = appClaimBody(lookup, String(option.code || ""), String(option.label || "SYN Wrong Product"))

    const first = await call("/api/claims/unified-create", { method: "POST", body })
    assert.equal(first.status, 201, `unified-create answered ${first.status}: ${await first.clone().text()}`)
    const created = (await first.json()) as { claim: { id: number; receiptScanId: number }; ticketCode: string; updated: boolean }
    assert.ok(created.claim.id > 0)
    assert.equal(created.claim.receiptScanId, meeshoScanId)
    assert.equal(created.ticketCode, `CLM-${created.claim.id}`)
    assert.equal(created.updated, false)

    const row = await pool.query(
      "SELECT receipt_scan_id, awb_snapshot, packet_state_snapshot, claim_content FROM claims WHERE id = $1",
      [created.claim.id],
    )
    assert.equal(Number(row.rows[0].receipt_scan_id), meeshoScanId)
    assert.equal(row.rows[0].awb_snapshot, body.awb)
    assert.equal(row.rows[0].packet_state_snapshot, "Intact")
    assert.equal(row.rows[0].claim_content, body.claimContent)
    assert.equal(await claimsForScan(meeshoScanId), 1)

    const again = await call("/api/claims/unified-create", { method: "POST", body })
    assert.equal(again.status, 201, `second unified-create answered ${again.status}: ${await again.clone().text()}`)
    const updated = (await again.json()) as { claim: { id: number }; updated: boolean }
    assert.equal(updated.updated, true)
    assert.equal(updated.claim.id, created.claim.id)
    assert.equal(await claimsForScan(meeshoScanId), 1, "the second call updates the claim and adds none")
  })

  test("http: unified-create refuses an amount the database cannot hold, and saves nothing", { skip: skip || false }, async () => {
    const ret = await makeReturn("AMOUNT", flipkartId, courierId, skuId)
    const scanId = await benchScan(ret, supervisorActor, { all: true })
    const send = (extra: Record<string, unknown>) => call("/api/claims/unified-create", {
      method: "POST", token: supervisorToken,
      body: { receiptScanId: scanId, claimTitle: "SYN amount", claimDescription: "SYN amount", awb: ret.tracking, ...extra },
    })
    const bad = [{ totalPrice: 1e13 }, { missingAmount: 1e13 }, { totalPrice: -1e13 }]
    for (const extra of bad) assert.equal((await send(extra)).status, 400, `new claim, ${JSON.stringify(extra)}`)
    assert.equal(await claimsForScan(scanId), 0, "a refused claim is not half saved")
    const made = await send({ totalPrice: 9999999999.99 })
    assert.equal(made.status, 201, await made.clone().text())
    for (const extra of bad) assert.equal((await send(extra)).status, 400, `existing claim, ${JSON.stringify(extra)}`)
  })

  test("http: unified-create refuses a scan in another account and writes nothing", { skip: skip || false }, async () => {
    const res = await call("/api/claims/unified-create", {
      method: "POST",
      body: { receiptScanId: flipkartScanId, claimReason: "SYN Wrong Product", awb: flipkartAwb, subOrderId: `SYN-${run}-FK-SUB` },
    })
    assert.equal(res.status, 404)
    assert.equal(await claimsForScan(flipkartScanId), 0)
  })
  test("http: an Amazon damaged or missing-part claim is ready only with its SAFE-T details, which the job bundle carries", { skip: skip || false }, async () => {
    const amazonId = Number((await pool.query(`SELECT id FROM marketplaces WHERE name = 'Amazon'`)).rows[0].id)
    const all: AccountScope = { all: true }
    const create = async (label: string, body: Record<string, unknown>, missingPartIds: number[] = []) => {
      // At the bench a unit with a missing part is a missing unit: one unit per part here.
      const ret = await makeReturn(label, amazonId, courierId, skuId, Math.max(1, missingPartIds.length))
      const scanId = await benchScan(ret, supervisorActor, all, missingPartIds)
      const base = { receiptScanId: scanId, claimTitle: `SYN ${label}`, claimDescription: `SYN ${label}`, awb: ret.tracking, subOrderId: `SYN-${run}-${label}-ORD` }
      const res = await call("/api/claims/unified-create", { method: "POST", token: supervisorToken, body: { ...base, ...body } })
      assert.equal(res.status, 201, `unified-create answered ${res.status}: ${await res.clone().text()}`)
      const claimId = Number(((await res.json()) as { claim: { id: number } }).claim.id)
      for (const fieldKey of ["return_contents", "return_package_with_shipping_label"]) {
        await addClaimMedia(pool, supervisorActor, all, claimId, {
          fieldKey, storageObjectPath: `SYN/${run}/${claimId}/${fieldKey}.jpg`, contentHash: crypto.randomUUID(), sizeBytes: 10,
          mimeType: "image/jpeg", originalFilename: `SYN-${fieldKey}.jpg`, capturedAt: null,
        })
      }
      return { claimId, awb: ret.tracking, resend: (extra: Record<string, unknown>) => call("/api/claims/unified-create", { method: "POST", token: supervisorToken, body: { ...base, ...body, ...extra } }) }
    }
    const state = async (claimId: number) => {
      const detail = await getClaim(pool, all, claimId)
      return { status: detail.status, missing: detail.missingEvidence }
    }

    // A damaged return with its photos but no damage option waits, and says what it lacks.
    // A price in paise once made PostgreSQL read the amount as an integer and answer 500.
    const damaged = await create("AMZDMG", { claimReason: "SYN damaged", marketplaceIssueCode: "damaged_return", totalPrice: 499.5 })
    assert.deepEqual(await state(damaged.claimId), { status: "pending_evidence", missing: ["Amazon damage option", "Observed condition"] })
    const refused = await damaged.resend({ safetSubReason: "ADMGD-z", observedCondition: "SYN torn" })
    assert.equal(refused.status, 400, "a sub-reason Amazon does not offer is refused")
    assert.equal((await state(damaged.claimId)).status, "pending_evidence")
    const fixed = await damaged.resend({ safetSubReason: "ADMGD-b", observedCondition: "SYN  scratch on the\nfront panel" })
    assert.equal(fixed.status, 201, await fixed.clone().text())
    assert.deepEqual(await state(damaged.claimId), { status: "ready_for_claim", missing: [] })
    // While a desktop holds the job's lease, a different damage option is refused like any other issue change.
    await pool.query(`INSERT INTO claim_automation_jobs (claim_id, stage, lease_expires_at) VALUES ($1, 'submitting', now() + interval '10 minutes')`, [damaged.claimId])
    const duringFiling = await damaged.resend({ safetSubReason: "ADMGD-a", observedCondition: "SYN scratch on the front panel" })
    assert.equal(duringFiling.status, 409, "the filed option and the stored one must not differ")
    const sameAgain = await damaged.resend({ safetSubReason: "ADMGD-b", observedCondition: "SYN scratch on the front panel" })
    assert.equal(sameAgain.status, 201, "the same details sent again are not a change")
    assert.equal((await pool.query(`SELECT safet_sub_reason FROM claims WHERE id = $1`, [damaged.claimId])).rows[0].safet_sub_reason, "ADMGD-b")

    // A missing-part claim files the bench scan's parts at their Admin prices (owner, 2026-12-12); a part with no price
    // holds it, and the phone's own figure is never used.
    const option = async (label: string, amount: string) => Number((await pool.query(
      `INSERT INTO missing_component_options (label, active, sort_order, category_code, claim_amount) VALUES ($1, true, 902, 'missing_component', $2) RETURNING id`,
      [`SYN-${run}-${label}`, amount],
    )).rows[0].id)
    const dupatta = await option("Dupatta", "350.00")
    const belt = await option("Belt", "0")
    const missing = await create("AMZMSNG", { claimReason: "SYN missing", marketplaceIssueCode: "missing_items", missingAmount: 9999 }, [dupatta, belt])
    assert.deepEqual(await state(missing.claimId), { status: "pending_evidence", missing: ["Admin price per part"] })
    const lookup = (await (await call(`/api/claims/return-lookup?query=${encodeURIComponent(missing.awb)}&marketplaceId=${amazonId}`, { token: supervisorToken })).json()) as Record<string, any>
    assert.match(lookup.safetMissing.problem, new RegExp(`No price is set for "SYN-${run}-Belt"`), "the phone shows the same hold")
    await pool.query(`UPDATE missing_component_options SET claim_amount = 120.50 WHERE id = $1`, [belt])
    const priced = await missing.resend({})
    assert.equal(priced.status, 201, await priced.clone().text())
    assert.deepEqual(await state(missing.claimId), { status: "ready_for_claim", missing: [] })
    assert.equal((await pool.query(`SELECT missing_item_amount FROM claims WHERE id = $1`, [missing.claimId])).rows[0].missing_item_amount, "470.50")

    const job = await pool.query(`INSERT INTO claim_automation_jobs (claim_id, stage) VALUES ($1, 'queued') RETURNING id`, [missing.claimId])
    const bundle = await getJobExecutionBundle(pool, Number(job.rows[0].id))
    assert.deepEqual(bundle.claim.safeT, {
      subReason: "MSNG-a", observedCondition: "", amount: "470.50", amountBasis: "the price per part set for these components",
      missingParts: [{ part: `SYN-${run}-Dupatta`, quantity: 1, amount: "350.00" }, { part: `SYN-${run}-Belt`, quantity: 1, amount: "120.50" }],
    })
    const damagedRow = (await pool.query(`SELECT safet_sub_reason, observed_condition FROM claims WHERE id = $1`, [damaged.claimId])).rows[0]
    assert.deepEqual(damagedRow, { safet_sub_reason: "ADMGD-b", observed_condition: "SYN scratch on the front panel" })
  })

  test("http: a two-item Amazon return files what a person chose for each item, and keeps each SAFE-T claim id", { skip: skip || false }, async () => {
    const amazonId = Number((await pool.query(`SELECT id FROM marketplaces WHERE name = 'Amazon'`)).rows[0].id)
    const all: AccountScope = { all: true }
    const first = await makeReturn("AMZTWO", amazonId, courierId, skuId)
    const second = Number((await pool.query(
      `INSERT INTO expected_return_items (expected_return_id, sku_id, qty, sort_order, label) VALUES ($1, $2, 1, 2, 'SYN second') RETURNING id`,
      [first.id, skuId],
    )).rows[0].id)
    for (const [itemId, asin] of [[first.itemId, "SYNASIN001"], [second, "SYNASIN002"]] as const) {
      await pool.query(`UPDATE expected_return_items SET marketplace_sku_identifier = $2, marketplace_sku_identifier_kind = 'asin' WHERE id = $1`, [itemId, asin])
    }
    const scan = await recordScan(pool, supervisorActor, {
      submission: {
        shipmentId: first.id, clientScanKey: `SYN-${run}-${first.id}`, notes: "", scannedTracking: first.tracking,
        items: [first.itemId, second].map((itemId) => ({ itemId, receivedQty: 1, verified: true, issues: [] })),
      },
      photoCount: 0,
      hasVideo: false,
    }, all)
    const created = await call("/api/claims/unified-create", {
      method: "POST", token: supervisorToken,
      body: {
        receiptScanId: scan.scan.id, claimTitle: "SYN two", claimDescription: "SYN two", awb: first.tracking,
        subOrderId: `SYN-${run}-AMZTWO-ORD`, claimReason: "SYN wrong", marketplaceIssueCode: "wrong_barcode_rto",
      },
    })
    assert.equal(created.status, 201, await created.clone().text())
    const claimId = Number(((await created.json()) as { claim: { id: number } }).claim.id)
    for (const fieldKey of ["return_contents", "return_package_with_shipping_label", "item_serial_number"]) {
      await addClaimMedia(pool, supervisorActor, all, claimId, {
        fieldKey, storageObjectPath: `SYN/${run}/${claimId}/${fieldKey}.jpg`, contentHash: crypto.randomUUID(), sizeBytes: 10,
        mimeType: "image/jpeg", originalFilename: `SYN-${fieldKey}.jpg`, capturedAt: null,
      })
    }
    // The desktop stopped the claim: nobody had said which item is which.
    const jobId = Number((await pool.query(
      `INSERT INTO claim_automation_jobs (claim_id, stage, manual_action_reason) VALUES ($1, 'manual_intervention_required', 'SYN') RETURNING id`,
      [claimId],
    )).rows[0].id)
    await pool.query(`UPDATE claims SET status = 'manual_action_required' WHERE id = $1`, [claimId])
    assert.deepEqual(
      (await getClaim(pool, all, claimId)).safetItems?.map((item) => [item.asin, item.issueCode, item.maxQuantity, item.claimId]),
      [["SYNASIN001", "", 1, ""], ["SYNASIN002", "", 1, ""]],
    )
    assert.deepEqual((await getJobExecutionBundle(pool, jobId)).claim.safeTItems, [], "two items and no choice yet")

    const save = (items: unknown, as = supervisorToken) => call(`/api/claims/${claimId}/safet-items`, { method: "POST", token: as, body: { items } })
    const wrong = { asin: "SYNASIN001", issueCode: "wrong_return", quantity: 1 }
    const absent = { asin: "SYNASIN002", issueCode: "item_not_received", quantity: 1 }
    assert.equal((await save([wrong], token)).status, 403, "an operator")
    assert.equal((await save([wrong], scopedSupervisorToken)).status, 404, "a supervisor of another account")
    assert.equal((await save([{ ...wrong, asin: "SYNASIN999" }])).status, 400, "an item that is not on the return")
    assert.equal((await save([{ ...wrong, quantity: 2 }])).status, 400, "more than was expected")
    assert.equal((await save([{ ...wrong, issueCode: "damaged_return" }])).status, 400, "the claim is not a damaged one")
    assert.equal((await save([{ ...wrong, claimId: "SYN-not-a-number" }])).status, 400)
    assert.equal((await save([])).status, 400, "nothing to claim")
    const oneReason = await call(`/api/claims/${claimId}/safet-reason`, { method: "POST", token: supervisorToken, body: { subReason: "NOCOT-a" } })
    assert.equal(oneReason.status, 409, "a two-item return is chosen per item")

    const before = process.env.CLAIM_AUTOMATION_MARKETPLACES
    process.env.CLAIM_AUTOMATION_MARKETPLACES = "meesho,amazon"
    try {
      const saved = await save([wrong, absent])
      assert.equal(saved.status, 200, await saved.clone().text())
      assert.deepEqual(await saved.json(), { ok: true, queued: true })
    } finally {
      if (before === undefined) delete process.env.CLAIM_AUTOMATION_MARKETPLACES
      else process.env.CLAIM_AUTOMATION_MARKETPLACES = before
    }
    assert.equal((await pool.query(`SELECT stage FROM claim_automation_jobs WHERE id = $1`, [jobId])).rows[0].stage, "queued")
    const bundle = await getJobExecutionBundle(pool, jobId)
    assert.deepEqual(bundle.claim.safeTItems?.map((item) => [item.asin, item.issueCode, item.quantity, item.claimId]), [
      ["SYNASIN001", "wrong_return", 1, ""], ["SYNASIN002", "item_not_received", 1, ""],
    ])

    // The desktop files the first item and reports its SAFE-T Claim ID while it holds the lease.
    const agentId = Number((await pool.query(
      `INSERT INTO claim_automation_agents (agent_uuid, agent_name, api_key_hash, is_authorized, registered_by_user_id)
       VALUES ($1, $2, 'SYN-HASH', true, $3) RETURNING id`,
      [`SYN-${run}-AGENT-SAFET`, `SYN safet ${run}`, supervisorActor.id],
    )).rows[0].id)
    await pool.query(`UPDATE claim_automation_jobs SET stage = 'filling_form', checkpoint = 'submitting_clicked', agent_id = $2, lease_expires_at = now() + interval '10 minutes' WHERE id = $1`, [jobId, agentId])
    assert.equal((await save([wrong, absent])).status, 409, "the desktop is filing it")
    await updateJobProgress(pool, jobId, { stage: "filling_form", safetItem: { asin: "SYNASIN001", claimId: "900-1" } }, agentId)
    await assert.rejects(updateJobProgress(pool, jobId, { stage: "filling_form", safetItem: { asin: "SYNASIN999", claimId: "900-2" } }, agentId))
    assert.equal((await pool.query(`SELECT checkpoint FROM claim_automation_jobs WHERE id = $1`, [jobId])).rows[0].checkpoint, "safet_item_filed",
      "the filed item's Submit marker is cleared")
    await pool.query(`UPDATE claim_automation_jobs SET stage = 'manual_intervention_required', lease_expires_at = NULL WHERE id = $1`, [jobId])

    // A filed item keeps its id when the form is saved again, and cannot be dropped.
    assert.equal((await save([{ ...wrong, issueCode: "" }, absent])).status, 409, "a filed item cannot be dropped")
    assert.equal((await save([wrong, absent])).status, 200)
    assert.deepEqual((await getClaim(pool, all, claimId)).safetItems?.map((item) => item.claimId), ["900-1", ""])
    assert.equal(
      Number((await pool.query(`SELECT COUNT(*)::int AS n FROM register_audit_log WHERE action LIKE 'claim.safet%' AND entity_id = $1`, [String(claimId)])).rows[0].n),
      3,
      "two saves and one filed item",
    )
    // The second item is filed: the claim's ticket is both IDs, and it is tracked.
    await pool.query(`UPDATE claim_automation_jobs SET stage = 'submitting', agent_id = $2, lease_expires_at = now() + interval '10 minutes' WHERE id = $1`, [jobId, agentId])
    await completeJobSubmission(pool, jobId, { marketplaceClaimId: "900-1, 900-2" }, all, { agentId })
    assert.equal((await pool.query(`SELECT status FROM claims WHERE id = $1`, [claimId])).rows[0].status, "submitted")
    assert.equal((await pool.query(`SELECT marketplace_claim_id FROM claim_automation_follow_ups WHERE claim_id = $1`, [claimId])).rows[0].marketplace_claim_id, "900-1, 900-2")
    await pool.query(`UPDATE claims SET status = 'rejected' WHERE id = $1`, [claimId])
  })

  test("http: an Amazon claim's reason changes until it is filed, and the order's other item is not a duplicate", { skip: skip || false }, async () => {
    const amazonId = Number((await pool.query(`SELECT id FROM marketplaces WHERE name = 'Amazon'`)).rows[0].id)
    const all: AccountScope = { all: true }
    const order = `SYN-${run}-AMZWHY-ORD`
    const ticket = "11111-22222-3333333"
    const create = async (label: string, asin: string) => {
      const ret = await makeReturn(label, amazonId, courierId, skuId)
      await pool.query(`UPDATE expected_returns SET order_number = $2 WHERE id = $1`, [ret.id, order])
      await pool.query(`UPDATE expected_return_items SET marketplace_sku_identifier = $2, marketplace_sku_identifier_kind = 'asin' WHERE id = $1`, [ret.itemId, asin])
      const res = await call("/api/claims/unified-create", {
        method: "POST", token: supervisorToken,
        body: {
          receiptScanId: await benchScan(ret, supervisorActor, all), claimTitle: `SYN ${label}`, claimDescription: `SYN ${label}`,
          awb: ret.tracking, subOrderId: order, claimReason: "SYN wrong", marketplaceIssueCode: "wrong_barcode_rto",
        },
      })
      assert.equal(res.status, 201, await res.clone().text())
      const claimId = Number(((await res.json()) as { claim: { id: number } }).claim.id)
      for (const fieldKey of ["return_contents", "return_package_with_shipping_label", "item_serial_number"]) {
        await addClaimMedia(pool, supervisorActor, all, claimId, {
          fieldKey, storageObjectPath: `SYN/${run}/${claimId}/${fieldKey}.jpg`, contentHash: crypto.randomUUID(), sizeBytes: 10,
          mimeType: "image/jpeg", originalFilename: `SYN-${fieldKey}.jpg`, capturedAt: null,
        })
      }
      return claimId
    }
    const stored = async (claimId: number) =>
      (await pool.query(`SELECT marketplace_issue_code AS code, marketplace_issue_label AS label FROM claims WHERE id = $1`, [claimId])).rows[0]
    const save = (claimId: number, body: Record<string, unknown>, as = supervisorToken) =>
      call(`/api/claims/${claimId}/safet-reason`, { method: "POST", token: as, body })

    const before = process.env.CLAIM_AUTOMATION_MARKETPLACES
    process.env.CLAIM_AUTOMATION_MARKETPLACES = "meesho,amazon"
    try {
      const first = await create("AMZWHY1", "SYNASIN011")
      assert.deepEqual(await stored(first), { code: "wrong_return", label: "Wrong / Different Item Returned" }, "Amazon has no barcode reason")
      assert.equal((await getClaim(pool, all, first)).safeTReason?.subReason, "NOCOT-a")
      assert.equal((await getClaim(pool, all, first)).safeTReason?.options.length, 12)
      // The first item is filed on Amazon.
      await pool.query(`DELETE FROM claim_automation_jobs WHERE claim_id = $1`, [first])
      await pool.query(`INSERT INTO claim_automation_jobs (claim_id, stage, marketplace_claim_id) VALUES ($1, 'completed', $2)`, [first, ticket])
      await pool.query(`UPDATE claims SET status = 'submitted' WHERE id = $1`, [first])

      const second = await create("AMZWHY2", "SYNASIN012")
      const job = (await pool.query(`SELECT id, stage FROM claim_automation_jobs WHERE claim_id = $1`, [second])).rows[0]
      assert.equal(job?.stage, "queued", "another item of the order is queued")
      assert.deepEqual((await getJobExecutionBundle(pool, Number(job.id))).claim.otherItemClaimIds, [ticket])
      const same = await create("AMZWHY3", "SYNASIN011")
      assert.match((await pool.query(`SELECT remarks FROM claims WHERE id = $1`, [same])).rows[0].remarks, /Duplicate prevented: existing ticket/)

      assert.equal((await save(second, { subReason: "NOCOT-b" }, token)).status, 403, "an operator")
      assert.equal((await save(second, { subReason: "NOCOT-b" }, scopedSupervisorToken)).status, 404, "a supervisor of another account")
      assert.equal((await save(second, { subReason: "RNOTR-a" })).status, 400)
      assert.equal((await save(second, { subReason: "ADMGD-a" })).status, 400, "a damage option needs the observed condition")
      assert.equal((await save(first, { subReason: "NOCOT-b" })).status, 409, "a filed claim")

      await pool.query(`UPDATE claim_automation_jobs SET stage = 'manual_intervention_required' WHERE id = $1`, [job.id])
      await pool.query(`UPDATE claims SET status = 'manual_action_required' WHERE id = $1`, [second])
      const saved = await save(second, { subReason: "NOCOT-b" })
      assert.equal(saved.status, 200, await saved.clone().text())
      assert.deepEqual(await saved.json(), { ok: true, queued: true })
      assert.deepEqual(await stored(second), { code: "empty_box", label: "Empty Box Received" })
      assert.equal((await pool.query(`SELECT stage FROM claim_automation_jobs WHERE id = $1`, [job.id])).rows[0].stage, "queued")

      // A rejected claim is changed after Reclaim.
      await pool.query(`UPDATE claims SET status = 'rejected' WHERE id = $1`, [second])
      assert.equal((await save(second, { subReason: "NOCOT-a" })).status, 409)
      const reclaim = await call(`/api/claims/${second}/status`, { method: "PATCH", token: supervisorToken, body: { status: "reclaim", reason: "SYN again" } })
      assert.equal(reclaim.status, 200, await reclaim.clone().text())
      assert.equal((await save(second, { subReason: "NOCOT-a" })).status, 200)

      await pool.query(`UPDATE claim_automation_jobs SET stage = 'filling_form', lease_expires_at = now() + interval '10 minutes' WHERE id = $1`, [job.id])
      assert.equal((await save(second, { subReason: "NOCOT-a" })).status, 409, "the desktop is filing it")
      await assert.rejects(retryAutomationJob(pool, supervisorActor, all, Number(job.id), { heldOnly: true }), /not re-queued/, "a lease taken after the save stays")
      await pool.query(`UPDATE claim_automation_jobs SET stage = 'manual_intervention_required', lease_expires_at = NULL, checkpoint = 'submitting_clicked' WHERE id = $1`, [job.id])
      assert.equal((await save(second, { subReason: "NOCOT-a" })).status, 409, "Submit may have reached Amazon")
      assert.equal(
        (await pool.query(`SELECT COUNT(*)::int AS n FROM register_audit_log WHERE action = 'claim.safet_reason_set' AND entity_id = $1`, [String(second)])).rows[0].n,
        2,
      )
    } finally {
      if (before === undefined) delete process.env.CLAIM_AUTOMATION_MARKETPLACES
      else process.env.CLAIM_AUTOMATION_MARKETPLACES = before
    }
  })

  // A claim on a fresh bench scan, saved by the all-accounts supervisor.
  async function claimFor(label: string, marketplaceId: number, packetState = ""): Promise<number> {
    const ret = await makeReturn(label, marketplaceId, courierId, skuId)
    const scanId = await benchScan(ret, supervisorActor, { all: true })
    const claim = await pool.query(
      `INSERT INTO claims (receipt_scan_id, marketplace_id, claim_reason, created_by, status, packet_state_snapshot)
       VALUES ($1, $2, 'SYN damaged return', $3, 'manual_action_required', $4) RETURNING id`,
      [scanId, marketplaceId, supervisorActor.id, packetState],
    )
    return Number(claim.rows[0].id)
  }

  test("http: a re-sent claim that was ever filed keeps its register ticket; only a reclaim is queued again", { skip: skip || false }, async () => {
    const register = async (claimId: number) => (await pool.query(
      `SELECT t.ticket_code AS code, t.status,
              (SELECT COUNT(*)::int FROM claim_ticket_history h WHERE h.claim_ticket_id = t.id) AS changes
       FROM claim_tickets t JOIN claims c ON c.receipt_scan_id = t.receipt_scan_id WHERE c.id = $1`,
      [claimId],
    )).rows
    const jobs = async (claimId: number) =>
      (await pool.query(`SELECT stage FROM claim_automation_jobs WHERE claim_id = $1 ORDER BY id`, [claimId])).rows.map((row) => row.stage)
    const resend = async (claimId: number) => {
      const scan = await pool.query(`SELECT receipt_scan_id FROM claims WHERE id = $1`, [claimId])
      const res = await call("/api/claims/unified-create", { method: "POST", token: supervisorToken, body: { receiptScanId: Number(scan.rows[0].receipt_scan_id) } })
      assert.equal(res.status, 201, `re-send of claim ${claimId} answered ${res.status}: ${await res.clone().text()}`)
      return (await res.json()) as { jobId: number | null; ticketCode: string; requeued: boolean; updated: boolean }
    }
    const claims: number[] = []
    const claimAt = async (status: string, ticket: string, ticketStatus: string) => {
      const claimId = await claimFor(`RESEND-${claims.length}`, meeshoId, "Tampered")
      claims.push(claimId)
      await pool.query(`UPDATE claims SET status = $2, claim_title = 'SYN re-send', claim_description = 'SYN re-send' WHERE id = $1`, [claimId, status])
      if (ticket) {
        await pool.query(
          `INSERT INTO claim_tickets (receipt_scan_id, ticket_code, status, rejection_reason)
           SELECT receipt_scan_id, $2, $3, CASE WHEN $3 = 'Rejected' THEN 'SYN' ELSE '' END FROM claims WHERE id = $1`,
          [claimId, ticket, ticketStatus],
        )
      }
      return claimId
    }

    try {
      // Filed or closed, with no job of its own (filed by hand or imported): nothing changes and nothing is queued.
      for (const [status, ticketStatus] of [
        ["submitted", "Raised"], ["under_review", "Review"], ["escalated", "Raised"], ["approved", "Approved"],
        ["rejected", "Rejected"], ["reconciled", "Approved"], ["paid", "Approved"],
      ]) {
        const ticket = `SYN-${run}-TICKET-${status}`
        const claimId = await claimAt(status, ticket, ticketStatus)
        const answer = await resend(claimId)
        assert.deepEqual(await register(claimId), [{ code: ticket, status: ticketStatus, changes: 0 }], status)
        assert.deepEqual(await jobs(claimId), [], `${status}: no job is queued`)
        assert.deepEqual([answer.jobId, answer.requeued, answer.updated, answer.ticketCode], [null, false, true, ticket], status)
      }

      // Refused by the marketplace (1.3.73): closed with its placeholder ticket Rejected, and no new job.
      const refused = await claimAt("rejected", "", "")
      await pool.query(
        `INSERT INTO claim_tickets (receipt_scan_id, ticket_code, status, rejection_reason)
         SELECT receipt_scan_id, 'CLM-' || id, 'Rejected', 'SYN packaging policy' FROM claims WHERE id = $1`,
        [refused],
      )
      await pool.query(
        `INSERT INTO claim_automation_jobs (claim_id, stage, checkpoint) VALUES ($1, 'not_eligible', 'refused_by_policy')`,
        [refused],
      )
      await resend(refused)
      assert.deepEqual(await register(refused), [{ code: `CLM-${refused}`, status: "Rejected", changes: 0 }])
      const reason = await pool.query(
        `SELECT t.rejection_reason FROM claim_tickets t JOIN claims c ON c.receipt_scan_id = t.receipt_scan_id WHERE c.id = $1`,
        [refused],
      )
      assert.equal(reason.rows[0].rejection_reason, "SYN packaging policy")
      assert.deepEqual(await jobs(refused), ["not_eligible"])

      // A reclaim is filed again, and so is one the desktop has started on ("processing"). The register keeps the first
      // ticket until the new one replaces it.
      for (const status of ["reclaim", "processing"]) {
        const ticket = `SYN-${run}-TICKET-${status}`
        const claimId = await claimAt(status, ticket, "Rejected")
        const answer = await resend(claimId)
        assert.deepEqual(await register(claimId), [{ code: ticket, status: "Rejected", changes: 0 }], status)
        assert.deepEqual(await jobs(claimId), ["queued"], `${status}: the claim is queued`)
        assert.equal(answer.ticketCode, ticket)
      }

      // Never filed: the placeholder is written once and a second re-send leaves it alone.
      const unfiled = await claimAt("manual_action_required", "", "")
      for (let i = 0; i < 2; i++) {
        const answer = await resend(unfiled)
        assert.equal(answer.ticketCode, `CLM-${unfiled}`)
        assert.deepEqual(await register(unfiled), [{ code: `CLM-${unfiled}`, status: "Draft", changes: 1 }])
        assert.deepEqual(await jobs(unfiled), ["queued"])
      }
    } finally {
      // Not left behind as leasable jobs for the next test files.
      await pool.query(`UPDATE claims SET status = 'rejected' WHERE id = ANY($1::int[])`, [claims])
    }
  })

  test("http: a supervisor scoped to Meesho sees only the Meesho panel of a desktop, and no Flipkart job", { skip: skip || false }, async () => {
    const uuid = `SYN-${run}-AGENT-PANELS`
    const info = {
      status: "busy",
      version: "SYN-1.3.53",
      activeJobId: 41,
      marketplace: "Flipkart",
      panels: [
        { key: "meesho", name: "Meesho", automated: true, state: "idle" },
        { key: "flipkart", name: "Flipkart", automated: true, state: "filing" },
      ],
    }
    await pool.query(
      `INSERT INTO claim_automation_agents (agent_uuid, agent_name, api_key_hash, is_authorized, current_task_info)
       VALUES ($1, $2, 'SYN-HASH', true, $3::jsonb)`,
      [uuid, `SYN panels ${run}`, JSON.stringify(info)],
    )
    assert.equal((await call("/api/automation/agents")).status, 403, "an operator cannot list desktops")

    const scoped = await call("/api/automation/agents", { token: scopedSupervisorToken })
    assert.equal(scoped.status, 200)
    const seen = ((await scoped.json()) as { agents: Array<Record<string, any>> }).agents.find((a) => a.agentUuid === uuid)
    assert.ok(seen, "the desktop is listed")
    assert.equal(typeof seen.active, "boolean")
    assert.deepEqual(seen.currentTaskInfo.panels.map((p: { name: string }) => p.name), ["Meesho"])
    assert.equal(seen.currentTaskInfo.marketplace, undefined, "the Flipkart job is out of scope")
    assert.equal(seen.currentTaskInfo.activeJobId, undefined)
    assert.equal(seen.currentTaskInfo.version, "SYN-1.3.53")

    const all = await call("/api/automation/agents", { token: supervisorToken })
    const full = ((await all.json()) as { agents: Array<Record<string, any>> }).agents.find((a) => a.agentUuid === uuid)
    assert.equal(full?.currentTaskInfo.panels.length, 2, "an all-accounts supervisor sees every panel")
    assert.equal(full?.currentTaskInfo.activeJobId, 41)
  })

  test("http: a leased job's evidence answers only its agent, and only for files of the job's claim", { skip: skip || false }, async () => {
    const key = `SYN-${run}-AGENT-KEY`
    const uuid = `SYN-${run}-AGENT-MEDIA`
    const agentId = Number((await pool.query(
      `INSERT INTO claim_automation_agents (agent_uuid, agent_name, api_key_hash, is_authorized, registered_by_user_id)
       VALUES ($1, $2, $3, true, $4) RETURNING id`,
      [uuid, `SYN media ${run}`, crypto.createHash("sha256").update(key).digest("hex"), supervisorActor.id],
    )).rows[0].id)
    const claimId = await claimFor("MEDIA", meeshoId)
    const otherClaimId = await claimFor("MEDIA-OTHER", meeshoId)
    const job = async (claim: number, agent: number | null) => Number((await pool.query(
      `INSERT INTO claim_automation_jobs (claim_id, stage, agent_id, lease_expires_at)
       VALUES ($1, 'downloading_media', $2, now() + INTERVAL '15 minutes') RETURNING id`,
      [claim, agent],
    )).rows[0].id)
    const media = async (claim: number) => Number((await pool.query(
      `INSERT INTO claim_media (claim_id, field_key, storage_object_path, mime_type, original_filename, uploaded_by)
       VALUES ($1, 'unboxing_video', $2, 'video/mp4', 'SYN.mp4', $3) RETURNING id`,
      [claim, `SYN/${run}/${claim}.mp4`, supervisorActor.id],
    )).rows[0].id)
    const jobId = await job(claimId, agentId)
    const notLeasedJobId = await job(otherClaimId, null)
    const mediaId = await media(claimId)
    const otherMediaId = await media(otherClaimId)
    const agentHeaders = { "X-Agent-UUID": uuid, "X-Agent-Key": key }

    assert.equal((await call(`/api/automation/jobs/${jobId}/media/${mediaId}`, { auth: false })).status, 401)
    assert.equal(
      (await call(`/api/automation/jobs/${jobId}/media/${mediaId}`, { auth: false, headers: { ...agentHeaders, "X-Agent-Key": "SYN-wrong" } })).status,
      401,
    )
    assert.equal((await call(`/api/automation/jobs/${notLeasedJobId}/media/${otherMediaId}`, { auth: false, headers: agentHeaders })).status, 404, "a job this agent did not lease")
    assert.equal((await call(`/api/automation/jobs/${jobId}/media/${otherMediaId}`, { auth: false, headers: agentHeaders })).status, 404, "a file of another claim")
    // Past every check, the file is streamed from storage; without Firebase the route says storage is not configured.
    const own = await call(`/api/automation/jobs/${jobId}/media/${mediaId}`, { auth: false, headers: agentHeaders })
    if (!isEvidenceStorageConfigured()) assert.equal(own.status, 503)
    else assert.notEqual(own.status, 401)
    // Not left behind as work for other checks.
    await pool.query(`UPDATE claims SET status = 'rejected' WHERE id = ANY($1::int[])`, [[claimId, otherClaimId]])
  })

  test("http: packet-state records Intact or Tampered on a Meesho claim in scope, audited, and refuses the rest", { skip: skip || false }, async () => {
    const meeshoClaim = await claimFor("PACKET", meeshoId, "Unknown")
    const flipkartClaim = await claimFor("PACKET-FK", flipkartId)
    const set = (claimId: number, packetState: string, tok = scopedSupervisorToken) =>
      call(`/api/claims/${claimId}/packet-state`, { method: "POST", token: tok, body: { packetState } })
    const stored = async (claimId: number) =>
      String((await pool.query(`SELECT packet_state_snapshot FROM claims WHERE id = $1`, [claimId])).rows[0].packet_state_snapshot)

    assert.equal((await set(meeshoClaim, "Intact", token)).status, 403, "an operator cannot set it")
    assert.equal((await set(meeshoClaim, "Unknown")).status, 400, "Unknown is never accepted")
    assert.equal(await stored(meeshoClaim), "Unknown")

    const ok = await set(meeshoClaim, "tampered")
    assert.equal(ok.status, 200)
    assert.deepEqual(await ok.json(), { ok: true, packetState: "Tampered" })
    assert.equal(await stored(meeshoClaim), "Tampered", "the column the desktop's job bundle reads")
    const audit = await pool.query(
      `SELECT details FROM register_audit_log WHERE action = 'claim.packet_state_set' AND entity_id = $1`,
      [String(meeshoClaim)],
    )
    assert.deepEqual(audit.rows.map((r) => r.details), [{ from: "Unknown", to: "Tampered" }])

    assert.equal((await set(flipkartClaim, "Intact")).status, 404, "a claim outside the user's accounts")
    assert.equal((await set(flipkartClaim, "Intact", supervisorToken)).status, 409, "Meesho claims only")
    assert.equal(await stored(flipkartClaim), "")
  })
  test("http: flipkart-incident replaces a stored Flipkart Claim ID on the job, follow-up and register, and nothing else", { skip: skip || false }, async () => {
    // Real-shaped ids, unique per run: claim_tickets.ticket_code is unique across runs on the same database. The Incident
    // ID is posted in the Claim ID's minute (2026-12-08 12:53), as on Flipkart.
    const digits = String(Date.now()).padStart(13, "0")
    const claimIdTicket = `202612081253${digits.slice(-11)}`
    const incident = `IN2612081253${digits.slice(-10)}`
    const claimId = await claimFor("INCIDENT", flipkartId)
    const scanId = Number((await pool.query(`SELECT receipt_scan_id FROM claims WHERE id = $1`, [claimId])).rows[0].receipt_scan_id)
    // What an older desktop's filing left: the SPF Claim ID on the completed job, the follow-up and the register.
    await pool.query(`UPDATE claims SET status = 'submitted' WHERE id = $1`, [claimId])
    const jobId = Number((await pool.query(
      `INSERT INTO claim_automation_jobs (claim_id, stage, marketplace_claim_id, completed_at) VALUES ($1, 'completed', $2, now()) RETURNING id`,
      [claimId, claimIdTicket],
    )).rows[0].id)
    // Stopped, so no other test file's desktop leases it.
    await pool.query(
      `INSERT INTO claim_automation_follow_ups (claim_id, job_id, marketplace_id, marketplace_claim_id, is_active, stage, stop_reason)
       VALUES ($1, $2, $3, $4, false, 'stopped', 'SYN-test')`,
      [claimId, jobId, flipkartId, claimIdTicket],
    )
    await pool.query(
      `INSERT INTO claim_tickets (receipt_scan_id, ticket_code, status, rejection_reason, created_by) VALUES ($1, $2, 'Review', '', $3)`,
      [scanId, claimIdTicket, supervisorActor.id],
    )
    const save = (id: number, incidentId: string, tok = supervisorToken) =>
      call(`/api/claims/${id}/flipkart-incident`, { method: "POST", token: tok, body: { incidentId } })
    const stored = async () => ({
      job: String((await pool.query(`SELECT marketplace_claim_id FROM claim_automation_jobs WHERE id = $1`, [jobId])).rows[0].marketplace_claim_id),
      followUp: String((await pool.query(`SELECT marketplace_claim_id FROM claim_automation_follow_ups WHERE claim_id = $1`, [claimId])).rows[0].marketplace_claim_id),
      register: (await pool.query(`SELECT ticket_code, status FROM claim_tickets WHERE receipt_scan_id = $1`, [scanId])).rows[0],
    })

    assert.equal((await save(claimId, incident, token)).status, 403, "an operator cannot record it")
    assert.equal((await save(claimId, claimIdTicket)).status, 400, "a Claim ID is never accepted as the ticket")
    assert.equal((await save(claimId, `${incident}1`)).status, 400, "IN and exactly 20 digits")
    assert.equal((await save(claimId, incident, scopedSupervisorToken)).status, 404, "a claim outside the user's accounts")
    assert.equal((await save(claimId, `IN2612081300${digits.slice(-10)}`)).status, 409, "an Incident ID from another minute is another claim's")
    assert.deepEqual(await stored(), { job: claimIdTicket, followUp: claimIdTicket, register: { ticket_code: claimIdTicket, status: "Review" } })

    const ok = await save(claimId, incident.toLowerCase())
    assert.equal(ok.status, 200, await ok.clone().text())
    assert.deepEqual(await ok.json(), { ok: true, from: claimIdTicket, to: incident, changed: true })
    assert.deepEqual(await stored(), { job: incident, followUp: incident, register: { ticket_code: incident, status: "Review" } }, "the register keeps its status")
    const logs = (await pool.query(`SELECT logs FROM claim_automation_jobs WHERE id = $1`, [jobId])).rows[0].logs as Array<{ message: string }>
    assert.ok(logs.some((entry) => entry.message.includes(`Flipkart Claim ID ${claimIdTicket} kept as information`)))
    const history = await pool.query(
      `SELECT h.reason FROM claim_ticket_history h JOIN claim_tickets t ON t.id = h.claim_ticket_id WHERE t.receipt_scan_id = $1`,
      [scanId],
    )
    assert.ok(history.rows.some((row) => row.reason === `Ticket replaced ${claimIdTicket} with ${incident}`), "the replaced ticket stays auditable")
    const audit = await pool.query(
      `SELECT actor_user_id, details FROM register_audit_log WHERE action = 'claim.ticket_corrected' AND entity_id = $1`,
      [String(claimId)],
    )
    assert.deepEqual(audit.rows, [{ actor_user_id: supervisorActor.id, details: { from: claimIdTicket, to: incident, source: "operator" } }])

    const again = await save(claimId, incident)
    assert.deepEqual(await again.json(), { ok: true, from: incident, to: incident, changed: false }, "the same Incident ID changes nothing")
    const other = `IN${digits}9999999`
    const refused = await save(claimId, other)
    assert.equal(refused.status, 409)
    const body = (await refused.json()) as { from: string; to: string }
    assert.deepEqual([body.from, body.to], [incident, other], "both ids are named")
    assert.equal((await stored()).job, incident, "a stored Incident ID is never overwritten")
    assert.equal((await pool.query(`SELECT COUNT(*)::int AS n FROM register_audit_log WHERE action = 'claim.ticket_corrected' AND entity_id = $1`, [String(claimId)])).rows[0].n, 1)

    const meeshoClaim = await claimFor("INCIDENT-MEESHO", meeshoId)
    assert.equal((await save(meeshoClaim, incident)).status, 409, "Flipkart claims only")

    // An Incident ID entered by hand on the Return Register only (no job, no follow-up) is the stored ticket too.
    const handFiled = await claimFor("INCIDENT-REGISTER", flipkartId)
    const handScan = Number((await pool.query(`SELECT receipt_scan_id FROM claims WHERE id = $1`, [handFiled])).rows[0].receipt_scan_id)
    const handTicket = `IN${digits}1111111`
    await pool.query(
      `INSERT INTO claim_tickets (receipt_scan_id, ticket_code, status, rejection_reason, created_by) VALUES ($1, $2, 'Raised', '', $3)`,
      [handScan, handTicket, supervisorActor.id],
    )
    assert.equal((await save(handFiled, other)).status, 409, "a hand-entered register Incident ID is never overwritten")
    assert.equal(String((await pool.query(`SELECT ticket_code FROM claim_tickets WHERE receipt_scan_id = $1`, [handScan])).rows[0].ticket_code), handTicket)

    // A claim with no ticket is filed with Save ticket (manual-resolve), which refuses the Claim ID as the ticket.
    const unfiled = await claimFor("INCIDENT-UNFILED", flipkartId)
    assert.equal((await save(unfiled, incident)).status, 409, "no ticket yet: manual-resolve files and tracks it")
    const resolve = await call(`/api/claims/${unfiled}/manual-resolve`, { method: "POST", token: supervisorToken, body: { marketplaceClaimId: claimIdTicket } })
    assert.equal(resolve.status, 400, "a Claim ID is never saved as the ticket")
    assert.match(String(((await resolve.json()) as { error?: string }).error), /Enter the Incident ID/)
    assert.equal(String((await pool.query(`SELECT status FROM claims WHERE id = $1`, [unfiled])).rows[0].status), "manual_action_required")
  })
  test("http: claim-agent readings go only to the active filing desktop", { skip: skip || false }, async () => {
    const key = `SYN-${run}-PENDING-KEY`
    const uuid = `SYN-${run}-AGENT-PENDING`
    const pendingAgent = Number((await pool.query(
      `INSERT INTO claim_automation_agents (agent_uuid, agent_name, api_key_hash, is_authorized, registered_by_user_id)
       VALUES ($1, $2, $3, true, $4) RETURNING id`,
      [uuid, `SYN pending ${run}`, crypto.createHash("sha256").update(key).digest("hex"), supervisorActor.id],
    )).rows[0].id)
    // Another desktop is live and leased a job just now, so it is the active one.
    const activeAgent = Number((await pool.query(
      `INSERT INTO claim_automation_agents (agent_uuid, agent_name, api_key_hash, is_authorized, status, last_heartbeat_at)
       VALUES ($1, $2, 'SYN-HASH', true, 'online', now()) RETURNING id`,
      [`SYN-${run}-AGENT-ACTIVE`, `SYN active ${run}`],
    )).rows[0].id)
    const filedClaim = await claimFor("PENDING-FILED", meeshoId)
    await pool.query(
      `INSERT INTO claim_automation_jobs (claim_id, stage, agent_id, started_at) VALUES ($1, 'completed', $2, now())`,
      [filedClaim, activeAgent],
    )
    // One undecided ticket reading in scope.
    const claimId = await claimFor("PENDING", meeshoId)
    const followUpId = Number((await pool.query(
      `INSERT INTO claim_automation_follow_ups (claim_id, marketplace_id, marketplace_claim_id, check_count, history)
       VALUES ($1, $2, $3, 1, $4::jsonb) RETURNING id`,
      [claimId, meeshoId, `SYN-${run}-T-PENDING`, JSON.stringify([{ outcome: "status_read", statusText: `SYN-${run} under review` }])],
    )).rows[0].id)
    const pending = async () => {
      const res = await call("/api/automation/claim-agent/pending?limit=20", { auth: false, headers: { "X-Agent-UUID": uuid, "X-Agent-Key": key } })
      assert.equal(res.status, 200)
      return (await res.json()) as { tickets: unknown[]; budget: unknown; spent: unknown }
    }
    try {
      const refused = await pending()
      assert.deepEqual(refused.tickets, [], "a desktop that is not the active one gets no readings")
      assert.ok("budget" in refused && "spent" in refused, "the response keeps its shape")
      // Once it holds the newest live lease it is the active desktop, whatever other test files left in the database.
      await pool.query(`UPDATE claim_automation_agents SET status = 'offline' WHERE id = $1`, [activeAgent])
      const ownClaim = await claimFor("PENDING-OWN", meeshoId)
      await pool.query(
        `INSERT INTO claim_automation_jobs (claim_id, stage, agent_id, started_at, lease_expires_at)
         VALUES ($1, 'filling_form', $2, now(), now() + INTERVAL '15 minutes')`,
        [ownClaim, pendingAgent],
      )
      assert.equal(await activeFilingAgentId(pool), pendingAgent, "the desktop holding the newest live lease is the active one")
      assert.ok((await pending()).tickets.length > 0, "the active desktop gets the readings")
    } finally {
      await pool.query(`UPDATE claim_automation_agents SET status = 'offline' WHERE id = $1`, [activeAgent])
      // Its live lease would keep it active for the next test files' agents.
      await pool.query(`UPDATE claim_automation_jobs SET stage = 'completed', lease_expires_at = NULL WHERE agent_id = $1`, [pendingAgent])
      await pool.query(`UPDATE claim_automation_agents SET is_authorized = false WHERE id = ANY($1::int[])`, [[pendingAgent, activeAgent]])
      // Not left behind as an undecided reading for the claim-agent checks.
      await pool.query(`UPDATE claim_automation_follow_ups SET check_count = 0 WHERE id = $1`, [followUpId])
    }
  })
})
