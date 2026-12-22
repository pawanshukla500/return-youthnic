// Return Tracking Engine for Myntra EJ/VB: report parsing (header aliases, strict dates, full-digit IDs),
// transactional import with provenance, account-scoped scan reconciliation, SPF Policy v5.1 aging in IST, and the
// SPF claim draft/submit lifecycle.
//
// Rule 1: every query that reads or changes tracking data binds the allowed marketplace IDs.

import { createHash } from "node:crypto"
import type pg from "pg"
import { istDay } from "./dates.js"
import { formatUploadLabel } from "./format.js"
import { importProfiles } from "./import-profiles.js"
import { startFollowUp } from "./claim-follow-up-service.js"
import { ajioInspectionDeadline, MARKET_BLOCKING_REASONS, TRACKING_PROFILE_LIST, TRACKING_PROFILES, type TrackingProfileId } from "./return-tracking-policy.js"

export type Queryable = {
  query(text: string, values?: unknown[]): Promise<{ rows: any[]; rowCount?: number | null }>
}

export const REPORT_KIND = "myntra_returns_tracking"
export const HEADER_MAP_VERSION = "myntra-returns.v1"
export const SPF_POLICY_VERSION = "myntra-spf-v5.1-2026-09-16"
export const ROLLOUT_START = "2026-11-01"
export const EXPIRING_SOON_DAYS = 20

export type StoredReturnType = "Courier Return" | "Customer Return" | "Replacement" | "Self Ship" | "Other"

// ---------------------------------------------------------------------------------------------------------------
// Header mapping
// ---------------------------------------------------------------------------------------------------------------

export function normalizeHeader(header: string): string {
  return header
    .replace(/^\uFEFF/, "")
    .trim()
    .toLowerCase()
    .replace(/[\s_-]+/g, "_")
}

// Canonical field -> approved header names (normalized). Versioned by HEADER_MAP_VERSION.
export const HEADER_ALIASES: Record<string, string[]> = {
  seller_id: ["seller_id"],
  warehouse_id: ["warehouse_id"],
  partner_warehouse_code: ["partner_warehouse_code"],
  model: ["model"],
  brand: ["brand"],
  type: ["type"],
  return_created_date: ["return_created_date", "return_created_on"],
  order_rto_date: ["order_rto_date"],
  order_id: ["order_id"],
  order_line_id: ["order_line_id", "order_item_id"],
  return_id: ["return_id"],
  seller_order_id: ["seller_order_id"],
  order_group_id: ["order_group_id"],
  exchange_id: ["exchange_id"],
  store_packet_id: ["store_packet_id"],
  seller_packet_id_fk: ["seller_packet_id_fk"],
  return_tracking_number: ["return_tracking_number", "return_awb_no", "return_awb_number", "return_awb"],
  forward_tracking_number: ["forward_tracking_number", "forward_awb_no", "forward_awb_number", "forward_awb"],
  seller_sku_code: ["seller_sku_code"],
  myntra_sku_code: ["myntra_sku_code"],
  sku_id: ["sku_id"],
  style_id: ["style_id"],
  quantity: ["quantity", "qty"],
  status: ["status"],
  return_status: ["return_status"],
  return_mode: ["return_mode"],
  return_reason: ["return_reason"],
  order_created_date: ["order_created_date"],
  inscanned_on: ["inscanned_on"],
  fmpu_date: ["fmpu_date"],
  order_delivered_date: ["order_delivered_date"],
  refunded_date: ["refunded_date"],
  is_refunded: ["is_refunded"],
  lmdo_status: ["lmdo_status"],
  lmdo_last_modified_on: ["lmdo_last_modified_on"],
  master_bag_id: ["master_bag_id"],
  gatepass_id: ["gatepass_id"],
  gatepass_status: ["gatepass_status"],
  gatepass_type: ["gatepass_type"],
  gatepass_lastmodified: ["gatepass_lastmodified"],
}

const ALWAYS_REQUIRED = ["seller_id", "type", "order_id", "order_line_id", "quantity"]

export type HeaderMapResult = {
  map: Record<string, number> // canonical -> column index
  mapping: { header: string; canonical: string | null }[]
  unknownColumns: string[]
  errors: string[]
}

export function mapHeaders(headers: string[], overrides: Record<string, string> = {}): HeaderMapResult {
  const lookup = new Map<string, string[]>()
  for (const [canonical, aliases] of Object.entries(HEADER_ALIASES)) {
    for (const alias of aliases) lookup.set(alias, [...(lookup.get(alias) || []), canonical])
  }
  const errors: string[] = []
  for (const [header, canonical] of Object.entries(overrides)) {
    if (!HEADER_ALIASES[canonical]) errors.push(`Header override "${header}" names an unknown field "${canonical}".`)
    else lookup.set(normalizeHeader(header), [canonical])
  }
  const map: Record<string, number> = {}
  const mapping: HeaderMapResult["mapping"] = []
  const unknownColumns: string[] = []
  headers.forEach((header, index) => {
    const targets = lookup.get(normalizeHeader(header)) || []
    if (targets.length > 1) {
      errors.push(`Header "${header}" is ambiguous: it could mean ${targets.join(" or ")}.`)
      mapping.push({ header, canonical: null })
      return
    }
    const canonical = targets[0] || null
    mapping.push({ header, canonical })
    if (!canonical) {
      if (normalizeHeader(header)) unknownColumns.push(header)
      return
    }
    if (map[canonical] !== undefined) {
      errors.push(`Headers "${headers[map[canonical]]}" and "${header}" both map to ${canonical}.`)
      return
    }
    map[canonical] = index
  })
  const missing = ALWAYS_REQUIRED.filter((c) => map[c] === undefined)
  if (missing.length) errors.push(`Missing required columns: ${missing.join(", ")}.`)
  return { map, mapping, unknownColumns, errors }
}

// ---------------------------------------------------------------------------------------------------------------
// CSV reading (RFC 4180 quoting, escaped quotes, embedded newlines, UTF-8 BOM)
// ---------------------------------------------------------------------------------------------------------------

export type CsvRecord = { cells: string[]; line: number }

export function parseCsv(content: string): { records: CsvRecord[]; error: string | null } {
  const text = content.replace(/^\uFEFF/, "")
  const records: CsvRecord[] = []
  let row: string[] = []
  let field = ""
  let inQuotes = false
  let line = 1
  let rowLine = 1
  const endRow = () => {
    row.push(field)
    if (row.some((c) => c.trim() !== "")) records.push({ cells: row, line: rowLine })
    row = []
    field = ""
  }
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"'
          i++
        } else inQuotes = false
      } else {
        if (ch === "\n") line++
        field += ch
      }
    } else if (ch === '"' && field === "") inQuotes = true
    else if (ch === ",") {
      row.push(field)
      field = ""
    } else if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && text[i + 1] === "\n") i++
      endRow()
      line++
      rowLine = line
    } else field += ch
  }
  if (inQuotes) return { records, error: `Malformed CSV: a quoted field starting on line ${rowLine} is never closed.` }
  if (field !== "" || row.length) endRow()
  return { records, error: null }
}

// Kept for callers of the older API.
export function parseCsvRows(content: string): string[][] {
  return parseCsv(content).records.map((r) => r.cells.map((c) => c.trim()))
}

// ---------------------------------------------------------------------------------------------------------------
// Dates and identifiers
// ---------------------------------------------------------------------------------------------------------------

export type DateParse = { value: string | null; status: "ok" | "empty" | "sentinel" | "invalid" | "ambiguous" }

function isCalendarDate(y: number, m: number, d: number): boolean {
  const dt = new Date(Date.UTC(y, m - 1, d))
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d
}

const pad = (n: number) => String(n).padStart(2, "0")

// Portal date-only values. YYYY-MM-DD (optionally with a time part) is strict; slash dates are accepted only when
// the caller has verified the source profile as M/D/YYYY. 1970-01-01 in any form is an empty placeholder.
export function parsePortalDate(raw: string | null | undefined, opts: { slashFormat?: "mdy" } = {}): DateParse {
  const s = String(raw ?? "").trim()
  if (!s) return { value: null, status: "empty" }
  if (/^0000-00-00/.test(s)) return { value: null, status: "sentinel" }
  const iso = s.match(/^(\d{4})-(\d{2})-(\d{2})(?:[ T]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/)
  if (iso) {
    const [y, m, d] = [Number(iso[1]), Number(iso[2]), Number(iso[3])]
    if (y === 1970 && m === 1 && d === 1) return { value: null, status: "sentinel" }
    return isCalendarDate(y, m, d) ? { value: `${iso[1]}-${iso[2]}-${iso[3]}`, status: "ok" } : { value: null, status: "invalid" }
  }
  const slash = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:\s+\d{1,2}:\d{2}(?::\d{2})?(?:\s*[AP]M)?)?$/i)
  if (slash) {
    const [a, b, y] = [Number(slash[1]), Number(slash[2]), Number(slash[3])]
    if (y === 1970 && a === 1 && b === 1) return { value: null, status: "sentinel" }
    if (opts.slashFormat !== "mdy") return { value: null, status: "ambiguous" }
    return isCalendarDate(y, a, b) ? { value: `${y}-${pad(a)}-${pad(b)}`, status: "ok" } : { value: null, status: "invalid" }
  }
  return { value: null, status: "invalid" }
}

// Portal timestamps such as lmdo_last_modified_on. A value without a zone is read as IST. Slash dates follow the same
// rule as parsePortalDate: read only when the source profile was confirmed as M/D/YYYY.
export function parsePortalTimestamp(raw: string | null | undefined, opts: { slashFormat?: "mdy" } = {}): string | null {
  let s = String(raw ?? "").trim()
  const slash = opts.slashFormat === "mdy" && s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?(?:\s*([AP])M)?)?$/i)
  if (slash) {
    const [, month, day, year, hour = "0", minute = "00", second = "00", half = ""] = slash
    const hours = half ? (Number(hour) % 12) + (half.toUpperCase() === "P" ? 12 : 0) : Number(hour)
    s = `${year}-${pad(Number(month))}-${pad(Number(day))} ${pad(hours)}:${minute}:${second}`
  }
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?)?\s*(Z|[+-]\d{2}:?\d{2})?$/)
  if (!m || (m[1] === "1970" && m[2] === "01" && m[3] === "01")) return null
  if (!isCalendarDate(Number(m[1]), Number(m[2]), Number(m[3]))) return null
  const zone = m[7] ? (m[7] === "Z" ? "Z" : m[7].replace(/^([+-]\d{2})(\d{2})$/, "$1:$2")) : "+05:30"
  const iso = `${m[1]}-${m[2]}-${m[3]}T${m[4] || "00"}:${m[5] || "00"}:${m[6] || "00"}${zone}`
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? null : d.toISOString()
}

export type IdParse = { value: string; status: "ok" | "empty" | "sci_expanded" | "unsafe" }

// Identifiers stay text. Scientific notation in the source is expanded only when every digit is present
// (1.23456789012E+11 -> 123456789012); rounded forms such as 1E+11 or 6.1E+09 are unsafe.
export function normalizeIdentifier(raw: string | null | undefined): IdParse {
  const s = String(raw ?? "").trim()
  if (!s) return { value: "", status: "empty" }
  const sci = s.match(/^\+?(\d)(?:\.(\d+))?[eE]\+?(\d+)$/)
  if (sci) {
    const digits = sci[1] + (sci[2] || "")
    return digits.length === Number(sci[3]) + 1 ? { value: digits, status: "sci_expanded" } : { value: s, status: "unsafe" }
  }
  if (/^\d+\.\d+$/.test(s)) return { value: s, status: "unsafe" }
  return { value: s, status: "ok" }
}

export function normalizeAwb(raw: string | null | undefined): IdParse {
  const id = normalizeIdentifier(raw)
  return { ...id, value: id.value.replace(/\s+/g, "").toUpperCase() }
}

export function daysBetween(fromIso: string, toIso: string): number {
  return Math.round((Date.parse(`${toIso.slice(0, 10)}T00:00:00Z`) - Date.parse(`${fromIso.slice(0, 10)}T00:00:00Z`)) / 86_400_000)
}

export function addDaysIso(dateIso: string, days: number): string {
  return new Date(Date.parse(`${dateIso.slice(0, 10)}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10)
}

export function istToday(now: Date = new Date()): string {
  return istDay(now)
}

// ---------------------------------------------------------------------------------------------------------------
// SPF Policy v5.1 aging. Mirrors SQL return_tracking_spf_status() in schema-return-tracking.sql.
// ---------------------------------------------------------------------------------------------------------------

export type SpfStatus =
  | "awaiting_receipt"
  | "eligible_rnr"
  | "expired_unclaimed"
  | "portal_delivered_discrepancy"
  | "received"
  | "received_late"
  | "delayed_rts_eligible"
  | "delayed_rts_expired"
  | "needs_verification"
  | "claim_draft"
  | "claim_submitted"
  | "received_after_filing"
  // AJIO and Flipkart only (SQL return_tracking_market_status).
  | "virtual_closed"
  | "cancelled_closed"
  | "completion_unverified"
  | "status_unverified"
  | "tracked_only"
  | "claim_blocked"
  | "claim_pending_confirmation"
  | "portal_delivered"
  | "dispute_eligible"
  | "dispute_verify"
  | "dispute_expired"

export type SpfAgingInput = {
  effectiveDate: string | null
  receivedAt?: string | Date | null
  deliveredAt?: string | Date | null
  portalDelivered?: boolean
  spfState?: string
  blocked?: boolean
}

export type SpfAging = {
  status: SpfStatus
  ageDays: number | null
  deliveryDay: string | null
  deliveryAgeDays: number | null
  deadline: string | null
  daysRemaining: number | null
  expiringSoon: boolean
}

const toIstDay = (v: string | Date | null | undefined): string | null =>
  v ? istDay(v instanceof Date ? v : new Date(v)) : null

/** The day a return came back: Myntra's delivery or the bench receipt, whichever is earlier. */
const arrivalDay = (deliveredAt: string | Date | null | undefined, receivedAt: string | Date | null | undefined): string | null =>
  [toIstDay(deliveredAt), toIstDay(receivedAt)].filter((day): day is string => Boolean(day)).sort()[0] || null

/** What proves that day, in words: the delivery source only when it is not later than the bench receipt. */
function arrivalWords(deliveredAt: string | Date | null | undefined, receivedAt: string | Date | null | undefined, source: string): string {
  const delivered = toIstDay(deliveredAt)
  if (!delivered || delivered !== arrivalDay(deliveredAt, receivedAt)) return "Warehouse receipt"
  return source === "lmdo_last_modified_on" ? "Myntra LMDO delivery" : source ? "Verified delivery" : "Warehouse receipt"
}

export function computeSpfAging(input: SpfAgingInput, refDay: string): SpfAging {
  const eff = input.effectiveDate
  const deliveryDay = arrivalDay(input.deliveredAt, input.receivedAt)
  const ageDays = eff ? daysBetween(eff, refDay) : null
  const deliveryAgeDays = eff && deliveryDay ? daysBetween(eff, deliveryDay) : null
  let status: SpfStatus
  let deadline: string | null = null
  if (input.spfState === "submitted") status = deliveryDay ? "received_after_filing" : "claim_submitted"
  else if (deliveryDay && eff && deliveryAgeDays !== null) {
    if (deliveryAgeDays > 120) {
      deadline = addDaysIso(deliveryDay, 7)
      status = input.blocked ? "needs_verification" : refDay <= deadline ? "delayed_rts_eligible" : "delayed_rts_expired"
    } else status = deliveryAgeDays >= 61 ? "received_late" : "received"
  } else if (!eff || input.blocked || eff > refDay) status = "needs_verification"
  else if (input.spfState === "draft") status = "claim_draft"
  else if (input.portalDelivered) status = "portal_delivered_discrepancy"
  else if (ageDays! < 60) status = "awaiting_receipt"
  else if (ageDays! <= 120) status = "eligible_rnr"
  else status = "expired_unclaimed"
  if (!deadline && eff && ["awaiting_receipt", "eligible_rnr", "expired_unclaimed", "claim_draft", "portal_delivered_discrepancy"].includes(status)) {
    deadline = addDaysIso(eff, 120)
  }
  const daysRemaining = deadline ? daysBetween(refDay, deadline) : null
  const expiringSoon =
    (status === "eligible_rnr" || status === "delayed_rts_eligible" || status === "claim_draft") &&
    daysRemaining !== null &&
    daysRemaining >= 0 &&
    daysRemaining <= EXPIRING_SOON_DAYS
  return { status, ageDays, deliveryDay, deliveryAgeDays, deadline, daysRemaining, expiringSoon }
}

export function deliveryRemark(a: SpfAging, ticket = "", delivery = "Warehouse receipt"): string {
  switch (a.status) {
    case "awaiting_receipt":
      return `Awaiting warehouse receipt · day ${a.ageDays}`
    case "eligible_rnr":
      return `No verified receipt · review SPF eligibility · deadline ${a.deadline}`
    case "portal_delivered_discrepancy":
      return "Portal delivered · verify POD, handover, and warehouse scans"
    case "received":
      return `${delivery} · day ${a.deliveryAgeDays}`
    case "received_late":
      return `${delivery} after 60 days · day ${a.deliveryAgeDays}`
    case "delayed_rts_eligible":
    case "delayed_rts_expired":
      return `Delayed RTS/RTO · ${delivery} on day ${a.deliveryAgeDays} · file by ${a.deadline}`
    case "expired_unclaimed":
      return "No verified receipt · undelivered claim window expired"
    case "received_after_filing":
      return "Received after SPF filing · review existing ticket and settlement"
    case "claim_draft":
      return `SPF claim draft · deadline ${a.deadline}`
    case "claim_submitted":
      return `SPF ticket ${ticket} submitted`
    default:
      return "Receipt or claim eligibility needs verification"
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Report parsing
// ---------------------------------------------------------------------------------------------------------------

export type TrackingRecordInput = {
  identityKey: string
  sellerId: string
  orderId: string
  orderLineId: string
  returnId: string
  sellerOrderId: string
  orderGroupId: string
  exchangeId: string
  storePacketId: string
  sellerPacketId: string
  returnTrackingNumber: string
  forwardTrackingNumber: string
  rawType: string
  returnType: "Return" | "RTO"
  returnTypeNormalized: StoredReturnType
  returnCreatedDate: string | null
  orderRtoDate: string | null
  orderCreatedDate: string | null
  effectiveReturnDate: string | null
  effectiveDateSource: "return_created_date" | "order_rto_date" | "return_approval_date"
  portalStatus: string
  portalSubStatus: string
  returnMode: string
  returnReason: string
  portalLastModifiedAt: string | null
  sku: string
  myntraSkuCode: string
  quantity: number
  model: string
  warehouseId: string
  partnerWarehouseCode: string
  brand: string
  reviewReasons: string[]
  // AJIO and Flipkart only (server/return-tracking-profiles.ts).
  marketplaceSkuCode?: string
  /** The report itself says the parcel reached the seller. Never a warehouse receipt. */
  portalDelivered?: boolean
  portalDeliveryDate?: string | null
  portalDeliveredAt?: string | null
  deliveryEvidence?: string
  /** '', virtual, cancelled, cancel_conflict, lost, completion_unverified or status_unknown. */
  portalState?: string
  /** The return AWB as the report writes it, when that differs from the canonical one. */
  returnTrackingRaw?: string
}

/** skipped: a line that is not a return to track (AJIO quantity 0). */
export type TrackingRowStatus = "accepted" | "review" | "quarantine" | "outside_range" | "duplicate" | "skipped"

export type ParsedTrackingRow = {
  lineNo: number
  status: TrackingRowStatus
  reasons: string[]
  raw: Record<string, string>
  record: TrackingRecordInput | null
  /** The identity of a skipped line, to surface a newer report that zeroes a return already tracked. */
  skippedKey?: string
}

export type ParsedTrackingReport = {
  fatal: string[]
  headerMap: HeaderMapResult
  sellerId: string
  marketplaceName: string
  rows: ParsedTrackingRow[]
  reportFrom: string | null
  reportTo: string | null
  exportAt: string | null
  /** supplied: the download time. at_least: a date without its time, so the report is from then or later. */
  exportPrecision: "supplied" | "at_least" | "inferred_from_lmdo" | "unknown"
  counts: Record<TrackingRowStatus, number> & { total: number; customerReturns: number; courierReturns: number }
  /** Rows by the month of their own return date (YYYY-MM), before any month choice is applied. */
  monthCounts: Record<string, number>
}

export const REPORT_MONTH = /^\d{4}-(0[1-9]|1[0-2])$/
export const ROLLOUT_MONTH = ROLLOUT_START.slice(0, 7)

/** Why a month cannot be the one a report belongs to, or null. A report cannot be for a month before the rollout or one that has not begun. */
export function reportMonthError(month: string, today: string = istToday()): string | null {
  if (!REPORT_MONTH.test(month)) return "Choose the month this report belongs to."
  if (month < ROLLOUT_MONTH) return `Return tracking starts with ${ROLLOUT_MONTH}. Choose that month or a later one.`
  if (month > today.slice(0, 7)) return "That month has not started yet. Choose the month the returns were created in."
  return null
}

export const KNOWN_MODELS = ["PPMP", "FBM", "SJIT", "OR", "MP"]

export function sellerAccounts(): Record<string, string> {
  const profile = importProfiles.find((p) => p.id === "myntra-seller-returns")
  const out: Record<string, string> = {}
  for (const [name, id] of Object.entries(profile?.sellerIds || {})) out[id] = name
  return out
}

export function parseMyntraReturnsReport(
  content: string,
  opts: { overrides?: Record<string, string>; slashFormat?: "mdy"; exportAt?: string | null; refDay?: string; reportMonth?: string } = {},
): ParsedTrackingReport {
  const counts = { accepted: 0, review: 0, quarantine: 0, outside_range: 0, duplicate: 0, skipped: 0, total: 0, customerReturns: 0, courierReturns: 0 }
  const empty = (fatal: string[], headerMap = mapHeaders([], {})): ParsedTrackingReport => ({
    fatal, headerMap, sellerId: "", marketplaceName: "", rows: [], reportFrom: null, reportTo: null,
    exportAt: null, exportPrecision: "unknown", counts, monthCounts: {},
  })
  const csv = parseCsv(content)
  if (csv.error) return empty([csv.error])
  if (!csv.records.length) return empty(["File is empty."])
  const headers = csv.records[0].cells
  const headerMap = mapHeaders(headers, opts.overrides)
  if (headerMap.errors.length) return empty(headerMap.errors, headerMap)
  const col = headerMap.map
  const get = (cells: string[], canonical: string) => (col[canonical] === undefined ? "" : String(cells[col[canonical]] ?? "").trim())
  const refDay = opts.refDay || istToday()
  const sellers = new Map<string, number[]>()
  const types = new Set<string>()
  const rows: ParsedTrackingRow[] = []
  const seen = new Set<string>()
  const monthCounts: Record<string, number> = {}
  let maxLmdo: string | null = null

  for (const rec of csv.records.slice(1)) {
    const raw: Record<string, string> = {}
    headers.forEach((h, i) => (raw[h] = rec.cells[i] ?? ""))
    const reasons: string[] = []
    const review: string[] = []
    if (rec.cells.length !== headers.length) {
      rows.push({ lineNo: rec.line, status: "quarantine", reasons: [`malformed_row: ${rec.cells.length} cells for ${headers.length} headers`], raw, record: null })
      continue
    }
    const seller = normalizeIdentifier(get(rec.cells, "seller_id")).value
    const sellerLines = sellers.get(seller)
    if (sellerLines) sellerLines.push(rec.line)
    else sellers.set(seller, [rec.line])
    const rawType = get(rec.cells, "type")
    const typeKey = rawType.toUpperCase()
    const returnType = typeKey === "RTO" ? "RTO" : typeKey === "RETURN" ? "Return" : null
    if (!returnType) reasons.push(`invalid_type: "${rawType}"`)
    else types.add(returnType)
    const orderId = normalizeIdentifier(get(rec.cells, "order_id"))
    const lineId = normalizeIdentifier(get(rec.cells, "order_line_id"))
    if (orderId.status === "empty" || orderId.status === "unsafe") reasons.push(`invalid_order_id: "${orderId.value}"`)
    if (lineId.status === "empty" || lineId.status === "unsafe") reasons.push(`invalid_order_line_id: "${lineId.value}"`)
    const qtyRaw = get(rec.cells, "quantity")
    const quantity = /^\d+$/.test(qtyRaw) ? Number(qtyRaw) : 0
    if (quantity <= 0) reasons.push(`invalid_quantity: "${qtyRaw}"`)
    const returnIdRaw = normalizeIdentifier(get(rec.cells, "return_id"))
    if (returnIdRaw.status === "unsafe") reasons.push(`invalid_return_id: "${returnIdRaw.value}"`)
    const dateOpts = { slashFormat: opts.slashFormat }
    const created = parsePortalDate(get(rec.cells, "return_created_date"), dateOpts)
    const rto = parsePortalDate(get(rec.cells, "order_rto_date"), dateOpts)
    const orderCreated = parsePortalDate(get(rec.cells, "order_created_date"), dateOpts)
    const source = returnType === "RTO" ? "order_rto_date" : "return_created_date"
    const own = returnType === "RTO" ? rto : created
    if (own.status === "invalid") reasons.push(`invalid_date: ${source} "${get(rec.cells, source)}"`)
    if (reasons.length) {
      rows.push({ lineNo: rec.line, status: "quarantine", reasons, raw, record: null })
      continue
    }
    if (own.status === "empty" || own.status === "sentinel") review.push(`missing_effective_date: ${source} ${own.status}`)
    if (own.status === "ambiguous") review.push(`ambiguous_date: ${source} "${get(rec.cells, source)}"`)
    if (own.value && own.value > refDay) review.push(`future_date: ${source} ${own.value}`)
    const retAwb = normalizeAwb(get(rec.cells, "return_tracking_number"))
    const fwdAwb = normalizeAwb(get(rec.cells, "forward_tracking_number"))
    const returnMode = get(rec.cells, "return_mode")
    if (returnType === "Return") {
      if (retAwb.status === "empty") review.push(/NO_PICKUP/i.test(returnMode) ? "no_pickup_unconfirmed" : "missing_return_awb")
    } else if (fwdAwb.status === "empty") review.push("missing_forward_awb")
    for (const [name, id] of [["return_tracking_number", retAwb], ["forward_tracking_number", fwdAwb]] as const) {
      if (id.status === "unsafe") review.push(`unsafe_identifier: ${name} "${id.value}"`)
    }
    const model = get(rec.cells, "model").toUpperCase()
    if (!KNOWN_MODELS.includes(model)) review.push(`unknown_model: "${model}"`)
    else if (model !== "PPMP") review.push("policy_coverage_requires_confirmation")
    let identityKey = ""
    if (returnType === "Return") {
      if (returnIdRaw.status === "empty") {
        rows.push({ lineNo: rec.line, status: "review", reasons: ["missing_return_id", ...review], raw, record: null })
        continue
      }
      identityKey = `R|${returnIdRaw.value}|${lineId.value}`
    } else identityKey = `T|${lineId.value}|${rto.value || ""}`
    const effective = own.value
    if (effective && effective < ROLLOUT_START) {
      rows.push({ lineNo: rec.line, status: "outside_range", reasons: [`outside_rollout_range: ${source} ${effective} is before ${ROLLOUT_START}`], raw, record: null })
      continue
    }
    if (seen.has(identityKey)) {
      rows.push({ lineNo: rec.line, status: "duplicate", reasons: [`duplicate_identity_in_file: ${identityKey}`], raw, record: null })
      continue
    }
    if (effective) monthCounts[effective.slice(0, 7)] = (monthCounts[effective.slice(0, 7)] || 0) + 1
    // A report is for one month: a line dated in another month stays in upload history and is never imported into this one.
    if (effective && opts.reportMonth && effective.slice(0, 7) !== opts.reportMonth) {
      rows.push({ lineNo: rec.line, status: "outside_range", reasons: [`other_month: ${source} ${effective} is not in ${opts.reportMonth}`], raw, record: null })
      continue
    }
    seen.add(identityKey)
    const lmdoRaw = get(rec.cells, "lmdo_last_modified_on")
    const parsedLmdo = parsePortalTimestamp(lmdoRaw, dateOpts)
    // A future LMDO cannot be a delivery; the raw value stays in upload history.
    const lmdo = parsedLmdo && toIstDay(parsedLmdo)! > refDay ? null : parsedLmdo
    if (lmdoRaw && !parsedLmdo) {
      review.push(parsePortalDate(lmdoRaw, dateOpts).status === "ambiguous" ? `ambiguous_date: lmdo_last_modified_on "${lmdoRaw}"` : "invalid_lmdo_timestamp")
    }
    if (parsedLmdo && !lmdo) review.push(`future_lmdo_timestamp: ${lmdoRaw}`)
    if (lmdo && (!maxLmdo || lmdo > maxLmdo)) maxLmdo = lmdo
    const record: TrackingRecordInput = {
      identityKey,
      sellerId: seller,
      orderId: orderId.value,
      orderLineId: lineId.value,
      returnId: returnIdRaw.value,
      sellerOrderId: normalizeIdentifier(get(rec.cells, "seller_order_id")).value,
      orderGroupId: normalizeIdentifier(get(rec.cells, "order_group_id")).value,
      exchangeId: normalizeIdentifier(get(rec.cells, "exchange_id")).value,
      storePacketId: normalizeIdentifier(get(rec.cells, "store_packet_id")).value,
      sellerPacketId: normalizeIdentifier(get(rec.cells, "seller_packet_id_fk")).value,
      returnTrackingNumber: retAwb.value,
      forwardTrackingNumber: fwdAwb.value,
      rawType,
      returnType: returnType!,
      returnTypeNormalized: returnType === "RTO" ? "Courier Return" : "Customer Return",
      returnCreatedDate: created.value,
      orderRtoDate: rto.value,
      orderCreatedDate: orderCreated.value,
      effectiveReturnDate: effective,
      effectiveDateSource: source,
      portalStatus: get(rec.cells, "status"),
      portalSubStatus: get(rec.cells, "return_status"),
      returnMode,
      returnReason: get(rec.cells, "return_reason"),
      portalLastModifiedAt: lmdo,
      sku: get(rec.cells, "seller_sku_code"),
      myntraSkuCode: normalizeIdentifier(get(rec.cells, "myntra_sku_code")).value,
      quantity,
      model,
      warehouseId: normalizeIdentifier(get(rec.cells, "warehouse_id")).value,
      partnerWarehouseCode: get(rec.cells, "partner_warehouse_code"),
      brand: get(rec.cells, "brand"),
      reviewReasons: review,
    }
    if (returnType === "RTO") counts.courierReturns++
    else counts.customerReturns++
    rows.push({ lineNo: rec.line, status: review.length ? "review" : "accepted", reasons: review, raw, record })
  }

  const fatal: string[] = []
  if (types.has("Return")) {
    for (const c of ["return_id", "return_created_date"]) if (col[c] === undefined) fatal.push(`Missing required column for customer returns: ${c}.`)
  }
  if (types.has("RTO") && col.order_rto_date === undefined) fatal.push("Missing required column for RTO rows: order_rto_date.")
  const accounts = sellerAccounts()
  let sellerId = ""
  if (sellers.has("")) fatal.push(`Blank seller_id on line(s) ${sellers.get("")!.slice(0, 10).join(", ")}.`)
  const named = [...sellers.keys()].filter(Boolean)
  if (named.length > 1) fatal.push(`Mixed seller IDs in one file: ${named.join(", ")}. Upload one account per file.`)
  else if (named.length === 1) {
    sellerId = named[0]
    if (!accounts[sellerId]) fatal.push(`Unknown seller_id ${sellerId}. Configured Myntra sellers: ${Object.keys(accounts).join(", ")}.`)
  } else if (!fatal.length) fatal.push("No data rows with a seller_id.")
  for (const r of rows) counts[r.status]++
  counts.total = rows.length
  if (opts.reportMonth) {
    const monthError = reportMonthError(opts.reportMonth, refDay)
    const dated = Object.values(monthCounts).reduce((sum, n) => sum + n, 0)
    if (monthError) fatal.push(monthError)
    else if (dated && !monthCounts[opts.reportMonth]) {
      const found = Object.entries(monthCounts).sort(([a], [b]) => a.localeCompare(b)).map(([month, n]) => `${month} (${n})`).join(", ")
      fatal.push(`No line of this file was created in ${opts.reportMonth}; its lines are dated ${found}. Choose the month the report belongs to.`)
    }
  }
  const unread = rows.flatMap((r) => r.reasons).find((reason) => reason.startsWith("ambiguous_date"))
  if (unread) fatal.push(`Some dates can be read two ways (${unread.replace("ambiguous_date: ", "")}). If this report writes the month first, tick "Source profile confirmed as M/D/YYYY" and preview again.`)
  const dates = rows.map((r) => r.record?.effectiveReturnDate).filter((d): d is string => Boolean(d)).sort()
  const typed = opts.exportAt ? parsePortalTimestamp(opts.exportAt) : null
  if (opts.exportAt && !typed) fatal.push("The export time could not be read. Enter the date, and the time if you know it, when the report was downloaded from Myntra.")
  // A time that has not happened yet would make every later report look older than this one.
  if (typed && Date.parse(typed) > (opts.refDay ? Date.parse(`${addDaysIso(opts.refDay, 1)}T00:00:00+05:30`) : Date.now())) {
    fatal.push("The export time is in the future. Enter when the report was downloaded from Myntra.")
  }
  // A report is never older than the newest delivery in it: a date typed without its time reads as midnight.
  const supplied = typed && maxLmdo && maxLmdo > typed ? maxLmdo : typed
  const exact = supplied === typed && !ISO_DAY.test(String(opts.exportAt).trim())
  return {
    fatal,
    headerMap,
    sellerId,
    marketplaceName: accounts[sellerId] || "",
    rows,
    reportFrom: dates[0] || null,
    reportTo: dates[dates.length - 1] || null,
    exportAt: supplied || maxLmdo,
    exportPrecision: supplied ? (exact ? "supplied" : "at_least") : maxLmdo ? "inferred_from_lmdo" : "unknown",
    counts,
    monthCounts,
  }
}

export function fileHash(content: Buffer | string): string {
  return createHash("sha256").update(content).digest("hex")
}

function snapshotHash(r: TrackingRecordInput): string {
  const { identityKey: _k, ...rest } = r
  return createHash("sha256").update(JSON.stringify(rest)).digest("hex")
}

export function reviewErrorCsv(rows: ParsedTrackingRow[]): string {
  const cell = (v: unknown) => {
    const s = String(v ?? "").replace(/"/g, '""')
    return /^[=+\-@]/.test(s) ? `"'${s}"` : `"${s}"`
  }
  const out = [["Line", "Status", "Reasons", "Order ID", "Order Line ID", "Return ID"].map(cell).join(",")]
  for (const r of rows.filter((x) => x.status !== "accepted")) {
    out.push([r.lineNo, r.status, r.reasons.join("; "), r.raw.order_id ?? "", r.raw.order_line_id ?? "", r.raw.return_id ?? ""].map(cell).join(","))
  }
  return out.join("\r\n")
}

// ---------------------------------------------------------------------------------------------------------------
// Commit (one transaction per upload, then one small transaction per saved scan)
// ---------------------------------------------------------------------------------------------------------------

export type CommitCounts = { inserted: number; updated: number; unchanged: number; olderSnapshot: number; snapshotConflict: number; duplicate: number; review: number; quarantine: number; outsideRange: number; matchedScans: number; failedScans: number; skippedZero?: number; zeroQuantityConflicts?: number }

type CommitInput = { marketplaceId: number; filename: string; fileHash: string; parsed: ParsedTrackingReport; userId: number; reportMonth?: string }
export type CommitResult = { batchId: number; idempotent: boolean; counts: CommitCounts }

/** A report ready to be saved: already parsed, its rows read a page at a time. */
export type ReportSource = {
  profile: TrackingProfileId
  marketplaceId: number
  filename: string
  fileHash: string
  userId: number
  reportMonth: string
  fatal: string[]
  exportAt: string | null
  exportPrecision: string
  reportFrom: string | null
  reportTo: string | null
  headerMap: string
  headerVersion: string
  rowCount: number
  counts: { duplicate: number; review: number; quarantine: number; outside_range: number; skipped: number }
  /** Every identity of the report: an RTO line is re-keyed only when its old event is absent from the file. */
  fileKeys: Set<string>
  pages: (db: Queryable) => AsyncIterable<ParsedTrackingRow[]> | Iterable<ParsedTrackingRow[]>
  /** The report is committed; saved scans are about to be matched against it. */
  onSaved?: () => Promise<void>
}

const parsedSource = ({ parsed, reportMonth, ...input }: CommitInput): ReportSource => ({
  ...input,
  profile: "myntra",
  reportMonth: reportMonth || "",
  fatal: parsed.fatal,
  exportAt: parsed.exportAt,
  exportPrecision: parsed.exportPrecision,
  reportFrom: parsed.reportFrom,
  reportTo: parsed.reportTo,
  headerMap: JSON.stringify(parsed.headerMap.mapping),
  headerVersion: HEADER_MAP_VERSION,
  rowCount: parsed.rows.length,
  counts: parsed.counts,
  fileKeys: new Set(parsed.rows.flatMap((r) => (r.record ? [r.record.identityKey] : []))),
  pages: () => Array.from({ length: Math.ceil(parsed.rows.length / 1000) }, (_, i) => parsed.rows.slice(i * 1000, (i + 1) * 1000)),
})

export async function commitTrackingReport(pool: pg.Pool, input: CommitInput): Promise<CommitResult> {
  return commitReportSource(pool, parsedSource(input))
}

// Accounts where a bench scan skipped matching because a report was being saved.
const deferredScans = new Set<number>()
const DEFERRED_RECHECK_MS = 5_000

export async function commitReportSource(pool: pg.Pool, input: ReportSource): Promise<CommitResult> {
  const saved = await saveReport(pool, input)
  await input.onSaved?.()
  // Upload-after-scan, only after the commit: a bench scan waits for the report at most, never for this list. All of the
  // account's unlinked scans, not only this report's, so whatever a restart or a failure left out is linked by the next one.
  const { linked, failed } = await linkScans(pool, input.marketplaceId, await unlinkedScans(pool, input.marketplaceId))
  // A scan that skipped matching may still have been saving when that pass looked, so it gets one more.
  if (deferredScans.delete(input.marketplaceId)) {
    setTimeout(() => void backfillScanLinks(pool, input.marketplaceId)
      .catch((error) => console.warn("[return-tracking] deferred scans will be matched by the next import:", error.message)),
    DEFERRED_RECHECK_MS).unref()
  }
  const counts = { ...saved.counts, matchedScans: saved.counts.matchedScans + linked, failedScans: failed }
  if (!linked) return { ...saved, counts }
  await pool.query("UPDATE upload_batches SET result_counts = $2::jsonb WHERE id = $1", [saved.batchId, JSON.stringify(counts)])
  return { ...saved, idempotent: false, counts }
}

type StoredReport = { at: number | null; precision: string; savedAt: number | null }
type ReportTime = { at: number | null; precision: string }

/**
 * Whether a report is newer than the one a row's content came from. Only a typed download time is exact. Every other one
 * is the earliest it can be, so that content may be as new as its upload: a report must be later than that to win. Two
 * times both read from LMDO values are compared as they are. Equal or unknown order is never guessed.
 */
function reportOrder(stored: StoredReport, report: ReportTime): "newer" | "older" | "unknown" {
  if (report.at === null) return "unknown"
  const comparable = stored.precision === "supplied" || (stored.precision === "inferred_from_lmdo" && report.precision === "inferred_from_lmdo")
  const latest = comparable && stored.at !== null ? stored.at : stored.savedAt ?? stored.at
  if (latest === null || report.at > latest) return "newer"
  return stored.at !== null && report.at < stored.at ? "older" : "unknown"
}

/** What one line of a report does to the row it describes. */
function rowStep(was: (StoredReport & { hash: string }) | undefined, hash: string, report: ReportTime) {
  if (!was) return "insert"
  const order = reportOrder(was, report)
  if (was.hash !== hash) return order === "newer" ? "apply" : order === "older" ? "keep" : "conflict"
  if (order === "newer") return "confirm"
  // The same content, now with its exact time.
  return order === "unknown" && report.precision === "supplied" && was.precision !== "supplied" ? "dated" : "same"
}

// Columns of a report line. Delivery evidence is never withdrawn by a later report, and a Flipkart order ID learnt
// from the lookup data is not blanked by a report that carries none.
const RECORD_COLUMNS = `seller_id, order_id, order_line_id, seller_order_id, return_id, order_group_id, exchange_id, store_packet_id,
  seller_packet_id, tracking_id, forward_tracking_number, return_tracking_number, return_type, raw_type,
  return_type_normalized, portal_status, portal_sub_status, return_mode, return_reason, order_created_date,
  return_created_date, order_rto_date, effective_return_date, effective_date_source, portal_last_modified_at, sku,
  myntra_sku_code, quantity, model, warehouse_id, partner_warehouse_code, brand, marketplace_sku_code, portal_delivered,
  portal_delivery_date, portal_delivered_at, delivery_evidence, portal_state`.split(",").map((c) => c.trim())
const MERGED_COLUMNS: Record<string, string> = {
  order_id: "CASE WHEN s.order_id = '' THEN r.order_id ELSE s.order_id END",
  portal_delivered: "r.portal_delivered OR s.portal_delivered",
  portal_delivery_date: "COALESCE(s.portal_delivery_date, r.portal_delivery_date)",
  portal_delivered_at: "COALESCE(s.portal_delivered_at, r.portal_delivered_at)",
  delivery_evidence: "CASE WHEN s.portal_delivered THEN s.delivery_evidence ELSE r.delivery_evidence END",
  portal_state: "CASE WHEN r.portal_state = 'virtual' THEN r.portal_state ELSE s.portal_state END",
}
const RECORDSET_SQL = `src AS (
  SELECT * FROM jsonb_to_recordset($2::jsonb) AS x(
    identity_key text, seller_id text, order_id text, order_line_id text, seller_order_id text, return_id text,
    order_group_id text, exchange_id text, store_packet_id text, seller_packet_id text, tracking_id text,
    forward_tracking_number text, return_tracking_number text, return_type text, raw_type text,
    return_type_normalized text, portal_status text, portal_sub_status text, return_mode text, return_reason text,
    order_created_date date, return_created_date date, order_rto_date date, effective_return_date date,
    effective_date_source text, portal_last_modified_at timestamptz, sku text, myntra_sku_code text, quantity int,
    model text, warehouse_id text, partner_warehouse_code text, brand text, marketplace_sku_code text,
    portal_delivered boolean, portal_delivery_date date, portal_delivered_at timestamptz, delivery_evidence text,
    portal_state text, review_reasons text[], snapshot_hash text, step text)
)`
/** Flags a person clears by checking the return on the marketplace; a later report does not drop them by itself. */
const STICKY_REASONS = "'rto_date_corrected', 'identity_duplicate', 'delivery_evidence_withdrawn', 'sku_changed'"

async function saveReport(pool: pg.Pool, input: ReportSource): Promise<CommitResult> {
  const { marketplaceId } = input
  const profile = TRACKING_PROFILES[input.profile]
  const myntra = profile.id === "myntra"
  if (input.fatal.length) throw new Error(input.fatal[0])
  const client = await pool.connect()
  try {
    await client.query("BEGIN")
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`return-tracking-upload:${marketplaceId}`])
    // One exclusive account lock excludes drafts, submits and receipts (they take it shared) without one lock per order.
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`myntra-claim-acct:${marketplaceId}`])
    // The same file, read the same way and with the same export time, says nothing new, unless lines of it were refused
    // because the stored report's time was not known: that time may have been given since.
    const prior = await client.query(
      `SELECT id, result_counts FROM upload_batches
       WHERE marketplace_id = $1 AND report_kind = $2 AND file_hash = $3 AND status = 'tracking_committed'
         AND export_at IS NOT DISTINCT FROM $4::timestamptz AND export_precision = $5 AND header_map = $6::jsonb AND report_month = $7
         AND COALESCE((result_counts->>'snapshotConflict')::int, 0) = 0
       ORDER BY id DESC LIMIT 1`,
      [marketplaceId, profile.reportKind, input.fileHash, input.exportAt, input.exportPrecision, input.headerMap, input.reportMonth],
    )
    if (prior.rows[0]) {
      const priorRecords = await client.query(
        `SELECT DISTINCT return_tracking_id AS id FROM upload_rows
         WHERE marketplace_id = $1 AND upload_batch_id = $2 AND return_tracking_id IS NOT NULL`,
        [marketplaceId, prior.rows[0].id],
      )
      const repaired = myntra ? await applyLmdoDelivery(client, marketplaceId, priorRecords.rows.map((r: any) => Number(r.id)), input.userId) : 0
      await client.query("COMMIT")
      return { batchId: Number(prior.rows[0].id), idempotent: repaired === 0, counts: prior.rows[0].result_counts as CommitCounts }
    }
    const batch = await client.query(
      `INSERT INTO upload_batches (filename, marketplace_id, row_count, status, uploaded_label, detected_format,
         report_kind, file_hash, report_from, report_to, export_at, export_precision, header_map_version, header_map, uploaded_by, report_month)
       VALUES ($1, $2, $3, 'tracking_committed', $4, $15, $5, $6, $7, $8, $9, $10, $11, $12::jsonb, $13, $14)
       RETURNING id`,
      [
        input.filename, marketplaceId, input.rowCount, formatUploadLabel(), profile.reportKind, input.fileHash,
        input.reportFrom, input.reportTo, input.exportAt, input.exportPrecision, input.headerVersion,
        input.headerMap, input.userId, input.reportMonth, myntra ? "myntra-seller-returns" : profile.reportKind,
      ],
    )
    const batchId = Number(batch.rows[0].id)
    const counts: CommitCounts = {
      inserted: 0, updated: 0, unchanged: 0, olderSnapshot: 0, snapshotConflict: 0, duplicate: input.counts.duplicate, review: input.counts.review,
      quarantine: input.counts.quarantine, outsideRange: input.counts.outside_range, matchedScans: 0, failedScans: 0,
      ...(myntra ? {} : { skippedZero: input.counts.skipped, zeroQuantityConflicts: 0 }),
    }
    const { fileKeys } = input
    const touched: number[] = []
    const skippedKeys: string[] = []
    const report: ReportTime = { at: input.exportAt ? Date.parse(input.exportAt) : null, precision: input.exportPrecision }
    const ms = (v: unknown) => (v ? new Date(v as string).getTime() : null)
    const storedOf = (r: any) => ({
      id: Number(r.id), hash: String(r.snapshot_hash), at: ms(r.portal_snapshot_at), precision: String(r.export_precision || ""), savedAt: ms(r.saved_at),
      date: toIsoDate(r.effective_return_date), back: Boolean(r.first_receipt_at || r.actual_delivered_at),
    })
    // A stored time is as exact as its batch says only when it is that batch's time (older imports moved the batch alone).
    const STORED_SQL = `SELECT r.*, b.created_at AS saved_at,
         CASE WHEN b.export_at = r.portal_snapshot_at THEN b.export_precision ELSE '' END AS export_precision FROM return_tracking_records r LEFT JOIN upload_batches b ON b.id = r.upload_batch_id
       WHERE r.marketplace_id = $1 AND`
    // Received or delivered returns whose creation date this report gives or corrects: their age, so their task, changes.
    const redated = new Set<number>()
    const upsert = async (records: TrackingRecordInput[], ids: Map<string, number>, steps: Map<string, string>) => {
    for (let c = 0; c < records.length; c += 500) {
      const chunk = records.slice(c, c + 500)
      const keys = chunk.map((r) => r.identityKey)
      const existing = await client.query(`${STORED_SQL} r.identity_key = ANY($2::text[])`, [marketplaceId, keys])
      const stored = new Map(existing.rows.map((r: any) => [String(r.identity_key), storedOf(r)]))
      // An RTO line whose date changed is a correction when the old event is absent from this export and the
      // order and forward AWB agree; the established record (and its scan and claim links) is re-keyed.
      const newRto = myntra ? chunk.filter((r) => r.returnType === "RTO" && !stored.has(r.identityKey)) : []
      if (newRto.length) {
        const cands = await client.query(
          `${STORED_SQL} upper(r.return_type) = 'RTO' AND r.order_line_id = ANY($2::text[])`,
          [marketplaceId, newRto.map((r) => r.orderLineId)],
        )
        const claimed = new Map<number, TrackingRecordInput[]>()
        for (const r of newRto) {
          for (const x of cands.rows) if (x.order_line_id === r.orderLineId && x.identity_key !== r.identityKey && !fileKeys.has(x.identity_key) &&
            x.order_id === r.orderId && x.forward_tracking_number === r.forwardTrackingNumber) claimed.set(Number(x.id), [...(claimed.get(Number(x.id)) || []), r])
        }
        for (const r of newRto) {
          if ([...claimed.values()].some((rs) => rs.length > 1 && rs.includes(r))) {
            r.reviewReasons = [...r.reviewReasons, "rto_date_changed_review"]
            continue
          }
          const match = cands.rows.filter(
            (x: any) => x.order_line_id === r.orderLineId && x.identity_key !== r.identityKey && !fileKeys.has(x.identity_key) &&
              x.order_id === r.orderId && x.forward_tracking_number === r.forwardTrackingNumber,
          )
          const event = match.length === 1 ? storedOf(match[0]) : null
          if (event && reportOrder(event, report) === "newer") {
            await client.query(
              `UPDATE return_tracking_records SET identity_key = $3, review_reasons = array_append(review_reasons, 'rto_date_corrected')
               WHERE id = $1 AND marketplace_id = $2`,
              [match[0].id, marketplaceId, r.identityKey],
            )
            stored.set(r.identityKey, event)
          } else if (event) {
            r.identityKey = String(match[0].identity_key)
            stored.set(r.identityKey, { ...event, hash: "date_correction_pending" })
          } else if (match.length > 1) r.reviewReasons = [...r.reviewReasons, "rto_date_changed_review"]
        }
      }
      const payload = chunk.map((r) => {
        const hash = snapshotHash(r)
        const was = stored.get(r.identityKey)
        const step = rowStep(was, hash, report)
        steps.set(r.identityKey, step)
        if (step === "insert") counts.inserted++
        else if (step === "apply") counts.updated++
        else if (step === "keep") counts.olderSnapshot++
        else if (step === "conflict") counts.snapshotConflict++
        else counts.unchanged++
        if (step === "apply" && was!.back && was!.date !== r.effectiveReturnDate) redated.add(was!.id)
        return {
          identity_key: r.identityKey, seller_id: r.sellerId, order_id: r.orderId, order_line_id: r.orderLineId,
          seller_order_id: r.sellerOrderId, return_id: r.returnId, order_group_id: r.orderGroupId, exchange_id: r.exchangeId,
          store_packet_id: r.storePacketId, seller_packet_id: r.sellerPacketId,
          tracking_id: r.returnTrackingNumber || r.forwardTrackingNumber || r.orderId,
          forward_tracking_number: r.forwardTrackingNumber, return_tracking_number: r.returnTrackingNumber,
          return_type: r.returnType, raw_type: r.rawType, return_type_normalized: r.returnTypeNormalized,
          portal_status: r.portalStatus, portal_sub_status: r.portalSubStatus, return_mode: r.returnMode, return_reason: r.returnReason,
          order_created_date: r.orderCreatedDate, return_created_date: r.returnCreatedDate, order_rto_date: r.orderRtoDate,
          effective_return_date: r.effectiveReturnDate, effective_date_source: r.effectiveDateSource,
          portal_last_modified_at: r.portalLastModifiedAt, sku: r.sku, myntra_sku_code: r.myntraSkuCode, quantity: r.quantity,
          model: r.model, warehouse_id: r.warehouseId, partner_warehouse_code: r.partnerWarehouseCode, brand: r.brand,
          marketplace_sku_code: r.marketplaceSkuCode || "", portal_delivered: Boolean(r.portalDelivered),
          portal_delivery_date: r.portalDeliveryDate || null, portal_delivered_at: r.portalDeliveredAt || null,
          delivery_evidence: r.deliveryEvidence || "", portal_state: r.portalState || "",
          review_reasons: r.reviewReasons, snapshot_hash: hash, step,
        }
      })
const cols = RECORD_COLUMNS.join(", ")
      const args = [marketplaceId, JSON.stringify(payload), batchId, input.exportAt]
      await client.query(
        `WITH ${RECORDSET_SQL}
         INSERT INTO return_tracking_records (marketplace_id, identity_key, ${cols}, review_reasons, snapshot_hash,
           upload_batch_id, first_batch_id, portal_snapshot_at, claim_eligibility_status, profile)
         SELECT $1, identity_key, ${cols}, review_reasons, snapshot_hash, $3, $3, $4::timestamptz, 'tracked', '${profile.id}' FROM src
         ON CONFLICT (marketplace_id, identity_key) DO NOTHING`,
        args,
      )
      // Existing events: the newest verified export wins; an older one keeps the prior portal state; one whose order is
      // unknown flags the conflict instead of overwriting (reportOrder).
      await client.query(
        `WITH ${RECORDSET_SQL}
         UPDATE return_tracking_records r SET (${cols}) = (${RECORD_COLUMNS.map((c) => MERGED_COLUMNS[c] ?? `s.${c}`).join(", ")}),
           review_reasons = ARRAY(SELECT DISTINCT x FROM unnest(s.review_reasons || ARRAY(
             SELECT y FROM unnest(r.review_reasons) y WHERE y IN (${STICKY_REASONS}))
             || CASE WHEN r.profile <> 'myntra' AND r.portal_delivered AND NOT s.portal_delivered THEN ARRAY['delivery_evidence_withdrawn'] ELSE '{}'::text[] END
             || CASE WHEN r.profile <> 'myntra' AND r.sku <> s.sku THEN ARRAY['sku_changed'] ELSE '{}'::text[] END) x),
           portal_changed_at = CASE WHEN r.profile <> 'myntra' AND (r.portal_status, r.portal_sub_status, r.portal_state, r.portal_delivered)
             IS DISTINCT FROM (s.portal_status, s.portal_sub_status, ${MERGED_COLUMNS.portal_state}, ${MERGED_COLUMNS.portal_delivered})
             THEN now() ELSE r.portal_changed_at END,
           snapshot_hash = s.snapshot_hash, portal_snapshot_at = $4::timestamptz, portal_snapshot_conflict = false, updated_at = now()
         FROM src s
         WHERE r.marketplace_id = $1 AND r.identity_key = s.identity_key AND s.step = 'apply' AND $3::int IS NOT NULL`,
        args,
      )
      // upload_batch_id stays the report the content came from: its upload time says how new that content can be.
      const up = await client.query(
        `WITH ${RECORDSET_SQL}
         UPDATE return_tracking_records r SET
           upload_batch_id = CASE WHEN s.step IN ('keep', 'conflict', 'same') THEN r.upload_batch_id ELSE $3 END,
           portal_snapshot_conflict = r.portal_snapshot_conflict OR s.step = 'conflict'
         FROM src s WHERE r.marketplace_id = $1 AND r.identity_key = s.identity_key
         RETURNING r.id, r.identity_key`,
        args.slice(0, 3),
      )
      await client.query(
        `WITH ${RECORDSET_SQL}
         UPDATE return_tracking_records r SET portal_snapshot_at = $3::timestamptz,
           portal_snapshot_conflict = r.portal_snapshot_conflict AND s.step <> 'confirm',
           review_reasons = CASE WHEN s.step = 'confirm' THEN array_remove(r.review_reasons, 'zero_qty_in_newer_report') ELSE r.review_reasons END
         FROM src s WHERE r.marketplace_id = $1 AND r.identity_key = s.identity_key AND s.step IN ('confirm', 'dated')`,
        [marketplaceId, JSON.stringify(payload), input.exportAt],
      )
      for (const row of up.rows) ids.set(String(row.identity_key), Number(row.id))
    }
    }
    for await (const page of input.pages(client)) {
      const records = page.map((r) => r.record).filter((r): r is TrackingRecordInput => Boolean(r))
      const ids = new Map<string, number>()
      const steps = new Map<string, string>()
      await upsert(records, ids, steps)
      for (const id of ids.values()) touched.push(id)
      for (const r of page) if (r.skippedKey) skippedKeys.push(r.skippedKey)
      // Source rows, including review, quarantine and out-of-range rows, stay in upload history. For AJIO and Flipkart a
      // line that only repeats what is stored is not written again: a month of them is re-uploaded many times over.
      const history = page
        .filter((r) => myntra || r.status !== "accepted" || !r.record || !["same", "confirm", "dated"].includes(steps.get(r.record.identityKey) || ""))
        .map((r) => ({
          line_no: r.lineNo,
          tracking_id: r.record ? r.record.returnTrackingNumber || r.record.forwardTrackingNumber : "",
          order_id: r.record?.orderId || String(r.raw.order_id ?? ""),
          valid: r.status === "accepted" || r.status === "review",
          error: r.reasons.join("; "),
          row_data: r.raw,
          row_status: `tracking_${r.status}`,
          return_tracking_id: r.record ? ids.get(r.record.identityKey) ?? null : null,
        }))
      if (history.length) await client.query(
        `INSERT INTO upload_rows (upload_batch_id, marketplace_id, line_no, source_line_no, tracking_id, order_id, valid, error,
           row_data, row_status, return_tracking_id)
         SELECT $1, $2, line_no, line_no, tracking_id, order_id, valid, error, row_data, row_status, return_tracking_id
         FROM jsonb_to_recordset($3::jsonb) AS x(line_no int, tracking_id text, order_id text, valid boolean, error text,
           row_data jsonb, row_status text, return_tracking_id int)`,
        [batchId, marketplaceId, JSON.stringify(history)],
      )
      const aliases = records.flatMap((r) => {
        const id = ids.get(r.identityKey)
        if (!id) return []
        const values: [string, string | undefined][] = [["return", r.returnTrackingNumber], ["return", r.returnTrackingRaw], ["forward", r.forwardTrackingNumber]]
        return values.flatMap(([kind, value]) => (value ? [{ kind, value, id }] : []))
      })
      if (aliases.length) await client.query(
        `INSERT INTO return_tracking_awb_aliases (marketplace_id, alias_kind, raw_value, normalized, tracking_record_id, source_batch_id)
         SELECT $1, kind, value, value, id, $2 FROM jsonb_to_recordset($3::jsonb) AS x(kind text, value text, id int)
         ON CONFLICT (marketplace_id, alias_kind, normalized, tracking_record_id)
         DO UPDATE SET last_seen_at = now(), source_batch_id = EXCLUDED.source_batch_id`,
        [marketplaceId, batchId, JSON.stringify(aliases)],
      )
    }
    if (myntra) {
      await applyLmdoDelivery(client, marketplaceId, touched, input.userId)
    } else {
      counts.zeroQuantityConflicts = await flagZeroQuantity(client, marketplaceId, skippedKeys, input.exportAt)
      if (profile.id === "flipkart") await bridgeOrderIds(client, marketplaceId)
      await applyPortalEffects(client, marketplaceId, input.userId)
    }
    if (redated.size) await applyReceiptEffects(client, marketplaceId, [...redated], input.userId)
    await client.query("UPDATE upload_batches SET result_counts = $2::jsonb WHERE id = $1", [batchId, JSON.stringify(counts)])
    await client.query(
      `INSERT INTO register_audit_log (actor_user_id, action, entity_type, entity_id, details)
       VALUES ($1, 'return_tracking.upload_committed', 'upload_batch', $2, $3::jsonb)`,
      [input.userId, String(batchId), JSON.stringify({ marketplaceId, filename: input.filename, fileHash: input.fileHash, counts: { ...counts, matchedScans: undefined } })],
    )
    await client.query("COMMIT")
    return { batchId, idempotent: false, counts }
  } catch (error) {
    await client.query("ROLLBACK")
    throw error
  } finally {
    client.release()
  }
}

/** A newer report that zeroes a line already tracked does not delete it: the return is flagged for a person. */
async function flagZeroQuantity(db: Queryable, marketplaceId: number, keys: string[], exportAt: string | null): Promise<number> {
  if (!keys.length) return 0
  const res = await db.query(
    `UPDATE return_tracking_records SET review_reasons = array_append(review_reasons, 'zero_qty_in_newer_report'), updated_at = now()
     WHERE marketplace_id = $1 AND identity_key = ANY($2::text[]) AND NOT ('zero_qty_in_newer_report' = ANY(review_reasons))
       AND (portal_snapshot_at IS NULL OR $3::timestamptz IS NULL OR $3::timestamptz > portal_snapshot_at)`,
    [marketplaceId, keys, exportAt],
  )
  return res.rowCount || 0
}

/** A Flipkart report has no order ID. The lookup data names one when exactly one order carries that order item. */
async function bridgeOrderIds(db: Queryable, marketplaceId: number): Promise<void> {
  await db.query(
    `UPDATE return_tracking_records r SET order_id = b.order_number
     FROM (
       SELECT t.id, MIN(er.order_number) AS order_number
       FROM return_tracking_records t
       JOIN expected_return_items i ON UPPER(i.order_line_id) = t.order_line_id
       JOIN expected_returns er ON er.id = i.expected_return_id AND er.marketplace_id = $1
       WHERE t.marketplace_id = $1 AND t.profile = 'flipkart' AND t.order_id = '' AND t.order_line_id <> ''
       GROUP BY t.id HAVING COUNT(DISTINCT er.order_number) = 1
     ) b
     WHERE r.id = b.id`,
    [marketplaceId],
  )
}

/**
 * An AJIO or Flipkart report that now says delivered, virtual or cancelled ends an unsubmitted not-received draft, and
 * puts a task on a claim already filed. A delivery dispute draft stands on the delivery, so it is left alone.
 */
async function applyPortalEffects(db: Queryable, marketplaceId: number, actorId: number): Promise<void> {
  const res = await db.query(
    `SELECT r.id, r.order_id, r.return_id, r.portal_state, m.name AS marketplace,
            c.id AS claim_id, c.status AS claim_status, c.spf_state, c.spf_submission_ref
     FROM return_tracking_records r
     JOIN marketplaces m ON m.id = r.marketplace_id
     JOIN claims c ON c.id = r.claim_id AND c.marketplace_id = r.marketplace_id
     WHERE r.marketplace_id = $1 AND r.profile <> 'myntra' AND c.spf_state IN ('draft', 'submitted')
       AND (r.portal_state IN ('virtual', 'cancelled') OR (r.portal_delivered AND c.spf_category <> 'ajio_delivery_dispute'))`,
    [marketplaceId],
  )
  for (const r of res.rows) {
    const what = r.portal_state === "virtual" ? "a virtual return" : r.portal_state === "cancelled" ? "cancelled" : "delivered"
    const reason = `The latest ${r.marketplace} report shows this return as ${what}.`
    if (unsent(r)) await invalidateDraft(db, marketplaceId, r, `${reason} Draft invalidated for re-evaluation.`, actorId)
    else await filedClaimTask(db, marketplaceId, r, `Return ${r.return_id} changed after filing`, `${reason} Check the existing ticket.`, `changed_after_filing:${r.claim_id}`)
  }
}

/** A draft not yet sent to the marketplace. One sent in a bulk file, still without a ticket, stands like a filed claim. */
const unsent = (r: any) => r.spf_state === "draft" && !r.spf_submission_ref

async function invalidateDraft(db: Queryable, marketplaceId: number, r: any, reason: string, actorId: number): Promise<void> {
  await db.query(
    "UPDATE claims SET spf_state = 'invalidated', status = 'manual_action_required', updated_at = now() WHERE id = $1 AND marketplace_id = $2 AND spf_state = 'draft'",
    [r.claim_id, marketplaceId],
  )
  await db.query(
    "INSERT INTO claim_status_history (claim_id, from_status, to_status, reason, changed_by) VALUES ($1, $2, 'manual_action_required', $3, $4)",
    [r.claim_id, r.claim_status, reason, actorId],
  )
}

async function filedClaimTask(db: Queryable, marketplaceId: number, r: any, title: string, note: string, key: string): Promise<boolean> {
  const task = await db.query(
    `INSERT INTO operator_tasks (claim_id, marketplace_id, marketplace, kind, title, note, source, task_key, return_tracking_id, history)
     VALUES ($1, $2, $3, 'operator_action', $4, $5, 'worker', $6, $7, '[]'::jsonb)
     ON CONFLICT (task_key) WHERE task_key <> '' DO NOTHING RETURNING id`,
    [r.claim_id, marketplaceId, r.marketplace, title, note, key, r.id],
  )
  return task.rows.length > 0
}

// ---------------------------------------------------------------------------------------------------------------
// Scan reconciliation (same code path for scan save, upload and backfill)
// ---------------------------------------------------------------------------------------------------------------

export type ReconcileResult = { status: "linked" | "review" | "no_tracking" | "not_found" | "deferred"; recordIds: number[]; reason?: string; added?: number }

async function recordIntakeReview(db: Queryable, marketplaceId: number, scan: any, value: string, reason: string, candidates: number[]) {
  await db.query(
    `INSERT INTO return_tracking_intake_reviews (marketplace_id, receipt_scan_id, scanned_value, reason, candidate_ids, scanned_at)
     VALUES ($1, $2, $3, $4, $5::int[], $6)
     ON CONFLICT (receipt_scan_id) DO UPDATE SET reason = EXCLUDED.reason, candidate_ids = EXCLUDED.candidate_ids,
       status = 'open', resolved_at = NULL`,
    [marketplaceId, scan.id, value, reason, candidates, scan.scanned_at],
  )
}

// Which saved scan item is which report line (the two SQL lookups below follow the same rule). Myntra and Flipkart
// name the order item. An AJIO line is its JioCode (or, without one on the item, its seller SKU) within its return order.
function isItemOfLine(item: any, line: any): boolean {
  if (line.profile !== "ajio") return item.order_line_id === line.order_line_id || item.order_item_id === line.order_line_id
  if (item.display_identifier_kind === "ajio_return_order_number" && item.order_item_id && item.order_item_id !== line.return_id) return false
  if (item.marketplace_sku_identifier) return item.marketplace_sku_identifier === line.marketplace_sku_code
  const sku = String(line.sku).toUpperCase()
  return Boolean(sku) && [item.marketplace_sku, item.product_sku].some((v) => String(v || "").toUpperCase() === sku)
}
export async function reconcileScan(db: Queryable, marketplaceId: number, scanId: number): Promise<ReconcileResult> {
  // While a report is being saved its lines are not visible yet. A bench scan never waits for that: it is matched by the
  // pass that follows the import (linkScans). Taken by lockOrder as well, which would be too late for them.
  const free = await db.query("SELECT pg_try_advisory_xact_lock_shared(hashtext($1)) AS ok", [`myntra-claim-acct:${marketplaceId}`])
  if (free.rows[0]?.ok === false) {
    deferredScans.add(marketplaceId)
    return { status: "deferred", recordIds: [] }
  }
  const scanRes = await db.query(
    `SELECT rs.id, rs.scanned_at, rs.scanned_by, rs.outcome, rs.scanned_tracking, rs.tracking_id_snapshot,
            rs.forward_tracking_snapshot, rs.order_number_snapshot, rs.matched_tracking_field, er.tracking_id, er.order_number
     FROM receipt_scans rs JOIN expected_returns er ON er.id = rs.expected_return_id
     WHERE rs.id = $1 AND er.marketplace_id = $2`,
    [scanId, marketplaceId],
  )
  const scan = scanRes.rows[0]
  if (!scan) return { status: "not_found", recordIds: [] }
  const values = [...new Set(
    [scan.scanned_tracking, scan.tracking_id_snapshot, scan.forward_tracking_snapshot, scan.tracking_id]
      .map((v) => normalizeAwb(v).value)
      .filter(Boolean),
  )]
  const cands = await db.query(
    `SELECT a.alias_kind, a.normalized, r.id, r.return_type, r.return_id, r.order_id, r.order_rto_date, r.order_line_id, r.quantity,
       r.profile, r.marketplace_sku_code, r.sku
     FROM return_tracking_awb_aliases a JOIN return_tracking_records r ON r.id = a.tracking_record_id
     WHERE a.marketplace_id = $1 AND r.marketplace_id = $1 AND a.normalized = ANY($2::text[])`,
    [marketplaceId, values],
  )
  const primary = values[0] || ""
  // A forward AWB is a receipt only for RTO; a customer return needs its return AWB.
  // Clients that send no scanned barcode matched the lookup row by its AWB, so that AWB is what was scanned. Someone who
  // entered the Order ID or line ID picked that lookup row, so its own AWB counts too: a return AWB, never a forward one.
  const byOrder = scan.matched_tracking_field === "order_number"
  const actualBarcode = normalizeAwb((byOrder ? "" : scan.scanned_tracking) || scan.tracking_id_snapshot || scan.tracking_id).value
  const eligible = [...new Map<number, any>(cands.rows
    .filter((c: any) => String(c.return_type).toUpperCase() === "RTO" || (c.alias_kind === "return" && c.normalized === actualBarcode))
    .map((c: any) => [Number(c.id), c])).values()]
  if (!eligible.length) {
    if (cands.rows.length) {
      await recordIntakeReview(db, marketplaceId, scan, primary, "forward_awb_on_customer_return", cands.rows.map((c: any) => Number(c.id)))
      return { status: "review", recordIds: [], reason: "forward_awb_on_customer_return" }
    }
    // The parcel of a tracked order under an AWB the report does not know: not proof of receipt, but it may be in hand.
    const sameLine = await db.query(
      `SELECT r.id FROM receipt_scan_items i
       CROSS JOIN LATERAL (VALUES (i.order_line_id), (i.order_item_id)) v(line)
       JOIN return_tracking_records r ON r.marketplace_id = $1 AND r.order_line_id = v.line
       WHERE i.receipt_scan_id = $2 AND v.line <> '' AND (r.profile = 'flipkart' OR (r.order_id = $3 AND r.order_id <> ''))
       UNION
       SELECT r.id FROM receipt_scan_items i
       JOIN return_tracking_records r ON r.marketplace_id = $1 AND r.order_id = $3 AND r.order_id <> ''
         AND r.profile = 'ajio' AND r.marketplace_sku_code <> '' AND r.marketplace_sku_code = i.marketplace_sku_identifier
       WHERE i.receipt_scan_id = $2`,
      [marketplaceId, scanId, String(scan.order_number_snapshot || scan.order_number || "").trim()],
    )
    if (sameLine.rows.length) {
      await recordIntakeReview(db, marketplaceId, scan, primary, "order_line_under_unknown_awb", sameLine.rows.map((r: any) => Number(r.id)))
      return { status: "review", recordIds: [], reason: "order_line_under_unknown_awb" }
    }
    const tracked = await db.query("SELECT 1 FROM return_tracking_records WHERE marketplace_id = $1 LIMIT 1", [marketplaceId])
    if (tracked.rows.length) await recordIntakeReview(db, marketplaceId, scan, primary, "no_tracking_match", [])
    return { status: "no_tracking", recordIds: [] }
  }
  const eventOf = (c: any) =>
    c.profile === "myntra" && String(c.return_type).toUpperCase() === "RTO"
      ? `T|${c.order_id}|${toIsoDate(c.order_rto_date)}`
      : `R|${c.return_id}`
  let events = new Map<string, any[]>()
  for (const c of eligible) events.set(eventOf(c), [...(events.get(eventOf(c)) || []), c])
  if (events.size > 1) {
    const order = String(scan.order_number_snapshot || scan.order_number || "").trim()
    events = new Map([...events].filter(([, lines]) => order && lines[0].order_id === order))
  }
  if (events.size !== 1) {
    await recordIntakeReview(db, marketplaceId, scan, primary, "multi_event_awb", eligible.map((c: any) => Number(c.id)))
    return { status: "review", recordIds: [], reason: "multi_event_awb" }
  }
  const lines = [...events.values()][0]
  const items = await db.query(
    `SELECT id, order_item_id, order_line_id, received_qty, marketplace_sku, product_sku, marketplace_sku_identifier,
       display_identifier_kind FROM receipt_scan_items WHERE receipt_scan_id = $1 ORDER BY line_no`,
    [scanId],
  )
  // Each received unit is given to one report line only, so two lines can never both be proved by one item.
  const left = new Map<number, number>(items.rows.map((i: any) => [Number(i.id), Number(i.received_qty || 0)]))
  const got = new Map<number, { qty: number; item: any }>()
  for (const line of lines) {
    let need = Math.max(1, Number(line.quantity) || 1)
    let item: any = null
    let qty = 0
    for (const i of items.rows) {
      const take = isItemOfLine(i, line) ? Math.min(need, left.get(Number(i.id))!) : 0
      if (!take) continue
      left.set(Number(i.id), left.get(Number(i.id))! - take)
      item ??= i
      need -= take
      qty += take
    }
    got.set(Number(line.id), { qty, item })
  }
  const receivedQty = (l: any) => got.get(Number(l.id))!.qty
  const recordIds = [...new Set(lines.filter((l: any) => receivedQty(l) >= Math.max(1, Number(l.quantity) || 1)).map((l: any) => Number(l.id)))]
  // The other lines of a parcel that was opened here are short or missing from it, not undelivered.
  const partial = lines.filter((l: any) => !recordIds.includes(Number(l.id)) && (recordIds.length > 0 || receivedQty(l) > 0))
  if (partial.length) await recordIntakeReview(db, marketplaceId, scan, primary, "partial_receipt", partial.map((l: any) => Number(l.id)))
  if (!recordIds.length) {
    if (partial.length) return { status: "review", recordIds: [], reason: "partial_receipt" }
    await recordIntakeReview(db, marketplaceId, scan, primary, "no_verified_line_receipt", lines.map((l: any) => Number(l.id)))
    return { status: "review", recordIds: [], reason: "no_verified_line_receipt" }
  }
  for (const orderId of [...new Set(lines.map((l: any) => String(l.order_id)))].sort()) {
    await lockOrder(db, marketplaceId, orderId)
  }
  let added = 0
  for (const id of recordIds) {
    const line = lines.find((l: any) => Number(l.id) === id)
    const item = got.get(id)!.item
    const link = await db.query(
      `INSERT INTO return_tracking_scan_links (marketplace_id, tracking_record_id, receipt_scan_id, receipt_scan_item_id, method,
         matched_value, actor_id, received_at, confirmed_quantity, evidence)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb)
       ON CONFLICT DO NOTHING`,
      [marketplaceId, id, scanId, item?.id ?? null, `${line.alias_kind}_awb`, line.normalized, scan.scanned_by, scan.scanned_at,
        got.get(id)!.qty, JSON.stringify({ outcome: scan.outcome })],
    )
    added += link.rowCount || 0
  }
  await db.query(
    `UPDATE return_tracking_records r SET
       is_physically_received = true,
       first_receipt_at = LEAST(COALESCE(r.first_receipt_at, $3::timestamptz), $3::timestamptz),
       physical_scan_id = CASE WHEN r.first_receipt_at IS NULL OR $3::timestamptz < r.first_receipt_at THEN $4 ELSE r.physical_scan_id END,
       physical_scanned_at = LEAST(COALESCE(r.physical_scanned_at, $3::timestamptz), $3::timestamptz),
       physical_scanned_by = COALESCE(r.physical_scanned_by, $5),
       physical_outcome = COALESCE(NULLIF(r.physical_outcome, ''), $6),
       order_id = CASE WHEN r.profile = 'flipkart' AND r.order_id = '' THEN $7 ELSE r.order_id END,
       updated_at = now()
     WHERE r.marketplace_id = $1 AND r.id = ANY($2::int[])`,
    [marketplaceId, recordIds, scan.scanned_at, scanId, scan.scanned_by, scan.outcome || "clear",
      String(scan.order_number_snapshot || scan.order_number || "").trim()],
  )
  // Such a line keeps the review open, so it is not claimed as not received until a person releases it.
  if (!partial.length) await db.query(
    "UPDATE return_tracking_intake_reviews SET status = 'resolved', resolved_at = now() WHERE receipt_scan_id = $1 AND status = 'open'",
    [scanId],
  )
  await applyReceiptEffects(db, marketplaceId, recordIds, Number(scan.scanned_by))
  return { status: "linked", recordIds, added }
}

async function applyLmdoDelivery(db: Queryable, marketplaceId: number, recordIds: number[], actorId: number): Promise<number> {
  if (!recordIds.length) return 0
  // Use the accepted snapshot so older/conflicting exports cannot replace delivery evidence.
  const changed = await db.query(
    `UPDATE return_tracking_records SET actual_delivered_at = portal_last_modified_at,
       actual_delivery_source = 'lmdo_last_modified_on', updated_at = now()
     WHERE marketplace_id = $1 AND id = ANY($2::int[]) AND portal_last_modified_at IS NOT NULL
       AND (actual_delivered_at IS NULL OR actual_delivery_source = 'lmdo_last_modified_on')
       AND (actual_delivered_at IS DISTINCT FROM portal_last_modified_at OR actual_delivery_source <> 'lmdo_last_modified_on')
     RETURNING id`,
    [marketplaceId, recordIds],
  )
  if (changed.rows.length) await applyReceiptEffects(db, marketplaceId, changed.rows.map((r: any) => Number(r.id)), actorId)
  return changed.rows.length
}

async function applyReceiptEffects(db: Queryable, marketplaceId: number, recordIds: number[], actorId: number) {
  const res = await db.query(
    `SELECT r.id, r.order_id, r.return_id, r.profile, r.effective_return_date, r.first_receipt_at, r.actual_delivered_at, r.actual_delivery_source, m.name AS marketplace,
            c.id AS claim_id, c.status AS claim_status, c.spf_state, c.spf_category, c.spf_submission_ref
     FROM return_tracking_records r JOIN marketplaces m ON m.id = r.marketplace_id
     LEFT JOIN claims c ON c.id = r.claim_id AND c.marketplace_id = r.marketplace_id
     WHERE r.marketplace_id = $1 AND r.id = ANY($2::int[])`,
    [marketplaceId, recordIds],
  )
  for (const r of res.rows) {
    if (r.profile !== "myntra") {
      // A warehouse receipt ends every unsubmitted claim that says the parcel never came.
      if (!r.first_receipt_at || !r.claim_id) continue
      if (unsent(r)) await invalidateDraft(db, marketplaceId, r, "Warehouse receipt recorded before submission; draft invalidated.", actorId)
      else if (r.spf_state !== "invalidated") {
        await filedClaimTask(db, marketplaceId, r, `Received after claim filing · return ${r.return_id}`,
          `Update the existing ${r.marketplace} ticket with the warehouse receipt.`, `received_after_filing:${r.claim_id}`)
      }
      continue
    }
    const eff = r.effective_return_date ? toIsoDate(r.effective_return_date) : null
    const day = arrivalDay(r.actual_delivered_at, r.first_receipt_at)
    const age = eff && day ? daysBetween(eff, day) : null
    const delivery = arrivalWords(r.actual_delivered_at, r.first_receipt_at, String(r.actual_delivery_source || ""))
    if (age !== null && age >= 61 && age <= 120) {
      await db.query(
        `INSERT INTO operator_tasks (marketplace_id, marketplace, kind, title, note, source, task_key, return_tracking_id, history)
         VALUES ($1, $2, 'operator_action', $3, $4, 'worker', $5, $6, '[]'::jsonb)
         ON CONFLICT (task_key) WHERE task_key <> '' DO NOTHING`,
        [marketplaceId, r.marketplace, `Late delivery / receipt · order ${r.order_id}`,
          `${delivery} on day ${age} (after 60 days). Close any unsubmitted RNR candidate and record a logistics ticket if the Partner Portal offers one.`,
          `late_receipt:${r.id}`, r.id],
      )
    }
    if (r.claim_id && r.spf_state === "draft" && !(r.spf_category === "delayed_rts_rto" && age !== null && age > 120)) {
      await db.query(
        "UPDATE claims SET spf_state = 'invalidated', status = 'manual_action_required', updated_at = now() WHERE id = $1 AND marketplace_id = $2 AND spf_state = 'draft'",
        [r.claim_id, marketplaceId],
      )
      await db.query(
        "INSERT INTO claim_status_history (claim_id, from_status, to_status, reason, changed_by) VALUES ($1, $2, 'manual_action_required', $3, $4)",
        [r.claim_id, r.claim_status, `${delivery} recorded before SPF submission; draft invalidated for re-evaluation.`, actorId],
      )
    } else if (r.claim_id && r.spf_state === "submitted" && r.spf_category !== "delayed_rts_rto") {
      const task = await db.query(
        `INSERT INTO operator_tasks (claim_id, marketplace_id, marketplace, kind, title, note, source, task_key, return_tracking_id, history)
         VALUES ($1, $2, $3, 'operator_action', $4, $5, 'worker', $6, $7, '[]'::jsonb)
         ON CONFLICT (task_key) WHERE task_key <> '' DO NOTHING RETURNING id`,
        [r.claim_id, marketplaceId, r.marketplace, `Delivery / receipt after SPF filing · order ${r.order_id}`,
          r.claim_status === "paid" ? "Claim already paid: review potential clawback with the Myntra ticket." : `Update the existing Myntra SPF ticket with the ${delivery.toLowerCase()}.`,
          `received_after_filing:${r.claim_id}`, r.id],
      )
      if (task.rows.length) {
        await db.query(
          "INSERT INTO claim_status_history (claim_id, from_status, to_status, reason, changed_by) VALUES ($1, $2, $2, $3, $4)",
          [r.claim_id, r.claim_status, r.claim_status === "paid" ? "Received after SPF filing; claim paid, potential clawback." : "Received after SPF filing; review ticket and settlement.", actorId],
        )
      }
    }
  }
}

// Called inside the scan save transaction (under a savepoint). Only the scan's own account is touched.
export async function syncScanToReturnTracking(db: Queryable, marketplaceId: number, scanId: number): Promise<number> {
  const result = await reconcileScan(db, marketplaceId, scanId)
  return result.recordIds.length
}

// Saved scans that share a barcode with the account's tracking records and have no receipt link to one of them yet. A
// parcel already linked comes back when a later report adds another of its lines, but not for a customer return it only
// shares the forward AWB with: that is never a receipt. A scan of a tracked order line under an AWB the report does not
// know comes back too, for review.
async function unlinkedScans(db: Queryable, marketplaceId: number): Promise<number[]> {
  const res = await db.query(
    `WITH barcodes AS (
       SELECT rs.id, upper(regexp_replace(v.value, '\\s+', '', 'g')) AS normalized
       FROM receipt_scans rs JOIN expected_returns er ON er.id = rs.expected_return_id
       CROSS JOIN LATERAL unnest(ARRAY[rs.scanned_tracking, rs.tracking_id_snapshot, rs.forward_tracking_snapshot, er.tracking_id]) v(value)
       WHERE er.marketplace_id = $1 AND v.value <> ''
     )
     SELECT b.id FROM barcodes b
     JOIN return_tracking_awb_aliases a ON a.marketplace_id = $1 AND a.normalized = b.normalized
     JOIN return_tracking_records r ON r.id = a.tracking_record_id
     WHERE NOT EXISTS (SELECT 1 FROM return_tracking_scan_links l WHERE l.receipt_scan_id = b.id AND l.tracking_record_id = r.id)
       AND (a.alias_kind = 'return' OR upper(r.return_type) = 'RTO'
         OR NOT EXISTS (SELECT 1 FROM return_tracking_scan_links l WHERE l.receipt_scan_id = b.id))
     UNION
     SELECT rs.id FROM receipt_scans rs JOIN expected_returns er ON er.id = rs.expected_return_id
     JOIN receipt_scan_items i ON i.receipt_scan_id = rs.id
     CROSS JOIN LATERAL (VALUES (i.order_line_id), (i.order_item_id)) v(line)
     JOIN return_tracking_records r ON r.marketplace_id = $1 AND r.order_line_id = v.line
       AND (r.profile = 'flipkart' OR r.order_id = COALESCE(NULLIF(rs.order_number_snapshot, ''), er.order_number))
     WHERE er.marketplace_id = $1 AND v.line <> '' AND NOT EXISTS (SELECT 1 FROM return_tracking_scan_links l WHERE l.receipt_scan_id = rs.id)
     UNION
     SELECT rs.id FROM receipt_scans rs JOIN expected_returns er ON er.id = rs.expected_return_id
     JOIN receipt_scan_items i ON i.receipt_scan_id = rs.id
     JOIN return_tracking_records r ON r.marketplace_id = $1 AND r.profile = 'ajio' AND r.marketplace_sku_code <> ''
       AND r.marketplace_sku_code = i.marketplace_sku_identifier AND r.order_id <> ''
       AND r.order_id = COALESCE(NULLIF(rs.order_number_snapshot, ''), er.order_number)
     WHERE er.marketplace_id = $1 AND NOT EXISTS (SELECT 1 FROM return_tracking_scan_links l WHERE l.receipt_scan_id = rs.id)
     ORDER BY 1`,
    [marketplaceId],
  )
  return res.rows.map((r: any) => Number(r.id))
}

// One small transaction per scan. One scan that fails is logged and left for the next run; it never stops the others.
async function linkScans(pool: pg.Pool, marketplaceId: number, scanIds: number[]): Promise<{ linked: number; review: number; failed: number }> {
  const out = { linked: 0, review: 0, failed: 0 }
  if (!scanIds.length) return out
  const client = await pool.connect()
  try {
    for (const id of scanIds) {
      await client.query("BEGIN")
      try {
        const r = await reconcileScan(client, marketplaceId, id)
        await client.query("COMMIT")
        if (r.status === "linked") out.linked += r.added ? 1 : 0
        else if (r.status === "review") out.review++
      } catch (error) {
        await client.query("ROLLBACK")
        out.failed++
        console.warn(`[return-tracking] scan ${id} could not be matched:`, error instanceof Error ? error.message : error)
      }
    }
    return out
  } finally {
    client.release()
  }
}

// Admin: match every saved scan of one account that has no link yet.
export async function backfillScanLinks(pool: pg.Pool, marketplaceId: number): Promise<{ scans: number; linked: number; review: number; failed: number }> {
  const scans = await unlinkedScans(pool, marketplaceId)
  return { scans: scans.length, ...(await linkScans(pool, marketplaceId, scans)) }
}

// ---------------------------------------------------------------------------------------------------------------
// Reads: list, summary counters, order counts, export
// ---------------------------------------------------------------------------------------------------------------

export type ReturnTrackingFilters = {
  marketplaceId?: string | number
  reportMonth?: string
  dateFrom?: string
  dateTo?: string
  returnType?: string
  warehouse?: string
  model?: string
  receiptState?: string
  status?: string
  search?: string
  page?: number
  limit?: number
  refDay?: string
}

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/
const SPF_STATUSES: SpfStatus[] = [
  "virtual_closed", "cancelled_closed", "completion_unverified", "status_unverified", "tracked_only", "claim_pending_confirmation",
  "portal_delivered", "dispute_eligible", "dispute_verify", "dispute_expired",
  "awaiting_receipt", "eligible_rnr", "expired_unclaimed", "portal_delivered_discrepancy", "received", "received_late",
  "delayed_rts_eligible", "delayed_rts_expired", "needs_verification", "claim_draft", "claim_submitted", "received_after_filing",
]

export function storedReturnType(value: string | undefined): StoredReturnType | null {
  const v = String(value || "").trim().toLowerCase()
  if (v === "rto" || v === "courier return") return "Courier Return"
  if (v === "return" || v === "customer return") return "Customer Return"
  if (v === "replacement") return "Replacement"
  if (v === "self ship") return "Self Ship"
  if (v === "other") return "Other"
  return null
}

function scopedIds(allowed: number[], filter?: string | number): number[] {
  const wanted = filter && filter !== "all" ? Number(filter) : null
  return wanted ? allowed.filter((id) => id === wanted) : allowed
}

// Myntra pays one claim per order. A cancelled draft claims nothing, and a bench claim Myntra rejected paid nothing. A
// rejected SPF claim stays the order's claim: it is filed again through Reclaim.
export const liveClaimSql = (claim: string) => `${claim}.spf_state <> 'invalidated' AND NOT (${claim}.status = 'rejected' AND ${claim}.spf_order_id = '')`

// The evaluated view. $1 = account ids, $2 = IST reference day. Every read goes through it.
// Coverage: an account/model/warehouse an Admin switched on is claimed; one switched off is tracked and never claimed
// (claims_off); one nobody decided (coverage_undecided) blocks its claims, and uncovered_status says what they wait for.
// bench_seen_at: the bench scanned a parcel that may be this return but could not confirm it, so it may be in hand.
const spfStatusSql = (blocked: string) => `return_tracking_spf_status(r.effective_return_date, r.first_receipt_at, r.actual_delivered_at,
           lower(btrim(r.portal_status)) IN ('delivered', 'ret delivered', 'return delivered', 'dls'), COALESCE(c.spf_state, ''), ${blocked}, $2::date)`
const LINE_BLOCKED_SQL = `(cardinality(array_remove(array_remove(r.review_reasons, 'rto_date_corrected'), 'policy_coverage_requires_confirmation')) > 0
             OR r.portal_snapshot_conflict OR (seen.record_id IS NOT NULL AND r.first_receipt_at IS NULL AND r.actual_delivered_at IS NULL))`
// order_claims: the live claims of the return's order, SPF and bench, read once per account. Same rule as claimsForOrder().
const PROFILE_SQL = `(VALUES ${TRACKING_PROFILE_LIST
  .map((p) => `('${p.id}', ${p.openDay}, ${p.closeDay}, ${p.disputeDays ?? "NULL"}::int, ${p.needsVerifiedStatus})`).join(", ")}
) AS prof(id, open_day, close_day, dispute_days, needs_verified)`
// A status a person read on the marketplace counts only while no later report has changed what the portal says.
const VERIFIED_SQL = `CASE WHEN r.verified_status_at >= COALESCE(r.portal_changed_at, '-infinity') THEN r.verified_status ELSE '' END`
const MARKET_BLOCKED_SQL = `(EXISTS (SELECT 1 FROM unnest(r.review_reasons) x WHERE split_part(x, ':', 1) IN (${MARKET_BLOCKING_REASONS.map((x) => `'${x}'`).join(", ")}))
             OR r.portal_snapshot_conflict OR (seen.record_id IS NOT NULL AND r.first_receipt_at IS NULL))`
const marketStatusSql = `return_tracking_market_status(r.effective_return_date, r.first_receipt_at, r.portal_delivered, r.portal_delivery_date,
           r.portal_state, ${VERIFIED_SQL}, r.return_type_normalized, COALESCE(c.spf_state, ''), COALESCE(c.spf_submission_ref, ''), ps.active,
           ${MARKET_BLOCKED_SQL}, prof.open_day, prof.close_day, prof.dispute_days, prof.needs_verified, $2::date)`
const EVALUATED_ROWS = `
  SELECT r.*, oc.order_claims, prof.open_day, prof.close_day, prof.dispute_days, ${VERIFIED_SQL} AS verified_now,
         c.spf_deadline AS claim_deadline, m.name AS marketplace_name, COALESCE(c.spf_state, '') AS spf_state, COALESCE(c.spf_ticket_number, '') AS spf_ticket,
         c.status AS claim_status, ps.id IS NULL AS coverage_undecided, ps.active IS FALSE AS claims_off,
         CASE WHEN r.first_receipt_at IS NULL AND r.actual_delivered_at IS NULL THEN seen.scanned_at END AS bench_seen_at,
         (r.portal_delivered OR lower(btrim(r.portal_status)) IN ('delivered', 'ret delivered', 'return delivered', 'dls')) AS says_delivered,
         CASE WHEN r.profile = 'myntra' THEN ${spfStatusSql(`${LINE_BLOCKED_SQL} OR ps.active IS NOT TRUE`)} ELSE ${marketStatusSql} END AS spf_status,
         CASE WHEN r.profile = 'myntra' AND ps.id IS NULL THEN ${spfStatusSql(LINE_BLOCKED_SQL)} END AS uncovered_status
  FROM return_tracking_records r
  JOIN marketplaces m ON m.id = r.marketplace_id
  JOIN ${PROFILE_SQL} ON prof.id = r.profile
  LEFT JOIN claims c ON c.id = r.claim_id AND c.marketplace_id = r.marketplace_id
  LEFT JOIN return_tracking_policy_scopes ps ON ps.marketplace_id = r.marketplace_id AND ps.model = r.model
    AND ps.warehouse_id = r.warehouse_id
  LEFT JOIN (
    SELECT u.record_id, MIN(ir.scanned_at) AS scanned_at
    FROM return_tracking_intake_reviews ir CROSS JOIN LATERAL unnest(ir.candidate_ids) u(record_id)
    WHERE ir.marketplace_id = ANY($1::int[]) AND ir.status = 'open' AND u.record_id <> ALL(ir.released_ids)
    GROUP BY u.record_id
  ) seen ON seen.record_id = r.id
  LEFT JOIN (
    SELECT filed.marketplace_id, o.order_id, array_agg(DISTINCT filed.id) AS order_claims
    FROM claims filed
    LEFT JOIN return_tracking_records rt ON rt.id = filed.return_tracking_id AND rt.marketplace_id = filed.marketplace_id
    LEFT JOIN receipt_scans rs ON rs.id = filed.receipt_scan_id
    LEFT JOIN expected_returns er ON er.id = rs.expected_return_id AND er.marketplace_id = filed.marketplace_id
    CROSS JOIN LATERAL unnest(ARRAY[filed.spf_order_id, rt.order_id, rs.order_number_snapshot, er.order_number]) o(order_id)
    WHERE filed.marketplace_id = ANY($1::int[]) AND o.order_id <> '' AND ${liveClaimSql("filed")}
    GROUP BY 1, 2
  ) oc ON oc.marketplace_id = r.marketplace_id AND oc.order_id = r.order_id
  WHERE r.marketplace_id = ANY($1::int[])`

const DEADLINE_CASE = `CASE
    WHEN e.profile <> 'myntra' THEN CASE
      WHEN e.spf_status IN ('dispute_eligible', 'dispute_expired') THEN e.portal_delivery_date + e.dispute_days
      WHEN e.spf_status IN ('claim_draft', 'claim_pending_confirmation') THEN e.claim_deadline
      WHEN e.spf_status IN ('awaiting_receipt', 'eligible_rnr', 'expired_unclaimed', 'status_unverified', 'claim_blocked',
        'completion_unverified', 'tracked_only') THEN e.effective_return_date + e.close_day
    END
    WHEN e.spf_status IN ('delayed_rts_eligible', 'delayed_rts_expired')
      THEN (LEAST(e.actual_delivered_at, e.first_receipt_at) AT TIME ZONE 'Asia/Kolkata')::date + 7
    WHEN e.spf_status IN ('awaiting_receipt', 'eligible_rnr', 'expired_unclaimed', 'claim_draft', 'portal_delivered_discrepancy')
      THEN e.effective_return_date + 120
  END`
/** Every read goes through this: the rows above with the last day their claim can be filed. */
const evaluated = (rows: string) => `SELECT e.*, ${DEADLINE_CASE} AS deadline_day FROM (${rows}) e`
const EVALUATED = evaluated(EVALUATED_ROWS)
// For reads over a whole account. OFFSET 0 stops PostgreSQL pasting the status expression into every place that reads it,
// which recalculated it many times per row. One order or claim uses EVALUATED, so its filter still reaches an index.
const EVALUATED_ONCE = evaluated(`${EVALUATED_ROWS} OFFSET 0`)
const DEADLINE_SQL = "e.deadline_day"

const CLAIM_DUE_SOON_DAYS = 7
// Another live claim of the order takes it out of claim demand. A row's own claim counts too when it is not an SPF claim.
const OTHER_CLAIM_SQL = `(SELECT MIN(x) FROM unnest(e.order_claims) x WHERE x IS DISTINCT FROM e.claim_id OR e.spf_state = '')`
const CLAIM_DEMAND_SQL = `((e.spf_status IN ('eligible_rnr', 'delayed_rts_eligible', 'dispute_eligible') OR
  (e.spf_status = 'claim_draft' AND CASE WHEN e.profile = 'myntra'
    THEN NOT e.says_delivered AND $2::date - e.effective_return_date BETWEEN 60 AND 120
    ELSE e.deadline_day >= $2::date END))
  AND ${OTHER_CLAIM_SQL} IS NULL)`

// In a claim window today, but nobody decided whether its model and warehouse are claimed.
const CLAIM_BLOCKED_SQL = "(e.uncovered_status IN ('eligible_rnr', 'delayed_rts_eligible') OR e.spf_status = 'claim_blocked')"
const OPEN_SQL = "e.first_receipt_at IS NULL AND e.actual_delivered_at IS NULL AND NOT e.says_delivered AND e.portal_state NOT IN ('virtual', 'cancelled')"
const DELIVERED_SQL = "(e.first_receipt_at IS NOT NULL OR e.actual_delivered_at IS NOT NULL OR e.says_delivered OR e.portal_state = 'virtual')"
const OPENS_SOON_SQL = `e.spf_status = 'awaiting_receipt' AND NOT e.says_delivered AND $2::date - e.effective_return_date BETWEEN e.open_day - 7 AND e.open_day - 1`
const NEEDS_VERIFICATION_SQL = "e.spf_status = 'needs_verification' AND NOT e.claims_off"

function buildWhere(filters: ReturnTrackingFilters, params: unknown[], withStatus: boolean): string[] {
  const where: string[] = []
  const add = (sql: string, value: unknown) => {
    params.push(value)
    where.push(sql.replace("?", `$${params.length}`))
  }
  if (filters.reportMonth && /^\d{4}-\d{2}$/.test(filters.reportMonth)) {
    add("to_char(e.effective_return_date, 'YYYY-MM') = ?", filters.reportMonth)
  }
  if (filters.dateFrom && ISO_DAY.test(filters.dateFrom)) add("e.effective_return_date >= ?::date", filters.dateFrom)
  if (filters.dateTo && ISO_DAY.test(filters.dateTo)) add("e.effective_return_date <= ?::date", filters.dateTo)
  const type = storedReturnType(filters.returnType)
  if (type) add("e.return_type_normalized = ?", type)
  if (filters.warehouse && filters.warehouse !== "all") add("e.warehouse_id = ?", filters.warehouse)
  if (filters.model && filters.model !== "all") add("e.model = ?", filters.model.toUpperCase())
  // A view like the status: the counters and the volume tables keep counting every state.
  if (!withStatus) { /* all states */ }
  else if (filters.receiptState === "received") where.push("(e.first_receipt_at IS NOT NULL OR e.actual_delivered_at IS NOT NULL)")
  else if (filters.receiptState === "not_received") where.push("e.first_receipt_at IS NULL AND e.actual_delivered_at IS NULL")
  else if (filters.receiptState === "late") where.push("e.spf_status IN ('received_late', 'delayed_rts_eligible', 'delayed_rts_expired')")
  else if (filters.receiptState === "discrepancy") {
    where.push("e.spf_status IN ('portal_delivered_discrepancy', 'dispute_eligible', 'dispute_verify', 'dispute_expired')")
  }
  if (filters.search && filters.search.trim()) {
    // A Flipkart tracking number copied from the report starts with "RTr:".
    params.push(`%${filters.search.trim().replace(/^RTr:/i, "").replace(/[\\%_]/g, "\\$&")}%`)
    const p = `$${params.length}`
    where.push(`(e.return_tracking_number ILIKE ${p} OR e.forward_tracking_number ILIKE ${p} OR e.return_id ILIKE ${p}
      OR e.order_id ILIKE ${p} OR e.order_line_id ILIKE ${p} OR e.sku ILIKE ${p} OR e.myntra_sku_code ILIKE ${p}
      OR e.marketplace_sku_code ILIKE ${p} OR e.seller_order_id ILIKE ${p})`)
  }
  if (withStatus && filters.status && filters.status !== "all") {
    if (filters.status === "tracking") where.push(OPEN_SQL)
    else if (filters.status === "delivered") where.push(DELIVERED_SQL)
    else if (filters.status === "claimable") {
      where.push(CLAIM_DEMAND_SQL)
    }
    else if (filters.status === "claim_due_soon") where.push(`${CLAIM_DEMAND_SQL} AND (${DEADLINE_SQL}) - $2::date BETWEEN 0 AND ${CLAIM_DUE_SOON_DAYS}`)
    else if (filters.status === "opens_soon") where.push(OPENS_SOON_SQL)
    else if (filters.status === "submitted") where.push("e.spf_status IN ('claim_submitted', 'received_after_filing')")
    else if (filters.status === "eligible") where.push("e.spf_status IN ('eligible_rnr', 'delayed_rts_eligible', 'dispute_eligible')")
    else if (filters.status === "claim_pending") where.push("e.spf_status IN ('claim_draft', 'claim_pending_confirmation')")
    else if (filters.status === "expiring_soon") {
      where.push(`e.spf_status IN ('eligible_rnr', 'delayed_rts_eligible', 'dispute_eligible', 'claim_draft') AND (${DEADLINE_SQL}) - $2::date BETWEEN 0 AND ${EXPIRING_SOON_DAYS}`)
    } else if (filters.status === "delayed") where.push("e.spf_status IN ('delayed_rts_eligible', 'delayed_rts_expired')")
    else if (filters.status === "claim_blocked") where.push(CLAIM_BLOCKED_SQL)
    else if (filters.status === "needs_verification") where.push(NEEDS_VERIFICATION_SQL)
    else if (SPF_STATUSES.includes(filters.status as SpfStatus)) add("e.spf_status = ?", filters.status)
  }
  return where
}

export type ReturnTrackingRow = ReturnType<typeof mapRow>

function toIsoDate(v: unknown): string | null {
  if (!v) return null
  if (v instanceof Date) return `${v.getFullYear()}-${pad(v.getMonth() + 1)}-${pad(v.getDate())}`
  return String(v).slice(0, 10)
}
const toIso = (v: unknown) => (v ? (v instanceof Date ? v.toISOString() : new Date(String(v)).toISOString()) : null)

export type DeliveryState = "delivered" | "portal_delivered" | "not_delivered"

// AJIO and Flipkart: the status and its last day come from SQL; this only counts the days and says it in words.
function marketAging(row: any, refDay: string): SpfAging {
  const effective = toIsoDate(row.effective_return_date)
  const status = String(row.spf_status) as SpfStatus
  const deadline = toIsoDate(row.deadline_day)
  const daysRemaining = deadline ? daysBetween(refDay, deadline) : null
  return {
    status,
    ageDays: effective ? daysBetween(effective, refDay) : null,
    deliveryDay: toIsoDate(row.portal_delivery_date),
    deliveryAgeDays: null,
    deadline,
    daysRemaining,
    expiringSoon: ["eligible_rnr", "dispute_eligible", "claim_draft"].includes(status) &&
      daysRemaining !== null && daysRemaining >= 0 && daysRemaining <= EXPIRING_SOON_DAYS,
  }
}

function marketRemark(a: SpfAging, row: any): string {
  const portal = row.marketplace_name
  switch (a.status) {
    case "virtual_closed": return "Virtual return · no parcel to receive, no claim"
    case "cancelled_closed": return "Return cancelled · not claimable"
    case "completion_unverified": return `Completed on ${portal} with no delivery record · check it there`
    case "awaiting_receipt": return `Awaiting warehouse receipt · day ${a.ageDays} · claim opens day ${row.open_day}`
    case "status_unverified": return `Check the return's status on ${portal} before claiming · deadline ${a.deadline}`
    case "tracked_only": return "Tracked only · no claim for this return type or account setting"
    case "claim_blocked": return `Claim coverage not decided · window closes ${a.deadline}`
    case "eligible_rnr": return `Not received · review the claim · deadline ${a.deadline}`
    case "claim_draft": return `Claim draft · deadline ${a.deadline}`
    case "claim_pending_confirmation": return "Submitted to the portal · waiting for the ticket number"
    case "claim_submitted": return `Ticket ${row.spf_ticket} recorded`
    case "received_after_filing": return "Received after filing · review the ticket and settlement"
    case "received":
    case "received_late": return `Received at the warehouse`
    case "portal_delivered": return `${portal} reports it delivered · tracked only`
    case "portal_delivered_discrepancy": return `${portal} reports it delivered, not scanned · verify POD and warehouse scans`
    case "dispute_eligible": return `${portal} reports it delivered, not scanned · dispute by ${a.deadline}`
    case "dispute_verify": return "Reported delivered without a date · verify now"
    case "dispute_expired": return `Reported delivered, not scanned · dispute window closed ${a.deadline}`
    case "expired_unclaimed": return "Not received · claim window closed"
    default: return "Needs verification before any claim"
  }
}

function mapRow(row: any, refDay: string) {
  const myntra = row.profile === "myntra"
  const aging = !myntra ? marketAging(row, refDay) : computeSpfAging(
    {
      effectiveDate: toIsoDate(row.effective_return_date),
      receivedAt: row.first_receipt_at,
      deliveredAt: row.actual_delivered_at,
      portalDelivered: Boolean(row.says_delivered),
      spfState: row.spf_state,
      blocked: (row.review_reasons || []).some((reason: string) => !["rto_date_corrected", "policy_coverage_requires_confirmation"].includes(reason)) ||
        Boolean(row.coverage_undecided) || Boolean(row.claims_off) || Boolean(row.portal_snapshot_conflict) || Boolean(row.bench_seen_at),
    },
    refDay,
  )
  const pair = myntra ? `${row.model} warehouse ${row.warehouse_id || "(blank)"}` : [row.model, row.warehouse_id].filter(Boolean).join(" ") || "unknown fulfilment"
  const reviewReasons: string[] = (row.review_reasons || []).filter((reason: string) => reason !== "policy_coverage_requires_confirmation" || row.coverage_undecided)
  if (row.coverage_undecided) reviewReasons.push(`coverage_undecided: ${pair}`)
  if (row.claims_off) reviewReasons.push(`claims_switched_off: ${pair}`)
  if (row.portal_snapshot_conflict) reviewReasons.push("portal_snapshot_order_unknown")
  if (row.bench_seen_at) reviewReasons.push(`scanned_at_bench_unconfirmed: ${toIstDay(row.bench_seen_at)}`)
  return {
    id: Number(row.id),
    marketplaceId: Number(row.marketplace_id),
    marketplaceName: String(row.marketplace_name || ""),
    sellerId: String(row.seller_id || ""),
    orderId: String(row.order_id || ""),
    orderLineId: String(row.order_line_id || ""),
    returnId: String(row.return_id || ""),
    sellerOrderId: String(row.seller_order_id || ""),
    orderGroupId: String(row.order_group_id || ""),
    storePacketId: String(row.store_packet_id || ""),
    sellerPacketId: String(row.seller_packet_id || ""),
    returnTrackingNumber: String(row.return_tracking_number || ""),
    forwardTrackingNumber: String(row.forward_tracking_number || ""),
    returnType: String(row.return_type_normalized || "") as StoredReturnType,
    returnCreationDate: toIsoDate(row.effective_return_date),
    effectiveDateSource: String(row.effective_date_source || ""),
    returnCreatedDate: toIsoDate(row.return_created_date),
    orderRtoDate: toIsoDate(row.order_rto_date),
    portalStatus: String(row.portal_status || ""),
    portalSubStatus: String(row.portal_sub_status || ""),
    returnMode: String(row.return_mode || ""),
    portalLastModifiedAt: toIso(row.portal_last_modified_at),
    sku: String(row.sku || ""),
    myntraSkuCode: String(row.myntra_sku_code || ""),
    quantity: Number(row.quantity || 0),
    model: String(row.model || ""),
    warehouseId: String(row.warehouse_id || ""),
    firstReceiptAt: toIso(row.first_receipt_at),
    actualDeliveredAt: toIso(row.actual_delivered_at),
    actualDeliverySource: String(row.actual_delivery_source || ""),
    receiptScanId: row.physical_scan_id ? Number(row.physical_scan_id) : null,
    profile: String(row.profile) as TrackingProfileId,
    marketplaceSkuCode: String(row.marketplace_sku_code || ""),
    portalDelivered: Boolean(row.says_delivered),
    portalDeliveryDate: toIsoDate(row.portal_delivery_date),
    portalDeliveredAt: toIso(row.portal_delivered_at),
    deliveryEvidence: String(row.delivery_evidence || ""),
    portalState: String(row.portal_state || ""),
    verifiedStatus: String(row.verified_now || ""),
    verifiedStatusAt: row.verified_now ? toIso(row.verified_status_at) : null,
    openDay: Number(row.open_day),
    closeDay: Number(row.close_day),
    // AJIO's own claims about what arrived (short, damaged, wrong article) close 72 hours after delivery.
    inspectionDeadline: row.profile === "ajio" && (row.portal_delivered_at || row.first_receipt_at)
      ? ajioInspectionDeadline(row.portal_delivered_at || row.first_receipt_at) : null,
    spfStatus: aging.status,
    spfClaimDemand: Boolean(row.spf_claim_demand),
    ageDays: aging.ageDays,
    deadline: aging.deadline,
    daysRemaining: aging.daysRemaining,
    expiringSoon: aging.expiringSoon,
    deliveryRemark: !myntra ? marketRemark(aging, row) : row.claims_off && aging.status === "needs_verification"
      ? `Tracked only · SPF claims are switched off for ${pair}`
      : deliveryRemark(aging, String(row.spf_ticket || ""),
        arrivalWords(row.actual_delivered_at, row.first_receipt_at, String(row.actual_delivery_source || ""))),
    // What a person asks first: did this return come back? A dated delivery or a bench receipt is proof; a portal status alone is not.
    // For AJIO and Flipkart a warehouse receipt and the portal's delivery stay two facts.
    deliveryState: (row.first_receipt_at || row.actual_delivered_at ? "delivered" : row.says_delivered ? "portal_delivered" : "not_delivered") as DeliveryState,
    claimsOff: Boolean(row.claims_off),
    benchSeenAt: toIso(row.bench_seen_at),
    portalSnapshotAt: toIso(row.portal_snapshot_at),
    otherClaimId: row.other_claim_id ? Number(row.other_claim_id) : null,
    operatorNote: String(row.operator_note || ""),
    reviewReasons,
    claimId: row.claim_id ? Number(row.claim_id) : null,
    claimState: String(row.spf_state || ""),
    ticketNumber: String(row.spf_ticket || ""),
  }
}

export async function getReturnTrackingList(db: Queryable, allowedIds: number[], filters: ReturnTrackingFilters) {
  const ids = scopedIds(allowedIds, filters.marketplaceId)
  const page = Math.max(1, filters.page || 1)
  const limit = Math.max(1, Math.min(10_000, filters.limit || 50))
  const refDay = filters.refDay && ISO_DAY.test(filters.refDay) ? filters.refDay : istToday()
  if (!ids.length) return { records: [], total: 0, page, limit, refDay, reports: [] }
  const params: unknown[] = [ids, refDay]
  const where = buildWhere(filters, params, true)
  const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : ""
  const count = await db.query(`SELECT COUNT(*)::int AS n FROM (${EVALUATED}) e ${whereSql}`, params)
  params.push(limit, (page - 1) * limit)
  const list = await db.query(
    `SELECT e.*, ${CLAIM_DEMAND_SQL} AS spf_claim_demand, ${OTHER_CLAIM_SQL} AS other_claim_id FROM (${EVALUATED}) e ${whereSql}
     ORDER BY e.effective_return_date ASC NULLS FIRST, e.id LIMIT $${params.length - 1} OFFSET $${params.length}`,
    params,
  )
  const reports = await db.query(
    `SELECT m.id, m.name, MAX(r.portal_snapshot_at) AS report_at FROM return_tracking_records r JOIN marketplaces m ON m.id = r.marketplace_id
     WHERE r.marketplace_id = ANY($1::int[]) GROUP BY m.id ORDER BY m.name`,
    [ids],
  )
  return {
    records: list.rows.map((r: any) => mapRow(r, refDay)), total: Number(count.rows[0]?.n || 0), page, limit, refDay,
    // The newest Myntra report each account was imported from. Deliveries after it are not known here.
    reports: reports.rows.map((r: any) => ({ marketplaceId: Number(r.id), marketplaceName: String(r.name), reportAt: toIso(r.report_at) })),
  }
}

/** The stored returns that share a claim subject, evaluated for one day. */
export async function evaluatedReturns(
  db: Queryable, marketplaceId: number, key: "return_id" | "order_line_id" | "claim_id", value: string | number, refDay: string,
): Promise<ReturnTrackingRow[]> {
  const res = await db.query(`SELECT e.* FROM (${EVALUATED}) e WHERE e.${key} = $3 ORDER BY e.id`, [[marketplaceId], refDay, value])
  return res.rows.map((row: any) => mapRow(row, refDay))
}

export type ReturnTrackingSummary = {
  refDay: string
  totalLines: number
  activelyEligible: number
  expiringSoon: number
  delayedDelivery: number
  portalDeliveredDiscrepancies: number
  receivedAfter60: number
  expired: number
  needsVerification: number
  awaitingReceipt: number
  received: number
  claimDrafts: number
  claimsSubmitted: number
  claimDemand: number
  claimDueSoon: number
  claimBlocked: number
  inTransit: number
  deliveredRecords: number
  /** Not delivered, and the SPF window opens within 7 days (day 53 to 59). */
  opensSoon: number
  orders: { returnType: StoredReturnType; orders: number; lines: number; units: number }[]
}

export async function getReturnTrackingSummary(db: Queryable, allowedIds: number[], filters: ReturnTrackingFilters = {}): Promise<ReturnTrackingSummary> {
  const refDay = filters.refDay && ISO_DAY.test(filters.refDay) ? filters.refDay : istToday()
  const ids = scopedIds(allowedIds, filters.marketplaceId)
  const zero: ReturnTrackingSummary = {
    refDay, totalLines: 0, activelyEligible: 0, expiringSoon: 0, delayedDelivery: 0, portalDeliveredDiscrepancies: 0,
    receivedAfter60: 0, expired: 0, needsVerification: 0, awaitingReceipt: 0, received: 0, claimDrafts: 0, claimsSubmitted: 0,
    claimDemand: 0, claimDueSoon: 0, claimBlocked: 0, inTransit: 0, deliveredRecords: 0, opensSoon: 0, orders: [],
  }
  if (!ids.length) return zero
  const params: unknown[] = [ids, refDay]
  const where = buildWhere(filters, params, false)
  const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : ""
  const counted = db.query(
    `SELECT
       COUNT(*)::int AS total,
       COUNT(*) FILTER (WHERE e.spf_status IN ('eligible_rnr', 'delayed_rts_eligible', 'dispute_eligible'))::int AS eligible,
       COUNT(*) FILTER (WHERE e.spf_status IN ('eligible_rnr', 'delayed_rts_eligible', 'dispute_eligible', 'claim_draft')
         AND (${DEADLINE_SQL}) - $2::date BETWEEN 0 AND ${EXPIRING_SOON_DAYS})::int AS expiring,
       COUNT(*) FILTER (WHERE e.spf_status IN ('delayed_rts_eligible', 'delayed_rts_expired'))::int AS delayed,
       COUNT(*) FILTER (WHERE e.spf_status IN ('portal_delivered_discrepancy', 'dispute_eligible', 'dispute_verify', 'dispute_expired'))::int AS discrepancy,
       COUNT(*) FILTER (WHERE e.spf_status = 'received_late')::int AS late,
       COUNT(*) FILTER (WHERE e.spf_status = 'expired_unclaimed')::int AS expired,
       COUNT(*) FILTER (WHERE ${NEEDS_VERIFICATION_SQL})::int AS review,
       COUNT(*) FILTER (WHERE ${CLAIM_BLOCKED_SQL})::int AS blocked,
       COUNT(*) FILTER (WHERE e.spf_status = 'awaiting_receipt')::int AS awaiting,
       COUNT(*) FILTER (WHERE e.first_receipt_at IS NOT NULL OR e.actual_delivered_at IS NOT NULL)::int AS received,
       COUNT(*) FILTER (WHERE e.spf_status IN ('claim_draft', 'claim_pending_confirmation'))::int AS drafts,
       COUNT(*) FILTER (WHERE e.spf_status IN ('claim_submitted', 'received_after_filing'))::int AS submitted,
       COUNT(*) FILTER (WHERE e.demand)::int AS demand,
       COUNT(*) FILTER (WHERE e.demand AND (${DEADLINE_SQL}) - $2::date BETWEEN 0 AND ${CLAIM_DUE_SOON_DAYS})::int AS due_soon,
       COUNT(*) FILTER (WHERE ${OPEN_SQL})::int AS in_transit,
       COUNT(*) FILTER (WHERE ${DELIVERED_SQL})::int AS delivered,
       COUNT(*) FILTER (WHERE ${OPENS_SOON_SQL})::int AS opens_soon
     FROM (SELECT e.*, ${CLAIM_DEMAND_SQL} AS demand FROM (${EVALUATED_ONCE}) e ${whereSql} OFFSET 0) e`,
    params,
  )
  const [res, orders] = await Promise.all([counted, getReturnTrackingOrderCounts(db, allowedIds, { ...filters, refDay }, "all")])
  const r = res.rows[0] || {}
  return {
    refDay,
    totalLines: Number(r.total || 0),
    activelyEligible: Number(r.eligible || 0),
    expiringSoon: Number(r.expiring || 0),
    delayedDelivery: Number(r.delayed || 0),
    portalDeliveredDiscrepancies: Number(r.discrepancy || 0),
    receivedAfter60: Number(r.late || 0),
    expired: Number(r.expired || 0),
    needsVerification: Number(r.review || 0),
    awaitingReceipt: Number(r.awaiting || 0),
    received: Number(r.received || 0),
    claimDrafts: Number(r.drafts || 0),
    claimsSubmitted: Number(r.submitted || 0),
    claimDemand: Number(r.demand || 0),
    claimDueSoon: Number(r.due_soon || 0),
    claimBlocked: Number(r.blocked || 0),
    inTransit: Number(r.in_transit || 0),
    deliveredRecords: Number(r.delivered || 0),
    opensSoon: Number(r.opens_soon || 0),
    orders: orders.map((o) => ({ returnType: o.returnType, orders: o.orders, lines: o.lines, units: o.units })),
  }
}

export type TrackingUpload = {
  id: number; marketplaceId: number; marketplaceName: string; filename: string
  /** The month the person chose for the file. For a report imported before the choice existed, the month of its first return date. */
  month: string; monthChosen: boolean
  reportFrom: string | null; reportTo: string | null; exportAt: string | null; uploadedAt: string; uploadedBy: string
  rows: number; inserted: number; updated: number; unchanged: number
}

/** The reports imported for the accounts a user may see, newest first, and the months from the rollout to today. */
export async function listTrackingUploads(db: Queryable, allowedIds: number[], today: string = istToday()) {
  const months: string[] = []
  for (let m = today.slice(0, 7); m >= ROLLOUT_MONTH; m = addDaysIso(`${m}-01`, -1).slice(0, 7)) months.push(m)
  if (!allowedIds.length) return { months, uploads: [] as TrackingUpload[] }
  const res = await db.query(
    `SELECT b.id, b.marketplace_id, m.name AS marketplace, b.filename, b.report_month, b.report_from, b.report_to, b.export_at, b.created_at,
            b.row_count, b.result_counts, COALESCE(u.name, '') AS uploaded_by
     FROM upload_batches b JOIN marketplaces m ON m.id = b.marketplace_id LEFT JOIN users u ON u.id = b.uploaded_by
     WHERE b.report_kind = ANY($1::text[]) AND b.status = 'tracking_committed' AND b.marketplace_id = ANY($2::int[])
     ORDER BY b.id DESC LIMIT 300`,
    [TRACKING_PROFILE_LIST.map((p) => p.reportKind), allowedIds],
  )
  const uploads: TrackingUpload[] = res.rows.map((r: any) => {
    const counts = r.result_counts || {}
    return {
      id: Number(r.id), marketplaceId: Number(r.marketplace_id), marketplaceName: String(r.marketplace), filename: String(r.filename),
      month: String(r.report_month || toIsoDate(r.report_from)?.slice(0, 7) || ""), monthChosen: Boolean(r.report_month),
      reportFrom: toIsoDate(r.report_from), reportTo: toIsoDate(r.report_to), exportAt: toIso(r.export_at), uploadedAt: toIso(r.created_at)!,
      uploadedBy: String(r.uploaded_by), rows: Number(r.row_count || 0),
      inserted: Number(counts.inserted || 0), updated: Number(counts.updated || 0), unchanged: Number(counts.unchanged || 0),
    }
  })
  return { months, uploads }
}

/** Every account/model/warehouse seen in the reports, with the Admin's decision: true, false, or null when undecided. */
export async function listPolicyScopes(db: Queryable, allowedIds: number[]) {
  const res = await db.query(
    `SELECT COALESCE(p.marketplace_id, ps.marketplace_id) AS marketplace_id, m.name AS marketplace, COALESCE(p.model, ps.model) AS model,
            COALESCE(p.warehouse_id, ps.warehouse_id) AS warehouse_id, COALESCE(p.lines, 0)::int AS lines, COALESCE(p.open, 0)::int AS open,
            ps.active, COALESCE(ps.note, '') AS note, ps.updated_at
     FROM (
       SELECT marketplace_id, model, warehouse_id, COUNT(*) AS lines,
              COUNT(*) FILTER (WHERE first_receipt_at IS NULL AND actual_delivered_at IS NULL) AS open
       FROM return_tracking_records WHERE marketplace_id = ANY($1::int[]) GROUP BY 1, 2, 3
     ) p
     FULL JOIN (SELECT * FROM return_tracking_policy_scopes WHERE marketplace_id = ANY($1::int[])) ps
       ON ps.marketplace_id = p.marketplace_id AND ps.model = p.model AND ps.warehouse_id = p.warehouse_id
     JOIN marketplaces m ON m.id = COALESCE(p.marketplace_id, ps.marketplace_id)
     ORDER BY 2, 3 DESC, 5 DESC, 4`,
    [allowedIds],
  )
  return res.rows.map((r: any) => ({
    marketplaceId: Number(r.marketplace_id), marketplace: String(r.marketplace), model: String(r.model), warehouseId: String(r.warehouse_id),
    lines: Number(r.lines), open: Number(r.open), active: r.active === null ? null : Boolean(r.active), note: String(r.note), updatedAt: toIso(r.updated_at),
  }))
}

// Distinct (marketplace_id, order_id) per stored return type, grouped by effective_return_date. Each period is
// counted directly, so an order with lines on two days counts once per day and once in the month.
export async function getReturnTrackingOrderCounts(
  db: Queryable,
  allowedIds: number[],
  filters: ReturnTrackingFilters,
  groupBy: "day" | "month" | "all",
): Promise<{ period: string; returnType: StoredReturnType; orders: number; lines: number; units: number }[]> {
  const ids = scopedIds(allowedIds, filters.marketplaceId)
  if (!ids.length) return []
  const refDay = filters.refDay && ISO_DAY.test(filters.refDay) ? filters.refDay : istToday()
  const params: unknown[] = [ids, refDay]
  const where = ["e.effective_return_date IS NOT NULL", ...buildWhere(filters, params, false)]
  const period = groupBy === "day" ? "to_char(e.effective_return_date, 'YYYY-MM-DD')" : groupBy === "month" ? "to_char(e.effective_return_date, 'YYYY-MM')" : "'all'"
  const res = await db.query(
    `SELECT ${period} AS period, e.return_type_normalized AS return_type,
            COUNT(DISTINCT (e.marketplace_id || '|' || CASE WHEN e.profile = 'flipkart' THEN e.order_line_id ELSE e.order_id END) COLLATE "C")::int AS orders,
            COUNT(*)::int AS lines, COALESCE(SUM(e.quantity), 0)::int AS units
     FROM (${EVALUATED}) e WHERE ${where.join(" AND ")}
     GROUP BY 1, 2 ORDER BY 1, 2`,
    params,
  )
  return res.rows.map((r: any) => ({ period: String(r.period), returnType: r.return_type, orders: Number(r.orders), lines: Number(r.lines), units: Number(r.units) }))
}

export type DeliveredCounts = {
  events: number; orders: number; lines: number; units: number
  portalDelivered: number; scanned: number; matched: number; portalOnly: number; scannedOnly: number; virtual: number
  /** Portal delivered, not scanned, on a model and warehouse an Admin switched to claim: someone should look. */
  scanMissing: number
  /** Portal delivered, not scanned, tracked only or coverage undecided. */
  portalOnlyTracked: number
  review: number
}
export type DeliveredSnapshotRow = DeliveredCounts & { marketplaceId: number; month: string; returnType: string; model: string }

/**
 * The delivered returns as counts, read from the stored facts on every call, so it is never stale after an import or a
 * scan. Delivered means virtual, received at the warehouse, or reported delivered by the portal; these stay separate
 * facts. `matched`, `scannedOnly`, `portalOnly` and `virtual` do not overlap and add up to `lines`.
 */
export async function getDeliveredSnapshot(db: Queryable, allowedIds: number[], filters: ReturnTrackingFilters = {}) {
  const ids = scopedIds(allowedIds, filters.marketplaceId)
  const asOf = new Date().toISOString()
  const empty = { asOf, rows: [] as DeliveredSnapshotRow[], byType: [] as (DeliveredCounts & { returnType: string })[], byAccount: [] as (DeliveredCounts & { marketplaceId: number; reportAt: string | null })[], total: null as DeliveredCounts | null }
  if (!ids.length) return empty
  const params: unknown[] = [ids]
  const where = ["r.marketplace_id = ANY($1::int[])"]
  const add = (sql: string, value: unknown) => { params.push(value); where.push(sql.replace("?", `$${params.length}`)) }
  if (filters.reportMonth && /^\d{4}-\d{2}$/.test(filters.reportMonth)) add("to_char(r.effective_return_date, 'YYYY-MM') = ?", filters.reportMonth)
  const type = storedReturnType(filters.returnType)
  if (type) add("r.return_type_normalized = ?", type)
  if (filters.warehouse && filters.warehouse !== "all") add("r.warehouse_id = ?", filters.warehouse)
  if (filters.model && filters.model !== "all") add("r.model = ?", filters.model.toUpperCase())
  const res = await db.query(
    `WITH d AS (
       SELECT r.marketplace_id, COALESCE(to_char(r.effective_return_date, 'YYYY-MM'), '') AS month,
              r.return_type_normalized AS return_type, r.model, r.quantity, r.portal_snapshot_at,
              COALESCE(NULLIF(r.return_id, ''), r.order_line_id, r.id::text) AS event,
              CASE WHEN r.profile = 'flipkart' THEN r.order_line_id ELSE r.order_id END AS ord,
              r.portal_state = 'virtual' AS is_virtual,
              r.first_receipt_at IS NOT NULL AS scanned,
              r.portal_delivered OR r.actual_delivered_at IS NOT NULL
                OR lower(btrim(r.portal_status)) IN ('delivered', 'ret delivered', 'return delivered', 'dls') AS portal,
              cardinality(r.review_reasons) > 0 AS review,
              ps.active IS TRUE AS covered
       FROM return_tracking_records r
       LEFT JOIN return_tracking_policy_scopes ps
         ON ps.marketplace_id = r.marketplace_id AND ps.model = r.model AND ps.warehouse_id = r.warehouse_id
       WHERE ${where.join(" AND ")}
     )
     SELECT GROUPING(marketplace_id, month, return_type, model) AS level, marketplace_id, month, return_type, model,
            MAX(portal_snapshot_at) AS report_at,
            COUNT(DISTINCT (marketplace_id || '|' || event) COLLATE "C")::int AS events,
            COUNT(DISTINCT (marketplace_id || '|' || ord) COLLATE "C") FILTER (WHERE ord <> '')::int AS orders,
            COUNT(*)::int AS lines, COALESCE(SUM(quantity), 0)::int AS units,
            COUNT(*) FILTER (WHERE portal AND NOT is_virtual)::int AS portal_delivered,
            COUNT(*) FILTER (WHERE scanned)::int AS scanned,
            COUNT(*) FILTER (WHERE scanned AND portal AND NOT is_virtual)::int AS matched,
            COUNT(*) FILTER (WHERE portal AND NOT scanned AND NOT is_virtual)::int AS portal_only,
            COUNT(*) FILTER (WHERE scanned AND (NOT portal OR is_virtual))::int AS scanned_only,
            COUNT(*) FILTER (WHERE is_virtual AND NOT scanned)::int AS virtual,
            COUNT(*) FILTER (WHERE portal AND NOT scanned AND NOT is_virtual AND covered)::int AS scan_missing,
            COUNT(*) FILTER (WHERE portal AND NOT scanned AND NOT is_virtual AND NOT covered)::int AS portal_only_tracked,
            COUNT(*) FILTER (WHERE review)::int AS review
     FROM d WHERE is_virtual OR scanned OR portal
     GROUP BY GROUPING SETS ((marketplace_id, month, return_type, model), (marketplace_id), (return_type), ())
     ORDER BY marketplace_id, month DESC, return_type, model`,
    params,
  )
  const counts = (r: any): DeliveredCounts => ({
    events: Number(r.events), orders: Number(r.orders), lines: Number(r.lines), units: Number(r.units),
    portalDelivered: Number(r.portal_delivered), scanned: Number(r.scanned), matched: Number(r.matched), portalOnly: Number(r.portal_only),
    scannedOnly: Number(r.scanned_only), virtual: Number(r.virtual), scanMissing: Number(r.scan_missing),
    portalOnlyTracked: Number(r.portal_only_tracked), review: Number(r.review),
  })
  // GROUPING() sets a bit for each column a row is summed over: 0 detail, 7 account, 13 return type, 15 everything.
  const out = empty
  for (const r of res.rows) {
    const level = Number(r.level)
    if (level === 0) out.rows.push({ ...counts(r), marketplaceId: Number(r.marketplace_id), month: String(r.month), returnType: String(r.return_type), model: String(r.model) })
    else if (level === 7) out.byAccount.push({ ...counts(r), marketplaceId: Number(r.marketplace_id), reportAt: toIso(r.report_at) })
    else if (level === 13) out.byType.push({ ...counts(r), returnType: String(r.return_type) })
    else out.total = counts(r)
  }
  return out
}

export const TRACKING_CSV_HEADERS = [
  "Account", "Seller ID", "Return Type", "Return Creation Date", "Date Source", "Order ID", "Order Line ID", "Return ID",
  "Return AWB", "Forward AWB", "Seller SKU", "Myntra SKU", "Quantity", "Model", "Warehouse", "Portal Status",
  "Portal Last Modified", "First Verified Receipt", "Delivery Date", "Delivery Source", "Match Source", "SPF Status", "Age (days)",
  "Deadline", "Days Remaining", "Delivery Remark", "Operator Note", "Review Reasons", "Claim State", "Ticket Number", "Myntra Report Date",
]
/** The columns the SPF claim file adds after TRACKING_CSV_HEADERS. */
export const SPF_CSV_EXTRA_HEADERS = ["Policy Version", "SPF Category", "Window Opens (IST)", "Required Evidence", "Filing Channel", "Policy Checks", "Claim Description"]

export function trackingCsv(rows: ReturnTrackingRow[], spf = false): string {
  const headers = spf ? [...TRACKING_CSV_HEADERS, ...SPF_CSV_EXTRA_HEADERS] : TRACKING_CSV_HEADERS
  // Identifiers are quoted text; a leading formula character is neutralised.
  const cell = (v: unknown) => {
    const s = String(v ?? "").replace(/"/g, '""')
    return /^[=+\-@]/.test(s) ? `"'${s}"` : `"${s}"`
  }
  const others = rows.some((r) => r.profile !== "myntra")
  const named = others
    ? [...headers.map((h) => (h === "Myntra SKU" ? "Marketplace SKU Code" : h === "Myntra Report Date" ? "Report Date" : h)),
      "Portal Delivered", "Portal Delivery Date", "Delivery Evidence", "Portal State", "Verified Status"]
    : headers
  const out = [named.map(cell).join(",")]
  for (const r of rows) {
    const values: unknown[] = [
      r.marketplaceName, r.sellerId, r.returnType, r.returnCreationDate ?? "", r.effectiveDateSource, r.orderId, r.orderLineId,
      r.returnId, r.returnTrackingNumber, r.forwardTrackingNumber, r.sku, r.profile === "myntra" ? r.myntraSkuCode : r.marketplaceSkuCode,
      r.quantity, r.model, r.warehouseId,
      r.portalStatus, r.portalLastModifiedAt ?? "", r.firstReceiptAt ?? "", r.actualDeliveredAt ?? "", r.actualDeliverySource,
      r.receiptScanId ? `scan ${r.receiptScanId}` : "", r.spfStatus, r.ageDays ?? "", r.deadline ?? "", r.daysRemaining ?? "",
      r.deliveryRemark, r.operatorNote, r.reviewReasons.join("; "), r.claimState, r.ticketNumber,
      toIstDay(r.portalSnapshotAt) ?? "not recorded",
    ]
    if (spf) {
      const delayed = r.spfStatus === "delayed_rts_eligible"
      const category = delayed ? "Delayed RTS / RTO Deliveries (>120 days)" : "Undelivered Shipments (RTS/RTO/Lost/Canceled)"
      const opens = delayed ? arrivalDay(r.actualDeliveredAt, r.firstReceiptAt) : r.returnCreationDate ? addDaysIso(r.returnCreationDate, 60) : ""
      values.push("5.1", category, opens,
        delayed ? "Delivery date proof; Order/Return IDs" : "Forward QC video on Myntra VMS mandatory for NPR; Order/Return IDs",
        "Partner Portal > Support > Seller Protection Fund",
        "One compensation claim per Order ID; verify no prior ticket; OTC/Swipe-validated handovers cannot be disputed; delayed claims invalid after seller refusal; clawback if delivered after compensation; confirm evidence and policy coverage before filing",
        delayed ? `Order ${r.orderId}: return created ${r.returnCreationDate}; delivered ${opens}, after ${r.returnCreationDate && opens ? daysBetween(r.returnCreationDate, opens) : ""} days. Request delayed RTS/RTO review; file by ${r.deadline}.`
          : `Order ${r.orderId}: return created ${r.returnCreationDate}; no verified delivery or warehouse receipt recorded as of day ${r.ageDays} (Myntra report of ${toIstDay(r.portalSnapshotAt) ?? "unknown date"}). Request undelivered/NPR review; file by ${r.deadline}.`)
    }
    if (others) values.push(r.portalDelivered ? "Yes" : "No", r.portalDeliveryDate ?? "", r.deliveryEvidence, r.portalState, r.verifiedStatus)
    out.push(values.map(cell).join(","))
  }
  return out.join("\r\n")
}

export function spfClaimCsv(rows: ReturnTrackingRow[]): string {
  const orders = new Map<string, ReturnTrackingRow>()
  for (const row of [...rows].sort((a, b) => (a.deadline || "").localeCompare(b.deadline || ""))) {
    if (!(row.spfStatus === "eligible_rnr" || row.spfStatus === "delayed_rts_eligible" ||
      (row.spfStatus === "claim_draft" && row.ageDays !== null && row.ageDays >= 60 && row.ageDays <= 120 &&
        !row.actualDeliveredAt && !row.firstReceiptAt && !["delivered", "ret delivered", "return delivered", "dls"].includes(row.portalStatus.trim().toLowerCase())))) continue
    if (row.claimState === "submitted") continue
    const key = `${row.marketplaceId}:${row.orderId}`
    const existing = orders.get(key)
    if (!existing) { orders.set(key, { ...row }); continue }
    for (const field of ["orderLineId", "returnId", "returnTrackingNumber", "forwardTrackingNumber", "sku", "myntraSkuCode"] as const) {
      existing[field] = [...new Set([...existing[field].split("; "), row[field]].filter(Boolean))].join("; ")
    }
    existing.quantity += row.quantity
  }
  return trackingCsv([...orders.values()], true)
}

// ---------------------------------------------------------------------------------------------------------------
// Operator note (audited) and verified delivery evidence
// ---------------------------------------------------------------------------------------------------------------

export async function setOperatorNote(pool: pg.Pool, allowedIds: number[], recordId: number, note: string, actorId: number): Promise<boolean> {
  const client = await pool.connect()
  try {
    await client.query("BEGIN")
    const prev = await client.query(
      "SELECT operator_note FROM return_tracking_records WHERE id = $1 AND marketplace_id = ANY($2::int[]) FOR UPDATE",
      [recordId, allowedIds],
    )
    if (!prev.rows[0]) {
      await client.query("ROLLBACK")
      return false
    }
    await client.query(
      "UPDATE return_tracking_records SET operator_note = $2, operator_note_by = $3, operator_note_at = now(), updated_at = now() WHERE id = $1 AND marketplace_id = ANY($4::int[])",
      [recordId, note, actorId, allowedIds],
    )
    await client.query(
      `INSERT INTO register_audit_log (actor_user_id, action, entity_type, entity_id, details)
       VALUES ($1, 'return_tracking.operator_note', 'return_tracking_record', $2, $3::jsonb)`,
      [actorId, String(recordId), JSON.stringify({ from: prev.rows[0].operator_note, to: note })],
    )
    await client.query("COMMIT")
    return true
  } catch (error) {
    await client.query("ROLLBACK")
    throw error
  } finally {
    client.release()
  }
}

// ---------------------------------------------------------------------------------------------------------------
// SPF claim lifecycle: Draft (local) -> Submitted (only with the Myntra SPF ticket number)
// ---------------------------------------------------------------------------------------------------------------

/** A person checked that an unconfirmed bench scan is not this return. The scan stays on record for its other candidates. */
export const releaseBenchScan = (pool: pg.Pool, allowedIds: number[], recordId: number, actorId: number): Promise<boolean> =>
  inTransaction(pool, async (client) => {
    const released = await client.query(
      `UPDATE return_tracking_intake_reviews ir SET released_ids = array_append(ir.released_ids, r.id)
       FROM return_tracking_records r
       WHERE r.id = $1 AND r.marketplace_id = ANY($2::int[]) AND ir.marketplace_id = r.marketplace_id
         AND ir.status = 'open' AND r.id = ANY(ir.candidate_ids) AND r.id <> ALL(ir.released_ids)
       RETURNING ir.receipt_scan_id, ir.reason`,
      [recordId, allowedIds],
    )
    if (!released.rows.length) return false
    await client.query(
      `INSERT INTO register_audit_log (actor_user_id, action, entity_type, entity_id, details)
       VALUES ($1, 'return_tracking.not_at_bench', 'return_tracking_record', $2, $3::jsonb)`,
      [actorId, String(recordId), JSON.stringify({ scans: released.rows.map((r: any) => ({ scanId: Number(r.receipt_scan_id), reason: String(r.reason) })) })],
    )
    return true
  })

export class TrackingClaimError extends Error {
  /** `confirmable`: the ticket can still be saved when the person says Myntra gave it to them. */
  constructor(public status: number, message: string, public confirmable = false) {
    super(message)
  }
}

export const MYNTRA_TICKET_ERROR = "Enter the 7–8 digit Myntra SPF ticket number from the Partner Portal."
export const isMyntraTicket = (value: string): boolean => /^\d{7,8}$/.test(value)

export async function lockOrder(db: Queryable, marketplaceId: number, orderId: string) {
  await db.query("SELECT pg_advisory_xact_lock_shared(hashtext($1))", [`myntra-claim-acct:${marketplaceId}`])
  await db.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`myntra-claim-order:${marketplaceId}:${orderId}`])
}

// Existing claims for the same account and Myntra order, tracking-backed or scan-based.
async function claimsForOrder(db: Queryable, marketplaceId: number, orderId: string) {
  const res = await db.query(
    `SELECT DISTINCT c.id, c.status, c.spf_state, c.spf_order_id FROM claims c
     LEFT JOIN receipt_scans rs ON rs.id = c.receipt_scan_id
     LEFT JOIN expected_returns er ON er.id = rs.expected_return_id
     LEFT JOIN return_tracking_records rt ON rt.id = c.return_tracking_id
     WHERE c.marketplace_id = $1
       AND (c.spf_order_id = $2 OR rt.order_id = $2 OR rs.order_number_snapshot = $2 OR er.order_number = $2)
       AND ${liveClaimSql("c")} ORDER BY c.id`,
    [marketplaceId, orderId],
  )
  return res.rows
}

// `filed`: the order as it stood on refDay, the day the claim was filed on Myntra. People record a ticket days later, so
// what arrived after that day does not count, nor on the day itself, unless it is the delivery after day 120 that is claimed.
async function evaluateOrder(db: Queryable, marketplaceId: number, orderId: string, refDay: string, filed = false) {
  const res = await db.query(`SELECT e.* FROM (${EVALUATED}) e WHERE e.order_id = $3 ORDER BY e.id`, [[marketplaceId], refDay, orderId])
  return res.rows.map((row: any) => {
    if (!filed) return { row, view: mapRow(row, refDay), portalDelivered: Boolean(row.says_delivered) }
    const eff = toIsoDate(row.effective_return_date)
    const sameDayCounts = eff !== null && daysBetween(eff, refDay) > 120
    const known = (at: Date | null) => {
      const day = toIstDay(at)
      return day !== null && (day < refDay || (day === refDay && sameDayCounts)) ? at : null
    }
    const then = { ...row, actual_delivered_at: known(row.actual_delivered_at), first_receipt_at: known(row.first_receipt_at), bench_seen_at: known(row.bench_seen_at) }
    if (then.actual_delivered_at !== row.actual_delivered_at) then.says_delivered = false
    return { row, view: mapRow(then, refDay), portalDelivered: Boolean(then.says_delivered) }
  })
}

async function inTransaction<T>(pool: pg.Pool, work: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect()
  try {
    await client.query("BEGIN")
    const result = await work(client)
    await client.query("COMMIT")
    return result
  } catch (error) {
    await client.query("ROLLBACK")
    throw error
  } finally {
    client.release()
  }
}

type Draft = { claimId: number; created: boolean; recordIds: number[]; marketplaceId: number }
type Filed = { claimId: number; ticketNumber: string; marketplaceId: number }

export const prepareSpfClaimDraft = (pool: pg.Pool, allowedIds: number[], recordId: number, actorId: number, refDay: string = istToday()): Promise<Draft> =>
  inTransaction(pool, (client) => prepareDraft(client, allowedIds, recordId, actorId, refDay, false))

/** `filedOn`: the day the claim was filed on Myntra, today when absent. `confirmed`: Myntra gave this ticket, whatever the data says. */
type TicketInput = { ticketNumber: string; filedOn?: string; confirmed?: boolean; today?: string }

/** Records the ticket of a draft, or corrects the number of a filed claim once the person confirms it. */
export const submitSpfClaim = (pool: pg.Pool, allowedIds: number[], claimId: number, input: TicketInput, actorId: number): Promise<Filed> =>
  inTransaction(pool, (client) => recordTicket(client, allowedIds, claimId, input, actorId, filingDay(input), true))

/** A claim filed on Myntra straight from the claim file: the draft and its ticket are saved together, or neither is. */
export const recordFiledSpfClaim = (pool: pg.Pool, allowedIds: number[], recordId: number, input: TicketInput, actorId: number): Promise<Filed> =>
  inTransaction(pool, async (client) => {
    const day = filingDay(input)
    const draft = await prepareDraft(client, allowedIds, recordId, actorId, day, true)
    return recordTicket(client, allowedIds, draft.claimId, input, actorId, day)
  })

function filingDay({ filedOn, today = filedOn || istToday() }: TicketInput): string {
  if (!filedOn) return today
  const [y, m, d] = ISO_DAY.test(filedOn) ? filedOn.split("-").map(Number) : [0, 0, 0]
  if (!isCalendarDate(y, m, d)) throw new TrackingClaimError(400, "Enter the day the claim was filed on Myntra as a date.")
  if (filedOn > today) throw new TrackingClaimError(400, "The filing date is in the future. Enter the day the claim was filed on Myntra.")
  return filedOn
}

const SPF_REASONS = {
  delayed_rts_rto: "Myntra SPF · Delayed RTS/RTO delivery (Annexure 1 item 2)",
  undelivered_rnr: "Myntra SPF · Undelivered shipment / Return Not Received (Annexure 1 item 8)",
}
// From the dates, not the status: a blocked row has no delayed status, but came back after day 120 all the same.
function spfCategory(view: ReturnTrackingRow): keyof typeof SPF_REASONS {
  const back = arrivalDay(view.actualDeliveredAt, view.firstReceiptAt)
  return back && view.returnCreationDate && daysBetween(view.returnCreationDate, back) > 120 ? "delayed_rts_rto" : "undelivered_rnr"
}

// `filed`: the claim is already on Myntra, so nothing is refused here: recordTicket judges it, in the same transaction.
async function prepareDraft(client: pg.PoolClient, allowedIds: number[], recordId: number, actorId: number, refDay: string, filed: boolean): Promise<Draft> {
  const rec = await client.query(
    "SELECT id, marketplace_id, order_id FROM return_tracking_records WHERE id = $1 AND marketplace_id = ANY($2::int[]) AND profile = 'myntra'",
    [recordId, allowedIds],
  )
  if (!rec.rows[0]) throw new TrackingClaimError(404, "Return tracking record not found.")
  const marketplaceId = Number(rec.rows[0].marketplace_id)
  const orderId = String(rec.rows[0].order_id)
  await lockOrder(client, marketplaceId, orderId)
  const others = await claimsForOrder(client, marketplaceId, orderId)
  const existing = others.find((c: any) => c.spf_order_id) ?? (filed ? undefined : others[0])
  if (existing) return { claimId: Number(existing.id), created: false, recordIds: [], marketplaceId }
  const lines = await evaluateOrder(client, marketplaceId, orderId, refDay, filed)
  const target = lines.find((l) => l.view.id === recordId)!
  const fits = (l: (typeof lines)[number]) => ["eligible_rnr", "delayed_rts_eligible"].includes(l.view.spfStatus)
  const eligible = lines.filter((l) => fits(l) || l === target)
  if (!fits(target) && !filed) {
    throw new TrackingClaimError(409, `This return is not SPF-eligible today (${target.view.spfStatus}): ${target.view.deliveryRemark}.`)
  }
  const category = spfCategory(target.view)
  const deadline = eligible.map((l) => l.view.deadline).filter(Boolean).sort()[0] ?? null
  const ins = await client.query(
    `INSERT INTO claims (marketplace_id, return_tracking_id, claim_reason, claim_title, status, created_by, spf_state, spf_category,
       spf_policy_version, spf_deadline, spf_order_id, awb_snapshot, return_type_snapshot, claim_due_date, sub_order_id_snapshot,
       evidence_summary)
     VALUES ($1, $2, $3, $4, 'pending_evidence', $5, 'draft', $6, $7, $8, $9, $10, $11, $8, $12, $13::jsonb)
     RETURNING id`,
    [
      marketplaceId, recordId, SPF_REASONS[category], `SPF ${orderId}`, actorId, category, SPF_POLICY_VERSION, deadline, orderId,
      target.view.returnTrackingNumber || target.view.forwardTrackingNumber, target.view.returnType, target.view.orderLineId,
      JSON.stringify({
        lines: eligible.map((l) => ({ id: l.view.id, orderLineId: l.view.orderLineId, returnId: l.view.returnId, status: l.view.spfStatus, deadline: l.view.deadline })),
        requiredEvidence: category === "undelivered_rnr" ? ["Forward QC video in Myntra VMS", "No warehouse receipt"] : ["Verified delivery date and source"],
      }),
    ],
  )
  const claimId = Number(ins.rows[0].id)
  const recordIds = eligible.map((l) => l.view.id)
  await client.query(
    "UPDATE return_tracking_records SET claim_id = $1, updated_at = now() WHERE marketplace_id = $2 AND id = ANY($3::int[])",
    [claimId, marketplaceId, recordIds],
  )
  await client.query(
    "INSERT INTO claim_status_history (claim_id, from_status, to_status, reason, changed_by) VALUES ($1, NULL, 'pending_evidence', $2, $3)",
    [claimId, `SPF draft prepared (${SPF_POLICY_VERSION}, deadline ${deadline ?? "not known"}).`, actorId],
  )
  return { claimId, created: true, recordIds, marketplaceId }
}

async function recordTicket(client: pg.PoolClient, allowedIds: number[], claimId: number, input: TicketInput, actorId: number, filedOn: string, mayCorrect = false): Promise<Filed> {
  const ticket = String(input.ticketNumber || "").trim()
  if (!isMyntraTicket(ticket)) throw new TrackingClaimError(400, MYNTRA_TICKET_ERROR)
  // Myntra's ticket is a fact, also when this data says the claim should not have been filed. The person is told every
  // reason at once and confirms once.
  const doubts: string[] = []
  const CLAIM_SQL = `SELECT id, marketplace_id, status, return_tracking_id, spf_state, spf_order_id, spf_ticket_number FROM claims
    WHERE id = $1 AND marketplace_id = ANY($2::int[]) AND claim_subject_type NOT IN ('return_order', 'order_item')`
  let claim = (await client.query(CLAIM_SQL, [claimId, allowedIds])).rows[0]
  if (!claim) throw new TrackingClaimError(404, "SPF claim not found.")
  if (!claim.spf_order_id) throw new TrackingClaimError(409, `Claim #${claimId} was not made here. Save its ticket on the Claims page.`)
  const marketplaceId = Number(claim.marketplace_id)
  await lockOrder(client, marketplaceId, claim.spf_order_id)
  claim = (await client.query(`${CLAIM_SQL} FOR UPDATE`, [claimId, allowedIds])).rows[0]
  const correcting = claim.spf_state === "submitted"
  if (correcting) {
    if (claim.spf_ticket_number === ticket) return { claimId, ticketNumber: ticket, marketplaceId }
    const held = `Claim #${claimId} of this order is already submitted with ticket ${claim.spf_ticket_number}.`
    // A decided claim keeps its number; a rejected one is filed again through Reclaim.
    if (!mayCorrect || !["submitted", "under_review", "escalated"].includes(claim.status)) {
      const again = ["rejected", "reclaim"].includes(claim.status) ? " Filed again on Myntra? Set the claim to Reclaim on the Claims page and save the new ticket there." : ""
      throw new TrackingClaimError(409, held + again)
    }
    doubts.push(`${held} Saving replaces that number.`)
  }
  const owner = await claimWithTicket(client, marketplaceId, ticket, claimId)
  if (owner) {
    const held = `Ticket ${ticket} is already saved on claim #${owner.claimId}.`
    // On a bench claim it may have been typed in the wrong place. Another SPF claim keeps its number, unless this is a
    // correction: two tickets saved crosswise are put right one after the other.
    if (owner.spf && !correcting) throw new TrackingClaimError(409, `${held} Check the number, or correct it on that claim first.`)
    doubts.push(owner.spf ? `${held} If the two were mixed up, correct that claim next.` : held)
  }
  const lines = correcting ? [] : (await evaluateOrder(client, marketplaceId, claim.spf_order_id, filedOn, true)).filter((l) => Number(l.row.claim_id) === claimId)
  if (!correcting) {
    const clash = (await claimsForOrder(client, marketplaceId, claim.spf_order_id)).filter((c: any) => Number(c.id) !== claimId)
    const spfClash = clash.find((c: any) => c.spf_order_id)
    if (spfClash) throw new TrackingClaimError(409, `Another SPF claim (#${spfClash.id}) already exists for this order.`)
    if (clash.length) doubts.push(`This order also has claim #${clash[0].id}.`)
    const early = lines.find((l) => l.view.ageDays !== null && l.view.ageDays < 60)
    const unfit = lines.find((l) => !["claim_draft", "eligible_rnr", "delayed_rts_eligible"].includes(l.view.spfStatus))
    const late = lines.find((l) => l.view.deadline && l.view.deadline < filedOn)
    if (early) doubts.push(`The SPF window opened on ${addDaysIso(early.view.returnCreationDate!, 60)}, after that filing date.`)
    else if (!lines.length || unfit) doubts.push(`This order could not be claimed on ${filedOn}${unfit ? `: ${unfit.view.deliveryRemark}` : ""}. Check the filing date.`)
    else if (late) doubts.push(`The SPF deadline ${late.view.deadline} was before that filing date.`)
    // A draft hides this status, and the report does not say when.
    else if (lines.some((l) => l.portalDelivered && l.view.spfStatus === "claim_draft")) doubts.push("The Myntra report says this return was delivered, without a date.")
  }
  if (doubts.length && !input.confirmed) throw new TrackingClaimError(409, doubts.join(" "), true)
  if (correcting) {
    await client.query("UPDATE claims SET status = 'submitted', spf_ticket_number = $3, updated_at = now() WHERE id = $1 AND marketplace_id = $2", [claimId, marketplaceId, ticket])
    await client.query("UPDATE return_tracking_records SET claim_ticket_code = $3, updated_at = now() WHERE claim_id = $1 AND marketplace_id = $2", [claimId, marketplaceId, ticket])
    await client.query("UPDATE claim_automation_jobs SET marketplace_claim_id = $3, updated_at = now() WHERE claim_id = $1 AND marketplace_claim_id = $2", [claimId, claim.spf_ticket_number, ticket])
    await client.query(
      "INSERT INTO claim_status_history (claim_id, from_status, to_status, reason, changed_by) VALUES ($1, $2, 'submitted', $3, $4)",
      [claimId, claim.status, `Myntra SPF ticket corrected from ${claim.spf_ticket_number} to ${ticket}.`, actorId],
    )
    await startFollowUp(client, claimId, ticket)
    return { claimId, ticketNumber: ticket, marketplaceId }
  }
  // What was claimed is what the return was on the filing day, which may not be what the draft was prepared for.
  const own = lines.find((l) => l.view.id === Number(claim.return_tracking_id)) ?? lines[0]
  const category = own && spfCategory(own.view)
  await client.query(
    "UPDATE claims SET status = 'submitted', spf_category = COALESCE($3, spf_category), claim_reason = COALESCE($4, claim_reason), updated_at = now() WHERE id = $1 AND marketplace_id = $2",
    [claimId, marketplaceId, category ?? null, category ? SPF_REASONS[category] : null],
  )
  await client.query(
    "INSERT INTO claim_status_history (claim_id, from_status, to_status, reason, changed_by) VALUES ($1, $2, 'submitted', $3, $4)",
    [claimId, claim.status, `Myntra SPF ticket ${ticket} recorded, filed on ${filedOn}${input.confirmed ? "; the person confirmed that Myntra gave this ticket" : ""}.`, actorId],
  )
  await saveSpfTicket(client, marketplaceId, claimId, ticket, actorId, filedOn)
  await startFollowUp(client, claimId, ticket)
  return { claimId, ticketNumber: ticket, marketplaceId }
}

/** The other claim of the account that already holds this ticket. Every saved ticket has a follow-up row; two saves at once wait here. */
export async function claimWithTicket(db: Queryable, marketplaceId: number, ticket: string, claimId: number): Promise<{ claimId: number; spf: boolean } | null> {
  await db.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`myntra-ticket:${marketplaceId}:${ticket}`])
  const res = await db.query(
    `SELECT f.claim_id, c.spf_order_id <> '' AS spf FROM claim_automation_follow_ups f JOIN claims c ON c.id = f.claim_id
     WHERE f.marketplace_id = $1 AND f.marketplace_claim_id = $2 AND f.claim_id <> $3 ORDER BY 2 DESC LIMIT 1`,
    [marketplaceId, ticket, claimId],
  )
  return res.rows[0] ? { claimId: Number(res.rows[0].claim_id), spf: Boolean(res.rows[0].spf) } : null
}

/**
 * Marks an SPF claim and its tracking rows as filed under `ticket`. The caller has locked the claim and checked the
 * ticket. Both ways a person enters one use it: Return tracking, and Claims (resolveManualClaim), which does not ask for
 * the filing day and so leaves the category alone: a wrong one would hide the received-after-filing task.
 */
export async function saveSpfTicket(db: Queryable, marketplaceId: number, claimId: number, ticket: string, actorId: number, filedOn: string = istToday()): Promise<void> {
  await db.query(
    `UPDATE claims SET spf_state = 'submitted', spf_ticket_number = $2,
       spf_submitted_at = LEAST(now(), ($4::date + time '23:59') AT TIME ZONE 'Asia/Kolkata')
     WHERE id = $1 AND marketplace_id = $3`,
    [claimId, ticket, marketplaceId, filedOn],
  )
  const records = await db.query(
    "UPDATE return_tracking_records SET claim_ticket_code = $2, updated_at = now() WHERE claim_id = $1 AND marketplace_id = $3 RETURNING id, first_receipt_at, actual_delivered_at",
    [claimId, ticket, marketplaceId],
  )
  // The parcel came back between filing and recording the ticket: raise the same task as when it comes back later.
  const back = records.rows.filter((r: any) => r.first_receipt_at || r.actual_delivered_at).map((r: any) => Number(r.id))
  if (back.length) await applyReceiptEffects(db, marketplaceId, back, actorId)
}
