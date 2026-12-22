import assert from "node:assert/strict"
import { test } from "node:test"
import { ajioInspectionDeadline, isPlainTicketReference, trackingProfileFor, TRACKING_PROFILES } from "../return-tracking-policy.js"
import { parseAjioDate, parseDmyDate, parseWorkbookReport } from "../return-tracking-profiles.js"
import { readSheetRows, sheetNames, XLSX_LIMITS } from "../xlsx-stream.js"
import { AJIO_HEADERS, ajioLine, FLIPKART_HEADERS, flipkartLine, synSheet, synXlsx, type SynCell, type SynSheet } from "./syn-xlsx.js"

const REF = "2026-12-22"
const ajio = (lines: Record<string, SynCell>[], opts: { headers?: string[]; month?: string } = {}) =>
  parseWorkbookReport(synXlsx([synSheet("DropShipRtvReports", opts.headers ?? AJIO_HEADERS, lines)]), TRACKING_PROFILES.ajio,
    { reportMonth: opts.month ?? "2026-11", refDay: REF })
const flipkart = (lines: Record<string, SynCell>[], extra: Partial<SynSheet> = {}) =>
  parseWorkbookReport(synXlsx([synSheet("Help", ["SYN help"], []), synSheet("Returns", FLIPKART_HEADERS, lines, extra)]),
    TRACKING_PROFILES.flipkart, { reportMonth: "2026-11", refDay: REF })

const readAll = async (file: Buffer, sheet: string, limits = XLSX_LIMITS) => {
  const rows = []
  for await (const row of readSheetRows(file, sheet, limits)) rows.push(row)
  return rows
}

test("the reader takes the named sheet and every row, whatever the declared dimension says", async () => {
  const file = synXlsx([
    synSheet("Help", ["SYN help"], []),
    synSheet("Returns", ["a", "b"], [{ a: "00123", b: "x & <y>" }, { a: "", b: "" }, { a: "9".repeat(26), b: { formula: "1+1", value: "2" } }], { dimension: "A1:B1" }),
  ])
  assert.deepEqual(await sheetNames(file), ["Help", "Returns"])
  const rows = await readAll(file, "Returns")
  assert.deepEqual(rows.map((r) => [r.line, r.cells]), [[1, ["a", "b"]], [2, ["00123", "x & <y>"]], [4, ["9".repeat(26), "2"]]])
  assert.ok(rows[2].formula.has(1))
  await assert.rejects(readAll(file, "Missing"), /no "Missing" sheet/)
})

test("a truncated, damaged or oversized workbook is refused", async () => {
  const rows = Array.from({ length: 50 }, (_, i) => ({ a: `SYN-${i}` }))
  const whole = synXlsx([synSheet("Returns", ["a"], rows)])
  await assert.rejects(readAll(synXlsx([synSheet("Returns", ["a"], rows, { cutAt: 900 })]), "Returns"), /damaged or incomplete/)
  await assert.rejects(readAll(whole.subarray(0, whole.length - 30), "Returns"), /damaged or incomplete/)
  const flipped = Buffer.from(whole)
  flipped[flipped.indexOf("xl/worksheets/sheet1.xml") + 40] ^= 0xff
  await assert.rejects(readAll(flipped, "Returns"), /damaged or incomplete/)
  await assert.rejects(readAll(whole, "Returns", { ...XLSX_LIMITS, rows: 10 }), /at most/)
  await assert.rejects(readAll(whole, "Returns", { ...XLSX_LIMITS, totalBytes: 100 }), /more data/)
  await assert.rejects(readAll(Buffer.from("not a workbook"), "Returns"), /damaged or incomplete/)
})

test("AJIO and Flipkart dates", () => {
  assert.deepEqual(parseAjioDate("Mon Nov 30 23:12:56 IST 2026"), { day: "2026-11-30", at: "2026-11-30T17:42:56.000Z" })
  assert.equal((parseAjioDate("Sun Nov 01 00:00:00 IST 2026") as { day: string }).day, "2026-11-01")
  assert.equal(parseAjioDate("Tue Nov 30 23:12:56 IST 2026"), "invalid") // that day is a Monday
  assert.equal(parseAjioDate("Tue Nov 31 10:00:00 IST 2026"), "invalid")
  assert.equal(parseAjioDate("Thu Jan 01 05:30:00 IST 1970"), "empty")
  assert.equal(parseAjioDate(""), "empty")
  assert.equal(parseDmyDate("05/12/2026"), "2026-12-05")
  assert.equal(parseDmyDate("31/11/2026"), "invalid")
})

test("AJIO: quantity zero is skipped before delivery is read, two units stay, a bad quantity is set aside", async () => {
  const r = await ajio([
    ajioLine({ "RETURN ORDER NUMBER": "SYN-RO-0", "Return QTY": "0", "Return Status": "RETURN_DELIVERED" }),
    ajioLine({ "RETURN ORDER NUMBER": "SYN-RO-2", "Return QTY": "2" }),
    ajioLine({ "RETURN ORDER NUMBER": "SYN-RO-2", JioCode: "SYN-JIO-2" }),
    ...["", "-1", "1.5", "one"].map((q, i) => ajioLine({ "RETURN ORDER NUMBER": `SYN-BAD-${i}`, "Return QTY": q })),
  ])
  assert.deepEqual(r.fatal, [])
  assert.equal(r.counts.skipped, 1)
  assert.equal(r.counts.quarantine, 4)
  assert.equal(r.stats.units, 3)
  assert.equal(r.stats.delivered, 0)
  assert.equal(r.rows.filter((x) => x.record).length, 2) // two JioCodes of one return order
  assert.equal(r.rows[0].skippedKey, "A|SYN-RO-0|SYN-JIO-1")
  assert.equal(r.sellerId, "SYN-POB")
})

test("AJIO: each delivery signal alone counts, RETURN_PROCESSED does not, virtual is its own closure", async () => {
  const line = (n: number, over: Record<string, SynCell>) => ajioLine({ "RETURN ORDER NUMBER": `SYN-RO-${n}`, ...over })
  const r = await ajio([
    line(1, { "Return Status": "RETURN_DELIVERED" }),
    line(2, { "Return Delivered Date": "Tue Nov 10 12:00:00 IST 2026" }),
    line(3, { "3PL Delivery Status": "Return Delivered" }),
    line(4, { "3PL Delivery Status": "Shipment Delivered" }),
    line(5, { "Return Status": "RETURN_PROCESSED", "Credit Note Number": "SYN-CN" }),
    line(6, { "Cust Return Reason": " virtual_shipped " }),
    line(7, { "Return Delivered Date": "Wed Dec 30 12:00:00 IST 2026" }),
    line(8, { "Return Delivered Date": "Tue Nov 10 12:00:00 IST 2026", "3PL Delivery Status": "Return Intransit" }),
  ])
  const rec = (n: number) => r.rows[n - 1].record!
  assert.deepEqual([1, 2, 3, 4, 5, 6, 7, 8].map((n) => rec(n).portalDelivered), [true, true, true, true, false, false, false, true])
  assert.deepEqual(rec(1).reviewReasons, ["delivered_date_unknown"])
  assert.equal(rec(2).portalDeliveryDate, "2026-11-10")
  assert.equal(rec(6).portalState, "virtual")
  assert.ok(rec(7).reviewReasons.includes("future_delivered_date"))
  assert.equal(rec(7).portalDeliveryDate, null)
  assert.ok(rec(8).reviewReasons.includes("delivery_status_conflict"))
  assert.deepEqual([r.stats.delivered, r.stats.virtual, r.stats.noSignal], [5, 1, 2])
})

test("AJIO: return types, conflicting lines, other months and mixed sellers", async () => {
  const r = await ajio([
    ...["RTO", "RVP", "REPL", "SELF_SHIP_WITHOUT_SHIPPING_CHARGE", "SYN-NEW"].map((t, i) => ajioLine({ "RETURN ORDER NUMBER": `SYN-T-${i}`, "Return Type": t })),
    ajioLine(), ajioLine(), ajioLine({ "RETURN ORDER NUMBER": "SYN-C" }), ajioLine({ "RETURN ORDER NUMBER": "SYN-C", "SELLER SKU": "SYN-OTHER" }),
    ajioLine({ "RETURN ORDER NUMBER": "SYN-DEC", "Return Created Date": "Tue Dec 01 09:00:00 IST 2026" }),
  ])
  assert.deepEqual(r.rows.slice(0, 5).map((x) => x.record!.returnTypeNormalized), ["Courier Return", "Customer Return", "Replacement", "Self Ship", "Other"])
  assert.deepEqual(r.rows.slice(5).map((x) => x.status), ["accepted", "duplicate", "quarantine", "quarantine", "outside_range"])
  assert.deepEqual(r.conflictedKeys, ["A|SYN-C|SYN-JIO-1"])
  // Neither contradicting line is left in the totals the preview shows.
  const kept = r.rows.filter((x) => x.record)
  assert.equal(r.stats.units, kept.length)
  assert.equal(Object.values(r.stats.types).reduce((a, b) => a + b, 0), kept.length)
  const clash = await ajio([
    ajioLine({ "RETURN ORDER NUMBER": "SYN-LAST", "Return Created Date": "Mon Nov 30 09:00:00 IST 2026" }),
    ajioLine({ "RETURN ORDER NUMBER": "SYN-LAST", "Return Created Date": "Mon Nov 30 09:00:00 IST 2026", "SELLER SKU": "SYN-OTHER" }),
    ajioLine(),
  ])
  assert.deepEqual([clash.stats.units, clash.counts.courierReturns + clash.counts.customerReturns, clash.reportTo], [1, 1, "2026-11-01"])
  assert.match((await ajio([ajioLine(), ajioLine({ "RETURN ORDER NUMBER": "SYN-X", "POB ID": "SYN-POB-2" })])).fatal.join(" "), /mixes seller accounts/)
  assert.match((await ajio([ajioLine()], { month: "2026-12" })).fatal.join(" "), /No line of this file belongs to 2026-12/)
  assert.match((await ajio([ajioLine()], { headers: AJIO_HEADERS.filter((h) => h !== "POB ID") })).fatal.join(" "), /missing pob_id/)
})

test("Flipkart: only the Returns sheet, IDs stay text and lose just their prefix", async () => {
  const r = await flipkart([
    flipkartLine({ sku: "SKU:SYN-SKU:BT267-Raman-Red_L", reverse_logistics_tracking_id: "RTr:SYNFMPC0001" }),
    flipkartLine({ order_item_id: "OI:000000000000000002" }),
    flipkartLine({ return_id: "RI:10000000000000000000000002" }),
    flipkartLine({ order_item_id: "OI:000000000000000002" }),
    flipkartLine({ return_id: "RI:10000000000000000000000003", reverse_logistics_tracking_id: "", fulfilment_type: "FBF", return_type: "courier_return" }),
    flipkartLine({ order_item_id: { number: "1.00000000000000E+17" } }),
    flipkartLine({ order_item_id: { number: "100000000000000001" } }),
    flipkartLine({ return_id: { formula: "A1", value: "10000000000000000000000009" } }),
    flipkartLine({ return_id: "RI:10000000000000000000000004", quantity: "0" }),
    flipkartLine({ return_id: "RI:10000000000000000000000005", fulfilment_type: "Non FBF Lite" }),
  ], { dimension: "A1:O1" })
  assert.deepEqual(r.fatal, [])
  assert.deepEqual(r.rows.map((x) => x.status),
    ["accepted", "accepted", "accepted", "duplicate", "review", "quarantine", "quarantine", "quarantine", "quarantine", "review"])
  const first = r.rows[0].record!
  assert.equal(first.returnId, "10000000000000000000000001")
  assert.equal(first.orderLineId, "100000000000000001")
  assert.equal(first.orderId, "")
  assert.equal(first.sku, "SYN-SKU:BT267-Raman-Red_L")
  assert.equal(first.returnTrackingNumber, "SYNFMPC0001")
  assert.equal(first.returnTrackingRaw, "RTR:SYNFMPC0001")
  assert.equal(r.rows[1].record!.orderLineId, "000000000000000002")
  assert.equal(r.rows[4].record!.model, "FBF")
  assert.equal(r.rows[4].record!.returnType, "RTO")
  assert.equal(r.rows[9].record!.model, "")
  assert.match(r.rows[5].reasons.join(), /unsafe_numeric_id/)
  assert.match(r.rows[7].reasons.join(), /formula_cell/)
})

test("Flipkart: completed is not delivered, and contradictions are kept for a person", async () => {
  const id = (n: number) => `RI:2000000000000000000000000${n}`
  const r = await flipkart([
    flipkartLine({ return_id: id(1) }),
    flipkartLine({ return_id: id(2), return_completion_type: "Delivered", return_completion_date: "10/11/2026" }),
    flipkartLine({ return_id: id(3), return_completion_type: "Delivered" }),
    flipkartLine({ return_id: id(4), return_status: "cancelled", return_completion_type: "Delivered", return_completion_date: "10/11/2026" }),
    flipkartLine({ return_id: id(5), return_status: "cancelled" }),
    flipkartLine({ return_id: id(6), return_status: "init", return_cancellation_date: "05/11/2026" }),
    flipkartLine({ return_id: id(7), return_completion_type: "Lost" }),
    flipkartLine({ return_id: id(8), return_status: "init" }),
  ])
  assert.deepEqual(r.rows.map((x) => x.record!.portalState),
    ["completion_unverified", "", "", "cancel_conflict", "cancelled", "cancel_conflict", "lost", ""])
  assert.deepEqual(r.rows.map((x) => x.record!.portalDelivered), [false, true, true, true, false, false, false, false])
  assert.equal(r.rows[1].record!.portalDeliveryDate, "2026-11-10")
  assert.ok(r.rows[2].record!.reviewReasons.includes("delivered_date_unknown"))
})

test("each account has one profile and its own claim window", () => {
  assert.equal(trackingProfileFor("Myntra EJ")?.id, "myntra")
  assert.equal(trackingProfileFor("Myntra VB")?.id, "myntra")
  assert.equal(trackingProfileFor("Ajio")?.id, "ajio")
  assert.equal(trackingProfileFor("Flipkart")?.id, "flipkart")
  assert.equal(trackingProfileFor("Meesho"), null)
  assert.deepEqual([TRACKING_PROFILES.ajio.openDay, TRACKING_PROFILES.ajio.closeDay, TRACKING_PROFILES.ajio.disputeDays], [60, 90, 7])
  assert.deepEqual([TRACKING_PROFILES.flipkart.openDay, TRACKING_PROFILES.flipkart.closeDay, TRACKING_PROFILES.flipkart.disputeDays], [60, 120, null])
  assert.equal(ajioInspectionDeadline("2026-11-10T12:00:00+05:30"), "2026-11-13T06:30:00.000Z")
  assert.ok(isPlainTicketReference("SYN-TKT-1"))
  assert.ok(!isPlainTicketReference("=1+1"))
})
