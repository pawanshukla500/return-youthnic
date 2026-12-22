// Pure rules of the Tracking page: months, delivery wording, the "needs attention" list. No React here, so a test can read them.

import type { ReturnTrackingItem, ReturnTrackingSummary, ReturnTrackingUpload } from "../../types"

/** The first month return tracking covers (server ROLLOUT_START). */
export const ROLLOUT_MONTH = "2026-11"
export const REPORT_OLD_DAYS = 3

/** Months from the rollout to the reference day, newest first. */
export function trackingMonths(refDay: string): string[] {
  const out: string[] = []
  let [year, month] = refDay.slice(0, 7).split("-").map(Number)
  while (`${year}-${String(month).padStart(2, "0")}` >= ROLLOUT_MONTH && out.length < 60) {
    out.push(`${year}-${String(month).padStart(2, "0")}`)
    if (--month === 0) { month = 12; year-- }
  }
  return out
}

export const monthLabel = (month: string) =>
  /^\d{4}-\d{2}$/.test(month) ? new Intl.DateTimeFormat("en-GB", { month: "long", year: "numeric", timeZone: "UTC" }).format(new Date(`${month}-01T00:00:00Z`)) : month || "—"

export const istDate = (value: string) => new Intl.DateTimeFormat("en-GB", { dateStyle: "medium", timeZone: "Asia/Kolkata" }).format(new Date(value))

export const isoDay = (value: string, addDays = 0) => {
  const date = new Date(`${value}T00:00:00Z`)
  date.setUTCDate(date.getUTCDate() + addDays)
  return new Intl.DateTimeFormat("en-GB", { dateStyle: "medium", timeZone: "UTC" }).format(date)
}

// Days from an imported report to the reference day, both as India dates.
export const reportAge = (reportAt: string, refDay: string) =>
  Math.round((Date.parse(refDay) - Date.parse(new Date(reportAt).toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" }))) / 86_400_000)
export const reportIsOld = (reportAt: string | null, refDay: string) => !reportAt || reportAge(reportAt, refDay) > REPORT_OLD_DAYS

export const deliverySource = (row: Pick<ReturnTrackingItem, "actualDeliverySource">) =>
  row.actualDeliverySource === "lmdo_last_modified_on" ? "Myntra LMDO" : row.actualDeliverySource || "Source not recorded"

/** The delivery column of a row: one chip and the evidence behind it. */
export function deliveryView(row: ReturnTrackingItem): { tone: "ok" | "warn" | "bad" | "info"; label: string; detail: string } {
  if (row.actualDeliveredAt) return { tone: "ok", label: "Delivered", detail: `${istDate(row.actualDeliveredAt)} · ${deliverySource(row)}` }
  if (row.firstReceiptAt) return { tone: "ok", label: "Delivered", detail: `${istDate(row.firstReceiptAt)} · warehouse scan` }
  if (row.deliveryState === "portal_delivered") return { tone: "info", label: "Portal says delivered", detail: "No delivery date. Verify before relying on it." }
  if (row.ageDays === null) return { tone: "warn", label: "Not delivered", detail: "No return date in the report" }
  if (row.ageDays > 120) return { tone: "bad", label: "Not delivered", detail: `Day ${row.ageDays}. The claim window has closed.` }
  if (row.ageDays >= 60) return { tone: "bad", label: "Not delivered", detail: `Day ${row.ageDays}. In the claim window.` }
  return { tone: "warn", label: "Not delivered", detail: `Day ${row.ageDays}. The claim window opens on day 60.` }
}

export type Alert = { key: string; tone: "bad" | "warn" | "info"; text: string; view?: string; action?: "upload" | "coverage" }

const plural = (n: number, one: string, many: string) => `${n.toLocaleString("en-IN")} ${n === 1 ? one : many}`

/**
 * What a person should look at now, most urgent first. Every line comes from numbers the page already has, so it cannot
 * disagree with the tiles: nothing is stored.
 */
export function buildAlerts(input: {
  summary: ReturnTrackingSummary | undefined
  reports: { marketplaceName: string; reportAt: string | null }[]
  refDay: string
  uploads: ReturnTrackingUpload[]
  accounts: { id: number; name: string }[]
  admin: boolean
}): Alert[] {
  const { summary, reports, refDay, uploads, accounts, admin } = input
  const out: Alert[] = []
  if (summary) {
    if (summary.claimDemand) out.push({ key: "claim", tone: "bad", view: "claimable", text: `${plural(summary.claimDemand, "return is", "returns are")} not delivered and can be claimed now.` })
    if (summary.claimDueSoon) out.push({ key: "due", tone: "bad", view: "claim_due_soon", text: `${plural(summary.claimDueSoon, "claim closes", "claims close")} within 7 days.` })
    if (summary.claimBlocked) out.push({ key: "blocked", tone: "warn", view: "claim_blocked", action: admin ? "coverage" : undefined,
      text: `${plural(summary.claimBlocked, "return is", "returns are")} in a claim window, but nobody has decided whether its warehouse is claimed.${admin ? "" : " Ask an administrator."}` })
    if (summary.opensSoon) out.push({ key: "soon", tone: "info", view: "tracking", text: `${plural(summary.opensSoon, "undelivered return reaches", "undelivered returns reach")} day 60 within 7 days.` })
  }
  for (const report of reports.filter((entry) => entry.reportAt && reportIsOld(entry.reportAt, refDay))) {
    out.push({ key: `old-${report.marketplaceName}`, tone: "warn", action: "upload",
      text: `${report.marketplaceName}: the newest report is from ${istDate(report.reportAt!)}. Later deliveries are not known here.` })
  }
  // A finished month with no report for an account is a hole that makes its returns look undelivered.
  const finished = trackingMonths(refDay).slice(1)
  for (const account of accounts) {
    const have = new Set(uploads.filter((upload) => upload.marketplaceId === account.id).map((upload) => upload.month))
    const missing = finished.filter((month) => !have.has(month))
    if (missing.length) out.push({ key: `missing-${account.id}`, tone: "warn", action: "upload", text: `${account.name} has no report for ${missing.map(monthLabel).join(", ")}.` })
  }
  return out
}
