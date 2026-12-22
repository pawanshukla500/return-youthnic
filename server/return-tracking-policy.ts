// The claim policy of each tracked marketplace, in one place. SQL (return-tracking.ts EVALUATED), the claim lifecycle,
// the guides and the exports all read these numbers; nothing else repeats them.
//
// Days are India calendar days, day 0 being the return's event date: Myntra return/RTO date, AJIO Return Created Date,
// Flipkart Return Approved date.

export type TrackingProfileId = "myntra" | "ajio" | "flipkart"

export type TrackingProfile = {
  id: TrackingProfileId
  label: string
  /** upload_batches.report_kind */
  reportKind: string
  matches: RegExp
  /** Worksheet of an .xlsx report; Myntra uploads a CSV. */
  sheet: string | null
  openDay: number
  closeDay: number
  /** Days after the portal's delivery date to dispute a delivery we never received. Null: no confirmed rule. */
  disputeDays: number | null
  /** A not-delivered claim needs a portal status a person checked (the report's status cannot say "Return Approved"). */
  needsVerifiedStatus: boolean
  policyVersion: string
  /** What one claim covers. */
  claimSubject: "order" | "return_order" | "order_item"
  eventDateLabel: string
}

export const TRACKING_PROFILES: Record<TrackingProfileId, TrackingProfile> = {
  myntra: {
    id: "myntra", label: "Myntra", reportKind: "myntra_returns_tracking", matches: /myntra/i, sheet: null,
    openDay: 60, closeDay: 120, disputeDays: null, needsVerifiedStatus: false, policyVersion: "myntra-spf-v5.1-2026-09-16",
    claimSubject: "order", eventDateLabel: "Return Created",
  },
  ajio: {
    id: "ajio", label: "AJIO Dropship", reportKind: "ajio_dropship_returns", matches: /ajio/i, sheet: "DropShipRtvReports",
    openDay: 60, closeDay: 90, disputeDays: 7, needsVerifiedStatus: false, policyVersion: "ajio-dropship-spf-2026-12",
    claimSubject: "return_order", eventDateLabel: "Return Created",
  },
  flipkart: {
    id: "flipkart", label: "Flipkart", reportKind: "flipkart_returns_tracking", matches: /flipkart/i, sheet: "Returns",
    openDay: 60, closeDay: 120, disputeDays: null, needsVerifiedStatus: true, policyVersion: "flipkart-spf-2026-12",
    claimSubject: "order_item", eventDateLabel: "Return Approved",
  },
}

export const TRACKING_PROFILE_LIST = Object.values(TRACKING_PROFILES)

export const trackingProfileFor = (accountName: string): TrackingProfile | null =>
  TRACKING_PROFILE_LIST.find((profile) => profile.matches.test(accountName)) ?? null

/** Portal statuses a person can confirm on the marketplace. Only the first two let a not-delivered claim be prepared. */
export const VERIFIED_PORTAL_STATUSES = ["Return Approved", "Expect Physical Delivery", "Delivered", "Cancelled", "Refused at delivery"] as const

/** AJIO inspection claims (short, empty box, partial, different brand, damaged) close 72 hours after delivery. */
export const AJIO_INSPECTION_HOURS = 72
export const ajioInspectionDeadline = (deliveredAt: string | Date): string =>
  new Date(new Date(deliveredAt).getTime() + AJIO_INSPECTION_HOURS * 3_600_000).toISOString()

/** An AJIO ticket's format has not been confirmed, so any plain reference is accepted and nothing more is assumed. */
export const isPlainTicketReference = (value: string): boolean => /^[A-Za-z0-9][A-Za-z0-9\-_/]{2,49}$/.test(value)

/** Review reasons that stop an AJIO or Flipkart claim until a person has looked. The text before ':' is compared. */
export const MARKET_BLOCKING_REASONS = [
  "missing_effective_date", "future_date", "invalid_delivered_date", "future_delivered_date", "delivered_before_return_created",
  "unsafe_identifier", "identity_duplicate", "sku_changed", "zero_qty_in_newer_report", "delivery_evidence_withdrawn",
]
