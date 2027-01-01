// Claims overview analytics (GET /api/claims/analytics): one period against the period before it, a month-by-month
// trend and a marketplace split. A claim counts on the IST date it was raised; its outcome is as of now, in the four
// queue tabs (CLAIM_QUEUE_TAB_STATUSES): open (not filed), submitted (filed, awaiting the marketplace), approved,
// rejected. Register tickets from before the claims table count too, on their scan date, so the totals match the rest
// of the console (loadClaims in dashboard.ts). Every query takes the user's account scope.
//
// The statement is counted the other way, on the day each thing happened: filed (first status that proves it), approved,
// rejected and received (marked Paid, on the payout date), so one claim can show in several months. The dates come from
// the status history, so a decision is dated the day the app recorded it, and stays counted after the claim moves on
// (escalated, reclaim). Register tickets have free-form statuses, so their decision must still be the current one.

import type pg from "pg"
import { accountCondition, type AccountScope } from "./access.js"
import { CLAIM_QUEUE_TAB_STATUSES } from "./claims-service.js"
import {
  DEPARTMENTS,
  departmentMistakes,
  rejectionCategory,
  rejectionDepartment,
  rejectionReasons,
  rejectionText,
  type Department,
  type DepartmentMistakes,
  type RejectionReason,
} from "./claim-rejections.js"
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

/** One marketplace in one month, each column counted on the day it happened. */
export type ClaimStatementRow = {
  month: string
  marketplaceId: number
  name: string
  filed: number
  filedValue: number
  approved: number
  approvedValue: number
  rejected: number
  rejectedValue: number
  received: number
  receivedValue: number
}

export type RejectedClaim = {
  day: string
  marketplace: string
  claimId: number | null
  scanId: number | null
  orderId: string
  awb: string
  ticket: string
  value: number
  text: string
  reason: string
  /** Who made the mistake: what a person set for this claim, else the default for its reason. */
  department: Department
  /** Marked resolved after it was last rejected, so a second rejection comes back to be checked. */
  resolved: boolean
  note: string
}

export type ClaimAnalytics = {
  range: ClaimAnalyticsRange
  marketplaceId: number | null
  current: ClaimMetrics
  previous: ClaimMetrics
  /** Oldest first, every month present (zero-filled), ending with the month of range.to. */
  months: (ClaimMetrics & { month: string })[]
  marketplaces: (ClaimMetrics & { marketplaceId: number; name: string; previousRaised: number })[]
  /** Newest month first, then marketplace order; only months and marketplaces with something to show. */
  statement: ClaimStatementRow[]
  /** Claims approved in the period that are not marked Paid, and those approved with no amount recorded. */
  unpaid: { count: number; value: number; withoutAmount: number }
  rejectionReasons: RejectionReason[]
  /** The period's rejected claims, newest first. */
  rejectedClaims: RejectedClaim[]
  /** The same claims by the department responsible, the most unchecked first. */
  departments: DepartmentMistakes[]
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

// Every claim in scope with its IST days, queue bucket and amounts. Pushes its parameters onto `params`.
function allClaimsCte(scope: AccountScope, params: unknown[]): string {
  const modern = accountCondition(scope, "c.marketplace_id", params)
  const legacy = accountCondition(scope, "er.marketplace_id", params)
  const list = (values: readonly string[]) => {
    params.push([...values])
    return `$${params.length}::text[]`
  }
  const open = list(CLAIM_QUEUE_TAB_STATUSES.open)
  const submitted = list(CLAIM_QUEUE_TAB_STATUSES.submitted)
  const approved = list(CLAIM_QUEUE_TAB_STATUSES.approved)
  const rejected = list(CLAIM_QUEUE_TAB_STATUSES.rejected)
  // Statuses that prove a claim was filed. Rejected does not: a claim refused outright never got a ticket.
  const filed = list(["submitted", "under_review", "approved", "reconciled", "paid"])
  const day = (value: string) => `((${value}) AT TIME ZONE 'Asia/Kolkata')::date`
  return `
    WITH all_claims AS (
      SELECT c.marketplace_id, c.id AS claim_id, c.receipt_scan_id,
             ${day("c.created_at")} AS day,
             CASE WHEN c.status = ANY(${open}) THEN 'open'
                  WHEN c.status = ANY(${submitted}) THEN 'submitted'
                  WHEN c.status = ANY(${approved}) THEN 'approved'
                  WHEN c.status = ANY(${rejected}) THEN 'rejected' END AS bucket,
             COALESCE(NULLIF(c.claim_amount, 0), c.total_price_snapshot, 0) AS claim_value,
             COALESCE(c.approved_amount, 0) AS approved_value,
             CASE WHEN c.status = 'paid' THEN COALESCE(c.paid_amount, 0) ELSE 0 END AS recovered_value,
             ${day(`COALESCE(h.filed_at, CASE WHEN c.status = ANY(${filed}) OR (c.status = 'rejected' AND t.ticket_code !~* '^(CLM|NULL)-') THEN c.created_at END)`)} AS filed_day,
             ${day(`COALESCE(h.approved_at, CASE WHEN c.status = ANY(${approved}) THEN c.updated_at END)`)} AS approved_day,
             ${day(`COALESCE(h.rejected_at, CASE WHEN c.status = ANY(${rejected}) THEN c.updated_at END)`)} AS rejected_day, h.rejected_at,
             CASE WHEN c.status = 'paid' THEN COALESCE(c.payout_date, ${day("COALESCE(h.paid_at, c.updated_at)")}) END AS paid_day,
             COALESCE(NULLIF(c.spf_ticket_number, ''), t.ticket_code, '') AS ticket_code,
             t.rejection_reason AS ticket_reason, h.rejected_reason AS history_reason, c.remarks
      FROM claims c
      LEFT JOIN LATERAL (
        SELECT min(x.changed_at) FILTER (WHERE x.to_status = ANY(${filed})) AS filed_at,
               min(x.changed_at) FILTER (WHERE x.to_status = ANY(${approved})) AS approved_at,
               -- The last time it became rejected: a later note on a rejected claim does not move the day.
               max(x.changed_at) FILTER (WHERE x.to_status = ANY(${rejected}) AND x.from_status IS DISTINCT FROM x.to_status) AS rejected_at,
               min(x.changed_at) FILTER (WHERE x.to_status = 'paid') AS paid_at,
               (array_agg(x.reason ORDER BY x.id DESC) FILTER (WHERE x.to_status = ANY(${rejected})))[1] AS rejected_reason
        FROM claim_status_history x WHERE x.claim_id = c.id
      ) h ON true
      LEFT JOIN LATERAL (
        SELECT ct.ticket_code, ct.rejection_reason FROM claim_tickets ct
        WHERE ct.receipt_scan_id = c.receipt_scan_id ORDER BY ct.id DESC LIMIT 1
      ) t ON true
      WHERE ${modern}
      UNION ALL
      SELECT er.marketplace_id, NULL::int, ct.receipt_scan_id,
             ${day("rs.scanned_at")},
             CASE ct.status WHEN 'Approved' THEN 'approved' WHEN 'Rejected' THEN 'rejected' WHEN 'Draft' THEN 'open' ELSE 'submitted' END,
             0, 0, 0,
             ${day("CASE WHEN h.changes = 0 AND ct.status <> 'Draft' THEN rs.scanned_at ELSE h.filed_at END")},
             CASE WHEN ct.status = 'Approved' THEN ${day("COALESCE(h.approved_at, ct.updated_at)")} END,
             CASE WHEN ct.status = 'Rejected' THEN ${day("COALESCE(h.rejected_at, ct.updated_at)")} END,
             CASE WHEN ct.status = 'Rejected' THEN h.rejected_at END,
             NULL::date, ct.ticket_code, ct.rejection_reason, h.rejected_reason, ''
      FROM claim_tickets ct
      JOIN receipt_scans rs ON rs.id = ct.receipt_scan_id
      JOIN expected_returns er ON er.id = rs.expected_return_id
      LEFT JOIN LATERAL (
        SELECT count(*) AS changes,
               min(x.changed_at) FILTER (WHERE x.to_status IN ('Raised', 'Review', 'Approved')) AS filed_at,
               min(x.changed_at) FILTER (WHERE x.to_status = 'Approved') AS approved_at,
               max(x.changed_at) FILTER (WHERE x.to_status = 'Rejected' AND x.from_status IS DISTINCT FROM x.to_status) AS rejected_at,
               (array_agg(x.reason ORDER BY x.id DESC) FILTER (WHERE x.to_status = 'Rejected'))[1] AS rejected_reason
        FROM claim_ticket_history x WHERE x.claim_ticket_id = ct.id
      ) h ON true
      WHERE ${legacy} AND NOT EXISTS (SELECT 1 FROM claims cx WHERE cx.receipt_scan_id = ct.receipt_scan_id)
    )`
}

// One row per (month, marketplace) from the per-kind totals, keeping the query's order.
export function statementFromEvents(rows: Record<string, unknown>[]): Pick<ClaimAnalytics, "statement" | "unpaid"> {
  const byKey = new Map<string, ClaimStatementRow>()
  const unpaid = { count: 0, value: 0, withoutAmount: 0 }
  for (const row of rows) {
    const kind = String(row.kind)
    const n = Number(row.n || 0)
    const amount = Number(row.amount || 0)
    if (kind === "unpaid") {
      unpaid.count += n
      unpaid.value = Math.round((unpaid.value + amount) * 100) / 100
      continue
    }
    if (kind === "no_amount") {
      unpaid.withoutAmount += n
      continue
    }
    const key = `${row.month}:${row.marketplace_id}`
    const entry = byKey.get(key) ?? {
      month: String(row.month), marketplaceId: Number(row.marketplace_id), name: String(row.name || ""),
      filed: 0, filedValue: 0, approved: 0, approvedValue: 0, rejected: 0, rejectedValue: 0, received: 0, receivedValue: 0,
    }
    if (kind === "filed" || kind === "approved" || kind === "rejected" || kind === "received") {
      entry[kind] = n
      entry[`${kind}Value`] = amount
    }
    byKey.set(key, entry)
  }
  return { statement: [...byKey.values()], unpaid }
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

  const [periods, months, markets, events, rejections] = await Promise.all([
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
    query((params, cte) => {
      const mp = bind(params, marketplaceId)
      const from = bind(params, range.from)
      const to = bind(params, range.to)
      return `${cte}
        SELECT to_char(e.day, 'YYYY-MM') AS month, m.id AS marketplace_id, m.name, e.kind,
               COUNT(*)::int AS n, COALESCE(SUM(e.amount), 0)::numeric(14,2) AS amount
        FROM all_claims a
        JOIN marketplaces m ON m.id = a.marketplace_id
        CROSS JOIN LATERAL (VALUES
          ('filed', a.filed_day, a.claim_value),
          ('approved', a.approved_day, a.approved_value),
          ('rejected', a.rejected_day, a.claim_value),
          ('received', a.paid_day, a.recovered_value),
          ('unpaid', CASE WHEN a.paid_day IS NULL AND a.bucket IS DISTINCT FROM 'rejected' THEN a.approved_day END, a.approved_value),
          ('no_amount', CASE WHEN a.approved_value = 0 AND a.bucket IS DISTINCT FROM 'rejected' THEN a.approved_day END, 0)
        ) AS e(kind, day, amount)
        WHERE e.day BETWEEN ${from}::date AND ${to}::date AND (${mp}::int IS NULL OR m.id = ${mp}::int)
        GROUP BY 1, m.id, m.name, m.sort_order, e.kind
        ORDER BY 1 DESC, m.sort_order, m.id`
    }),
    query((params, cte) => {
      const mp = bind(params, marketplaceId)
      const from = bind(params, range.from)
      const to = bind(params, range.to)
      return `${cte}
        SELECT to_char(a.rejected_day, 'YYYY-MM-DD') AS day, m.name, a.claim_id, a.receipt_scan_id, a.claim_value, a.ticket_code,
               a.ticket_reason, a.history_reason, a.remarks, er.order_number, er.tracking_id,
               rv.department AS review_department, rv.note AS review_note,
               COALESCE(rv.resolved_at >= a.rejected_at, (rv.resolved_at AT TIME ZONE 'Asia/Kolkata')::date >= a.rejected_day, false) AS resolved
        FROM all_claims a
        JOIN marketplaces m ON m.id = a.marketplace_id
        LEFT JOIN receipt_scans rs ON rs.id = a.receipt_scan_id
        LEFT JOIN expected_returns er ON er.id = rs.expected_return_id
        LEFT JOIN claim_mistake_reviews rv
          ON rv.receipt_scan_id = a.receipt_scan_id OR (a.receipt_scan_id IS NULL AND rv.claim_id = a.claim_id)
        WHERE a.rejected_day BETWEEN ${from}::date AND ${to}::date AND (${mp}::int IS NULL OR a.marketplace_id = ${mp}::int)
        ORDER BY a.rejected_day DESC, a.claim_id DESC`
    }),
  ])

  const rejectedClaims: RejectedClaim[] = rejections.rows.map((row) => {
    const text = rejectionText({ ticketReason: row.ticket_reason, historyReason: row.history_reason, remarks: row.remarks })
    const reason = rejectionCategory(text)
    return {
      day: String(row.day),
      marketplace: String(row.name || ""),
      claimId: row.claim_id ? Number(row.claim_id) : null,
      scanId: row.receipt_scan_id ? Number(row.receipt_scan_id) : null,
      orderId: String(row.order_number || ""),
      awb: String(row.tracking_id || ""),
      ticket: String(row.ticket_code || ""),
      value: Number(row.claim_value || 0),
      text,
      reason,
      department: DEPARTMENTS.find((name) => name === row.review_department) ?? rejectionDepartment(reason),
      resolved: row.resolved === true,
      note: String(row.review_note || ""),
    }
  })

  const byMonth = new Map(months.rows.map((row) => [String(row.month), row]))
  const { statement, unpaid } = statementFromEvents(events.rows)
  return {
    statement,
    unpaid,
    rejectionReasons: rejectionReasons(rejectedClaims),
    rejectedClaims,
    departments: departmentMistakes(rejectedClaims),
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

// The Excel report (GET /api/claims/analytics/export): the period against the previous one, marketplace by month (by
// event date), rejection reasons and the rejected claims, then the trend and marketplace split by raised date.
// Plain rows of values; the route writes the workbook.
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
      ["Counted by", "this sheet, Month by month and By marketplace: the date each claim was raised, outcomes as of the download. Marketplace by month, Rejection reasons, By department and Rejected claims: the date each step was recorded."],
      [],
      ["Metric", "This period", "Previous period", "Change", "Change %"],
      ...summaryRows,
    ],
    "Marketplace by month": [
      ["Month", "Marketplace", "Filed (claims)", "Filed value (INR)", "Approved (claims)", "Approved amount (INR)",
        "Rejected (claims)", "Rejected value (INR)", "Received (claims)", "Received (INR)"],
      ...data.statement.map((r) => [r.month, r.name, r.filed, r.filedValue, r.approved, r.approvedValue, r.rejected, r.rejectedValue, r.received, r.receivedValue]),
    ],
    "Rejection reasons": [
      ["Reason", "Claims", "Share %", "Claim value (INR)", "Marketplace wording (most common)"],
      ...data.rejectionReasons.map((r) => [r.reason, r.count, Math.round((r.count / data.rejectedClaims.length) * 1000) / 10, r.value, r.example]),
    ],
    "By department": [
      ["Department", "Rejected claims", "Claim value (INR)", "To check", "Resolved", "Reasons"],
      ...data.departments.map((d) => [d.department, d.count, d.value, d.open, d.resolved, d.reasons.map((r) => `${r.reason}: ${r.count}`).join("; ")]),
    ],
    "Rejected claims": [
      ["Rejected on", "Marketplace", "Claim ID", "Order ID", "AWB", "Ticket", "Claim value (INR)", "Reason", "Marketplace wording",
        "Department", "Status", "Note"],
      ...data.rejectedClaims.map((c) => [c.day, c.marketplace, c.claimId ?? "Register ticket", c.orderId, c.awb, c.ticket, c.value, c.reason, c.text,
        c.department, c.resolved ? "Resolved" : "To check", c.note]),
    ],
    "Month by month": [["Month raised", ...metricHeaders], ...data.months.map((m) => [m.month, ...metricRow(m)])],
    "By marketplace": [
      ["Marketplace", ...metricHeaders, "Raised in previous period"],
      ...data.marketplaces.map((m) => [m.name, ...metricRow(m), m.previousRaised]),
    ],
  }
}
