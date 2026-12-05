// Claims overview analytics (GET /api/claims/analytics): one period against the period before it, a month-by-month
// trend and a marketplace split. A claim counts on the IST date it was raised; its outcome is as of now, in the four
// queue tabs (CLAIM_QUEUE_TAB_STATUSES): open (not filed), submitted (filed, awaiting the marketplace), approved,
// rejected. Register tickets from before the claims table count too, on their scan date, so the totals match the rest
// of the console (loadClaims in dashboard.ts). Every query takes the user's account scope.

import type pg from "pg"
import { accountCondition, type AccountScope } from "./access.js"
import { CLAIM_QUEUE_TAB_STATUSES } from "./claims-service.js"
import { ServiceError } from "./register-service.js"

export type ClaimMetrics = {
  raised: number
  open: number
  submitted: number
  approved: number
  rejected: number
  /** approved / (approved + rejected) in percent, one decimal; null while nothing is decided. */
  approvalRate: number | null
  claimValue: number
  approvedValue: number
  recoveredValue: number
}

export type ClaimAnalyticsRange = { from: string; to: string; previousFrom: string; previousTo: string }

export type ClaimAnalytics = {
  range: ClaimAnalyticsRange
  marketplaceId: number | null
  current: ClaimMetrics
  previous: ClaimMetrics
  /** Oldest first, every month present (zero-filled), ending with the month of range.to. */
  months: (ClaimMetrics & { month: string })[]
  marketplaces: (ClaimMetrics & { marketplaceId: number; name: string; previousRaised: number })[]
}

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/
const MAX_RANGE_DAYS = 3 * 366

function parseDay(value: string): Date | null {
  if (!ISO_DAY.test(value)) return null
  const date = new Date(`${value}T00:00:00Z`)
  return Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== value ? null : date
}

const iso = (date: Date) => date.toISOString().slice(0, 10)
const addDays = (date: Date, days: number) => new Date(date.getTime() + days * 86_400_000)
const monthEnd = (year: number, month: number) => new Date(Date.UTC(year, month + 1, 0))
const isMonthEnd = (date: Date) => addDays(date, 1).getUTCDate() === 1

/** Today's date in India, yyyy-mm-dd. */
export function todayIst(now = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(now)
}

// The comparison period. A range that starts on the 1st is a run of calendar months, so it is compared with the same
// run that many months earlier (1-5 Dec against 1-5 Nov; Jun-Nov against Dec-May). Any other range is compared with
// the same number of days just before it.
export function analyticsRange(input: { from?: string; to?: string }, today: string): ClaimAnalyticsRange {
  const todayDate = parseDay(today)
  if (!todayDate) throw new Error("today must be yyyy-mm-dd")
  const to = input.to ? parseDay(input.to) : todayDate
  const from = input.from ? parseDay(input.from) : new Date(Date.UTC(todayDate.getUTCFullYear(), todayDate.getUTCMonth(), 1))
  if (!from || !to) throw new ServiceError(400, "Dates must be yyyy-mm-dd.")
  if (from > to) throw new ServiceError(400, "The start date must be on or before the end date.")
  const days = Math.round((to.getTime() - from.getTime()) / 86_400_000) + 1
  if (days > MAX_RANGE_DAYS) throw new ServiceError(400, "Choose a period of three years or less.")

  if (from.getUTCDate() === 1) {
    const span = (to.getUTCFullYear() - from.getUTCFullYear()) * 12 + to.getUTCMonth() - from.getUTCMonth() + 1
    const previousFrom = new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth() - span, 1))
    const toMonthEnd = monthEnd(to.getUTCFullYear(), to.getUTCMonth() - span)
    const previousTo = isMonthEnd(to)
      ? toMonthEnd
      : new Date(Date.UTC(toMonthEnd.getUTCFullYear(), toMonthEnd.getUTCMonth(), Math.min(to.getUTCDate(), toMonthEnd.getUTCDate())))
    return { from: iso(from), to: iso(to), previousFrom: iso(previousFrom), previousTo: iso(previousTo) }
  }
  return { from: iso(from), to: iso(to), previousFrom: iso(addDays(from, -days)), previousTo: iso(addDays(from, -1)) }
}

/** The `count` months ending with the month of `to`, oldest first, as yyyy-mm. */
export function trendMonths(to: string, count: number): string[] {
  const [year, month] = to.split("-").map(Number)
  return Array.from({ length: count }, (_, i) => iso(new Date(Date.UTC(year, month - 1 - (count - 1 - i), 1))).slice(0, 7))
}

export function emptyMetrics(): ClaimMetrics {
  return { raised: 0, open: 0, submitted: 0, approved: 0, rejected: 0, approvalRate: null, claimValue: 0, approvedValue: 0, recoveredValue: 0 }
}

export function metricsFromRow(row: Record<string, unknown> | undefined): ClaimMetrics {
  if (!row) return emptyMetrics()
  const approved = Number(row.approved || 0)
  const rejected = Number(row.rejected || 0)
  const decided = approved + rejected
  return {
    raised: Number(row.raised || 0),
    open: Number(row.open || 0),
    submitted: Number(row.submitted || 0),
    approved,
    rejected,
    approvalRate: decided ? Math.round((approved / decided) * 1000) / 10 : null,
    claimValue: Number(row.claim_value || 0),
    approvedValue: Number(row.approved_value || 0),
    recoveredValue: Number(row.recovered_value || 0),
  }
}

// The metric columns over rows matching `where` (one FILTER each, so a query can count two periods side by side).
function metricColumns(where: string): string {
  return `
    COUNT(*) FILTER (WHERE ${where})::int AS raised,
    COUNT(*) FILTER (WHERE ${where} AND a.bucket = 'open')::int AS open,
    COUNT(*) FILTER (WHERE ${where} AND a.bucket = 'submitted')::int AS submitted,
    COUNT(*) FILTER (WHERE ${where} AND a.bucket = 'approved')::int AS approved,
    COUNT(*) FILTER (WHERE ${where} AND a.bucket = 'rejected')::int AS rejected,
    COALESCE(SUM(a.claim_value) FILTER (WHERE ${where}), 0)::numeric(14,2) AS claim_value,
    COALESCE(SUM(a.approved_value) FILTER (WHERE ${where}), 0)::numeric(14,2) AS approved_value,
    COALESCE(SUM(a.recovered_value) FILTER (WHERE ${where}), 0)::numeric(14,2) AS recovered_value`
}

// Every claim in scope with its IST day, queue bucket and amounts. Pushes its parameters onto `params`.
function allClaimsCte(scope: AccountScope, params: unknown[]): string {
  const modern = accountCondition(scope, "c.marketplace_id", params)
  const legacy = accountCondition(scope, "er.marketplace_id", params)
  const bucket = (tab: keyof typeof CLAIM_QUEUE_TAB_STATUSES) => {
    params.push([...CLAIM_QUEUE_TAB_STATUSES[tab]])
    return `$${params.length}::text[]`
  }
  return `
    WITH all_claims AS (
      SELECT c.marketplace_id,
             (c.created_at AT TIME ZONE 'Asia/Kolkata')::date AS day,
             CASE WHEN c.status = ANY(${bucket("open")}) THEN 'open'
                  WHEN c.status = ANY(${bucket("submitted")}) THEN 'submitted'
                  WHEN c.status = ANY(${bucket("approved")}) THEN 'approved'
                  WHEN c.status = ANY(${bucket("rejected")}) THEN 'rejected' END AS bucket,
             COALESCE(NULLIF(c.claim_amount, 0), c.total_price_snapshot, 0) AS claim_value,
             COALESCE(c.approved_amount, 0) AS approved_value,
             CASE WHEN c.status = 'paid' THEN COALESCE(c.paid_amount, 0) ELSE 0 END AS recovered_value
      FROM claims c
      WHERE ${modern}
      UNION ALL
      SELECT er.marketplace_id,
             (rs.scanned_at AT TIME ZONE 'Asia/Kolkata')::date,
             CASE ct.status WHEN 'Approved' THEN 'approved' WHEN 'Rejected' THEN 'rejected' WHEN 'Draft' THEN 'open' ELSE 'submitted' END,
             0, 0, 0
      FROM claim_tickets ct
      JOIN receipt_scans rs ON rs.id = ct.receipt_scan_id
      JOIN expected_returns er ON er.id = rs.expected_return_id
      WHERE ${legacy} AND NOT EXISTS (SELECT 1 FROM claims cx WHERE cx.receipt_scan_id = ct.receipt_scan_id)
    )`
}

export async function loadClaimAnalytics(
  db: pg.Pool,
  scope: AccountScope,
  input: { from?: string; to?: string; marketplaceId?: number | null; months?: number },
  today = todayIst(),
): Promise<ClaimAnalytics> {
  const range = analyticsRange(input, today)
  const marketplaceId = input.marketplaceId && input.marketplaceId > 0 ? input.marketplaceId : null
  const monthKeys = trendMonths(range.to, input.months === 12 ? 12 : 6)

  // Each query builds its own parameter list, since the CTE's placeholders are numbered from $1.
  const query = async (build: (params: unknown[], cte: string) => string) => {
    const params: unknown[] = []
    const cte = allClaimsCte(scope, params)
    return db.query(build(params, cte), params)
  }
  const bind = (params: unknown[], value: unknown) => {
    params.push(value)
    return `$${params.length}`
  }

  const [periods, months, markets] = await Promise.all([
    query((params, cte) => {
      const mp = bind(params, marketplaceId)
      const from = bind(params, range.from)
      const to = bind(params, range.to)
      const prevFrom = bind(params, range.previousFrom)
      const prevTo = bind(params, range.previousTo)
      return `${cte}
        SELECT 'current' AS period, ${metricColumns(`a.day BETWEEN ${from}::date AND ${to}::date`)}
        FROM all_claims a WHERE (${mp}::int IS NULL OR a.marketplace_id = ${mp}::int)
        UNION ALL
        SELECT 'previous', ${metricColumns(`a.day BETWEEN ${prevFrom}::date AND ${prevTo}::date`)}
        FROM all_claims a WHERE (${mp}::int IS NULL OR a.marketplace_id = ${mp}::int)`
    }),
    query((params, cte) => {
      const mp = bind(params, marketplaceId)
      const start = bind(params, `${monthKeys[0]}-01`)
      const end = bind(params, range.to)
      return `${cte}
        SELECT to_char(a.day, 'YYYY-MM') AS month, ${metricColumns("true")}
        FROM all_claims a
        WHERE a.day BETWEEN ${start}::date AND ${end}::date AND (${mp}::int IS NULL OR a.marketplace_id = ${mp}::int)
        GROUP BY 1`
    }),
    query((params, cte) => {
      const scoped = accountCondition(scope, "m.id", params)
      const mp = bind(params, marketplaceId)
      const from = bind(params, range.from)
      const to = bind(params, range.to)
      const prevFrom = bind(params, range.previousFrom)
      const prevTo = bind(params, range.previousTo)
      return `${cte}
        SELECT m.id AS marketplace_id, m.name,
               ${metricColumns(`a.day BETWEEN ${from}::date AND ${to}::date`)},
               COUNT(*) FILTER (WHERE a.day BETWEEN ${prevFrom}::date AND ${prevTo}::date)::int AS previous_raised
        FROM marketplaces m
        LEFT JOIN all_claims a ON a.marketplace_id = m.id
        WHERE ${scoped} AND (${mp}::int IS NULL OR m.id = ${mp}::int)
        GROUP BY m.id, m.name, m.sort_order
        ORDER BY m.sort_order, m.id`
    }),
  ])

  const byMonth = new Map(months.rows.map((row) => [String(row.month), row]))
  return {
    range,
    marketplaceId,
    current: metricsFromRow(periods.rows.find((row) => row.period === "current")),
    previous: metricsFromRow(periods.rows.find((row) => row.period === "previous")),
    months: monthKeys.map((month) => ({ month, ...metricsFromRow(byMonth.get(month)) })),
    marketplaces: markets.rows.map((row) => ({
      marketplaceId: Number(row.marketplace_id),
      name: String(row.name || ""),
      previousRaised: Number(row.previous_raised || 0),
      ...metricsFromRow(row),
    })),
  }
}

// The Excel summary (GET /api/claims/analytics/export): the period against the previous one, the monthly trend and the
// marketplace split, one sheet each. Plain rows of values; the route writes the workbook.
export function analyticsSheets(data: ClaimAnalytics, marketplaceName: string): Record<string, (string | number)[][]> {
  const rate = (value: number | null) => (value === null ? "" : value)
  const metricRow = (m: ClaimMetrics) => [m.raised, m.submitted, m.approved, m.rejected, m.open, rate(m.approvalRate), m.claimValue, m.approvedValue, m.recoveredValue]
  const metricHeaders = ["Claims raised", "Claim submitted", "Approved", "Rejected", "Open (not filed)", "Approval rate %", "Claim value (INR)", "Approved value (INR)", "Recovered (INR)"]
  const summaryRows = metricHeaders.map((label, i) => {
    const now = metricRow(data.current)[i]
    const before = metricRow(data.previous)[i]
    const change = typeof now === "number" && typeof before === "number" ? Math.round((now - before) * 100) / 100 : ""
    const pct = typeof now === "number" && typeof before === "number" && before !== 0 && i !== 5 ? Math.round(((now - before) / before) * 1000) / 10 : ""
    return [label, now, before, change, pct]
  })
  return {
    Summary: [
      ["Claims overview"],
      ["Period", `${data.range.from} to ${data.range.to}`],
      ["Compared with", `${data.range.previousFrom} to ${data.range.previousTo}`],
      ["Marketplace", marketplaceName],
      ["Counted by", "the date each claim was raised; outcomes as of the download"],
      [],
      ["Metric", "This period", "Previous period", "Change", "Change %"],
      ...summaryRows,
    ],
    "Month by month": [["Month", ...metricHeaders], ...data.months.map((m) => [m.month, ...metricRow(m)])],
    "By marketplace": [
      ["Marketplace", ...metricHeaders, "Raised in previous period"],
      ...data.marketplaces.map((m) => [m.name, ...metricRow(m), m.previousRaised]),
    ],
  }
}
