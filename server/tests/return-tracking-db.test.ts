import { after, before, test } from "node:test"
import assert from "node:assert/strict"
import express from "express"
import pg from "pg"
import { applySchema, connectionSettingsFor, getPool } from "../db.js"
import { ensureReferenceData } from "../reference-data.js"
import { scopeFor } from "../access.js"
import { getClaim, listClaims, updateClaimStatus } from "../claims-service.js"
import { createOrQueueAutomationJob, resolveManualClaim } from "../claim-automation-service.js"
import { enrollUntrackedClaims } from "../claim-follow-up-service.js"
import { addDaysIso, commitTrackingReport, computeSpfAging, fileHash, getReturnTrackingList, getReturnTrackingSummary,
  getReturnTrackingOrderCounts, listPolicyScopes, parseMyntraReturnsReport, prepareSpfClaimDraft, reconcileScan,
  recordFiledSpfClaim, releaseBenchScan, setOperatorNote, submitSpfClaim, trackingCsv, spfClaimCsv, listTrackingUploads } from "../return-tracking.js"

import { mountReturnTrackingRoutes } from "../return-tracking-routes.js"

const url = process.env.TEST_DATABASE_URL || ""
const skip = !url || !/test/i.test(new URL(url).pathname) ? "Requires a dedicated TEST_DATABASE_URL" : false
// The routes reach the database through getPool(), which reads DATABASE_URL on its first call.
if (!skip) process.env.DATABASE_URL = url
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
    fileHash: fileHash(content + at), parsed, userId: actor })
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
  // A ticket belongs to one claim, so the numbers of an earlier run on this database are put out of the way.
  await pool.query("UPDATE claim_automation_follow_ups SET marketplace_claim_id='SYN-' || id WHERE marketplace_id = ANY($1::int[])", [[vb, ej]])
  actor = Number((await pool.query(`INSERT INTO users (initials,name,email,password_hash,role,sidebar_label,has_all_marketplaces)
    VALUES ('SY',$1,$2,'SYN-HASH','Admin','SYN',true) RETURNING id`, [run, `${run}@example.test`])).rows[0].id)
  courier = Number((await pool.query("INSERT INTO couriers (name) VALUES ($1) RETURNING id", [run])).rows[0].id)
  for (const account of [vb, ej]) await pool.query(`INSERT INTO return_tracking_policy_scopes (marketplace_id,model,warehouse_id)
    VALUES ($1,'PPMP',$2) ON CONFLICT DO NOTHING`, [account, run])
})
after(async () => { if (pool) { await getPool().end(); await pool.end() } })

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
      // With a Myntra delivery as well, the earlier of the two is the day the return came back.
      for (const deliveryAge of [null, 59, 118, 125]) {
        const deliveredAt = deliveryAge === null ? null : `${addDaysIso("2026-11-01", deliveryAge)}T10:00:00+05:30`
        const sql = await pool.query("SELECT return_tracking_spf_status($1,$2,$3,false,'',false,$4) AS status", ["2026-11-01", receivedAt, deliveredAt, ref])
        assert.equal(sql.rows[0].status, computeSpfAging({ effectiveDate: "2026-11-01", receivedAt, deliveredAt }, ref).status, `${age}/${receiptAge}/${deliveryAge}`)
      }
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
  await assert.rejects(submitSpfClaim(pool, [vb], draft.claimId, { ticketNumber: "", filedOn: "2026-12-31" }, actor), /ticket number/)
  await submitSpfClaim(pool, [vb], draft.claimId, { ticketNumber: "12345678", filedOn: "2026-12-31" }, actor)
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
  await assert.rejects(submitSpfClaim(pool, [vb], draft.claimId, { ticketNumber: "12345679", filedOn: "2027-01-03" }, actor), /could not be claimed on 2027-01-03: Warehouse receipt/)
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
  await submitSpfClaim(pool, [ej], draft.claimId, { ticketNumber: "1234567", filedOn: "2027-03-09" }, actor)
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
  const row = (await getReturnTrackingList(pool, [vb], { search: `${run}-LINE-partial`, refDay: "2027-01-02" })).records[0]
  assert.equal(row.firstReceiptAt, null)
  assert.equal(row.spfStatus, "needs_verification", "part of it is in hand, so it is not claimed as missing")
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

test("an import is saved and its account lock released before saved scans are matched, so the bench never waits for it", { skip }, async () => {
  await scan(vb, `${run}-AWB-bench`, "bench")
  const blocker = await pool.connect()
  let importing: ReturnType<typeof commit> | undefined
  try {
    // Another save holds this order, so matching its scan has to wait. The report must be in place meanwhile.
    await blocker.query("BEGIN")
    await blocker.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`myntra-claim-order:${vb}:${run}-ORDER-bench`])
    importing = commit(vb, csv("10708", "bench"))
    const saved = async () => (await pool.query("SELECT 1 FROM return_tracking_records WHERE marketplace_id=$1 AND order_line_id=$2", [vb, `${run}-LINE-bench`])).rows.length
    for (let i = 0; i < 100 && !(await saved()); i++) await new Promise((resolve) => setTimeout(resolve, 50))
    assert.equal(await saved(), 1, "the report is committed while a scan is still being matched")
    const free = await pool.query("SELECT pg_try_advisory_xact_lock_shared(hashtext($1)) AS ok", [`myntra-claim-acct:${vb}`])
    assert.equal(free.rows[0].ok, true, "a bench scan can take the account lock")
  } finally {
    await blocker.query("ROLLBACK")
    blocker.release()
  }
  assert.equal((await importing!).counts.matchedScans, 1)
})

test("a later report links only what is missing: a linked scan is left alone, a parcel's new line is added", { skip }, async () => {
  const parcel = await scan(vb, `${run}-AWB-pair`, "pair-1")
  await pool.query(`INSERT INTO receipt_scan_items (receipt_scan_id,line_no,order_item_id,order_line_id,product_sku_source,expected_qty,received_qty,verified)
    VALUES ($1,2,$2,$2,'unresolved',1,1,true)`, [parcel, `${run}-LINE-pair-2`])
  const line = (n: number, extra = {}) => csv("10708", `pair-${n}`, { order_id: `${run}-ORDER-pair-1`, return_id: `${run}-RETURN-pair`, return_tracking_number: `${run}-AWB-pair`, ...extra })
  const links = async () => Number((await pool.query("SELECT COUNT(*) AS n FROM return_tracking_scan_links WHERE receipt_scan_id=$1", [parcel])).rows[0].n)
  assert.equal((await commit(vb, line(1))).counts.matchedScans, 1)
  assert.equal(await links(), 1)
  assert.equal((await commit(vb, line(1, { status: "SYN-moved" }), "2026-12-02T00:00:00Z")).counts.matchedScans, 0, "nothing is missing")
  assert.equal((await commit(vb, `${line(1)}\n${line(2).split("\n")[1]}`, "2026-12-03T00:00:00Z")).counts.matchedScans, 1)
  assert.equal(await links(), 2)
})

test("a newer report is never lost: unknown stored time, and the same file uploaded again with its export time", { skip }, async () => {
  const status = async (suffix: string) => (await pool.query("SELECT portal_status, portal_snapshot_conflict AS conflict FROM return_tracking_records WHERE order_line_id=$1", [`${run}-LINE-${suffix}`])).rows[0]
  const first = await commit(vb, csv("10708", "notime"), "")
  // A report without a time is as new as its upload at most, so one dated before that upload is not known to be newer.
  assert.equal((await commit(vb, csv("10708", "notime", { status: "SYN-older" }), "2026-12-01T00:00:00Z")).counts.snapshotConflict, 1)
  assert.equal((await status("notime")).portal_status, "In Transit")
  // The refused report does not move that moment, so the next report is still compared with the one whose content is stored.
  await pool.query("UPDATE upload_batches SET created_at='2026-12-01T12:00:00Z' WHERE id=$1", [first.batchId])
  assert.equal((await commit(vb, csv("10708", "notime", { status: "SYN-newer" }), "2026-12-02T00:00:00Z")).counts.updated, 1)
  assert.deepEqual(await status("notime"), { portal_status: "SYN-newer", conflict: false })

  // The same bytes: first with an order nobody can tell, then with the export time a person typed after the warning.
  const changed = csv("10708", "notime", { status: "SYN-newest" })
  const upload = (exportAt: string) => commitTrackingReport(pool, { marketplaceId: vb, filename: `${run}-same.csv`, fileHash: fileHash(changed),
    parsed: parseMyntraReturnsReport(changed, { exportAt }), userId: actor })
  assert.equal((await upload("2026-12-02T00:00:00Z")).counts.snapshotConflict, 1)
  const again = await upload("2026-12-03T00:00:00Z")
  assert.deepEqual([again.idempotent, again.counts.updated], [false, 1])
  assert.deepEqual(await status("notime"), { portal_status: "SYN-newest", conflict: false })
  assert.equal((await upload("2026-12-03T00:00:00Z")).idempotent, true)
  // An older file uploaded again changes nothing.
  assert.equal((await commit(vb, csv("10708", "notime", { status: "SYN-newer" }), "2026-12-02T00:00:00Z")).idempotent, true)
  assert.equal((await status("notime")).portal_status, "SYN-newest")
})

test("the same file with its real export time applies an RTO date correction; a retry that is still not newer says so", { skip }, async () => {
  const rto = { type: "RTO", return_id: "", return_tracking_number: "", return_created_date: "1970-01-01" }
  const corrected = csv("45833", "retry", { ...rto, order_rto_date: "2026-11-25", status: "SYN-delivered" })
  const upload = (exportAt: string) => commitTrackingReport(pool, { marketplaceId: ej, filename: `${run}-retry.csv`, fileHash: fileHash(corrected),
    parsed: parseMyntraReturnsReport(corrected, { exportAt }), userId: actor })
  const date = async () => (await getReturnTrackingList(pool, [ej], { search: `${run}-LINE-retry` })).records.map((r) => r.returnCreationDate)
  await commit(ej, csv("45833", "retry", { ...rto, order_rto_date: "2026-11-20" }), "2026-12-08T04:30:00Z")
  assert.equal((await upload("2026-12-07T18:30:00Z")).counts.olderSnapshot, 1)
  const retry = await upload("2026-12-07T18:30:00Z")
  assert.deepEqual([retry.idempotent, retry.counts.olderSnapshot], [true, 1], "the screen can still warn")
  assert.deepEqual(await date(), ["2026-11-20"])
  assert.equal((await upload("2026-12-09T12:30:00Z")).counts.updated, 1)
  assert.deepEqual(await date(), ["2026-11-25"])
})

test("a time read from the deliveries, or a date without its time, is only the earliest a report can be", { skip }, async () => {
  const lmdo = { lmdo_last_modified_on: "2026-11-09 20:00:00" }
  const status = async (suffix: string) => (await pool.query("SELECT portal_status AS status, portal_snapshot_conflict AS conflict FROM return_tracking_records WHERE order_line_id=$1", [`${run}-LINE-${suffix}`])).rows[0]
  for (const [suffix, exportAt] of [["bound-lmdo", ""], ["bound-date", "2026-12-03"]] as const) {
    // The evening report is stored first, without its download time.
    const evening = await commit(vb, csv("10708", suffix, { ...lmdo, status: "SYN-evening" }), exportAt)
    await pool.query("UPDATE upload_batches SET created_at='2026-12-03T13:00:00Z' WHERE id=$1", [evening.batchId])
    const morning = await commit(vb, csv("10708", suffix, { ...lmdo, status: "SYN-morning" }), "2026-12-03T03:30:00Z")
    assert.equal(morning.counts.snapshotConflict, 1, suffix)
    assert.deepEqual(await status(suffix), { status: "SYN-evening", conflict: true })
    assert.equal((await commit(vb, csv("10708", suffix, { ...lmdo, status: "SYN-next" }), "2026-12-04T03:30:00Z")).counts.updated, 1)
    assert.deepEqual(await status(suffix), { status: "SYN-next", conflict: false })
  }
  // A refused newer report goes in once the stored one is given its own time, with the same time typed as before.
  const stored = csv("10708", "bound-order")
  const late = csv("10708", "bound-order", { status: "SYN-late" })
  await commit(vb, stored, "")
  const refused = (exportAt: string, content: string) => commitTrackingReport(pool, { marketplaceId: vb, filename: `${run}-order.csv`, fileHash: fileHash(content),
    parsed: parseMyntraReturnsReport(content, { exportAt }), userId: actor })
  assert.equal((await refused("2026-12-04T04:30:00Z", late)).counts.snapshotConflict, 1)
  assert.equal((await refused("2026-12-03T04:30:00Z", stored)).counts.unchanged, 1)
  assert.equal((await refused("2026-12-04T04:30:00Z", late)).counts.updated, 1)
  assert.deepEqual(await status("bound-order"), { status: "SYN-late", conflict: false })
  // The same file again with its real time records that time, so an older report is then known to be older.
  const same = csv("10708", "bound-dated")
  await commit(vb, same, "")
  assert.equal((await commit(vb, same, "2026-12-03T04:30:00Z")).counts.unchanged, 1)
  assert.equal((await commit(vb, csv("10708", "bound-dated", { status: "SYN-older" }), "2026-12-01T04:30:00Z")).counts.olderSnapshot, 1)
  assert.deepEqual(await status("bound-dated"), { status: "In Transit", conflict: false })
})

test("every import links the account's scans that an interrupted one left out", { skip }, async () => {
  await commit(vb, csv("10708", "cut"))
  await scan(vb, `${run}-AWB-cut`, "cut")
  assert.equal((await commit(vb, csv("10708", "cut-next"))).counts.matchedScans, 1)
  assert.ok((await getReturnTrackingList(pool, [vb], { search: `${run}-LINE-cut` })).records.find((r) => r.orderLineId === `${run}-LINE-cut`)!.firstReceiptAt)
})

test("two lines in one forward parcel: the received one is linked once, and the same file again changes nothing", { skip }, async () => {
  const rs = await scan(ej, `${run}-AWB-fwd-1`, "fwd-1")
  await pool.query("UPDATE receipt_scans SET forward_tracking_snapshot=$2 WHERE id=$1", [rs, `${run}-FWD-shared`])
  const both = `${csv("45833", "fwd-1", { forward_tracking_number: `${run}-FWD-shared` })}\n${csv("45833", "fwd-2", { forward_tracking_number: `${run}-FWD-shared` }).split("\n")[1]}`
  assert.equal((await commit(ej, both)).counts.matchedScans, 1)
  const again = await commit(ej, both)
  assert.deepEqual([again.idempotent, again.counts.matchedScans], [true, 1])
})

test("a return date that arrives after the receipt still raises the late-delivery task", { skip }, async () => {
  const undated = csv("10708", "undated", { return_created_date: "1970-01-01" })
  await scan(vb, `${run}-AWB-undated`, "undated", "2027-01-05")
  assert.equal((await commit(vb, undated)).counts.matchedScans, 1)
  const id = await recordId(vb, "undated")
  const tasks = async () => (await pool.query("SELECT count(*)::int n FROM operator_tasks WHERE task_key=$1", [`late_receipt:${id}`])).rows[0].n
  assert.equal(await tasks(), 0)
  await commit(vb, csv("10708", "undated"), "2026-12-05T00:00:00Z")
  assert.equal(await tasks(), 1)
})

const who = () => ({ id: actor, name: run, role: "Admin" }) as any
const all = { all: true } as any
const one = async (account: number, suffix: string, refDay: string) => (await getReturnTrackingList(pool, [account], { search: `${run}-LINE-${suffix}`, refDay })).records[0]
const decide = (account: number, model: string, warehouse: string, active: boolean) => pool.query(
  `INSERT INTO return_tracking_policy_scopes (marketplace_id,model,warehouse_id,active) VALUES ($1,$2,$3,$4)
   ON CONFLICT (marketplace_id,model,warehouse_id) DO UPDATE SET active=EXCLUDED.active`, [account, model, warehouse, active])

test("claims wait for a coverage decision, and a switched-off warehouse is tracked but never claimed", { skip }, async () => {
  const warehouse = `${run}-W2`
  await commit(vb, csv("10708", "cover", { warehouse_id: warehouse }))
  const filters = { search: `${run}-LINE-cover`, refDay: "2026-12-31" }
  const counts = async () => { const c = await getReturnTrackingSummary(pool, [vb], filters); return [c.claimDemand, c.claimBlocked, c.needsVerification] }
  const decision = async () => (await listPolicyScopes(pool, [vb])).find((r) => r.warehouseId === warehouse)!.active
  assert.deepEqual([await counts(), await decision()], [[0, 1, 1], null])
  assert.equal((await getReturnTrackingList(pool, [vb], { ...filters, status: "claim_blocked" })).total, 1)
  assert.deepEqual((await one(vb, "cover", "2026-12-31")).reviewReasons, [`coverage_undecided: PPMP warehouse ${warehouse}`])
  await decide(vb, "PPMP", warehouse, true)
  assert.deepEqual([await counts(), await decision()], [[1, 0, 0], true])
  await decide(vb, "PPMP", warehouse, false)
  assert.deepEqual([await counts(), await decision()], [[0, 0, 0], false])
  const off = await one(vb, "cover", "2026-12-31")
  assert.equal(off.claimsOff, true)
  assert.match(off.deliveryRemark, /^Tracked only/)
  await assert.rejects(prepareSpfClaimDraft(pool, [vb], off.id, actor, "2026-12-31"), /switched off/)
  assert.equal((await listPolicyScopes(pool, [ej])).some((r) => r.marketplaceId === vb), false)
})

test("an order with any other live claim is not offered again, and the row names that claim", { skip }, async () => {
  await commit(vb, csv("10708", "other"))
  const rs = await scan(vb, `${run}-UNRELATED`, "other")
  const claim = Number((await pool.query(`INSERT INTO claims (marketplace_id,receipt_scan_id,claim_reason,status,created_by) VALUES ($1,$2,'SYN-damaged','ready_for_claim',$3) RETURNING id`, [vb, rs, actor])).rows[0].id)
  const row = await one(vb, "other", "2026-12-31")
  assert.deepEqual([row.spfStatus, row.spfClaimDemand, row.otherClaimId], ["eligible_rnr", false, claim])
  assert.equal((await prepareSpfClaimDraft(pool, [vb], row.id, actor, "2026-12-31")).claimId, claim, "no second claim is prepared")
  assert.equal((await getReturnTrackingSummary(pool, [vb], { search: `${run}-LINE-other`, refDay: "2026-12-31" })).claimDemand, 0)
  await assert.rejects(recordFiledSpfClaim(pool, [vb], row.id, { ticketNumber: "70000001", filedOn: "2026-12-31" }, actor), new RegExp(`claim #${claim}`))
  await pool.query("UPDATE claims SET spf_state='invalidated' WHERE id=$1", [claim])
  assert.equal((await one(vb, "other", "2026-12-31")).spfClaimDemand, true)
})

test("a ticket saved on the Claims page marks the return filed, and every filed ticket is followed up", { skip }, async () => {
  await commit(vb, csv("10708", "page"))
  const id = await recordId(vb, "page")
  const { claimId } = await prepareSpfClaimDraft(pool, [vb], id, actor, "2026-12-31")
  await assert.rejects(resolveManualClaim(pool, who(), all, claimId, { marketplaceClaimId: "SYN-1" }), /7–8 digit/)
  await resolveManualClaim(pool, who(), all, claimId, { marketplaceClaimId: "23456789" })
  const row = await one(vb, "page", "2026-12-31")
  assert.deepEqual([row.spfStatus, row.ticketNumber, row.claimState], ["claim_submitted", "23456789", "submitted"])
  assert.equal((await pool.query("SELECT claim_ticket_code FROM return_tracking_records WHERE id=$1", [id])).rows[0].claim_ticket_code, "23456789")
  await assert.rejects(resolveManualClaim(pool, who(), all, claimId, { marketplaceClaimId: "23456780" }), /ticket 23456789/)

  await commit(vb, csv("10708", "followed"))
  const second = await prepareSpfClaimDraft(pool, [vb], await recordId(vb, "followed"), actor, "2026-12-31")
  await submitSpfClaim(pool, [vb], second.claimId, { ticketNumber: "34567890", filedOn: "2026-12-31" }, actor)
  const followUp = async () => (await pool.query("SELECT marketplace_claim_id, is_active FROM claim_automation_follow_ups WHERE claim_id=$1", [second.claimId])).rows
  assert.deepEqual(await followUp(), [{ marketplace_claim_id: "34567890", is_active: true }])
  // A claim filed before tickets were followed up is picked up at server start.
  await pool.query("DELETE FROM claim_automation_follow_ups WHERE claim_id=$1", [second.claimId])
  await enrollUntrackedClaims(pool)
  assert.equal((await followUp())[0].marketplace_claim_id, "34567890")
})

test("a ticket recorded days later is judged by the day the claim was filed", { skip }, async () => {
  const today = "2027-03-10"
  await commit(vb, csv("10708", "latebook"))
  const id = await recordId(vb, "latebook")
  const { claimId } = await prepareSpfClaimDraft(pool, [vb], id, actor, "2027-01-10")
  await reconcileScan(pool, vb, await scan(vb, `${run}-AWB-latebook`, "latebook", "2027-01-15"))
  assert.equal((await one(vb, "latebook", today)).claimState, "invalidated", "the parcel came back before the ticket was recorded")
  const save = (filedOn: string) => submitSpfClaim(pool, [vb], claimId, { ticketNumber: "45678901", filedOn: filedOn, today }, actor)
  await assert.rejects(save("2027-03-11"), /future/)
  await assert.rejects(save("2027-02-30"), /as a date/)
  await assert.rejects(save("2026-12-30"), /window opened on 2026-12-31/)
  await assert.rejects(save("2027-01-16"), /could not be claimed on 2027-01-16.*Warehouse receipt/)
  await save("2027-01-12")
  const row = await one(vb, "latebook", today)
  assert.deepEqual([row.spfStatus, row.ticketNumber], ["received_after_filing", "45678901"])
  assert.equal((await pool.query("SELECT to_char(spf_submitted_at AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD') AS day FROM claims WHERE id=$1", [claimId])).rows[0].day <= "2027-01-12", true)
  assert.equal((await pool.query("SELECT count(*)::int n FROM operator_tasks WHERE task_key=$1", [`received_after_filing:${claimId}`])).rows[0].n, 1)

  // Filed from the claim file, with no draft here: saved in one step, also after the window closed, or not at all.
  await commit(ej, csv("45833", "direct"))
  const direct = await recordId(ej, "direct")
  await assert.rejects(recordFiledSpfClaim(pool, [ej], direct, { ticketNumber: "1", filedOn: "2027-02-20", today }, actor), /7–8 digit/)
  assert.equal((await one(ej, "direct", today)).claimId, null, "no draft is left behind")
  await assert.rejects(recordFiledSpfClaim(pool, [ej], direct, { ticketNumber: "56789012", filedOn: "2027-03-05", today }, actor), /deadline 2027-03-01 was before that filing date/)
  await recordFiledSpfClaim(pool, [ej], direct, { ticketNumber: "56789012", filedOn: "2027-02-20", today }, actor)
  assert.deepEqual([(await one(ej, "direct", today)).spfStatus, (await one(ej, "direct", today)).ticketNumber], ["claim_submitted", "56789012"])
})

test("a parcel the bench could not confirm is not claimed until someone checks it, and the next report keeps that answer", { skip }, async () => {
  await commit(vb, csv("10708", "bench-fwd"))
  const id = await recordId(vb, "bench-fwd")
  await reconcileScan(pool, vb, await scan(vb, `${run}-FWD-bench-fwd`, "bench-fwd", "2026-12-20"))
  const seen = await one(vb, "bench-fwd", "2026-12-31")
  assert.deepEqual([seen.spfStatus, seen.reviewReasons], ["needs_verification", ["scanned_at_bench_unconfirmed: 2026-12-20"]])
  await assert.rejects(prepareSpfClaimDraft(pool, [vb], id, actor, "2026-12-31"), /not SPF-eligible/)
  assert.equal(await releaseBenchScan(pool, [ej], id, actor), false, "another account's user cannot release it")
  assert.equal(await releaseBenchScan(pool, [vb], id, actor), true)
  await commit(vb, csv("10708", "bench-fwd", { status: "SYN-moved" }), "2026-12-05T00:00:00Z")
  const row = await one(vb, "bench-fwd", "2026-12-31")
  assert.deepEqual([row.portalStatus, row.spfStatus, row.benchSeenAt], ["SYN-moved", "eligible_rnr", null])
})

test("a scan by Order ID is a receipt when the chosen lookup row carries the return AWB, never a forward AWB", { skip }, async () => {
  await commit(ej, `${csv("45833", "typed")}\n${csv("45833", "typed-fwd").split("\n")[1]}`)
  const typed = async (suffix: string, lookupAwb: string) => {
    const id = await scan(ej, `${run}-ORDER-${suffix}`, suffix)
    await pool.query("UPDATE receipt_scans SET matched_tracking_field='order_number', tracking_id_snapshot=$2 WHERE id=$1", [id, lookupAwb])
    return reconcileScan(pool, ej, id)
  }
  assert.equal((await typed("typed", `${run}-AWB-typed`)).status, "linked")
  assert.equal((await typed("typed-fwd", `${run}-FWD-typed-fwd`)).reason, "forward_awb_on_customer_return")
})

const benchClaim = async (account: number, suffix: string, status = "ready_for_claim") => Number((await pool.query(
  "INSERT INTO claims (marketplace_id,receipt_scan_id,claim_reason,status,created_by) VALUES ($1,$2,'SYN-damaged',$3,$4) RETURNING id",
  [account, await scan(account, `${run}-BENCH-${++seq}`, suffix, "2027-01-15"), status, actor])).rows[0].id)
const taskFor = async (claimId: number) => Number((await pool.query("SELECT count(*)::int n FROM operator_tasks WHERE task_key=$1", [`received_after_filing:${claimId}`])).rows[0].n)

test("a ticket Myntra really gave can always be saved once the person confirms it", { skip }, async () => {
  const today = "2027-01-20"
  const filed = (account: number, id: number, ticketNumber: string, confirmed = false, filedOn = "2027-01-02") =>
    recordFiledSpfClaim(pool, [account], id, { ticketNumber, filedOn, confirmed, today }, actor)
  // Filed from the claim file on 2 January; later reports show it was already delivered, or say Delivered without a date.
  const late = { "fact-lmdo": { lmdo_last_modified_on: "2027-01-01 10:00:00" }, "fact-portal": { status: "Delivered" }, "fact-review": { lmdo_last_modified_on: "SYN-unreadable" } }
  let ticket = 71000000
  for (const [suffix, extra] of Object.entries(late)) {
    await commit(vb, csv("10708", suffix))
    await commit(vb, csv("10708", suffix, extra), "2027-01-05T06:00:00Z", "2027-01-05")
    const id = await recordId(vb, suffix)
    await assert.rejects(filed(vb, id, String(++ticket)), (error: any) => error.status === 409 && error.confirmable === true && (suffix !== "fact-portal" || /delivered, without a date/.test(error.message)), suffix)
    assert.equal((await one(vb, suffix, today)).claimId, null, "nothing is saved before the person confirms")
    const { claimId } = await filed(vb, id, String(ticket), true)
    const row = await one(vb, suffix, today)
    assert.deepEqual([row.claimId, row.claimState, row.ticketNumber], [claimId, "submitted", String(ticket)], suffix)
    assert.equal(await taskFor(claimId), suffix === "fact-lmdo" ? 1 : 0, suffix)
    const history = (await pool.query("SELECT reason FROM claim_status_history WHERE claim_id=$1 AND to_status='submitted'", [claimId])).rows
    assert.match(history[0].reason, /confirmed that Myntra gave this ticket/)
  }
  // The parcel then came back damaged and the bench made its own claim: the SPF ticket gets its own claim, not that one.
  await commit(vb, csv("10708", "fact-bench"))
  const bench = await benchClaim(vb, "fact-bench")
  const id = await recordId(vb, "fact-bench")
  await assert.rejects(filed(vb, id, "71000010"), (error: any) => error.confirmable === true && error.message.includes(`#${bench}`))
  const own = await filed(vb, id, "71000010", true)
  assert.notEqual(own.claimId, bench)
  assert.equal((await pool.query("SELECT status FROM claims WHERE id=$1", [bench])).rows[0].status, "ready_for_claim")
  // A ticket number belongs to one claim, and confirming does not change that.
  await commit(vb, csv("10708", "fact-twice"))
  await assert.rejects(filed(vb, await recordId(vb, "fact-twice"), "71000010", true), new RegExp(`already saved on claim #${own.claimId}`))
  assert.equal((await one(vb, "fact-twice", "2027-01-02")).claimId, null)
})

test("a claim is saved as what the return was on the filing day, not as what the draft was prepared for", { skip }, async () => {
  const today = "2027-03-12"
  const saved = async (claimId: number) => (await pool.query("SELECT spf_category FROM claims WHERE id=$1", [claimId])).rows[0].spf_category
  // Filed as undelivered on day 119; the delivery of day 121 was imported before anyone prepared the draft.
  await commit(ej, csv("45833", "category-1"))
  await commit(ej, csv("45833", "category-1", { lmdo_last_modified_on: "2027-03-02 10:00:00" }), "2027-03-03T06:00:00Z", "2027-03-03")
  const first = await prepareSpfClaimDraft(pool, [ej], await recordId(ej, "category-1"), actor, "2027-03-04")
  assert.equal(await saved(first.claimId), "delayed_rts_rto")
  await submitSpfClaim(pool, [ej], first.claimId, { ticketNumber: "75000001", filedOn: "2027-02-28", today }, actor)
  assert.deepEqual([await saved(first.claimId), await taskFor(first.claimId)], ["undelivered_rnr", 1])
  // Prepared as undelivered, cancelled by the same delivery, then filed as a delayed return.
  await commit(ej, csv("45833", "category-2"))
  const second = await prepareSpfClaimDraft(pool, [ej], await recordId(ej, "category-2"), actor, "2027-02-20")
  await commit(ej, csv("45833", "category-2", { lmdo_last_modified_on: "2027-03-02 10:00:00" }), "2027-03-03T06:00:00Z", "2027-03-03")
  await submitSpfClaim(pool, [ej], second.claimId, { ticketNumber: "75000002", filedOn: "2027-03-05", today }, actor)
  assert.deepEqual([await saved(second.claimId), await taskFor(second.claimId)], ["delayed_rts_rto", 0])
})

test("a delayed return keeps its category on a blocked row; a ticket entered in Claims never hides a clawback", { skip }, async () => {
  const late = { lmdo_last_modified_on: "2027-03-06 10:00:00" }
  const category = async (claimId: number) => (await pool.query("SELECT spf_category FROM claims WHERE id=$1", [claimId])).rows[0].spf_category
  await commit(vb, csv("10708", "late-undecided", { ...late, warehouse_id: `${run}-UNDECIDED` }), "2027-03-07T06:00:00Z", "2027-03-07")
  const { claimId } = await recordFiledSpfClaim(pool, [vb], await recordId(vb, "late-undecided"), { ticketNumber: "75000003", filedOn: "2027-03-08", confirmed: true }, actor)
  assert.deepEqual([await category(claimId), await taskFor(claimId)], ["delayed_rts_rto", 0])
  await commit(vb, csv("10708", "late-claims"))
  const draft = await prepareSpfClaimDraft(pool, [vb], await recordId(vb, "late-claims"), actor, "2027-02-20")
  await commit(vb, csv("10708", "late-claims", late), "2027-03-07T06:00:00Z", "2027-03-07")
  // The Claims page does not ask for the filing day, so this may have been filed before the parcel came back.
  await resolveManualClaim(pool, who(), all, draft.claimId, { marketplaceClaimId: "75000004" })
  assert.deepEqual([await category(draft.claimId), await taskFor(draft.claimId)], ["undelivered_rnr", 1])
})

test("a ticket typed on the wrong order can be corrected, which frees it for the right one", { skip }, async () => {
  const filedOn = "2026-12-31"
  for (const suffix of ["swap-a", "swap-b"]) await commit(vb, csv("10708", suffix))
  const [a, b] = [await recordId(vb, "swap-a"), await recordId(vb, "swap-b")]
  const { claimId } = await recordFiledSpfClaim(pool, [vb], a, { ticketNumber: "79000002", filedOn }, actor)
  const right = { ticketNumber: "79000002", filedOn }
  await assert.rejects(recordFiledSpfClaim(pool, [vb], b, { ...right, confirmed: true }, actor), new RegExp(`already saved on claim #${claimId}.*correct it`))
  const fix = (confirmed: boolean) => submitSpfClaim(pool, [vb], claimId, { ticketNumber: "79000001", filedOn, confirmed }, actor)
  await assert.rejects(fix(false), (error: any) => error.confirmable === true && /ticket 79000002\. Saving replaces/.test(error.message))
  // Only the claim's own correction replaces a number; recording another ticket for the order never does.
  await assert.rejects(recordFiledSpfClaim(pool, [vb], a, { ticketNumber: "79000001", filedOn, confirmed: true }, actor), (error: any) => error.confirmable === false)
  await fix(true)
  await recordFiledSpfClaim(pool, [vb], b, right, actor)
  assert.deepEqual([(await one(vb, "swap-a", filedOn)).ticketNumber, (await one(vb, "swap-b", filedOn)).ticketNumber], ["79000001", "79000002"])
  assert.equal((await pool.query("SELECT marketplace_claim_id FROM claim_automation_follow_ups WHERE claim_id=$1", [claimId])).rows[0].marketplace_claim_id, "79000001")
  assert.match((await pool.query("SELECT reason FROM claim_status_history WHERE claim_id=$1 ORDER BY id DESC LIMIT 1", [claimId])).rows[0].reason, /corrected from 79000002 to 79000001/)
  // Two tickets saved crosswise: one is corrected, then the other.
  const other = (await one(vb, "swap-b", filedOn)).claimId!
  const put = (id: number, ticketNumber: string, confirmed = true) => submitSpfClaim(pool, [vb], id, { ticketNumber, filedOn, confirmed }, actor)
  await assert.rejects(put(claimId, "79000002", false), new RegExp(`Saving replaces that number\\. Ticket 79000002 is already saved on claim #${other}\\..*correct that claim next`))
  await put(claimId, "79000002")
  await put(other, "79000001")
  assert.deepEqual([(await one(vb, "swap-a", filedOn)).ticketNumber, (await one(vb, "swap-b", filedOn)).ticketNumber], ["79000002", "79000001"])
  for (const [status, way] of [["rejected", /set the claim to Reclaim/i], ["approved", /submitted with ticket 79000002\.$/]] as const) {
    await pool.query("UPDATE claims SET status=$2 WHERE id=$1", [claimId, status])
    await assert.rejects(put(claimId, "79000009"), (error: any) => error.confirmable === false && way.test(error.message))
  }
})

test("an SPF ticket is one claim's alone, also for two saves at once; bench claims of one order share theirs", { skip }, async () => {
  const filedOn = "2026-12-31"
  for (const suffix of ["race-a", "race-b", "race-c"]) await commit(vb, csv("10708", suffix))
  const save = async (suffix: string) => recordFiledSpfClaim(pool, [vb], await recordId(vb, suffix), { ticketNumber: "79100001", filedOn }, actor)
  const both = await Promise.allSettled([save("race-a"), save("race-b")])
  assert.equal(both.filter((r) => r.status === "fulfilled").length, 1)
  const bench = await benchClaim(vb, "race-c", "manual_action_required")
  await assert.rejects(resolveManualClaim(pool, who(), all, bench, { marketplaceClaimId: "79100001" }), /already saved on claim/)
  // An order that came back in two parcels has two bench claims and one Myntra ticket.
  await resolveManualClaim(pool, who(), all, bench, { marketplaceClaimId: "79100002" })
  const parcel = await benchClaim(vb, "race-c", "manual_action_required")
  await resolveManualClaim(pool, who(), all, parcel, { marketplaceClaimId: "79100002" })
  assert.equal((await pool.query("SELECT status FROM claims WHERE id=$1", [parcel])).rows[0].status, "submitted")
  // Typed on a bench claim by mistake: the order it belongs to can still take it, once confirmed with every reason named.
  await commit(vb, csv("10708", "race-d"))
  await commit(vb, csv("10708", "race-d", { status: "Delivered" }), "2026-12-05T00:00:00Z")
  const own = { ticketNumber: "79100002", filedOn }
  await assert.rejects(recordFiledSpfClaim(pool, [vb], await recordId(vb, "race-d"), own, actor), (error: any) =>
    error.confirmable === true && new RegExp(`already saved on claim #(${bench}|${parcel})\\..*without a date`).test(error.message))
  const { claimId } = await recordFiledSpfClaim(pool, [vb], await recordId(vb, "race-d"), { ticketNumber: "79100003", filedOn, confirmed: true }, actor)
  await assert.rejects(submitSpfClaim(pool, [vb], claimId, own, actor), /ticket 79100003\. Saving replaces that number\. Ticket 79100002 is already saved on claim/)
  await submitSpfClaim(pool, [vb], claimId, { ...own, confirmed: true }, actor)
})

test("after Reclaim the new ticket of an SPF claim replaces the rejected one, each time", { skip }, async () => {
  await commit(vb, csv("10708", "again"))
  const { claimId } = await prepareSpfClaimDraft(pool, [vb], await recordId(vb, "again"), actor, "2026-12-31")
  const move = (status: string) => updateClaimStatus(pool, who(), all, claimId, { status, reason: "SYN-move" })
  await resolveManualClaim(pool, who(), all, claimId, { marketplaceClaimId: "76000001" })
  for (const ticket of ["76000002", "76000003"]) {
    await move("rejected")
    await assert.rejects(resolveManualClaim(pool, who(), all, claimId, { marketplaceClaimId: ticket }), /already submitted with ticket/)
    await move("reclaim")
    await resolveManualClaim(pool, who(), all, claimId, { marketplaceClaimId: ticket })
    const row = await one(vb, "again", "2026-12-31")
    assert.deepEqual([row.ticketNumber, row.spfStatus], [ticket, "claim_submitted"])
    assert.equal((await pool.query("SELECT marketplace_claim_id FROM claim_automation_follow_ups WHERE claim_id=$1", [claimId])).rows[0].marketplace_claim_id, ticket)
  }
})

test("a rejected bench claim frees its order; a rejected SPF claim keeps it", { skip }, async () => {
  const order = { order_id: `${run}-ORDER-free-1` }
  await commit(vb, `${csv("10708", "free-1")}\n${csv("10708", "free-2", order).split("\n")[1]}`)
  const bench = await benchClaim(vb, "free-1")
  const offered = async () => { const row = await one(vb, "free-2", "2026-12-31"); return [row.spfClaimDemand, row.otherClaimId] }
  assert.deepEqual(await offered(), [false, bench])
  await pool.query("UPDATE claims SET status='rejected' WHERE id=$1", [bench])
  assert.deepEqual(await offered(), [true, null])
  const draft = await prepareSpfClaimDraft(pool, [vb], await recordId(vb, "free-2"), actor, "2026-12-31")
  assert.equal(draft.created, true)
  await submitSpfClaim(pool, [vb], draft.claimId, { ticketNumber: "77000001", filedOn: "2026-12-31" }, actor)
  await pool.query("UPDATE claims SET status='rejected' WHERE id=$1", [draft.claimId])
  await commit(vb, csv("10708", "free-3", order), "2026-12-02T00:00:00Z")
  assert.equal((await one(vb, "free-3", "2026-12-31")).otherClaimId, draft.claimId)
  // A claim the first tracking page made on the row itself is named as well, and the row is not offered again.
  await commit(vb, csv("10708", "free-old"))
  const old = await recordId(vb, "free-old")
  const claim = Number((await pool.query("INSERT INTO claims (marketplace_id,return_tracking_id,claim_reason,status,created_by) VALUES ($1,$2,'SYN-old','submitted',$3) RETURNING id", [vb, old, actor])).rows[0].id)
  await pool.query("UPDATE return_tracking_records SET claim_id=$2 WHERE id=$1", [old, claim])
  const row = await one(vb, "free-old", "2026-12-31")
  assert.deepEqual([row.spfClaimDemand, row.otherClaimId], [false, claim])
})

test("a line missing from a parcel the bench opened is not an undelivered return, also when its report comes later", { skip }, async () => {
  const pair = (suffix: string) => ({ order_id: `${run}-ORDER-${suffix}-1`, return_id: `${run}-RETURN-${suffix}`, return_tracking_number: `${run}-AWB-${suffix}` })
  for (const reportFirst of [true, false]) {
    const suffix = `short-${reportFirst}`
    const parcel = await scan(vb, `${run}-AWB-${suffix}`, `${suffix}-1`, "2026-12-20")
    await pool.query(`INSERT INTO receipt_scan_items (receipt_scan_id,line_no,order_item_id,order_line_id,product_sku_source,expected_qty,received_qty,verified)
      VALUES ($1,2,$2,$2,'unresolved',1,0,true)`, [parcel, `${run}-LINE-${suffix}-2`])
    const [one1, two] = [csv("10708", `${suffix}-1`, pair(suffix)), csv("10708", `${suffix}-2`, pair(suffix)).split("\n")[1]]
    if (reportFirst) await commit(vb, `${one1}\n${two}`)
    else { await commit(vb, one1); await commit(vb, `${one1}\n${two}`, "2026-12-02T00:00:00Z") }
    assert.ok((await one(vb, `${suffix}-1`, "2026-12-31")).firstReceiptAt)
    const missing = await one(vb, `${suffix}-2`, "2026-12-31")
    assert.deepEqual([missing.spfStatus, missing.reviewReasons], ["needs_verification", ["scanned_at_bench_unconfirmed: 2026-12-20"]], suffix)
  }
})

test("a tracked order line scanned under an AWB the report does not know waits for a check, in either order", { skip }, async () => {
  for (const reportFirst of [true, false]) {
    const suffix = `unknown-${reportFirst}`
    if (reportFirst) await commit(ej, csv("45833", suffix))
    const rs = await scan(ej, `${run}-OLD-${suffix}`, suffix, "2026-12-20")
    if (reportFirst) assert.equal((await reconcileScan(pool, ej, rs)).reason, "order_line_under_unknown_awb")
    else { await reconcileScan(pool, ej, rs); await commit(ej, csv("45833", suffix)) }
    const row = await one(ej, suffix, "2026-12-31")
    assert.deepEqual([row.spfStatus, row.firstReceiptAt], ["needs_verification", null], suffix)
  }
  // Also when the scan is a day older than the return: Myntra moves RTO dates, and a wrong claim costs a clawback.
  await commit(ej, csv("45833", "unknown-old"))
  await reconcileScan(pool, ej, await scan(ej, `${run}-OLD-unknown-old`, "unknown-old", "2026-10-31"))
  assert.equal((await one(ej, "unknown-old", "2026-12-31")).spfStatus, "needs_verification")
})

test("coverage is an administrator's, keeps its note when switched, and a refused ticket says it can be confirmed", { skip }, async () => {
  const app = express()
  app.use(express.json())
  let role = "Scanner"
  mountReturnTrackingRoutes(app, ((req: any, _res: any, next: any) => { req.user = { id: actor, name: run, role, scope: { all: false, marketplaceIds: [vb] } }; next() }) as any)
  const server = app.listen(0)
  const call = async (path: string, body?: unknown) => {
    const res = await fetch(`http://127.0.0.1:${(server.address() as any).port}/api/returns/tracking${path}`, { method: body ? "POST" : "GET", headers: { "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined })
    return { status: res.status, body: await res.json() as any }
  }
  try {
    const pair = { marketplaceId: vb, model: "PPMP", warehouseId: `${run}-ROUTE` }
    assert.equal((await call("/policy-scopes", pair)).status, 403)
    role = "Admin"
    assert.equal((await call("/policy-scopes", { ...pair, note: "SYN-approved", receivingSite: "SYN-site" })).status, 200)
    assert.equal((await call("/policy-scopes", { ...pair, active: false })).status, 200)
    assert.equal((await call("/policy-scopes", { ...pair, marketplaceId: ej })).status, 403)
    assert.deepEqual((await pool.query("SELECT active, note, receiving_site FROM return_tracking_policy_scopes WHERE warehouse_id=$1", [pair.warehouseId])).rows, [{ active: false, note: "SYN-approved", receiving_site: "SYN-site" }])
    await commit(vb, csv("10708", "route", { return_created_date: "2026-12-01" }))
    const filed = { trackingRecordId: await recordId(vb, "route"), ticketNumber: "78000001" }
    const refused = await call("/claim", filed)
    assert.deepEqual([refused.status, refused.body.confirmable], [409, true])
    assert.equal((await call("/claim", { ...filed, confirmed: true })).status, 200)
  } finally { server.close() }
})

test("the desktop never files an undelivered-return claim, nor a second claim for an order already claimed that way", { skip }, async () => {
  const before = process.env.CLAIM_AUTOMATION_MARKETPLACES
  process.env.CLAIM_AUTOMATION_MARKETPLACES = "myntra vb"
  try {
    await commit(vb, csv("10708", "dup"))
    const draft = await prepareSpfClaimDraft(pool, [vb], await recordId(vb, "dup"), actor, "2026-12-31")
    assert.equal(await createOrQueueAutomationJob(pool, draft.claimId), null)
    await submitSpfClaim(pool, [vb], draft.claimId, { ticketNumber: "67890123", filedOn: "2026-12-31" }, actor)
    const rs = await scan(vb, `${run}-DUP-PARCEL`, "dup")
    const bench = Number((await pool.query(`INSERT INTO claims (marketplace_id,receipt_scan_id,claim_reason,status,created_by) VALUES ($1,$2,'SYN-damaged','ready_for_claim',$3) RETURNING id`, [vb, rs, actor])).rows[0].id)
    assert.equal(await createOrQueueAutomationJob(pool, bench), null)
    const after = (await pool.query("SELECT status, remarks FROM claims WHERE id=$1", [bench])).rows[0]
    assert.equal(after.status, "manual_action_required")
    assert.match(after.remarks, /existing ticket 67890123/)
    await assert.rejects(resolveManualClaim(pool, who(), all, bench, { marketplaceClaimId: "67890123" }), /of this order\. Myntra pays one claim per order/)
    // Reclaim of a rejected bench claim does not get past it either, until Myntra rejects the SPF claim as well.
    const reclaim = async () => {
      await pool.query("UPDATE claims SET status='reclaim' WHERE id=$1", [bench])
      return createOrQueueAutomationJob(pool, bench, { requeueReopened: true })
    }
    assert.equal(await reclaim(), null)
    await pool.query("UPDATE claims SET status='rejected' WHERE id=$1", [draft.claimId])
    assert.ok(await reclaim())
    await pool.query("DELETE FROM claim_automation_jobs WHERE claim_id=$1", [bench])
  } finally {
    if (before === undefined) delete process.env.CLAIM_AUTOMATION_MARKETPLACES
    else process.env.CLAIM_AUTOMATION_MARKETPLACES = before
  }
})

test("the list says how old each account's Myntra report is, and the claim file names the report it relies on", { skip }, async () => {
  await commit(vb, csv("10708", "dated"), "2026-12-20T06:00:00Z", "2026-12-20")
  const list = await getReturnTrackingList(pool, [vb], { search: `${run}-LINE-dated`, refDay: "2026-12-31" })
  assert.deepEqual(list.reports.map((r) => r.marketplaceId), [vb])
  assert.ok(list.reports[0].reportAt! >= "2026-12-20T06:00:00.000Z")
  assert.equal(list.records[0].portalSnapshotAt, "2026-12-20T06:00:00.000Z")
  assert.match(spfClaimCsv(list.records), /recorded as of day 60 \(Myntra report of 2026-12-20\)/)
})

test("an 8238-line single-account import commits in one transaction", { skip }, async () => {
  const lines = [csv("10708", "bulk-0").split("\n")[0]]
  for (let i = 0; i < 8238; i++) lines.push(csv("10708", `bulk-${i}`).split("\n")[1])
  const started = Date.now()
  const result = await commit(vb, lines.join("\n"))
  assert.equal(result.counts.inserted, 8238)
  assert.ok(Date.now() - started < 60_000, `import took ${Date.now() - started} ms`)
  // The page opens on claim demand: one lookup per order, never one per line.
  await pool.query("ANALYZE return_tracking_records")
  const opened = Date.now()
  await getReturnTrackingList(pool, [vb], { refDay: "2026-12-31", status: "claimable" })
  assert.ok(Date.now() - opened < 3_000, `claim demand took ${Date.now() - opened} ms`)
})

test("a report is imported into the month it was uploaded for, and every month's report is listed for the accounts a user may see", { skip }, async () => {
  const app = express()
  app.use(express.json())
  mountReturnTrackingRoutes(app, ((req: any, _res: any, next: any) => { req.user = { id: actor, name: run, role: "Scanner", scope: { all: false, marketplaceIds: [vb] } }; next() }) as any)
  const server = app.listen(0)
  const base = () => `http://127.0.0.1:${(server.address() as any).port}/api/returns/tracking`
  const file = [csv("10708", "mon-nov"), csv("10708", "mon-dec", { return_created_date: "2026-12-02" }).split("\n")[1]].join("\n")
  const send = async (path: string, fields: Record<string, string>) => {
    const form = new FormData()
    form.append("file", new Blob([file], { type: "text/csv" }), `${run}-months.csv`)
    for (const [key, value] of Object.entries(fields)) form.append(key, value)
    const res = await fetch(`${base()}${path}`, { method: "POST", body: form })
    return { status: res.status, body: await res.json() as any }
  }
  try {
    const none = await send("/upload/preview", {})
    assert.deepEqual([none.status, /Choose the month/.test(none.body.error)], [400, true], "the month is required")
    assert.equal((await send("/upload/preview", { reportMonth: "2026-10" })).status, 400)
    const preview = await send("/upload/preview", { reportMonth: "2026-11" })
    assert.deepEqual([preview.status, preview.body.reportMonth, preview.body.otherMonthRows, preview.body.monthCounts], [200, "2026-11", 1, { "2026-11": 1, "2026-12": 1 }])
    assert.equal((await send("/upload/commit", { reportMonth: "2026-11" })).status, 400, "committing needs the previewed file hash")
    const done = await send("/upload/commit", { reportMonth: "2026-11", fileHash: preview.body.fileHash })
    assert.equal(done.status, 200)
    assert.equal(done.body.counts.inserted, 1)
    assert.equal(done.body.counts.outsideRange, 1)
    assert.equal(Number((await pool.query("SELECT COUNT(*) FROM return_tracking_records WHERE order_line_id = ANY($1)", [[`${run}-LINE-mon-nov`, `${run}-LINE-mon-dec`]])).rows[0].count), 1, "the December line is not in the November import")
    assert.equal((await pool.query("SELECT report_month FROM upload_batches WHERE id=$1", [done.body.batchId])).rows[0].report_month, "2026-11")
    // The same file for the same month changes nothing; for December it is a new report that brings the December line.
    assert.equal((await send("/upload/commit", { reportMonth: "2026-11", fileHash: preview.body.fileHash })).body.idempotent, true)
    const december = await send("/upload/commit", { reportMonth: "2026-12", fileHash: preview.body.fileHash })
    assert.deepEqual([december.status, december.body.idempotent, december.body.counts.inserted], [200, false, 1])
    const listed = (await (await fetch(`${base()}/uploads`)).json() as any)
    assert.ok(listed.months.includes("2026-11") && listed.months.includes("2026-12"))
    const mine = listed.uploads.filter((upload: any) => upload.filename === `${run}-months.csv`)
    assert.deepEqual(mine.map((upload: any) => [upload.month, upload.monthChosen, upload.marketplaceId]).sort(), [["2026-11", true, vb], ["2026-12", true, vb]])
    assert.ok(listed.uploads.every((upload: any) => upload.marketplaceId === vb), "only the accounts of the user")
    assert.deepEqual((await listTrackingUploads(pool, [])).uploads, [])
  } finally { server.close() }
})

test("every return says whether it was delivered, and the window about to open is counted and filtered", { skip }, async () => {
  const day = "2026-12-28"
  // The three rows share one header, so the delivery column is given to every row, empty on a and b.
  await commit(vb, [csv("10708", "os-a", { lmdo_last_modified_on: "" }), csv("10708", "os-b", { return_created_date: "2026-11-20", lmdo_last_modified_on: "" }).split("\n")[1],
    csv("10708", "os-c", { lmdo_last_modified_on: "2026-11-10 10:00:00" }).split("\n")[1]].join("\n"), `${day}T00:00:00Z`, day)
  const filters = { marketplaceId: String(vb), search: `${run}-ORDER-os-`, refDay: day }
  const summary = await getReturnTrackingSummary(pool, [vb], filters)
  assert.deepEqual([summary.inTransit, summary.deliveredRecords, summary.opensSoon], [2, 1, 1])
  const soon = await getReturnTrackingList(pool, [vb], { ...filters, status: "opens_soon" })
  assert.deepEqual(soon.records.map((r) => [r.orderId, r.ageDays]), [[`${run}-ORDER-os-a`, 57]])
  const all = await getReturnTrackingList(pool, [vb], { ...filters, status: "" })
  assert.deepEqual(all.records.map((r) => [r.orderId.slice(-4), r.deliveryState]).sort(), [["os-a", "not_delivered"], ["os-b", "not_delivered"], ["os-c", "delivered"]])
})

test("the claim guides name only the accounts of the user, with their live coverage", { skip }, async () => {
  const app = express()
  mountReturnTrackingRoutes(app, ((req: any, _res: any, next: any) => { req.user = { id: actor, name: run, role: "Scanner", scope: { all: false, marketplaceIds: [vb] } }; next() }) as any)
  const server = app.listen(0)
  try {
    const res = await (await fetch(`http://127.0.0.1:${(server.address() as any).port}/api/returns/tracking/marketplace-guides`)).json() as any
    assert.deepEqual(res.guides.map((g: any) => g.marketplaceName), ["Myntra VB"])
    assert.equal(res.guides[0].guide.key, "myntra-spf")
    assert.ok(res.guides[0].coverage.claimed.some((scope: any) => scope.warehouseId === run), "the warehouse an Admin put on Claim")
  } finally { server.close() }
})
