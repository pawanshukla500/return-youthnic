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
  todayIst,
  trendMonths,
  type ClaimAnalytics,
} from "../claim-analytics.js"
import { applySchema, connectionSettingsFor } from "../db.js"
import { ensureReferenceData } from "../reference-data.js"
import { ServiceError } from "../register-service.js"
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

test("the Excel summary has the period, the comparison and the change", () => {
  const data: ClaimAnalytics = {
    range: { from: "2026-12-01", to: "2026-12-05", previousFrom: "2026-11-01", previousTo: "2026-11-05" },
    marketplaceId: null,
    current: { ...emptyMetrics(), raised: 12, approved: 3, rejected: 1, approvalRate: 75 },
    previous: { ...emptyMetrics(), raised: 8 },
    months: [{ month: "2026-12", ...emptyMetrics(), raised: 12 }],
    marketplaces: [{ marketplaceId: 1, name: "SYN-Meesho", previousRaised: 8, ...emptyMetrics(), raised: 12 }],
  }
  const sheets = analyticsSheets(data, "All marketplaces")
  assert.deepEqual(Object.keys(sheets), ["Summary", "Month by month", "By marketplace"])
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
      return { rows: [{ marketplace_id: 3, name: "SYN-Ajio", raised: 5, previous_raised: 4 }] }
    },
  } as unknown as pg.Pool
  const scope: AccountScope = { all: false, marketplaceIds: [3] }
  const result = await loadClaimAnalytics(pool, scope, { marketplaceId: 3 }, "2026-12-05")
  assert.equal(queries.length, 3)
  for (const q of queries) {
    assert.match(q.sql, /c\.marketplace_id = ANY\(\$1::integer\[\]\)/, "claims are scoped")
    assert.match(q.sql, /er\.marketplace_id = ANY\(\$2::integer\[\]\)/, "register tickets are scoped")
    assert.ok(q.params.includes(3), "the chosen marketplace is a bound parameter")
  }
  assert.equal(result.current.approvalRate, 50)
  assert.equal(result.previous.raised, 4)
  assert.deepEqual(result.months.map((m) => [m.month, m.raised]), [["2026-07", 0], ["2026-08", 0], ["2026-09", 0], ["2026-10", 0], ["2026-11", 7], ["2026-12", 0]])
  assert.deepEqual(result.marketplaces, [{ marketplaceId: 3, name: "SYN-Ajio", previousRaised: 4, ...emptyMetrics(), raised: 5 }])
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
