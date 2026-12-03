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

type Created = { id: number; tracking: string; itemId: number }

async function makeReturn(label: string, marketplaceId: number, courierId: number, skuId: number): Promise<Created> {
  const tracking = `SYN-${run}-${label}-AWB`
  const er = await pool.query(
    `INSERT INTO expected_returns (tracking_id, marketplace_id, order_number, courier_id, return_type, matched_from, lookup_status)
     VALUES ($1, $2, $3, $4, 'Customer Return', 'SYN', 'active') RETURNING id`,
    [tracking, marketplaceId, `SYN-${run}-${label}-ORD`, courierId],
  )
  const id = Number(er.rows[0].id)
  const item = await pool.query(
    `INSERT INTO expected_return_items (expected_return_id, sku_id, qty, sort_order, label)
     VALUES ($1, $2, 1, 1, 'SYN product') RETURNING id`,
    [id, skuId],
  )
  return { id, tracking, itemId: Number(item.rows[0].id) }
}

async function benchScan(ret: Created, actor: Actor, scope: AccountScope): Promise<number> {
  const receipt = await recordScan(
    pool,
    actor,
    {
      submission: {
        shipmentId: ret.id,
        clientScanKey: `SYN-${run}-${ret.id}`,
        notes: "",
        scannedTracking: ret.tracking,
        items: [{ itemId: ret.itemId, receivedQty: 1, verified: true, issues: [] }],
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

function call(path: string, init: { method?: string; body?: unknown; auth?: boolean } = {}) {
  const headers: Record<string, string> = { "User-Agent": USER_AGENT }
  if (init.auth !== false) headers.Authorization = `Bearer ${token}`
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
    const courierId = Number((await pool.query(`INSERT INTO couriers (name) VALUES ($1) RETURNING id`, [`SYN-${run}-COURIER`])).rows[0].id)
    const skuId = Number((await pool.query(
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

    const app = express()
    app.use(express.json({ limit: "2mb" }))
    const requireUser = makeRequireUser(() => "")
    mountRegisterRoutes(app, requireUser)
    mountClaimAutomationRoutes(app, requireUser)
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

  test("http: unified-create refuses a scan in another account and writes nothing", { skip: skip || false }, async () => {
    const res = await call("/api/claims/unified-create", {
      method: "POST",
      body: { receiptScanId: flipkartScanId, claimReason: "SYN Wrong Product", awb: flipkartAwb, subOrderId: `SYN-${run}-FK-SUB` },
    })
    assert.equal(res.status, 404)
    assert.equal(await claimsForScan(flipkartScanId), 0)
  })
})
