import { after, before, test } from "node:test"
import assert from "node:assert/strict"
import pg from "pg"
import { applySchema, connectionSettingsFor } from "../db.js"
import { ensureReferenceData } from "../reference-data.js"
import { scopeFor } from "../access.js"
import { getClaim, listClaims, updateClaimStatus } from "../claims-service.js"
import { addDaysIso, commitTrackingReport, computeSpfAging, fileHash, getReturnTrackingList, getReturnTrackingSummary,
  getReturnTrackingOrderCounts, parseMyntraReturnsReport, prepareSpfClaimDraft, reconcileScan,
  setOperatorNote, submitSpfClaim, trackingCsv, spfClaimCsv } from "../return-tracking.js"

const url = process.env.TEST_DATABASE_URL || ""
const skip = !url || !/test/i.test(new URL(url).pathname) ? "Requires a dedicated TEST_DATABASE_URL" : false
const run = `SYN-RT-${Date.now()}`
let pool: pg.Pool
let vb: number, ej: number, actor: number, courier: number
let seq = 0
const scope = (id: number) => scopeFor({ role: "Scanner", hasAllMarketplaces: false, marketplaceIds: [id] })
function csv(seller: string, suffix: string, overrides: Record<string, string> = {}) {
  const r = { seller_id: seller, type: "Return", order_id: `${run}-ORDER-${suffix}`, order_line_id: `${run}-LINE-${suffix}`,
    quantity: "1", return_id: `${run}-RETURN-${suffix}`, return_created_date: "2026-11-01", order_rto_date: "",
    return_tracking_number: `${run}-AWB-${suffix}`, forward_tracking_number: `${run}-FWD-${suffix}`,
    model: "PPMP", warehouse_id: run, status: "In Transit", ...overrides }
  return Object.keys(r).join(",") + "\n" + Object.values(r).join(",")
}
async function commit(account: number, content: string, at = "2026-12-01T00:00:00Z", refDay?: string) {
  const parsed = parseMyntraReturnsReport(content, { exportAt: at, refDay })
  return commitTrackingReport(pool, { marketplaceId: account, filename: `${run}-${++seq}.csv`,
    fileHash: fileHash(content + at), parsed, userId: actor, userName: run })
}
async function recordId(account: number, suffix: string) {
  return Number((await pool.query("SELECT id FROM return_tracking_records WHERE marketplace_id=$1 AND order_line_id=$2",
    [account, `${run}-LINE-${suffix}`])).rows[0].id)
}
async function scan(account: number, awb: string, suffix: string, day = "2027-01-02", qty = 1) {
  const er = await pool.query(`INSERT INTO expected_returns (tracking_id, marketplace_id, order_number, courier_id, return_type, matched_from)
    VALUES ($1,$2,$3,$4,'Customer Return','SYN-fixture') RETURNING id`, [`${run}-LOOKUP-${++seq}`, account, `${run}-ORDER-${suffix}`, courier])
  const rs = await pool.query(`INSERT INTO receipt_scans (expected_return_id, scanned_by, scanned_at, scanned_time_label,
    outcome, issue_label, status, scanned_tracking, order_number_snapshot)
    VALUES ($1,$2,$3,'SYN-time','clear','SYN-clear','Clear',$4,$5) RETURNING id`,
  [er.rows[0].id, actor, `${day}T10:00:00+05:30`, awb, `${run}-ORDER-${suffix}`])
  const id = Number(rs.rows[0].id)
  await pool.query(`INSERT INTO receipt_scan_items (receipt_scan_id,line_no,order_item_id,order_line_id,
    product_sku_source,expected_qty,received_qty,verified) VALUES ($1,1,$2,$2,'unresolved',1,$3,true)`,
  [id, `${run}-LINE-${suffix}`, qty])
  return id
}
before(async () => {
  if (skip) return
  const settings = connectionSettingsFor(url)
  pool = new pg.Pool({ connectionString: settings.connectionString, ssl: settings.ssl })
  await applySchema(pool)
  await ensureReferenceData(pool)
  const ids = await pool.query("SELECT id,name FROM marketplaces WHERE name = ANY($1::text[])", [["Myntra VB", "Myntra EJ"]])
  vb = Number(ids.rows.find(r => r.name === "Myntra VB").id)
  ej = Number(ids.rows.find(r => r.name === "Myntra EJ").id)
  actor = Number((await pool.query(`INSERT INTO users (initials,name,email,password_hash,role,sidebar_label,has_all_marketplaces)
    VALUES ('SY',$1,$2,'SYN-HASH','Admin','SYN',true) RETURNING id`, [run, `${run}@example.test`])).rows[0].id)
  courier = Number((await pool.query("INSERT INTO couriers (name) VALUES ($1) RETURNING id", [run])).rows[0].id)
  for (const account of [vb, ej]) await pool.query(`INSERT INTO return_tracking_policy_scopes (marketplace_id,model,warehouse_id)
    VALUES ($1,'PPMP',$2) ON CONFLICT DO NOTHING`, [account, run])
})
after(async () => { if (pool) await pool.end() })

test("tracking queue hides delivered records while claim demand includes timely delayed deliveries and drafts only", { skip }, async () => {
  const prefix = "spf-views"
  await commit(vb, csv("10708", `${prefix}-open`))
  await commit(vb, csv("10708", `${prefix}-delivered`, { lmdo_last_modified_on: "2026-11-20 10:00:00" }))
  await commit(vb, csv("10708", `${prefix}-portal`, { status: "Delivered" }))
  await commit(ej, csv("45833", `${prefix}-other`))
  const filters = { search: `${run}-LINE-${prefix}`, refDay: "2026-12-31" }
  assert.equal((await getReturnTrackingList(pool, [vb], { ...filters, status: "tracking" })).total, 1)
  assert.equal((await getReturnTrackingList(pool, [vb], { ...filters, status: "delivered" })).total, 2)
  const candidates = await getReturnTrackingList(pool, [vb], { ...filters, status: "claimable" })
  assert.equal(candidates.total, 1)
  assert.equal(candidates.records[0].spfStatus, "eligible_rnr")
  assert.equal(candidates.records[0].spfClaimDemand, true)
  assert.match(spfClaimCsv(candidates.records), /Forward QC video on Myntra VMS mandatory/)
  assert.match(spfClaimCsv(candidates.records), /"2026-12-31"/)
  assert.ok(!spfClaimCsv(candidates.records).includes(`${prefix}-delivered`))
  assert.equal((await getReturnTrackingList(pool, [vb], { ...filters, marketplaceId: ej, status: "claimable" })).total, 0)
  const counts = await getReturnTrackingSummary(pool, [vb], filters)
  assert.deepEqual([counts.claimDemand, counts.claimDueSoon, counts.inTransit, counts.deliveredRecords], [1, 0, 1, 2])
  const lateFilters = { ...filters, refDay: "2027-02-25" }
  assert.equal((await getReturnTrackingSummary(pool, [vb], { ...lateFilters, status: "delivered" })).claimDueSoon, 1)
  assert.equal((await getReturnTrackingList(pool, [vb], { ...lateFilters, status: "claim_due_soon" })).total, 1)
  assert.equal((await getReturnTrackingList(pool, [vb], { ...filters, status: "claim_due_soon" })).total, 0)
  await prepareSpfClaimDraft(pool, [vb], candidates.records[0].id, actor, filters.refDay)
  assert.equal((await getReturnTrackingList(pool, [vb], { ...filters, status: "claimable" })).total, 1)
  assert.equal((await getReturnTrackingList(pool, [vb], { ...filters, refDay: "2027-03-02", status: "claimable" })).total, 0)
  await commit(ej, csv("45833", `${prefix}-delayed`, { lmdo_last_modified_on: "2027-03-02 10:00:00" }), "2027-03-02T12:00:00Z", "2027-03-02")
  const delayed = await getReturnTrackingList(pool, [ej], { search: `${run}-LINE-${prefix}-delayed`, refDay: "2027-03-09", status: "claimable" })
  assert.equal(delayed.total, 1)
  assert.match(spfClaimCsv(delayed.records), /Delayed RTS \/ RTO Deliveries/)
  assert.equal((await getReturnTrackingList(pool, [ej], { search: `${run}-LINE-${prefix}-delayed`, refDay: "2027-03-10", status: "claimable" })).total, 0)
  const file = spfClaimCsv([candidates.records[0], { ...candidates.records[0], id: -1, orderLineId: "SYN-SECOND-LINE", quantity: 2 }])
  assert.equal(file.split("\r\n").length, 2)
  assert.match(file, /SYN-SECOND-LINE/)
  const grouped = spfClaimCsv([candidates.records[0], { ...delayed.records[0], marketplaceId: vb, orderId: candidates.records[0].orderId,
    deadline: "2027-02-01", actualDeliveredAt: "2027-01-25T10:00:00+05:30" }])
  assert.match(grouped, /Delayed RTS \/ RTO Deliveries/)
  assert.match(grouped, /"2027-02-01"/)
  assert.match(grouped, /"2027-01-25"/)
  assert.equal(candidates.records[0].quantity, 1)
  const draft = candidates.records[0].claimId || (await getReturnTrackingList(pool, [vb], { ...filters, status: "claimable" })).records[0].claimId!
  await pool.query("UPDATE claims SET spf_state='submitted', spf_ticket_number='12345678' WHERE id=$1 AND marketplace_id=$2", [draft, vb])
  await commit(vb, csv("10708", `${prefix}-sibling`, { order_id: candidates.records[0].orderId }))
  const sibling = (await getReturnTrackingList(pool, [vb], { search: `${run}-LINE-${prefix}-sibling`, refDay: filters.refDay })).records[0]
  assert.equal(sibling.spfStatus, "eligible_rnr")
  assert.equal(sibling.spfClaimDemand, false)
  assert.equal((await getReturnTrackingList(pool, [vb], { search: `${run}-LINE-${prefix}-sibling`, refDay: filters.refDay, status: "claimable" })).total, 0)
  await pool.query("UPDATE claims SET spf_order_id='' WHERE id=$1 AND marketplace_id=$2", [draft, vb])
  const siblingFilters = { search: `${run}-LINE-${prefix}-sibling`, refDay: filters.refDay }
  assert.equal((await getReturnTrackingList(pool, [vb], siblingFilters)).records[0].spfClaimDemand, false)
  assert.equal((await getReturnTrackingList(pool, [vb], { ...siblingFilters, status: "claimable" })).total, 0)
  const receipt = await scan(vb, `${run}-UNMATCHED-CLAIM`, `${prefix}-open`)
  await pool.query("UPDATE claims SET return_tracking_id=NULL, receipt_scan_id=$3 WHERE id=$1 AND marketplace_id=$2", [draft, vb, receipt])
  assert.equal((await getReturnTrackingList(pool, [vb], siblingFilters)).records[0].spfClaimDemand, false)
  assert.equal((await getReturnTrackingList(pool, [vb], { ...siblingFilters, status: "claimable" })).total, 0)
  await pool.query("UPDATE receipt_scans SET order_number_snapshot='' WHERE id=$1", [receipt])
  assert.equal((await getReturnTrackingList(pool, [vb], siblingFilters)).records[0].spfClaimDemand, false)
  assert.equal((await getReturnTrackingList(pool, [vb], { ...siblingFilters, status: "claimable" })).total, 0)
})

test("PostgreSQL SPF status agrees with the acceptance boundaries in IST", { skip }, async () => {
  for (const age of [0, 59, 60, 61, 100, 120, 121]) {
    for (const receiptAge of [null, 60, 61, 120, 121]) {
      const receivedAt = receiptAge === null ? null : `${addDaysIso("2026-11-01", receiptAge)}T10:00:00+05:30`
      const ref = addDaysIso("2026-11-01", age)
      const sql = await pool.query("SELECT return_tracking_spf_status($1,$2,NULL,false,'',false,$3) AS status", ["2026-11-01", receivedAt, ref])
      assert.equal(sql.rows[0].status, computeSpfAging({ effectiveDate: "2026-11-01", receivedAt }, ref).status)
    }
  }
})

test("EJ/VB idempotency, newer/older snapshots, AWB aliases, distinct orders and notes", { skip }, async () => {
  for (const [account, seller] of [[vb, "10708"], [ej, "45833"]] as const) {
    const original = csv(seller, "snapshot")
    assert.equal((await commit(account, original)).counts.inserted, 1)
    assert.equal((await commit(account, original)).idempotent, true)
    assert.equal((await commit(account, csv(seller, "snapshot", { return_tracking_number: `${run}-NEW`, status: "Delivered" }), "2026-12-03T00:00:00Z")).counts.updated, 1)
    assert.equal((await commit(account, original, "2026-12-02T00:00:00Z")).counts.olderSnapshot, 1)
    const rows = await getReturnTrackingList(pool, [account], { search: `${run}-LINE-snapshot`, refDay: "2027-01-02" })
    assert.equal(rows.total, 1)
    assert.equal(rows.records[0].portalStatus, "Delivered")
    assert.equal(rows.records[0].firstReceiptAt, null)
    assert.equal(rows.records[0].spfStatus, "portal_delivered_discrepancy")
    assert.equal((await pool.query("SELECT count(*)::int n FROM return_tracking_awb_aliases WHERE marketplace_id=$1 AND tracking_record_id=$2 AND alias_kind='return'",
      [account, rows.records[0].id])).rows[0].n, 2)
    assert.equal(await setOperatorNote(pool, [account === vb ? ej : vb], rows.records[0].id, "SYN-denied", actor), false)
    assert.equal(await setOperatorNote(pool, [account], rows.records[0].id, "SYN-audited", actor), true)
    const counts = await getReturnTrackingOrderCounts(pool, [account], { search: `${run}-LINE-snapshot` }, "month")
    assert.equal(counts[0].orders, 1)
  }
})

test("SPF draft/submit without a receipt is visible in scoped claims and requires a ticket", { skip }, async () => {
  await commit(vb, csv("10708", "claim"))
  const id = await recordId(vb, "claim")
  const draft = await prepareSpfClaimDraft(pool, [vb], id, actor, "2026-12-31")
  assert.equal(draft.created, true)
  assert.equal((await prepareSpfClaimDraft(pool, [vb], id, actor, "2026-12-31")).created, false)
  assert.equal((await getClaim(pool, scope(vb), draft.claimId)).receiptScanId, null)
  assert.equal((await listClaims(pool, scope(vb), { search: `${run}-ORDER-claim` })).total, 1)
  assert.equal((await listClaims(pool, scope(ej), { search: `${run}-ORDER-claim` })).total, 0)
  await assert.rejects(submitSpfClaim(pool, [vb], draft.claimId, "", actor, "2026-12-31"), /ticket number/)
  await submitSpfClaim(pool, [vb], draft.claimId, "12345678", actor, "2026-12-31")
  const rs = await scan(vb, `${run}-AWB-claim`, "claim")
  assert.equal((await reconcileScan(pool, ej, rs)).status, "not_found")
  assert.equal((await reconcileScan(pool, vb, rs)).status, "linked")
  await reconcileScan(pool, vb, rs)
  assert.equal((await pool.query("SELECT count(*)::int n FROM return_tracking_scan_links WHERE receipt_scan_id=$1", [rs])).rows[0].n, 1)
  assert.equal((await getReturnTrackingList(pool, [vb], { search: `${run}-LINE-claim`, refDay: "2027-01-02" })).records[0].spfStatus, "received_after_filing")
})

test("LMDO imports deliver both models, invalidate RNR drafts, and preserve delivery across blank snapshots", { skip }, async () => {
  await pool.query(`INSERT INTO return_tracking_policy_scopes (marketplace_id,model,warehouse_id)
    VALUES ($1,'FBM',$2) ON CONFLICT DO NOTHING`, [vb, run])
  for (const model of ["PPMP", "FBM"]) {
    const suffix = `lmdo-${model}`
    const original = csv("10708", suffix, { model })
    await commit(vb, original)
    const id = await recordId(vb, suffix)
    const draft = await prepareSpfClaimDraft(pool, [vb], id, actor, "2027-01-15")
    const delivered = csv("10708", suffix, { model, status: "In Transit", lmdo_last_modified_on: "2027-01-15 10:00:00" })
    await commit(vb, delivered, "2027-01-16T00:00:00Z", "2027-01-16")
    const filters = { search: `${run}-LINE-${suffix}`, refDay: "2027-01-16" }
    const list = await getReturnTrackingList(pool, [vb], { ...filters, receiptState: "received" })
    assert.equal(list.total, 1)
    const r = list.records[0]
    assert.equal(r.actualDeliveredAt, "2027-01-15T04:30:00.000Z")
    assert.equal(r.actualDeliverySource, "lmdo_last_modified_on")
    assert.equal(r.firstReceiptAt, null)
    assert.equal(r.spfStatus, "received_late")
    assert.match(r.deliveryRemark, /Myntra LMDO delivery/)
    assert.match(trackingCsv([r]), /"Delivery Source"/)
    assert.match(trackingCsv([r]), /"lmdo_last_modified_on"/)
    assert.equal((await getReturnTrackingSummary(pool, [vb], filters)).received, 1)
    assert.equal((await getReturnTrackingList(pool, [vb], { ...filters, receiptState: "not_received" })).total, 0)
    assert.equal((await pool.query("SELECT spf_state FROM claims WHERE id=$1", [draft.claimId])).rows[0].spf_state, "invalidated")
    assert.equal((await pool.query("SELECT count(*)::int n FROM operator_tasks WHERE task_key=$1", [`late_receipt:${id}`])).rows[0].n, 1)
    assert.equal((await commit(vb, delivered, "2027-01-16T00:00:00Z", "2027-01-16")).idempotent, true)
    await commit(vb, original, "2027-01-17T00:00:00Z", "2027-01-17")
    assert.equal((await getReturnTrackingList(pool, [vb], filters)).records[0].actualDeliveredAt, r.actualDeliveredAt)
  }
})

test("LMDO re-upload repairs legacy metadata; verified delivery overrides remain intact", { skip }, async () => {
  const content = csv("45833", "lmdo-legacy", { lmdo_last_modified_on: "2026-11-16 10:00:00" })
  await commit(ej, content)
  const id = await recordId(ej, "lmdo-legacy")
  await pool.query("UPDATE return_tracking_records SET actual_delivered_at=NULL,actual_delivery_source='' WHERE id=$1 AND marketplace_id=$2", [id, ej])
  assert.equal((await commit(ej, content)).idempotent, false)
  let r = (await getReturnTrackingList(pool, [ej], { search: `${run}-LINE-lmdo-legacy` })).records[0]
  assert.equal(r.actualDeliverySource, "lmdo_last_modified_on")
  await pool.query("UPDATE return_tracking_records SET actual_delivered_at=$3,actual_delivery_source='SYN-POD' WHERE id=$1 AND marketplace_id=$2",
    [id, ej, "2026-11-17T04:30:00Z"])
  assert.equal((await commit(ej, content)).idempotent, true)
  r = (await getReturnTrackingList(pool, [ej], { search: `${run}-LINE-lmdo-legacy`, refDay: "2026-12-11" })).records[0]
  assert.equal(r.actualDeliverySource, "SYN-POD")
  assert.match(r.deliveryRemark, /^Verified delivery/)
  assert.equal(r.actualDeliveredAt, "2026-11-17T04:30:00.000Z")
})

test("upload-after-scan, customer forward-only review, draft invalidation and late receipt task", { skip }, async () => {
  const before = await scan(ej, `${run}-AWB-before`, "before")
  assert.equal((await commit(ej, csv("45833", "before"))).counts.matchedScans, 1)
  assert.equal((await reconcileScan(pool, ej, before)).status, "linked")
  await commit(vb, csv("10708", "late"))
  const draft = await prepareSpfClaimDraft(pool, [vb], await recordId(vb, "late"), actor, "2026-12-31")
  const forward = await scan(vb, `${run}-FWD-late`, "late")
  await pool.query("UPDATE receipt_scans SET tracking_id_snapshot=$2 WHERE id=$1", [forward, `${run}-AWB-late`])
  assert.equal((await reconcileScan(pool, vb, forward)).status, "review")
  const rs = await scan(vb, `${run}-AWB-late`, "late")
  await reconcileScan(pool, vb, rs)
  assert.equal((await pool.query("SELECT spf_state FROM claims WHERE id=$1", [draft.claimId])).rows[0].spf_state, "invalidated")
  await assert.rejects(submitSpfClaim(pool, [vb], draft.claimId, "12345678", actor, "2027-01-02"), /invalidated/)
  assert.equal((await pool.query("SELECT count(*)::int n FROM operator_tasks WHERE task_key=$1", [`late_receipt:${await recordId(vb, "late")}`])).rows[0].n, 1)
})

test("RTO forward AWB, newer date correction and older correction retain the established event", { skip }, async () => {
  const rto = { type: "RTO", return_id: "", return_tracking_number: "", return_created_date: "1970-01-01", order_rto_date: "2026-11-01" }
  await commit(ej, csv("45833", "rto", rto))
  const id = await recordId(ej, "rto")
  const rs = await scan(ej, `${run}-FWD-rto`, "rto")
  assert.equal((await reconcileScan(pool, ej, rs)).status, "linked")
  await commit(ej, csv("45833", "rto", { ...rto, order_rto_date: "2026-11-02" }), "2026-12-03T00:00:00Z")
  assert.equal(await recordId(ej, "rto"), id)
  await commit(ej, csv("45833", "rto", rto), "2026-12-02T00:00:00Z")
  const rows = await getReturnTrackingList(pool, [ej], { search: `${run}-LINE-rto`, refDay: "2027-01-02" })
  assert.equal(rows.total, 1)
  assert.equal(rows.records[0].returnCreationDate, "2026-11-02")
  assert.ok(rows.records[0].firstReceiptAt)
})

test("equal or unknown snapshot ordering never overwrites and blocks SPF filing", { skip }, async () => {
  await commit(vb, csv("10708", "conflict"))
  const changed = csv("10708", "conflict", { status: "SYN-changed" })
  assert.equal((await commit(vb, changed)).counts.snapshotConflict, 1)
  const row = (await getReturnTrackingList(pool, [vb], { search: `${run}-LINE-conflict`, refDay: "2026-12-31" })).records[0]
  assert.equal(row.portalStatus, "In Transit")
  assert.equal(row.spfStatus, "needs_verification")
  await assert.rejects(prepareSpfClaimDraft(pool, [vb], row.id, actor, "2026-12-31"), /not SPF-eligible/)
})

test("zero-quantity and ambiguous multi-event AWBs never mark an event received", { skip }, async () => {
  await commit(vb, csv("10708", "zero"))
  const zero = await scan(vb, `${run}-AWB-zero`, "zero", "2027-01-02", 0)
  assert.equal((await reconcileScan(pool, vb, zero)).status, "review")
  assert.equal((await getReturnTrackingList(pool, [vb], { search: `${run}-LINE-zero` })).records[0].firstReceiptAt, null)
  for (const suffix of ["amb-a", "amb-b"]) await commit(vb, csv("10708", suffix, { return_tracking_number: `${run}-SHARED` }))
  const shared = await scan(vb, `${run}-SHARED`, "unmatched")
  assert.equal((await reconcileScan(pool, vb, shared)).reason, "multi_event_awb")
  assert.equal((await pool.query("SELECT count(*)::int n FROM return_tracking_scan_links WHERE receipt_scan_id=$1", [shared])).rows[0].n, 0)
})

test("one draft per order under concurrent preparation; day 121 delivery files by delivery plus seven", { skip }, async () => {
  await commit(ej, csv("45833", "concurrent"))
  const id = await recordId(ej, "concurrent")
  const drafts = await Promise.all([prepareSpfClaimDraft(pool, [ej], id, actor, "2026-12-31"),
    prepareSpfClaimDraft(pool, [ej], id, actor, "2026-12-31")])
  assert.equal(drafts[0].claimId, drafts[1].claimId)
  assert.equal(drafts.filter(d => d.created).length, 1)
  await commit(ej, csv("45833", "delayed", { type: "RTO", return_id: "", return_tracking_number: "",
    return_created_date: "1970-01-01", order_rto_date: "2026-11-01" }))
  const rs = await scan(ej, `${run}-FWD-delayed`, "delayed", "2027-03-02")
  await reconcileScan(pool, ej, rs)
  const lateId = await recordId(ej, "delayed")
  const row = (await getReturnTrackingList(pool, [ej], { search: `${run}-LINE-delayed`, refDay: "2027-03-09" })).records[0]
  assert.equal(row.spfStatus, "delayed_rts_eligible")
  assert.equal(row.deadline, "2027-03-09")
  const draft = await prepareSpfClaimDraft(pool, [ej], lateId, actor, "2027-03-09")
  await reconcileScan(pool, ej, rs)
  assert.equal((await pool.query("SELECT spf_state FROM claims WHERE id=$1", [draft.claimId])).rows[0].spf_state, "draft")
  await submitSpfClaim(pool, [ej], draft.claimId, "1234567", actor, "2027-03-09")
})

test("unchanged newer exports advance the watermark before an intermediate changed export", { skip }, async () => {
  const original = csv("10708", "watermark")
  await commit(vb, original)
  await commit(vb, original, "2026-12-03T00:00:00Z")
  const older = await commit(vb, csv("10708", "watermark", { status: "SYN-older" }), "2026-12-02T00:00:00Z")
  assert.equal(older.counts.olderSnapshot, 1)
  assert.equal((await getReturnTrackingList(pool, [vb], { search: `${run}-LINE-watermark` })).records[0].portalStatus, "In Transit")
})

test("verified unreceived RTO correction remains SPF eligible at its corrected day 60", { skip }, async () => {
  const rto = { type: "RTO", return_id: "", return_tracking_number: "", return_created_date: "1970-01-01", order_rto_date: "2026-11-01" }
  await commit(ej, csv("45833", "unreceived-correction", rto))
  await commit(ej, csv("45833", "unreceived-correction", { ...rto, order_rto_date: "2026-11-02" }), "2026-12-03T00:00:00Z")
  const row = (await getReturnTrackingList(pool, [ej], { search: `${run}-LINE-unreceived-correction`, refDay: "2027-01-01" })).records[0]
  assert.equal(row.spfStatus, "eligible_rnr")
})

test("a newer export matching stored data clears an equal-time snapshot conflict", { skip }, async () => {
  const a = csv("10708", "clear-conflict")
  await commit(vb, a)
  assert.equal((await commit(vb, csv("10708", "clear-conflict", { status: "SYN-b" }))).counts.snapshotConflict, 1)
  await commit(vb, a, "2026-12-04T00:00:00Z")
  const row = (await getReturnTrackingList(pool, [vb], { search: `${run}-LINE-clear-conflict`, refDay: "2026-12-31" })).records[0]
  assert.equal(row.spfStatus, "eligible_rnr")
})

test("a partial receipt goes to review and the line stays unreceived", { skip }, async () => {
  await commit(vb, csv("10708", "partial", { quantity: "2" }))
  const rs = await scan(vb, `${run}-AWB-partial`, "partial", "2027-01-02", 1)
  assert.equal((await reconcileScan(pool, vb, rs)).reason, "partial_receipt")
  assert.equal((await getReturnTrackingList(pool, [vb], { search: `${run}-LINE-partial` })).records[0].firstReceiptAt, null)
})

test("two new RTO dates competing for one old event both go to review", { skip }, async () => {
  const rto = { type: "RTO", return_id: "", return_tracking_number: "", return_created_date: "1970-01-01" }
  await commit(ej, csv("45833", "compete", { ...rto, order_rto_date: "2026-11-01" }))
  const id = await recordId(ej, "compete")
  const two = csv("45833", "compete", { ...rto, order_rto_date: "2026-11-02" }) + "\n" +
    csv("45833", "compete", { ...rto, order_rto_date: "2026-11-03" }).split("\n")[1]
  await commit(ej, two, "2026-12-05T00:00:00Z")
  const keys = (await pool.query("SELECT id, identity_key, review_reasons FROM return_tracking_records WHERE marketplace_id=$1 AND order_line_id=$2 ORDER BY id",
    [ej, `${run}-LINE-compete`])).rows
  assert.equal(keys.length, 3)
  assert.match(String(keys.find((k) => Number(k.id) === id).identity_key), /2026-11-01/)
  assert.ok(keys.filter((k) => Number(k.id) !== id).every((k) => k.review_reasons.includes("rto_date_changed_review")))
})

test("the generic claim status route cannot submit an SPF draft", { skip }, async () => {
  await commit(vb, csv("10708", "guard"))
  const id = await recordId(vb, "guard")
  const draft = await prepareSpfClaimDraft(pool, [vb], id, actor, "2026-12-31")
  const who = { id: actor, name: run, role: "Admin" } as any
  for (const status of ["processing", "submitted"]) {
    await assert.rejects(updateClaimStatus(pool, who, { all: true } as any, draft.claimId, { status, reason: "SYN-move" }), /SPF ticket/)
  }
})

test("an 8238-line single-account import commits in one transaction", { skip }, async () => {
  const lines = [csv("10708", "bulk-0").split("\n")[0]]
  for (let i = 0; i < 8238; i++) lines.push(csv("10708", `bulk-${i}`).split("\n")[1])
  const started = Date.now()
  const result = await commit(vb, lines.join("\n"))
  assert.equal(result.counts.inserted, 8238)
  assert.ok(Date.now() - started < 60_000, `import took ${Date.now() - started} ms`)
})
