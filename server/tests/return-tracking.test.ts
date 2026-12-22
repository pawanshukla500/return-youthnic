import { test } from "node:test"
import assert from "node:assert/strict"
import {
  addDaysIso, computeSpfAging, fileHash, getReturnTrackingList, getReturnTrackingSummary,
  istToday, mapHeaders, normalizeIdentifier, parseCsv, parseMyntraReturnsReport, parsePortalDate,
  parsePortalTimestamp, reportMonthError,
} from "../return-tracking.js"
import { claimGuideFor } from "../return-tracking-marketplaces.js"

const headers = ["seller_id", "type", "order_id", "order_line_id", "quantity", "return_id", "return_created_date",
  "order_rto_date", "return_awb_no", "forward_awb_no", "model", "warehouse_id", "return_mode", "status", "lmdo_last_modified_on"]
export function fixture(seller = "10708", overrides: Record<string, string> = {}, suffix = "1"): string {
  const row: Record<string, string> = {
    seller_id: seller, type: "Return", order_id: `SYN-ORDER-${suffix}`, order_line_id: `SYN-LINE-${suffix}`, quantity: "1",
    return_id: `SYN-RETURN-${suffix}`, return_created_date: "2026-11-01", order_rto_date: "",
    return_awb_no: `SYN-RETURN-AWB-${suffix}`, forward_awb_no: `SYN-FORWARD-AWB-${suffix}`, model: "PPMP",
    warehouse_id: "SYN-WH", return_mode: "", status: "In Transit", lmdo_last_modified_on: "", ...overrides,
  }
  return [headers.join(","), headers.map(h => row[h]).join(",")].join("\n")
}

test("SPF acceptance dates and inclusive day 60/120 with day zero at creation", () => {
  assert.equal(addDaysIso("2026-11-01", 60), "2026-12-31")
  assert.equal(addDaysIso("2026-11-01", 120), "2027-03-01")
  assert.equal(addDaysIso("2026-11-01", 121), "2027-03-02")
  assert.equal(addDaysIso("2026-11-30", 60), "2027-01-29")
  for (const [age, status] of [[0, "awaiting_receipt"], [59, "awaiting_receipt"], [60, "eligible_rnr"],
    [100, "eligible_rnr"], [120, "eligible_rnr"], [121, "expired_unclaimed"]] as const) {
    const result = computeSpfAging({ effectiveDate: "2026-11-01" }, addDaysIso("2026-11-01", age))
    assert.equal(result.ageDays, age)
    assert.equal(result.status, status)
    assert.equal(result.expiringSoon, age >= 100 && age <= 120)
  }
  assert.equal(istToday(new Date("2026-12-30T18:30:00Z")), "2026-12-31")
})

test("verified receipts, portal-only delivery, late receipts, and submitted claims", () => {
  const eff = "2026-11-01"
  for (const [age, status] of [[60, "received"], [61, "received_late"], [120, "received_late"], [121, "delayed_rts_eligible"]] as const) {
    const day = addDaysIso(eff, age)
    assert.equal(computeSpfAging({ effectiveDate: eff, receivedAt: `${day}T10:00:00+05:30` }, day).status, status)
  }
  const receipt = "2027-03-02T10:00:00+05:30"
  assert.equal(computeSpfAging({ effectiveDate: eff, receivedAt: receipt }, "2027-03-09").status, "delayed_rts_eligible")
  assert.equal(computeSpfAging({ effectiveDate: eff, receivedAt: receipt }, "2027-03-10").status, "delayed_rts_expired")
  assert.equal(computeSpfAging({ effectiveDate: eff, portalDelivered: true }, "2027-01-10").status, "portal_delivered_discrepancy")
  assert.equal(computeSpfAging({ effectiveDate: eff, spfState: "submitted", receivedAt: receipt }, "2027-03-10").status, "received_after_filing")
  assert.equal(computeSpfAging({ effectiveDate: null }, "2027-01-10").status, "needs_verification")
  assert.equal(computeSpfAging({ effectiveDate: eff, blocked: true }, "2027-01-10").status, "needs_verification")
})

test("1970 sentinel timestamp forms, calendar validation and explicit slash profile", () => {
  for (const s of ["1970-01-01", "1970-01-01 00:00:00", "1970-01-01T00:00:00Z", "1970-01-01T00:00:00+05:30", "1/1/1970"]) {
    assert.deepEqual(parsePortalDate(s), { value: null, status: "sentinel" })
    assert.equal(parsePortalTimestamp(s), null)
  }
  assert.equal(parsePortalDate("2026-02-30").status, "invalid")
  assert.equal(parsePortalDate("11/1/2026").status, "ambiguous")
  assert.equal(parsePortalDate("11/1/2026", { slashFormat: "mdy" }).value, "2026-11-01")
  assert.equal(parsePortalTimestamp("2026-11-01 10:00:00"), "2026-11-01T04:30:00.000Z")
})

test("LMDO timestamps are parsed for both models and return types; blank and invalid values do not invent delivery", () => {
  for (const model of ["PPMP", "FBM"]) for (const type of ["Return", "RTO"]) {
    const overrides = { model, type, order_rto_date: "2026-11-01", status: "In Transit",
      lmdo_last_modified_on: "2027-03-02 10:00:00" }
    const r = parseMyntraReturnsReport(fixture("10708", overrides), { refDay: "2027-03-09" }).rows[0].record!
    assert.equal(r.portalLastModifiedAt, "2027-03-02T04:30:00.000Z")
    const aging = computeSpfAging({ effectiveDate: r.effectiveReturnDate, deliveredAt: r.portalLastModifiedAt }, "2027-03-09")
    assert.equal(aging.status, "delayed_rts_eligible")
    assert.equal(aging.deadline, "2027-03-09")
    assert.equal(parseMyntraReturnsReport(fixture("10708", { ...overrides, lmdo_last_modified_on: "" })).rows[0].record!.portalLastModifiedAt, null)
  }
  const invalid = parseMyntraReturnsReport(fixture("10708", { lmdo_last_modified_on: "SYN-invalid" })).rows[0]
  assert.equal(invalid.record!.portalLastModifiedAt, null)
  assert.ok(invalid.reasons.includes("invalid_lmdo_timestamp"))
  const future = parseMyntraReturnsReport(fixture("10708", { lmdo_last_modified_on: "2027-03-10 10:00:00" }), { refDay: "2027-03-09" })
  assert.equal(future.rows[0].status, "review")
  assert.equal(future.rows[0].record!.portalLastModifiedAt, null)
  assert.match(future.rows[0].reasons.join(), /future_lmdo_timestamp/)
  assert.equal(future.exportAt, null)
})

test("the export time: never in the future, and never earlier than the newest delivery inside the file", () => {
  const file = (lmdo = "") => fixture("10708", { lmdo_last_modified_on: lmdo })
  assert.match(parseMyntraReturnsReport(file(), { exportAt: "2027-12-11", refDay: "2026-12-11" }).fatal.join(), /export time is in the future/i)
  assert.deepEqual(parseMyntraReturnsReport(file(), { exportAt: "2026-12-11T23:00", refDay: "2026-12-11" }).fatal, [])
  for (const unreadable of ["yesterday", "2026-13-01", "11/12/2026"]) assert.match(parseMyntraReturnsReport(file(), { exportAt: unreadable }).fatal.join(), /could not be read/, unreadable)
  // A date without a time reads as midnight: an evening report must not lose to that morning's.
  const evening = parseMyntraReturnsReport(file("2026-12-11 18:30:00"), { exportAt: "2026-12-11", refDay: "2026-12-11" })
  assert.deepEqual([evening.exportAt, evening.exportPrecision], ["2026-12-11T13:00:00.000Z", "at_least"])
  const timed = parseMyntraReturnsReport(file("2026-12-09 18:30:00"), { exportAt: "2026-12-11T10:00", refDay: "2026-12-11" })
  assert.deepEqual([timed.exportAt, timed.exportPrecision], ["2026-12-11T04:30:00.000Z", "supplied"])
})

test("a file whose dates can be read two ways is refused until its format is confirmed, so it never wipes known dates", () => {
  const slash = fixture("10708", { return_created_date: "11/1/2026" })
  assert.match(parseMyntraReturnsReport(slash, { refDay: "2026-12-11" }).fatal[0], /two ways \(return_created_date "11\/1\/2026"\).*M\/D\/YYYY/)
  assert.deepEqual(parseMyntraReturnsReport(slash, { slashFormat: "mdy", refDay: "2026-12-11" }).fatal, [])
  assert.match(parseMyntraReturnsReport(fixture("10708", { lmdo_last_modified_on: "12/8/2026 11:30" }), { refDay: "2026-12-11" }).fatal[0], /lmdo_last_modified_on "12\/8\/2026 11:30"/)
})

test("a confirmed M/D/YYYY file gives its LMDO delivery dates too", () => {
  assert.equal(parsePortalTimestamp("12/8/2026 11:30", { slashFormat: "mdy" }), "2026-12-08T06:00:00.000Z")
  assert.equal(parsePortalTimestamp("12/8/2026 1:30:15 PM", { slashFormat: "mdy" }), "2026-12-08T08:00:15.000Z")
  assert.equal(parsePortalTimestamp("12/8/2026 12:05 AM", { slashFormat: "mdy" }), "2026-12-07T18:35:00.000Z")
  assert.equal(parsePortalTimestamp("12/8/2026", { slashFormat: "mdy" }), "2026-12-07T18:30:00.000Z")
  for (const bad of ["13/8/2026 11:30", "12/8/2026 25:00", "1/1/1970 5:30"]) assert.equal(parsePortalTimestamp(bad, { slashFormat: "mdy" }), null, bad)
  assert.equal(parsePortalTimestamp("12/8/2026 11:30"), null, "a slash date is read only when a person confirmed the profile")
  const parsed = parseMyntraReturnsReport(fixture("10708", { return_created_date: "11/1/2026", lmdo_last_modified_on: "12/8/2026 11:30" }), { slashFormat: "mdy", refDay: "2026-12-11" })
  assert.deepEqual([parsed.rows[0].record?.portalLastModifiedAt, parsed.rows[0].reasons], ["2026-12-08T06:00:00.000Z", []])
})

test("identifiers remain full-digit text and only fully represented scientific notation expands", () => {
  assert.equal(normalizeIdentifier("12345678901234567890").value, "12345678901234567890")
  assert.deepEqual(normalizeIdentifier("1.23456789012E+11"), { value: "123456789012", status: "sci_expanded" })
  for (const s of ["1E+11", "6.1E+09", "123.0"]) assert.equal(normalizeIdentifier(s).status, "unsafe")
})

test("BOM, quoted commas/newlines, escaped quotes and malformed CSV", () => {
  assert.deepEqual(parseCsv('\uFEFFa,b\r\n"SYN,a","SYN\n""b"""').records[1].cells, ["SYN,a", 'SYN\n"b"'])
  assert.match(parseCsv('a\n"SYN').error!, /never closed/)
  assert.ok(mapHeaders(["Seller ID", "TYPE", "Order ID", "Order Item ID", "Qty"]).errors.length === 0)
  assert.match(mapHeaders([...headers, "return_tracking_number"]).errors.join(), /both map/)
  assert.match(parseMyntraReturnsReport("SYN-column\nSYN-value").fatal.join(), /Missing required columns/)
})

test("seller ID alone resolves EJ and VB; mixed, unknown and blank sellers block", () => {
  for (const [seller, name] of [["45833", "Myntra EJ"], ["10708", "Myntra VB"]]) {
    const parsed = parseMyntraReturnsReport(fixture(seller))
    assert.deepEqual(parsed.fatal, [])
    assert.equal(parsed.marketplaceName, name)
  }
  for (const seller of ["", "SYN-UNKNOWN"]) assert.ok(parseMyntraReturnsReport(fixture(seller)).fatal.length > 0)
  assert.match(parseMyntraReturnsReport(fixture() + "\n" + fixture("45833", {}, "2").split("\n")[1]).fatal.join(), /Mixed seller/)
})

test("RTO uses order_rto_date without fallback; customer NO_PICKUP and unmapped models review", () => {
  const rto = parseMyntraReturnsReport(fixture("10708", { type: "RTO", return_id: "", return_awb_no: "",
    return_created_date: "1970-01-01 00:00:00", order_rto_date: "2026-11-30" })).rows[0].record!
  assert.equal(rto.returnTypeNormalized, "Courier Return")
  assert.equal(rto.effectiveReturnDate, "2026-11-30")
  assert.equal(rto.effectiveDateSource, "order_rto_date")
  assert.equal(rto.returnCreatedDate, null)
  const missing = parseMyntraReturnsReport(fixture("10708", { type: "RTO", order_rto_date: "" })).rows[0]
  assert.equal(missing.status, "review")
  assert.equal(missing.record!.effectiveReturnDate, null)
  assert.match(parseMyntraReturnsReport(fixture("10708", { return_awb_no: "", return_mode: "NO_PICKUP" })).rows[0].reasons.join(), /no_pickup/)
  assert.equal(parseMyntraReturnsReport(fixture("10708", { model: "SYN-UNKNOWN" })).rows[0].status, "review")
  assert.equal(parseMyntraReturnsReport(fixture("10708", { return_created_date: "2026-10-31" })).rows[0].status, "outside_range")
  assert.equal(parseMyntraReturnsReport(fixture("10708", { quantity: "0" })).rows[0].status, "quarantine")
})

test("VB November synthetic cohort reproduces 8238 lines, 5419 Customer and 2819 Courier", () => {
  const lines = [headers.join(",")]
  for (let i = 0; i < 8238; i++) {
    const rto = i >= 5419
    lines.push(fixture("10708", { type: rto ? "RTO" : "Return", return_id: rto ? "" : `SYN-RET-${i}`,
      return_awb_no: rto || i < 7 ? "" : `SYN-RET-AWB-${i}`, return_mode: i < 7 ? "NO_PICKUP" : "",
      return_created_date: rto ? "1970-01-01" : "2026-11-01", order_rto_date: rto ? "2026-11-30" : "",
      model: i < 897 ? "FBM" : "PPMP" }, String(i)).split("\n")[1])
  }
  const p = parseMyntraReturnsReport(lines.join("\n"))
  assert.equal(p.counts.total, 8238)
  assert.equal(p.counts.customerReturns, 5419)
  assert.equal(p.counts.courierReturns, 2819)
  assert.equal(p.counts.quarantine, 0)
  assert.equal(p.counts.review, 897)
  assert.equal(new Set(p.rows.map(r => r.record?.orderId)).size, 8238)
})

test("empty account scope never queries; hashes are deterministic", async () => {
  const db = { query: async () => { throw new Error("SYN forbidden query") } }
  assert.equal((await getReturnTrackingList(db, [], {})).total, 0)
  assert.equal((await getReturnTrackingSummary(db, [])).totalLines, 0)
  assert.equal(fileHash("SYN-data"), fileHash(Buffer.from("SYN-data")))
})

// Rows of two months in one file: November is the file's month, one December line comes with it.
const twoMonths = () => [fixture("10708", {}, "1"), fixture("10708", { return_created_date: "2026-12-02" }, "2").split("\n")[1]].join("\n")

test("a report belongs to the month it was uploaded for: lines of another month stay in history and are not imported", () => {
  const p = parseMyntraReturnsReport(twoMonths(), { reportMonth: "2026-11", refDay: "2026-12-10" })
  assert.deepEqual(p.fatal, [])
  assert.deepEqual(p.monthCounts, { "2026-11": 1, "2026-12": 1 })
  assert.deepEqual(p.rows.map((r) => [r.status, Boolean(r.record)]), [["accepted", true], ["outside_range", false]])
  assert.match(p.rows[1].reasons[0], /^other_month: return_created_date 2026-12-02 is not in 2026-11$/)
  assert.equal(p.counts.outside_range, 1)
  // Without a month the library behaves as before: every dated line is read.
  assert.equal(parseMyntraReturnsReport(twoMonths(), { refDay: "2026-12-10" }).counts.accepted, 2)
})

test("a file with no line in the chosen month is refused and names the months it does hold", () => {
  const p = parseMyntraReturnsReport(twoMonths(), { reportMonth: "2026-10", refDay: "2026-12-10" })
  assert.match(p.fatal[0], /Return tracking starts with 2026-11/)
  const december = parseMyntraReturnsReport(fixture("10708", {}, "1"), { reportMonth: "2026-12", refDay: "2026-12-10" })
  assert.match(december.fatal[0], /No line of this file was created in 2026-12; its lines are dated 2026-11 \(1\)/)
})

test("the month of a report must be a real month from the rollout up to this month", () => {
  assert.equal(reportMonthError("2026-11", "2026-12-10"), null)
  assert.equal(reportMonthError("2026-12", "2026-12-10"), null)
  assert.match(reportMonthError("", "2026-12-10")!, /Choose the month/)
  assert.match(reportMonthError("2026-13", "2026-12-10")!, /Choose the month/)
  assert.match(reportMonthError("2026-10", "2026-12-10")!, /starts with 2026-11/)
  assert.match(reportMonthError("2027-01", "2026-12-10")!, /has not started yet/)
})

test("claim guides: Myntra VB and EJ share the Myntra rules, an account without rules has none", () => {
  const vb = claimGuideFor("Myntra VB")!
  const ej = claimGuideFor("Myntra EJ")!
  assert.equal(vb.key, "myntra-spf")
  assert.deepEqual([vb.window.opensDay, vb.window.closesDay, vb.window.delayedDeliveryDays], [60, 120, 7])
  assert.match(vb.coverageRule, /warehouse 14417/)
  assert.deepEqual(ej.categories, vb.categories)
  assert.ok(vb.claimFile.columns.includes("Order ID") && vb.claimFile.columns.includes("Claim Description"))
  assert.ok(vb.unconfirmed.length > 0, "what is not known is said, not guessed")
  assert.equal(claimGuideFor("Meesho"), null)
  assert.equal(claimGuideFor("Ajio")!.window.closesDay, 90)
})
