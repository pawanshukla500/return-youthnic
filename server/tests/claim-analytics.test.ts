// Claims overview analytics (server/claim-analytics.ts): the comparison period, the monthly trend, the metric shape,
// the Excel sheets and the account scope. The database check runs only when TEST_DATABASE_URL points to a dedicated
// database whose name contains "test"; otherwise it is skipped. Every value starts with SYN.
import { after, before, test } from "node:test"
import assert from "node:assert/strict"
import pg from "pg"
import {
  analyticsRange,
  analyticsSheets,
  emptyMetrics,
  loadClaimAnalytics,
  metricsFromRow,
  statementFromEvents,
  todayIst,
  trendMonths,
  type ClaimAnalytics,
} from "../claim-analytics.js"
import { applySchema, connectionSettingsFor } from "../db.js"
import { ensureReferenceData } from "../reference-data.js"
import { ServiceError } from "../register-service.js"
import { saveMistakeReview } from "../claim-mistakes.js"
import { departmentMistakes, NO_REASON, OTHER_REASON, rejectionCategory, rejectionDepartment, rejectionReasons, rejectionText } from "../claim-rejections.js"
import type { AccountScope } from "../access.js"

test("a month-to-date period is compared with the same days of the month before", () => {
  assert.deepEqual(analyticsRange({}, "2026-12-05"), { from: "2026-12-01", to: "2026-12-05", previousFrom: "2026-11-01", previousTo: "2026-11-05" })
  // 31 March against February: the day is clamped to the shorter month.
  assert.deepEqual(analyticsRange({ from: "2026-03-01", to: "2026-03-30" }, "2026-03-30"), { from: "2026-03-01", to: "2026-03-30", previousFrom: "2026-02-01", previousTo: "2026-02-28" })
})

test("whole months are compared with the same number of whole months just before", () => {
  assert.deepEqual(analyticsRange({ from: "2026-11-01", to: "2026-11-30" }, "2026-12-05"), { from: "2026-11-01", to: "2026-11-30", previousFrom: "2026-10-01", previousTo: "2026-10-31" })
  assert.deepEqual(analyticsRange({ from: "2026-06-01", to: "2026-11-30" }, "2026-12-05"), { from: "2026-06-01", to: "2026-11-30", previousFrom: "2025-12-01", previousTo: "2026-05-31" })
  assert.deepEqual(analyticsRange({ from: "2026-01-01", to: "2026-02-28" }, "2026-12-05"), { from: "2026-01-01", to: "2026-02-28", previousFrom: "2025-11-01", previousTo: "2025-12-31" })
})

test("any other range is compared with the same number of days just before it", () => {
  assert.deepEqual(analyticsRange({ from: "2026-12-03", to: "2026-12-09" }, "2026-12-09"), { from: "2026-12-03", to: "2026-12-09", previousFrom: "2026-11-26", previousTo: "2026-12-02" })
})

test("bad dates are refused with 400", () => {
  for (const input of [{ from: "2026-13-01" }, { from: "05/12/2026" }, { from: "2026-12-09", to: "2026-12-01" }, { from: "2020-01-01", to: "2026-12-01" }]) {
    assert.throws(() => analyticsRange(input, "2026-12-05"), (err) => err instanceof ServiceError && err.status === 400, JSON.stringify(input))
  }
})

test("the trend lists every month up to the period's end, oldest first", () => {
  assert.deepEqual(trendMonths("2026-02-10", 6), ["2025-09", "2025-10", "2025-11", "2025-12", "2026-01", "2026-02"])
  assert.equal(trendMonths("2026-12-05", 12).length, 12)
  assert.equal(todayIst(new Date("2026-12-04T20:00:00Z")), "2026-12-05", "01:30 in India is already the next day")
})

test("metrics: the approval rate counts only decided claims", () => {
  assert.deepEqual(metricsFromRow({ raised: 10, open: 2, submitted: 3, approved: 4, rejected: 1, claim_value: "1500.50", approved_value: "900", recovered_value: "400" }), {
    raised: 10, open: 2, submitted: 3, approved: 4, rejected: 1, approvalRate: 80, claimValue: 1500.5, approvedValue: 900, recoveredValue: 400,
  })
  assert.equal(metricsFromRow({ raised: 3, open: 3 }).approvalRate, null, "nothing decided yet")
  assert.deepEqual(metricsFromRow(undefined), emptyMetrics())
})

test("rejection wording is grouped under named reasons", () => {
  const cases: [string, string][] = [
    ["Package And Label Not Linked - Forward Team Mistake", "Package and label not linked (Meesho policy)"],
    ["Meesho RTO Policy: RTO claims require genuine barcoded packet & AWB barcode scanned", "RTO policy: barcoded packet not scanned"],
    ["OBD issue Not Marked", "OBD issue not marked at delivery"],
    ["Sealed Flyer Returned Intact (No Inside Proof)", "Sealed packet returned intact, no proof inside"],
    ["Wrong Claim / Sub Claim Selected", "Wrong claim type or sub issue selected"],
    ["VMS Forward Video Not Recorded", "VMS / packing video missing or unclear"],
    ["Outer packaging video does not clearly show the reverse waybill tracking barcode.", "VMS / packing video missing or unclear"],
    ["AWB / Reverse waybill barcode is not clear or missing", "AWB or barcode not clear in the proof"],
    ["No Issue Found in Doorstep & Return Verification", "No issue found on verification"],
    ["Missing Required Product Image / Proof", "Images or proof missing or unclear"],
    ["Wrong Product Shipped From Seller End", "Wrong product shipped from our end"],
    ["closed without a seller response", "No response from our side"],
    ["Not Approved | Reason: We Regret To Inform You That Your Claim Has Not Been Approved.", NO_REASON],
    ["Rejected on marketplace portal", NO_REASON],
    ["", NO_REASON],
    ["SYN something else entirely", OTHER_REASON],
  ]
  for (const [text, reason] of cases) assert.equal(rejectionCategory(text), reason, text)
})

test("the clearest stored wording wins, and the top reasons come first", () => {
  assert.equal(rejectionText({ ticketReason: "Rejected on marketplace portal", historyReason: "Follow-up check: Rejected - Reason: SYN image blurred" }), "SYN image blurred")
  assert.equal(rejectionText({ ticketReason: "", remarks: "SYN note | Rejection reason: SYN video missing" }), "SYN video missing")
  assert.equal(rejectionText({}), "")
  const reasons = rejectionReasons([
    { text: "SYN video missing", value: 10 },
    { text: "SYN video unclear", value: 20 },
    { text: "SYN video missing", value: 5 },
    { text: "SYN image blurred", value: 100 },
    { text: "", value: 1 },
    { text: "", value: 1 },
    { text: "", value: 1 },
    { text: "", value: 1 },
  ])
  assert.deepEqual(reasons.map((r) => [r.reason, r.count, r.value, r.example]), [
    ["VMS / packing video missing or unclear", 3, 35, "SYN video missing"],
    ["Images or proof missing or unclear", 1, 100, "SYN image blurred"],
    [NO_REASON, 4, 4, ""],
  ])
  assert.equal(reasons.at(-1)?.named, false, "the most common group, but never ahead of a real reason")
})

test("each rejection reason has a department, and the departments with the most to check come first", () => {
  const of = (text: string) => rejectionDepartment(rejectionCategory(text))
  // The owner's three examples.
  assert.equal(of("VMS issue"), "Forward Team")
  assert.equal(of("Packaging not linked"), "Forward Team")
  assert.equal(of("Wrong sub issue selected"), "Return Team")
  assert.equal(of("SYN something else entirely"), "Not decided")
  assert.equal(of(""), "Not decided")
  const rows = departmentMistakes([
    { department: "Forward Team", reason: "SYN a", value: 10, resolved: true },
    { department: "Forward Team", reason: "SYN b", value: 20, resolved: true },
    { department: "Return Team", reason: "SYN c", value: 5, resolved: false },
    { department: "Return Team", reason: "SYN c", value: 5, resolved: true },
  ])
  assert.deepEqual(rows.map((r) => [r.department, r.count, r.value, r.open, r.resolved]), [
    ["Return Team", 2, 10, 1, 1],
    ["Forward Team", 2, 30, 0, 2],
  ])
  assert.deepEqual(rows[0].reasons, [{ reason: "SYN c", count: 2 }])
})

test("the statement has one row per month and marketplace, and totals what is not yet paid", () => {
  const row = (kind: string, n: number, amount: number, month = "2026-12") => ({ month, marketplace_id: 3, name: "SYN-Ajio", kind, n, amount })
  const { statement, unpaid } = statementFromEvents([
    row("filed", 4, 400), row("approved", 2, 150), row("received", 1, 90), row("unpaid", 1, 60), row("no_amount", 1, 0), row("rejected", 1, 50, "2026-11"),
  ])
  assert.deepEqual(statement.map((r) => [r.month, r.filed, r.filedValue, r.approved, r.approvedValue, r.rejected, r.receivedValue]), [
    ["2026-12", 4, 400, 2, 150, 0, 90],
    ["2026-11", 0, 0, 0, 0, 1, 0],
  ])
  assert.deepEqual(unpaid, { count: 1, value: 60, withoutAmount: 1 })
})

test("the Excel summary has the period, the comparison and the change", () => {
  const data: ClaimAnalytics = {
    range: { from: "2026-12-01", to: "2026-12-05", previousFrom: "2026-11-01", previousTo: "2026-11-05" },
    marketplaceId: null,
    current: { ...emptyMetrics(), raised: 12, approved: 3, rejected: 1, approvalRate: 75 },
    previous: { ...emptyMetrics(), raised: 8 },
    months: [{ month: "2026-12", ...emptyMetrics(), raised: 12 }],
    marketplaces: [{ marketplaceId: 1, name: "SYN-Meesho", previousRaised: 8, ...emptyMetrics(), raised: 12 }],
    statement: [{ month: "2026-12", marketplaceId: 1, name: "SYN-Meesho", filed: 5, filedValue: 500, approved: 3, approvedValue: 300, rejected: 1, rejectedValue: 90, received: 1, receivedValue: 80 }],
    unpaid: { count: 2, value: 220, withoutAmount: 0 },
    rejectionReasons: [{ reason: "Images or proof missing or unclear", count: 1, value: 90, named: true, example: "SYN image blurred" }],
    rejectedClaims: [{ day: "2026-12-02", marketplace: "SYN-Meesho", claimId: 7, scanId: 70, orderId: "SYN-ORD", awb: "SYN-AWB", ticket: "SYN-TKT", value: 90, text: "SYN image blurred",
      reason: "Images or proof missing or unclear", department: "Return Team", resolved: false, note: "SYN note" }],
    departments: [{ department: "Return Team", count: 1, value: 90, open: 1, resolved: 0, reasons: [{ reason: "Images or proof missing or unclear", count: 1 }] }],
  }
  const sheets = analyticsSheets(data, "All marketplaces")
  assert.deepEqual(Object.keys(sheets), ["Summary", "Marketplace by month", "Rejection reasons", "By department", "Rejected claims", "Month by month", "By marketplace"])
  assert.deepEqual(sheets["By department"][1], ["Return Team", 1, 90, 1, 0, "Images or proof missing or unclear: 1"])
  assert.deepEqual(sheets["Marketplace by month"][1], ["2026-12", "SYN-Meesho", 5, 500, 3, 300, 1, 90, 1, 80])
  assert.deepEqual(sheets["Rejection reasons"][1], ["Images or proof missing or unclear", 1, 100, 90, "SYN image blurred"])
  assert.deepEqual(sheets["Rejected claims"][1], ["2026-12-02", "SYN-Meesho", 7, "SYN-ORD", "SYN-AWB", "SYN-TKT", 90, "Images or proof missing or unclear", "SYN image blurred", "Return Team", "To check", "SYN note"])
  assert.deepEqual(sheets.Summary[1], ["Period", "2026-12-01 to 2026-12-05"])
  assert.deepEqual(sheets.Summary[7], ["Claims raised", 12, 8, 4, 50])
  assert.deepEqual(sheets.Summary[12], ["Approval rate %", 75, "", "", ""], "no change against an undecided period")
  assert.equal(sheets["By marketplace"][1][0], "SYN-Meesho")
  assert.equal(sheets["By marketplace"][1].at(-1), 8)
})

test("every query is limited to the user's accounts and the chosen marketplace", async () => {
  const queries: { sql: string; params: unknown[] }[] = []
  const pool = {
    query: async (sql: string, params: unknown[] = []) => {
      queries.push({ sql, params })
      if (sql.includes("'current' AS period")) return { rows: [{ period: "current", raised: 5, approved: 2, rejected: 2 }, { period: "previous", raised: 4 }] }
      if (sql.includes("to_char(a.day, 'YYYY-MM')")) return { rows: [{ month: "2026-11", raised: 7 }] }
      if (sql.includes("AS e(kind, day, amount)")) return { rows: [{ month: "2026-12", marketplace_id: 3, name: "SYN-Ajio", kind: "filed", n: 2, amount: "25.50" }] }
      if (sql.includes("a.ticket_reason")) return { rows: [{ day: "2026-12-01", name: "SYN-Ajio", claim_id: 9, claim_value: "10", ticket_reason: "SYN video missing" }] }
      return { rows: [{ marketplace_id: 3, name: "SYN-Ajio", raised: 5, previous_raised: 4 }] }
    },
  } as unknown as pg.Pool
  const scope: AccountScope = { all: false, marketplaceIds: [3] }
  const result = await loadClaimAnalytics(pool, scope, { marketplaceId: 3 }, "2026-12-05")
  assert.equal(queries.length, 5)
  for (const q of queries) {
    assert.match(q.sql, /c\.marketplace_id = ANY\(\$1::integer\[\]\)/, "claims are scoped")
    assert.match(q.sql, /er\.marketplace_id = ANY\(\$2::integer\[\]\)/, "register tickets are scoped")
    assert.ok(q.params.includes(3), "the chosen marketplace is a bound parameter")
  }
  assert.equal(result.current.approvalRate, 50)
  assert.equal(result.previous.raised, 4)
  assert.deepEqual(result.months.map((m) => [m.month, m.raised]), [["2026-07", 0], ["2026-08", 0], ["2026-09", 0], ["2026-10", 0], ["2026-11", 7], ["2026-12", 0]])
  assert.deepEqual(result.marketplaces, [{ marketplaceId: 3, name: "SYN-Ajio", previousRaised: 4, ...emptyMetrics(), raised: 5 }])
  assert.deepEqual(result.statement.map((r) => [r.name, r.filed, r.filedValue]), [["SYN-Ajio", 2, 25.5]])
  assert.deepEqual(result.rejectionReasons.map((r) => [r.reason, r.count]), [["VMS / packing video missing or unclear", 1]])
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
let pool: pg.Pool

before(async () => {
  if (skip) return
  const settings = connectionSettingsFor(rawUrl)
  pool = new pg.Pool({ connectionString: settings.connectionString, ssl: settings.ssl, connectionTimeoutMillis: 8000 })
  await applySchema(pool)
  await ensureReferenceData(pool)
})

after(async () => {
  if (pool) await pool.end()
})

test("db: claims count in the month they were raised, by their queue outcome", { skip: skip || false }, async () => {
  const ajioId = Number((await pool.query(`SELECT id FROM marketplaces WHERE name = 'Ajio'`)).rows[0].id)
  const user = await pool.query(
    `INSERT INTO users (initials, name, email, password_hash, role, sidebar_label, has_all_marketplaces)
     VALUES ('SA', $1, $2, 'SYN-HASH', 'Admin', 'Admin', true) RETURNING id`,
    [`SYN analytics ${run}`, `syn-analytics-${run}@example.test`],
  )
  const actorId = Number(user.rows[0].id)
  const courier = await pool.query(`INSERT INTO couriers (name) VALUES ($1) RETURNING id`, [`SYN-${run}-AN-C`])
  // A month long past, so no other test's claims fall in it.
  const scope: AccountScope = { all: true }
  const input = { from: "2001-04-01", to: "2001-04-30", marketplaceId: ajioId }
  const before = await loadClaimAnalytics(pool, scope, input, "2001-05-10")

  const claim = async (label: string, status: string, createdAt: string, amount: number) => {
    const er = await pool.query(
      `INSERT INTO expected_returns (tracking_id, marketplace_id, order_number, courier_id, return_type, matched_from)
       VALUES ($1, $2, $3, $4, 'Customer Return', 'SYN') RETURNING id`,
      [`SYN-${run}-${label}-AWB`, ajioId, `SYN-${run}-${label}-ORD`, Number(courier.rows[0].id)],
    )
    const scan = await pool.query(
      `INSERT INTO receipt_scans (expected_return_id, scanned_by, scanned_time_label, outcome, issue_label, status)
       VALUES ($1, $2, 'SYN', 'issue', 'SYN damaged', 'Raised') RETURNING id`,
      [Number(er.rows[0].id), actorId],
    )
    await pool.query(
      `INSERT INTO claims (receipt_scan_id, marketplace_id, claim_reason, created_by, status, claim_amount, created_at)
       VALUES ($1, $2, 'SYN analytics', $3, $4, $5, $6::timestamptz)`,
      [Number(scan.rows[0].id), ajioId, actorId, status, amount, createdAt],
    )
  }
  await claim("A1", "approved", "2001-04-03T10:00:00+05:30", 100)
  await claim("A2", "rejected", "2001-04-10T10:00:00+05:30", 50)
  await claim("A3", "submitted", "2001-04-20T10:00:00+05:30", 25)
  await claim("A4", "ready_for_claim", "2001-04-30T23:30:00+05:30", 10) // still 30 April in India
  await claim("M1", "approved", "2001-03-15T10:00:00+05:30", 70)
  // Register tickets from before the claims table count on their scan day: a draft was never filed.
  const ticket = async (label: string, status: string, scannedAt: string) => {
    const er = await pool.query(
      `INSERT INTO expected_returns (tracking_id, marketplace_id, order_number, courier_id, return_type, matched_from)
       VALUES ($1, $2, $3, $4, 'Customer Return', 'SYN') RETURNING id`,
      [`SYN-${run}-${label}-AWB`, ajioId, `SYN-${run}-${label}-ORD`, Number(courier.rows[0].id)],
    )
    const scan = await pool.query(
      `INSERT INTO receipt_scans (expected_return_id, scanned_by, scanned_time_label, outcome, issue_label, status, scanned_at)
       VALUES ($1, $2, 'SYN', 'issue', 'SYN damaged', 'Raised', $3::timestamptz) RETURNING id`,
      [Number(er.rows[0].id), actorId, scannedAt],
    )
    await pool.query(
      `INSERT INTO claim_tickets (receipt_scan_id, ticket_code, status, created_by) VALUES ($1, $2, $3, $4)`,
      [Number(scan.rows[0].id), `SYN-${run}-${label}-TKT`, status, actorId],
    )
  }
  await ticket("T1", "Draft", "2001-04-15T10:00:00+05:30")
  await ticket("T2", "Raised", "2001-04-16T10:00:00+05:30")

  const result = await loadClaimAnalytics(pool, scope, input, "2001-05-10")
  const diff = (key: "raised" | "approved" | "rejected" | "submitted" | "open" | "claimValue") => result.current[key] - before.current[key]
  assert.deepEqual(
    { raised: diff("raised"), approved: diff("approved"), rejected: diff("rejected"), submitted: diff("submitted"), open: diff("open"), value: diff("claimValue") },
    { raised: 6, approved: 1, rejected: 1, submitted: 2, open: 2, value: 185 },
  )
  assert.equal(result.previous.raised - before.previous.raised, 1, "March is the comparison period")
  const april = result.months.find((m) => m.month === "2001-04")
  const aprilBefore = before.months.find((m) => m.month === "2001-04")
  assert.equal((april?.raised ?? 0) - (aprilBefore?.raised ?? 0), 6)
  assert.equal(result.marketplaces.length, 1)
  assert.equal(result.marketplaces[0].name, "Ajio")
})

test("db: the statement counts each step on the day it happened, with the rejection wording", { skip: skip || false }, async () => {
  const flipkartId = Number((await pool.query(`SELECT id FROM marketplaces WHERE name = 'Flipkart'`)).rows[0].id)
  const user = await pool.query(
    `INSERT INTO users (initials, name, email, password_hash, role, sidebar_label, has_all_marketplaces)
     VALUES ('SS', $1, $2, 'SYN-HASH', 'Admin', 'Admin', true) RETURNING id`,
    [`SYN statement ${run}`, `syn-statement-${run}@example.test`],
  )
  const actorId = Number(user.rows[0].id)
  const courier = await pool.query(`INSERT INTO couriers (name) VALUES ($1) RETURNING id`, [`SYN-${run}-ST-C`])
  const scope: AccountScope = { all: true }
  const input = { from: "2002-04-01", to: "2002-05-31", marketplaceId: flipkartId }
  const before = await loadClaimAnalytics(pool, scope, input, "2002-06-10")

  const claim = async (label: string, status: string, amounts: { claim: number; approved?: number; paid?: number; payoutDate?: string }, history: [string, string, string?][]) => {
    const er = await pool.query(
      `INSERT INTO expected_returns (tracking_id, marketplace_id, order_number, courier_id, return_type, matched_from)
       VALUES ($1, $2, $3, $4, 'Customer Return', 'SYN') RETURNING id`,
      [`SYN-${run}-${label}-AWB`, flipkartId, `SYN-${run}-${label}-ORD`, Number(courier.rows[0].id)],
    )
    const scan = await pool.query(
      `INSERT INTO receipt_scans (expected_return_id, scanned_by, scanned_time_label, outcome, issue_label, status)
       VALUES ($1, $2, 'SYN', 'issue', 'SYN damaged', 'Raised') RETURNING id`,
      [Number(er.rows[0].id), actorId],
    )
    const row = await pool.query(
      `INSERT INTO claims (receipt_scan_id, marketplace_id, claim_reason, created_by, status, claim_amount, approved_amount, paid_amount, payout_date, created_at)
       VALUES ($1, $2, 'SYN statement', $3, $4, $5, $6, $7, $8, '2002-03-20T10:00:00+05:30') RETURNING id`,
      [Number(scan.rows[0].id), flipkartId, actorId, status, amounts.claim, amounts.approved ?? 0, amounts.paid ?? 0, amounts.payoutDate ?? null],
    )
    for (const [to, at, reason] of history) {
      await pool.query(
        `INSERT INTO claim_status_history (claim_id, from_status, to_status, reason, changed_at) VALUES ($1, NULL, $2, $3, $4::timestamptz)`,
        [Number(row.rows[0].id), to, reason ?? "", at],
      )
    }
  }
  // Filed in April, approved and paid in May.
  await claim("P1", "paid", { claim: 500, approved: 450, paid: 440, payoutDate: "2002-05-20" }, [
    ["submitted", "2002-04-05T10:00:00+05:30"], ["approved", "2002-05-02T10:00:00+05:30"], ["paid", "2002-05-21T10:00:00+05:30"],
  ])
  // Filed in April, rejected in May with a reason.
  await claim("R1", "rejected", { claim: 200 }, [
    ["submitted", "2002-04-06T10:00:00+05:30"], ["rejected", "2002-05-03T10:00:00+05:30", "Follow-up check: Rejected - Reason: SYN images blurred"],
  ])
  // Refused before it was ever filed: rejected, not filed.
  await claim("R2", "rejected", { claim: 90 }, [["rejected", "2002-05-04T10:00:00+05:30", "Package And Label Not Linked - Forward Team Mistake"]])

  // Approved, then escalated: the approval stays in April. Rejected, then reclaimed: the rejection stays in April, and
  // the later note on a rejected claim (R4) does not move its rejection into May.
  await claim("A1", "escalated", { claim: 100, approved: 60 }, [
    ["submitted", "2002-04-07T10:00:00+05:30"], ["approved", "2002-04-08T10:00:00+05:30"], ["escalated", "2002-05-09T10:00:00+05:30"],
  ])
  await claim("R3", "reclaim", { claim: 30 }, [["rejected", "2002-04-09T10:00:00+05:30", "SYN old reason"], ["reclaim", "2002-05-10T10:00:00+05:30"]])
  await claim("R4", "rejected", { claim: 40 }, [["rejected", "2002-04-10T10:00:00+05:30", "SYN first reason"]])
  await pool.query(
    `INSERT INTO claim_status_history (claim_id, from_status, to_status, reason, changed_at)
     SELECT c.id, 'rejected', 'rejected', 'SYN later note', '2002-05-11T10:00:00+05:30'::timestamptz
     FROM claims c JOIN receipt_scans rs ON rs.id = c.receipt_scan_id JOIN expected_returns er ON er.id = rs.expected_return_id
     WHERE er.order_number = $1`,
    [`SYN-${run}-R4-ORD`],
  )

  // Register tickets with no claim row. L1 was scanned in April but only Raised in May; L2 was never Raised.
  const ticket = async (label: string, status: string, history: [string, string][]) => {
    const er = await pool.query(
      `INSERT INTO expected_returns (tracking_id, marketplace_id, order_number, courier_id, return_type, matched_from)
       VALUES ($1, $2, $3, $4, 'Customer Return', 'SYN') RETURNING id`,
      [`SYN-${run}-${label}-AWB`, flipkartId, `SYN-${run}-${label}-ORD`, Number(courier.rows[0].id)],
    )
    const scan = await pool.query(
      `INSERT INTO receipt_scans (expected_return_id, scanned_by, scanned_time_label, scanned_at, outcome, issue_label, status)
       VALUES ($1, $2, 'SYN', '2002-04-12T10:00:00+05:30', 'issue', 'SYN damaged', 'Raised') RETURNING id`,
      [Number(er.rows[0].id), actorId],
    )
    const row = await pool.query(
      `INSERT INTO claim_tickets (receipt_scan_id, ticket_code, status, rejection_reason, created_by) VALUES ($1, $2, $3, $4, $5) RETURNING id`,
      [Number(scan.rows[0].id), `SYN-${run}-${label}-T`, status, status === "Rejected" ? "SYN ticket refusal" : "", actorId],
    )
    for (const [to, at] of history) {
      await pool.query(
        `INSERT INTO claim_ticket_history (claim_ticket_id, from_status, to_status, reason, changed_at) VALUES ($1, NULL, $2, 'SYN', $3::timestamptz)`,
        [Number(row.rows[0].id), to, at],
      )
    }
  }
  await ticket("L1", "Raised", [["Draft", "2002-04-12T10:00:00+05:30"], ["Raised", "2002-05-13T10:00:00+05:30"]])
  await ticket("L2", "Rejected", [["Draft", "2002-04-12T10:00:00+05:30"], ["Rejected", "2002-05-14T10:00:00+05:30"]])

  const result = await loadClaimAnalytics(pool, scope, input, "2002-06-10")
  const sum = (data: typeof result, month: string, key: "filed" | "filedValue" | "approved" | "approvedValue" | "rejected" | "rejectedValue" | "received" | "receivedValue") =>
    data.statement.filter((r) => r.month === month).reduce((total, r) => total + r[key], 0)
  const diff = (month: string, key: Parameters<typeof sum>[2]) => sum(result, month, key) - sum(before, month, key)
  assert.deepEqual([diff("2002-04", "filed"), diff("2002-04", "filedValue"), diff("2002-05", "filed")], [3, 800, 1])
  assert.deepEqual([diff("2002-05", "approved"), diff("2002-05", "approvedValue"), diff("2002-05", "received"), diff("2002-05", "receivedValue")], [1, 450, 1, 440])
  assert.deepEqual([diff("2002-05", "rejected"), diff("2002-05", "rejectedValue")], [3, 290])
  assert.deepEqual([diff("2002-04", "approved"), diff("2002-04", "approvedValue")], [1, 60])
  assert.deepEqual([diff("2002-04", "rejected"), diff("2002-04", "rejectedValue")], [2, 70])
  assert.equal(result.unpaid.count - before.unpaid.count, 1, "the escalated claim is approved and not paid")
  const mine = result.rejectedClaims.filter((c) => c.orderId.startsWith(`SYN-${run}-R`))
  assert.deepEqual(mine.map((c) => [c.day, c.text]), [
    ["2002-05-04", "Package And Label Not Linked - Forward Team Mistake"],
    ["2002-05-03", "SYN images blurred"],
    ["2002-04-10", "SYN later note"],
    ["2002-04-09", "SYN old reason"],
  ])

  // A person checks R1: the default department can be corrected, and it is marked resolved.
  const actor = { id: actorId, name: "SYN statement" }
  const r1 = mine[1]
  const order = `SYN-${run}-R1-ORD`
  const readR1 = async () => (await loadClaimAnalytics(pool, scope, input, "2002-06-10")).rejectedClaims.find((c) => c.orderId === order)!
  assert.deepEqual([r1.department, r1.resolved, r1.note], ["Return Team", false, ""])
  const review = { claimId: r1.claimId, scanId: r1.scanId, department: "Forward Team", resolved: true, note: "  SYN lens cleaned  " }
  await assert.rejects(saveMistakeReview(pool, actor, { all: false, marketplaceIds: [flipkartId + 1000] }, review), (e: ServiceError) => e.status === 404)
  await assert.rejects(saveMistakeReview(pool, actor, scope, { ...review, department: "SYN team" }), (e: ServiceError) => e.status === 400)
  await saveMistakeReview(pool, actor, scope, review)
  assert.deepEqual([(await readR1()).department, (await readR1()).resolved, (await readR1()).note], ["Forward Team", true, "SYN lens cleaned"])
  // Saved once more without a claim id, as for a register ticket: the same return, the same review.
  await saveMistakeReview(pool, actor, scope, { ...review, claimId: null, resolved: false })
  assert.equal((await readR1()).resolved, false)
  // Rejected again after it was resolved: it comes back to be checked.
  await pool.query(`UPDATE claim_mistake_reviews SET resolved_at = '2002-05-05T10:00:00+05:30' WHERE receipt_scan_id = $1`, [r1.scanId])
  assert.equal((await readR1()).resolved, true)
  await pool.query(
    `INSERT INTO claim_status_history (claim_id, from_status, to_status, reason, changed_at) VALUES ($1, 'reclaim', 'rejected', 'SYN again', '2002-05-20T10:00:00+05:30')`,
    [r1.claimId],
  )
  assert.equal((await readR1()).resolved, false)
  // The same day counts by the hour: resolved before the evening rejection is not resolved, after it is.
  for (const [hour, expected] of [["09", false], ["11", true]] as const) {
    await pool.query(`UPDATE claim_mistake_reviews SET resolved_at = $2 WHERE receipt_scan_id = $1`, [r1.scanId, `2002-05-20T${hour}:00:00+05:30`])
    assert.equal((await readR1()).resolved, expected)
  }
  const audit = await pool.query(`SELECT count(*)::int AS n FROM register_audit_log WHERE action = 'claim.mistake_reviewed' AND actor_user_id = $1`, [actorId])
  assert.equal(audit.rows[0].n, 2)
})
