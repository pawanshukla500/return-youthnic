// Pure rules for the claims overview (ClaimsOverview.tsx): the period presets, how a change is worded and toned, the
// chart scale and the Indian number formats. The server owns the comparison period (server/claim-analytics.ts).

import type { ClaimMetrics, ClaimStatementRow } from "../../types"

export type PeriodPreset = "this_month" | "last_month" | "last_3_months" | "last_6_months" | "last_12_months" | "custom"

export const PERIOD_PRESETS: { key: PeriodPreset; label: string }[] = [
  { key: "this_month", label: "This month" },
  { key: "last_month", label: "Last month" },
  { key: "last_3_months", label: "Last 3 months" },
  { key: "last_6_months", label: "Last 6 months" },
  { key: "last_12_months", label: "Last 12 months" },
  { key: "custom", label: "Custom" },
]

/** Today's date in India, yyyy-mm-dd, whatever the PC's own time zone. */
export function todayIst(now = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(now)
}

const iso = (date: Date) => date.toISOString().slice(0, 10)

/** "This month" runs to today; "Last N months" are the N whole months before this one. */
export function presetRange(preset: Exclude<PeriodPreset, "custom">, today: string): { from: string; to: string } {
  const [year, month] = today.split("-").map(Number)
  if (preset === "this_month") return { from: iso(new Date(Date.UTC(year, month - 1, 1))), to: today }
  const count = preset === "last_month" ? 1 : preset === "last_3_months" ? 3 : preset === "last_6_months" ? 6 : 12
  return { from: iso(new Date(Date.UTC(year, month - 1 - count, 1))), to: iso(new Date(Date.UTC(year, month - 1, 0))) }
}

const COUNT = new Intl.NumberFormat("en-IN")
const INR = new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR", maximumFractionDigits: 0 })

export const formatCount = (value: number) => COUNT.format(value)
export const formatInr = (value: number) => INR.format(Math.round(value))
export const formatRate = (value: number | null) => (value === null ? "—" : `${value.toFixed(1)}%`)

const DAY = new Intl.DateTimeFormat("en-IN", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" })
const MONTH = new Intl.DateTimeFormat("en-IN", { month: "short", year: "numeric", timeZone: "UTC" })
const MONTH_SHORT = new Intl.DateTimeFormat("en-IN", { month: "short", timeZone: "UTC" })

export function formatDay(day: string): string {
  return DAY.format(new Date(`${day}T00:00:00Z`))
}

export function formatRange(from: string, to: string): string {
  return from === to ? formatDay(from) : `${formatDay(from)} – ${formatDay(to)}`
}

export function monthLabel(month: string, short = false): string {
  return (short ? MONTH_SHORT : MONTH).format(new Date(`${month}-01T00:00:00Z`))
}

// Which way is good: more approvals and money recovered are good, more rejections and unfiled claims are bad, and the
// rest (how many were raised or filed, their value) only describe volume.
export type MetricKey = keyof Omit<ClaimMetrics, "approvedValue">
const GOOD_WHEN_UP: Partial<Record<MetricKey, boolean>> = { approved: true, approvalRate: true, recoveredValue: true, rejected: false, open: false }

export type Change = { text: string; direction: "up" | "down" | "flat"; tone: "good" | "bad" | "neutral" }

/** How a metric moved against the previous period, in words a tile can show. */
export function metricChange(key: MetricKey, now: number | null, before: number | null): Change {
  if (now === null || before === null) return { text: "No decisions to compare", direction: "flat", tone: "neutral" }
  const diff = Math.round((now - before) * 10) / 10
  if (diff === 0) return { text: "No change", direction: "flat", tone: "neutral" }
  const direction = diff > 0 ? "up" : "down"
  const good = GOOD_WHEN_UP[key]
  const tone = good === undefined ? "neutral" : (diff > 0) === good ? "good" : "bad"
  const sign = diff > 0 ? "+" : "−"
  const size = Math.abs(diff)
  if (key === "approvalRate") return { text: `${sign}${size.toFixed(1)} pts`, direction, tone }
  const amount = key === "claimValue" || key === "recoveredValue" ? formatInr(size) : formatCount(size)
  if (before === 0) return { text: `${sign}${amount} (new)`, direction, tone }
  return { text: `${sign}${amount} (${sign}${Math.round((size / Math.abs(before)) * 100)}%)`, direction, tone }
}

/** A clean top for the chart's axis (1, 2 or 5 times a power of ten) and its three ticks. */
export function chartScale(maxValue: number): { max: number; ticks: number[] } {
  if (maxValue <= 0) return { max: 4, ticks: [0, 2, 4] }
  const magnitude = 10 ** Math.floor(Math.log10(maxValue))
  let max = [1, 1.5, 2, 3, 4, 5, 6, 8, 10].map((f) => f * magnitude).filter(Number.isInteger).find((top) => top >= maxValue) ?? 10 * magnitude
  if (max % 2) max += 1 // an even top keeps the middle tick a whole number
  return { max, ticks: [0, max / 2, max] }
}

/** The four outcomes in chart order (bottom of a column first); these colours passed the palette validator. */
export const OUTCOMES: { key: "approved" | "submitted" | "open" | "rejected"; label: string; color: string; hint: string }[] = [
  { key: "approved", label: "Approved", color: "#1baf7a", hint: "Approved, reconciled or paid" },
  { key: "submitted", label: "Claim submitted", color: "#2a78d6", hint: "Filed with the marketplace, waiting for its decision" },
  { key: "open", label: "Open", color: "#eda100", hint: "Not filed yet: with the bot, or a person must file it" },
  { key: "rejected", label: "Rejected", color: "#e34948", hint: "Rejected by the marketplace" },
]

const STATEMENT_KEYS = ["filed", "filedValue", "approved", "approvedValue", "rejected", "rejectedValue", "received", "receivedValue"] as const

function addRows(month: string, name: string, rows: ClaimStatementRow[]): ClaimStatementRow {
  const total: ClaimStatementRow = { month, marketplaceId: 0, name, filed: 0, filedValue: 0, approved: 0, approvedValue: 0, rejected: 0, rejectedValue: 0, received: 0, receivedValue: 0 }
  for (const row of rows) for (const key of STATEMENT_KEYS) total[key] += row[key]
  return total
}

/** The statement's table rows: a subtotal after each month that has several marketplaces, then a total over several months. */
export function statementTable(rows: ClaimStatementRow[]): ClaimStatementRow[] {
  const months = [...new Set(rows.map((row) => row.month))]
  const table = months.flatMap((month) => {
    const own = rows.filter((row) => row.month === month)
    return own.length > 1 ? [...own, addRows(month, "All marketplaces", own)] : own
  })
  return months.length > 1 ? [...table, addRows("", "All months", rows)] : table
}

// The same list as server/claim-rejections.ts (the server refuses anything else; a test keeps the two alike).
export const DEPARTMENTS = ["Forward Team", "Return Team", "Courier", "Marketplace", "Not decided"]
