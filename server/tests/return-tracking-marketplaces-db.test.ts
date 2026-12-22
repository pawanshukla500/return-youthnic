import { after, before, test } from "node:test"
import assert from "node:assert/strict"
import express from "express"
import pg from "pg"
import * as XLSX from "xlsx"
import { resolveManualClaim } from "../claim-automation-service.js"
import { getClaim } from "../claims-service.js"
import { applySchema, connectionSettingsFor, getPool } from "../db.js"
import { ensureReferenceData } from "../reference-data.js"
import {
  confirmImportSeller, createImportJob, getImportJob, requestImportCommit, runNextImportJob,
} from "../return-tracking-imports.js"
import {
  markSubmissionPending, marketClaimFile, prepareMarketDraft, setVerifiedStatus, submitMarketTicket,
} from "../return-tracking-claims.js"
import { evaluatedReturns, syncScanToReturnTracking } from "../return-tracking.js"
import { mountReturnTrackingRoutes } from "../return-tracking-routes.js"
import { AJIO_HEADERS, ajioLine, FLIPKART_HEADERS, flipkartLine, synSheet, synXlsx, type SynCell } from "./syn-xlsx.js"

const url = process.env.TEST_DATABASE_URL || ""
const skip = !url || !/test/i.test(new URL(url).pathname) ? "Requires a dedicated TEST_DATABASE_URL" : false
const run = `SYN-MT-${Date.now()}`
// The routes reach the database through getPool(), which reads DATABASE_URL on its first call.
if (!skip) process.env.DATABASE_URL = url
// Numeric IDs for Flipkart, unique to this run.
const digits = String(Date.now())
let pool: pg.Pool
let ajio: number, flipkart: number, actor: number, courier: number

before(async () => {
  if (skip) return
  const settings = connectionSettingsFor(url)
  pool = new pg.Pool({ connectionString: settings.connectionString, ssl: settings.ssl })
  await applySchema(pool)
  await ensureReferenceData(pool)
  const ids = await pool.query("SELECT id, name FROM marketplaces WHERE name = ANY($1::text[])", [["Ajio", "Flipkart"]])
  ajio = Number(ids.rows.find((r) => r.name === "Ajio").id)
  flipkart = Number(ids.rows.find((r) => r.name === "Flipkart").id)
  actor = Number((await pool.query(`INSERT INTO users (initials,name,email,password_hash,role,sidebar_label,has_all_marketplaces)
    VALUES ('SY',$1,$2,'SYN-HASH','Admin','SYN',true) RETURNING id`, [run, `${run}@example.test`])).rows[0].id)
  courier = Number((await pool.query("INSERT INTO couriers (name) VALUES ($1) RETURNING id", [run])).rows[0].id)
})
after(async () => { if (pool) { await getPool().end(); await pool.end() } })

const ro = (name: string) => `${run}-${name}`
const aLine = (name: string, over: Record<string, SynCell> = {}) =>
  ajioLine({ "RETURN ORDER NUMBER": ro(name), "Cust Order No": `${run}-CO-${name}`, "Return AWB No": `${run}-AWB-${name}`, "POB ID": `${run}-POB`, ...over })
const ajioFile = (lines: Record<string, SynCell>[]) => synXlsx([synSheet("DropShipRtvReports", AJIO_HEADERS, lines)])
const itemId = (n: number) => `${digits}${String(n).padStart(4, "0")}`
const fLine = (n: number, over: Record<string, SynCell> = {}) =>
  flipkartLine({ return_id: `RI:9${itemId(n)}`, order_item_id: `OI:${itemId(n)}`, reverse_logistics_tracking_id: `RTr:SYNF${itemId(n)}`, ...over })
const flipkartFile = (lines: Record<string, SynCell>[]) => synXlsx([synSheet("Help", ["SYN"], []), synSheet("Returns", FLIPKART_HEADERS, lines)])

const drain = async () => { while (await runNextImportJob(pool)) { /* next */ } }

async function send(account: number, bytes: Buffer, exportAt: string, month = "2026-11") {
  const profile = account === ajio ? "ajio" : "flipkart"
  const created = await createImportJob(pool, { marketplaceId: account, profile, filename: `${run}.xlsx`, bytes, reportMonth: month, exportAt, userId: actor })
  await drain()
  return { ...created, job: await getImportJob(pool, [account], created.job.id) }
}
/** Upload, confirm the AJIO seller, commit. */
async function load(account: number, bytes: Buffer, exportAt: string) {
  let { job } = await send(account, bytes, exportAt)
  if (job.status === "completed") return job
  assert.equal(job.status, "ready", job.error)
  if (account === ajio && !job.preview!.sellerConfirmed) await confirmImportSeller(pool, [account], job.id, actor)
  await requestImportCommit(pool, [account], job.id, actor)
  await drain()
  job = await getImportJob(pool, [account], job.id)
  assert.equal(job.status, "completed", job.error)
  return job
}
const record = async (account: number, returnId: string) =>
  (await pool.query("SELECT * FROM return_tracking_records WHERE marketplace_id = $1 AND return_id = $2", [account, returnId])).rows[0]

test("an AJIO import is previewed, needs its seller confirmed, saves once and updates only from a newer report", { skip }, async () => {
  const first = ajioFile([aLine("a"), aLine("b", { "Return QTY": "0" })])
  const sent = await send(ajio, first, "2026-12-01T10:00:00+05:30")
  assert.equal(sent.job.status, "ready", sent.job.error)
  assert.equal(sent.job.preview!.counts.skipped, 1)
  assert.equal(sent.job.preview!.stats.units, 1)
  assert.equal(await record(ajio, ro("a")), undefined, "a preview stores no tracking row")
  await assert.rejects(requestImportCommit(pool, [ajio], sent.job.id, actor), /Admin has to confirm/)
  await assert.rejects(getImportJob(pool, [flipkart], sent.job.id), /not found/)

  const done = await load(ajio, first, "2026-12-01T10:00:00+05:30")
  assert.equal(done.id, sent.job.id)
  assert.equal(done.result!.counts.inserted, 1)
  assert.equal(done.result!.counts.skippedZero, 1)
  const stored = await record(ajio, ro("a"))
  assert.equal(stored.profile, "ajio")
  assert.equal(stored.marketplace_sku_code, "SYN-JIO-1")
  assert.equal((await pool.query("SELECT 1 FROM return_tracking_import_rows WHERE job_id = $1", [done.id])).rowCount, 0)

  const again = await send(ajio, first, "2026-12-01T10:00:00+05:30")
  assert.equal(again.repeated, true)
  assert.equal(again.job.id, done.id)

  const delivered = { "Return Status": "RETURN_DELIVERED", "Return Delivered Date": "Tue Dec 01 11:00:00 IST 2026" }
  await load(ajio, ajioFile([aLine("a", delivered)]), "2026-12-02T10:00:00+05:30")
  assert.equal((await record(ajio, ro("a"))).portal_delivered, true)
  // Older, then a newer report that blanks the delivery: neither withdraws the evidence, and the newer one is flagged.
  const older = await load(ajio, ajioFile([aLine("a", { "SELLER SKU": "SYN-OLD" })]), "2026-11-30T10:00:00+05:30")
  assert.equal(older.result!.counts.olderSnapshot, 1)
  await load(ajio, ajioFile([aLine("a")]), "2026-12-03T10:00:00+05:30")
  const after_ = await record(ajio, ro("a"))
  assert.equal(after_.portal_delivered, true)
  assert.equal(after_.id, stored.id)
  assert.ok(after_.review_reasons.includes("delivery_evidence_withdrawn"))
  // A newer report that zeroes a tracked line keeps the row and flags it.
  const zero = await load(ajio, ajioFile([aLine("a", { "Return QTY": "0" }), aLine("c")]), "2026-12-04T10:00:00+05:30")
  assert.equal(zero.result!.counts.zeroQuantityConflicts, 1)
  assert.ok((await record(ajio, ro("a"))).review_reasons.includes("zero_qty_in_newer_report"))
})

test("a Flipkart import keeps IDs as text, names no order it does not know, and takes one from the lookup data", { skip }, async () => {
  const order = `${run}-OD-1`
  const er = await pool.query(`INSERT INTO expected_returns (tracking_id, marketplace_id, order_number, courier_id, return_type, matched_from)
    VALUES ($1,$2,$3,$4,'Customer Return','SYN-fixture') RETURNING id`, [`${run}-LOOKUP`, flipkart, order, courier])
  const sku = await pool.query(`INSERT INTO skus (code, name, color_name, color_hex, key_detail, brand_label, set_contents, image_url)
    VALUES ($1,'SYN','SYN','#000000','SYN','SYN','SYN','') RETURNING id`, [`${run}-SKU`])
  await pool.query(`INSERT INTO expected_return_items (expected_return_id, sku_id, qty, sort_order, label, order_line_id)
    VALUES ($1,$2,1,1,'SYN',$3)`, [er.rows[0].id, sku.rows[0].id, itemId(1)])
  const done = await load(flipkart, flipkartFile([fLine(1), fLine(2, { fulfilment_type: "FBF" })]), "2026-12-01T10:00:00+05:30")
  assert.equal(done.result!.counts.inserted, 2)
  const one = await record(flipkart, `9${itemId(1)}`)
  assert.equal(one.order_line_id, itemId(1))
  assert.equal(one.order_id, order)
  assert.equal((await record(flipkart, `9${itemId(2)}`)).order_id, "")
  const aliases = await pool.query("SELECT normalized FROM return_tracking_awb_aliases WHERE tracking_record_id = $1 ORDER BY 1", [one.id])
  assert.deepEqual(aliases.rows.map((r) => r.normalized), [`RTR:SYNF${itemId(1)}`, `SYNF${itemId(1)}`])
})

test("an unreadable workbook fails the job and changes nothing", { skip }, async () => {
  const before_ = (await pool.query("SELECT COUNT(*)::int AS n FROM return_tracking_records")).rows[0].n
  const wrong = await send(flipkart, synXlsx([synSheet("Sheet1", ["a"], [{ a: run }])]), "")
  assert.equal(wrong.job.status, "failed")
  assert.match(wrong.job.error, /no "Returns" sheet/)
  const month = await send(flipkart, flipkartFile([fLine(9)]), "", "2026-12")
  assert.equal(month.job.status, "failed")
  assert.equal((await pool.query("SELECT COUNT(*)::int AS n FROM return_tracking_records")).rows[0].n, before_)
})

const status = async (account: number, returnId: string, day: string) =>
  (await evaluatedReturns(pool, account, "return_id", returnId, day))[0]
const rid = async (account: number, returnId: string) => Number((await record(account, returnId)).id)
const claimRow = async (id: number) => (await pool.query("SELECT * FROM claims WHERE id = $1", [id])).rows[0]
/** Claims are switched on or off for an account's model and warehouse, as an Admin would. */
const cover = (account: number, model: string, warehouse: string, active: boolean) => pool.query(
  `INSERT INTO return_tracking_policy_scopes (marketplace_id, model, warehouse_id, receiving_site, active, note, updated_by)
   VALUES ($1,$2,$3,'',$4,'SYN',$5) ON CONFLICT (marketplace_id, model, warehouse_id) DO UPDATE SET active = EXCLUDED.active`,
  [account, model, warehouse, active, actor],
)
async function benchScan(account: number, awb: string, item: string, order: string) {
  const er = await pool.query(`INSERT INTO expected_returns (tracking_id, marketplace_id, order_number, courier_id, return_type, matched_from)
    VALUES ($1,$2,$3,$4,'Customer Return','SYN-fixture') RETURNING id`, [`${run}-L-${awb}`, account, order, courier])
  const rs = await pool.query(`INSERT INTO receipt_scans (expected_return_id, scanned_by, scanned_at, scanned_time_label,
    outcome, issue_label, status, scanned_tracking, order_number_snapshot)
    VALUES ($1,$2,now(),'SYN-time','clear','SYN-clear','Clear',$3,$4) RETURNING id`, [er.rows[0].id, actor, awb, order])
  await pool.query(`INSERT INTO receipt_scan_items (receipt_scan_id,line_no,order_item_id,order_line_id,product_sku_source,expected_qty,received_qty,verified)
    VALUES ($1,1,$2,$2,'unresolved',1,1,true)`, [rs.rows[0].id, item])
  await syncScanToReturnTracking(pool, account, Number(rs.rows[0].id))
}

test("AJIO claims open on day 60, close after day 90, dispute within 7 days of delivery, and never for a virtual return", { skip }, async () => {
  await load(ajio, ajioFile([
    aLine("open"),
    aLine("virtual", { "Cust Return Reason": "Virtual_Shipped" }),
    aLine("dispute", { "Return Status": "RETURN_DELIVERED", "Return Delivered Date": "Tue Dec 01 11:00:00 IST 2026" }),
    aLine("undated", { "Return Status": "RETURN_DELIVERED" }),
  ]), "2026-12-05T10:00:00+05:30")
  // Nobody decided coverage yet: nothing is claimable.
  assert.equal((await status(ajio, ro("open"), "2026-12-31")).spfStatus, "claim_blocked")
  await cover(ajio, "FNL_SHIP", "SYN-DC", true)
  // Return Created 1 Nov: day 60 is 31 Dec, day 90 is 30 Jan.
  assert.equal((await status(ajio, ro("open"), "2026-12-30")).spfStatus, "awaiting_receipt")
  assert.equal((await status(ajio, ro("open"), "2026-12-31")).spfStatus, "eligible_rnr")
  assert.equal((await status(ajio, ro("open"), "2027-01-30")).deadline, "2027-01-30")
  assert.equal((await status(ajio, ro("open"), "2027-01-31")).spfStatus, "expired_unclaimed")
  assert.equal((await status(ajio, ro("virtual"), "2026-12-31")).spfStatus, "virtual_closed")
  await assert.rejects(prepareMarketDraft(pool, [ajio], await rid(ajio, ro("virtual")), actor, false, "2026-12-31"), /virtual_closed/)
  // Delivered 1 Dec: the dispute runs to 8 Dec, and an undated delivery gets no invented deadline.
  assert.equal((await status(ajio, ro("dispute"), "2026-12-08")).spfStatus, "dispute_eligible")
  assert.equal((await status(ajio, ro("dispute"), "2026-12-09")).spfStatus, "dispute_expired")
  const undated = await status(ajio, ro("undated"), "2026-12-09")
  assert.equal(undated.spfStatus, "dispute_verify")
  assert.equal(undated.deadline, null)

  const dispute = await prepareMarketDraft(pool, [ajio], await rid(ajio, ro("dispute")), actor, false, "2026-12-05")
  assert.equal((await claimRow(dispute.claimId)).spf_category, "ajio_delivery_dispute")
  const draft = await prepareMarketDraft(pool, [ajio], await rid(ajio, ro("open")), actor, false, "2027-01-05")
  assert.equal((await prepareMarketDraft(pool, [ajio], await rid(ajio, ro("open")), actor, false, "2027-01-05")).claimId, draft.claimId)
  assert.equal((await claimRow(draft.claimId)).claim_subject_type, "return_order")
  assert.equal((await getClaim(pool, { all: true }, draft.claimId)).orderId, `${run}-CO-open`, "the Claims page shows the order, not the claim subject")
  await assert.rejects(prepareMarketDraft(pool, [flipkart], await rid(ajio, ro("open")), actor, false, "2027-01-05"), /not found/)
  await assert.rejects(resolveManualClaim(pool, { id: actor, name: run } as never, { all: true, marketplaceIds: [] } as never, draft.claimId, { marketplaceClaimId: "1234567" }),
    /Record its ticket there/)

  // The AJIO ticket format is not confirmed, so a person confirms the number. No desktop follow-up is made.
  await assert.rejects(submitMarketTicket(pool, [ajio], draft.claimId, { ticketNumber: `SYN-${digits}` }, actor), /not confirmed/)
  await submitMarketTicket(pool, [ajio], draft.claimId, { ticketNumber: `SYN-${digits}`, confirmed: true }, actor)
  assert.equal((await claimRow(draft.claimId)).spf_state, "submitted")
  assert.equal((await pool.query("SELECT 1 FROM claim_automation_follow_ups WHERE claim_id = $1", [draft.claimId])).rowCount, 0)
})

test("Flipkart needs a verified status, runs to day 120, takes only an Incident ID and drops a draft when the parcel arrives", { skip }, async () => {
  await load(flipkart, flipkartFile([fLine(11), fLine(12), fLine(13, { fulfilment_type: "FBF" })]), "2026-12-02T10:00:00+05:30")
  const ids = [11, 12, 13].map((n) => `9${itemId(n)}`)
  await cover(flipkart, "NON_FBF", "", true)
  // "completed" with no completion type is neither delivered nor claimable.
  assert.equal((await status(flipkart, ids[0], "2026-12-31")).spfStatus, "completion_unverified")
  await assert.rejects(prepareMarketDraft(pool, [flipkart], await rid(flipkart, ids[0]), actor, false, "2026-12-31"), /completion_unverified/)
  for (const id of ids) await setVerifiedStatus(pool, [flipkart], await rid(flipkart, id), "Return Approved", actor)
  await assert.rejects(setVerifiedStatus(pool, [flipkart], await rid(flipkart, ids[0]), "SYN-guess", actor), /Choose one of/)
  assert.equal((await status(flipkart, ids[0], "2026-12-30")).spfStatus, "awaiting_receipt")
  assert.equal((await status(flipkart, ids[0], "2026-12-31")).spfStatus, "eligible_rnr")
  assert.equal((await status(flipkart, ids[0], "2027-03-01")).spfStatus, "eligible_rnr")
  assert.equal((await status(flipkart, ids[0], "2027-03-02")).spfStatus, "expired_unclaimed")
  // FBF coverage is undecided, then switched off: tracked, never claimed.
  assert.equal((await status(flipkart, ids[2], "2026-12-31")).spfStatus, "claim_blocked")
  await cover(flipkart, "FBF", "", false)
  assert.equal((await status(flipkart, ids[2], "2026-12-31")).spfStatus, "tracked_only")

  const first = await prepareMarketDraft(pool, [flipkart], await rid(flipkart, ids[0]), actor, false, "2027-01-05")
  const second = await prepareMarketDraft(pool, [flipkart], await rid(flipkart, ids[1]), actor, false, "2027-01-05")
  assert.equal((await claimRow(first.claimId)).spf_order_id, `OI:${itemId(11)}`)
  assert.equal((await getClaim(pool, { all: true }, first.claimId)).orderId, "", "Flipkart gives no order ID, so none is shown")

  // Item IDs are text cells in the first sheet, once each.
  const rows = await evaluatedReturns(pool, flipkart, "claim_id", first.claimId, "2027-01-05")
  const book = XLSX.read(marketClaimFile([...rows, ...rows], "flipkart"), { type: "buffer" })
  const sheet = book.Sheets["Order Item IDs"]
  assert.deepEqual([sheet.A2.t, sheet.A2.v, sheet.A3], ["s", itemId(11), undefined])

  await markSubmissionPending(pool, [flipkart], first.claimId, "SYN-BATCH-1", actor)
  assert.equal((await status(flipkart, ids[0], "2027-01-05")).spfStatus, "claim_pending_confirmation")
  // Sent but with no ticket yet: the parcel arriving does not void it, it asks for a person.
  await load(flipkart, flipkartFile([fLine(14)]), "2026-12-02T11:00:00+05:30")
  const sent = `9${itemId(14)}`
  await setVerifiedStatus(pool, [flipkart], await rid(flipkart, sent), "Return Approved", actor)
  const pending = await prepareMarketDraft(pool, [flipkart], await rid(flipkart, sent), actor, false, "2027-01-05")
  await markSubmissionPending(pool, [flipkart], pending.claimId, "SYN-BATCH-2", actor)
  await benchScan(flipkart, `SYNF${itemId(14)}`, itemId(14), `${run}-OD-14`)
  assert.equal((await claimRow(pending.claimId)).spf_state, "draft")
  assert.equal((await pool.query("SELECT 1 FROM operator_tasks WHERE claim_id = $1", [pending.claimId])).rowCount, 1)
  // "Not verified" takes a status back; it does not answer a report's warning.
  await pool.query("UPDATE return_tracking_records SET review_reasons = ARRAY['sku_changed'] WHERE id = $1", [await rid(flipkart, sent)])
  await setVerifiedStatus(pool, [flipkart], await rid(flipkart, sent), "", actor)
  assert.deepEqual((await record(flipkart, sent)).review_reasons, ["sku_changed"])
  const claimIdLike = `SPF${digits}`
  await assert.rejects(submitMarketTicket(pool, [flipkart], first.claimId, { ticketNumber: claimIdLike, confirmed: true }, actor), /Incident ID/i)
  const incident = `IN${digits.padStart(20, "1")}`
  await submitMarketTicket(pool, [flipkart], first.claimId, { ticketNumber: incident, confirmed: true }, actor)
  await assert.rejects(submitMarketTicket(pool, [flipkart], second.claimId, { ticketNumber: incident, confirmed: true }, actor), /already saved/)

  // The parcel of the second item reaches the bench: its unsubmitted draft cannot go out any more.
  await benchScan(flipkart, `SYNF${itemId(12)}`, itemId(12), `${run}-OD-12`)
  assert.equal((await claimRow(second.claimId)).spf_state, "invalidated")
  assert.match((await status(flipkart, ids[1], "2027-01-05")).spfStatus, /^received/)
  // The first one was already filed: it stays filed and says the parcel came back.
  await benchScan(flipkart, `SYNF${itemId(11)}`, itemId(11), `${run}-OD-11`)
  assert.equal((await status(flipkart, ids[0], "2027-01-05")).spfStatus, "received_after_filing")
})

test("the claim routes keep marketplaces apart: one account per claim file, an XLSX for Flipkart, warehouse optional", { skip }, async () => {
  const app = express()
  app.use(express.json())
  mountReturnTrackingRoutes(app, ((req: any, _res: any, next: any) => {
    req.user = { id: actor, name: run, role: "Admin", scope: { all: false, marketplaceIds: [ajio, flipkart] } }
    next()
  }) as any)
  const server = app.listen(0)
  const base = `http://127.0.0.1:${(server.address() as any).port}/api/returns/tracking`
  const post = (path: string, body: object) => fetch(base + path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })
  try {
    assert.equal((await post("/policy-scopes", { marketplaceId: flipkart, model: "NON_FBF", warehouseId: "", active: true })).status, 200)
    assert.equal((await post("/policy-scopes", { marketplaceId: ajio, model: "FNL_SHIP", warehouseId: "" })).status, 400)
    const all = await (await fetch(`${base}?limit=100&marketplaceId=${flipkart}`)).json() as any
    assert.ok(all.records.every((r: any) => r.profile === "flipkart"))
    const one = await fetch(`${base}/export?format=spf&marketplaceId=${flipkart}`)
    assert.equal(one.status, 200)
    const claimable = (await (await fetch(`${base}?status=claimable&limit=100`)).json() as any).records
    const mixed = await fetch(`${base}/export?format=spf`)
    assert.equal(mixed.status, new Set(claimable.map((r: any) => r.profile)).size > 1 ? 400 : 200)
    assert.equal((await post("/999999999/portal-status", { status: "Delivered" })).status, 404)
    assert.equal((await fetch(`${base}/seller-accounts`)).status, 200)

    // Delivered is a summary: counts that add up, no rows.
    const snap = await (await fetch(`${base}/delivered-snapshot`)).json() as any
    for (const c of [snap.total, ...snap.byAccount, ...snap.rows]) assert.equal(c.matched + c.scannedOnly + c.portalOnly + c.virtual, c.lines)
    const sum = (list: any[]) => list.reduce((n, c) => n + c.lines, 0)
    assert.equal(sum(snap.rows), snap.total.lines)
    assert.equal(sum(snap.byAccount), snap.total.lines)
    const own = snap.byAccount.find((c: any) => c.marketplaceId === ajio)
    assert.ok(own.virtual >= 1 && own.portalOnly >= 2 && own.reportAt)
    assert.ok(!("records" in snap))
    const guides = (await (await fetch(`${base}/marketplace-guides`)).json() as any).guides
    for (const g of guides) assert.doesNotMatch(JSON.stringify(g.guide), /Myntra/)
  } finally {
    server.close()
  }
})
