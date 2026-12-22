// Reads the AJIO Dropship and Flipkart returns workbooks into the same rows the Myntra parser produces. One row in, one
// row out, so a large report never has to be held in memory. Myntra's CSV keeps its own parser in return-tracking.ts.

import { createHash } from "node:crypto"
import {
  addDaysIso, istToday, normalizeAwb, ROLLOUT_START, normalizeHeader, parsePortalDate, parsePortalTimestamp, reportMonthError,
  type ParsedTrackingRow, type StoredReturnType, type TrackingRecordInput, type TrackingRowStatus,
} from "./return-tracking.js"
import type { TrackingProfile } from "./return-tracking-policy.js"
import { readSheetRows, XlsxError, type SheetRow } from "./xlsx-stream.js"

export const WORKBOOK_HEADER_VERSION = "ajio-flipkart-v1"

export type ReportStats = {
  units: number
  /** Positive lines the report shows as delivered to the seller, virtual closures excluded. */
  delivered: number
  virtual: number
  noSignal: number
  /** Accepted lines that carry something a person should check. */
  verification: number
  skippedZero: number
  types: Record<string, number>
  fulfilment: Record<string, number>
  cancelled: number
  lost: number
  completionUnverified: number
}

export type WorkbookSummary = {
  fatal: string[]
  headers: string[]
  sellerId: string
  sellerName: string
  reportFrom: string | null
  reportTo: string | null
  exportAt: string | null
  exportPrecision: "supplied" | "at_least" | "unknown"
  counts: Record<TrackingRowStatus, number> & { total: number; customerReturns: number; courierReturns: number }
  monthCounts: Record<string, number>
  stats: ReportStats
  /** Identities that appear twice with different content: every such line must be quarantined. */
  conflictedKeys: string[]
}

export type WorkbookParserOptions = { reportMonth: string; refDay?: string; exportAt?: string | null }

type Columns = Record<string, number>
type Cell = (name: string) => string

const REQUIRED: Record<"ajio" | "flipkart", string[]> = {
  ajio: [
    "return_order_number", "jiocode", "seller_sku", "return_created_date", "return_status", "return_qty", "return_awb_no",
    "3pl_delivery_status", "return_delivered_date", "return_type", "cust_return_reason", "cust_order_no", "seller_name",
    "pob_id", "dc_code", "fulfillment_type",
  ],
  flipkart: [
    "return_id", "order_item_id", "fulfilment_type", "return_approval_date", "return_status", "return_type", "quantity",
    "reverse_logistics_tracking_id", "sku", "return_completion_type", "return_completion_date", "return_cancellation_date",
  ],
}
const ID_COLUMNS: Record<"ajio" | "flipkart", string[]> = {
  ajio: ["return_order_number", "jiocode", "cust_order_no", "return_awb_no", "fwd_awb", "fwd_seller_order_id", "pob_id"],
  flipkart: ["return_id", "order_item_id", "reverse_logistics_tracking_id", "fsn"],
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]
const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"]
const pad = (n: number) => String(n).padStart(2, "0")

export type ReportDate = { day: string; at: string } | "empty" | "invalid"

/** AJIO writes "Mon Nov 30 23:12:56 IST 2026". The weekday must agree with the date; 1970 is an empty placeholder. */
export function parseAjioDate(raw: string): ReportDate {
  const s = raw.trim()
  if (!s) return "empty"
  const m = s.match(/^([A-Z][a-z]{2}) ([A-Z][a-z]{2}) (\d{1,2}) (\d{2}):(\d{2}):(\d{2}) IST (\d{4})$/)
  if (!m) return "invalid"
  const month = MONTHS.indexOf(m[2])
  const [day, hour, minute, second, year] = [m[3], m[4], m[5], m[6], m[7]].map(Number)
  if (year === 1970) return "empty"
  const date = new Date(Date.UTC(year, month, day))
  if (month < 0 || date.getUTCDate() !== day || date.getUTCMonth() !== month || WEEKDAYS[date.getUTCDay()] !== m[1]) return "invalid"
  if (hour > 23 || minute > 59 || second > 59) return "invalid"
  const iso = `${year}-${pad(month + 1)}-${pad(day)}`
  return { day: iso, at: new Date(`${iso}T${m[4]}:${m[5]}:${m[6]}+05:30`).toISOString() }
}

/** Flipkart writes completion and cancellation dates as DD/MM/YYYY. */
export function parseDmyDate(raw: string): string | "empty" | "invalid" {
  const s = raw.trim()
  if (!s) return "empty"
  const m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/)
  if (!m) return "invalid"
  const parsed = parsePortalDate(`${m[3]}-${pad(Number(m[2]))}-${pad(Number(m[1]))}`)
  return parsed.value ?? (parsed.status === "sentinel" ? "empty" : "invalid")
}

const blankRecord = (profileDateSource: TrackingRecordInput["effectiveDateSource"]): TrackingRecordInput => ({
  identityKey: "", sellerId: "", orderId: "", orderLineId: "", returnId: "", sellerOrderId: "", orderGroupId: "",
  exchangeId: "", storePacketId: "", sellerPacketId: "", returnTrackingNumber: "", forwardTrackingNumber: "", rawType: "",
  returnType: "Return", returnTypeNormalized: "Customer Return", returnCreatedDate: null, orderRtoDate: null,
  orderCreatedDate: null, effectiveReturnDate: null, effectiveDateSource: profileDateSource, portalStatus: "",
  portalSubStatus: "", returnMode: "", returnReason: "", portalLastModifiedAt: null, sku: "", myntraSkuCode: "",
  quantity: 1, model: "", warehouseId: "", partnerWarehouseCode: "", brand: "", reviewReasons: [],
  marketplaceSkuCode: "", portalDelivered: false, portalDeliveryDate: null, portalDeliveredAt: null, deliveryEvidence: "",
  portalState: "", returnTrackingRaw: "",
})

type RowResult = { record: TrackingRecordInput | null; reasons: string[]; status: TrackingRowStatus; skippedKey?: string }

const quarantined = (reasons: string[]): RowResult => ({ record: null, reasons, status: "quarantine" })

function ajioRow(cell: Cell, refDay: string): RowResult {
  const returnOrder = cell("return_order_number")
  const jiocode = cell("jiocode")
  const key = `A|${returnOrder}|${jiocode}`
  const qty = cell("return_qty")
  // A zero-quantity line is not a return: skipped before anything else on it is judged.
  if (/^0+$/.test(qty)) return { record: null, reasons: ["zero_quantity"], status: "skipped", skippedKey: returnOrder && jiocode ? key : "" }
  const reasons: string[] = []
  if (!returnOrder) reasons.push("missing_return_order_number")
  if (!jiocode) reasons.push("missing_jiocode")
  if (!/^[1-9]\d{0,4}$/.test(qty)) reasons.push(`invalid_quantity: "${qty}"`)
  const created = parseAjioDate(cell("return_created_date"))
  if (created === "invalid") reasons.push(`invalid_date: return_created_date "${cell("return_created_date")}"`)
  if (reasons.length) return quarantined(reasons)

  const review: string[] = []
  const record = blankRecord("return_created_date")
  if (typeof created === "string") review.push("missing_effective_date: return_created_date empty")
  else {
    record.returnCreatedDate = record.effectiveReturnDate = created.day
    if (created.day > refDay) review.push(`future_date: return_created_date ${created.day}`)
  }
  const rawType = cell("return_type")
  const type = rawType.toUpperCase()
  const normalized: StoredReturnType =
    type === "RTO" ? "Courier Return" : type === "RVP" ? "Customer Return" : type === "REPL" ? "Replacement"
      : type.startsWith("SELF_SHIP") ? "Self Ship" : "Other"
  if (normalized === "Other") review.push(`unknown_return_type: "${rawType}"`)

  const status = cell("return_status")
  const carrier = cell("3pl_delivery_status")
  const virtual = cell("cust_return_reason").toLowerCase() === "virtual_shipped"
  const evidence: string[] = []
  if (status.toUpperCase() === "RETURN_DELIVERED") evidence.push("return_status")
  const delivered = parseAjioDate(cell("return_delivered_date"))
  if (delivered === "invalid") review.push("invalid_delivered_date")
  else if (delivered !== "empty") {
    if (delivered.day > refDay) review.push("future_delivered_date")
    else if (typeof created !== "string" && delivered.at < created.at) review.push("delivered_before_return_created")
    else {
      evidence.push("return_delivered_date")
      record.portalDeliveryDate = delivered.day
      record.portalDeliveredAt = delivered.at
    }
  }
  if (/^(return|shipment) delivered$/i.test(carrier)) evidence.push("3pl_delivery_status")
  record.portalDelivered = evidence.length > 0
  record.deliveryEvidence = evidence.join(",")
  if (record.portalDelivered && !record.portalDeliveryDate && !virtual) review.push("delivered_date_unknown")
  if (record.portalDeliveryDate && (/intransit|in transit/i.test(carrier) || status.toUpperCase() === "RETURN_CREATED")) {
    review.push("delivery_status_conflict")
  }

  const retAwb = normalizeAwb(cell("return_awb_no"))
  if (retAwb.status === "unsafe") review.push("unsafe_identifier: return_awb_no")
  if (retAwb.status === "empty" && !virtual) review.push("missing_return_awb")

  Object.assign(record, {
    identityKey: key,
    sellerId: cell("pob_id"),
    orderId: cell("cust_order_no"),
    returnId: returnOrder,
    sellerOrderId: cell("fwd_seller_order_id"),
    returnTrackingNumber: retAwb.value,
    forwardTrackingNumber: normalizeAwb(cell("fwd_awb")).value,
    rawType,
    returnType: type === "RTO" ? "RTO" : "Return",
    returnTypeNormalized: normalized,
    portalStatus: status,
    portalSubStatus: carrier,
    returnReason: cell("cust_return_reason"),
    sku: cell("seller_sku"),
    marketplaceSkuCode: jiocode,
    quantity: Number(qty),
    model: cell("fulfillment_type").toUpperCase(),
    warehouseId: cell("dc_code"),
    partnerWarehouseCode: cell("pob_id"),
    brand: cell("brand"),
    portalState: virtual ? "virtual" : "",
    reviewReasons: review,
  } satisfies Partial<TrackingRecordInput>)
  return { record, reasons: review, status: review.length ? "review" : "accepted" }
}

function flipkartRow(cell: Cell, refDay: string): RowResult {
  const returnId = cell("return_id").replace(/^RI:/i, "").trim()
  const itemId = cell("order_item_id").replace(/^OI:/i, "").trim()
  const qty = cell("quantity")
  const reasons: string[] = []
  if (!/^\d{6,40}$/.test(returnId)) reasons.push(`invalid_return_id: "${returnId}"`)
  if (!/^\d{6,30}$/.test(itemId)) reasons.push(`invalid_order_item_id: "${itemId}"`)
  if (!/^[1-9]\d{0,4}$/.test(qty)) reasons.push(`invalid_quantity: "${qty}"`)
  const approved = parsePortalDate(cell("return_approval_date"))
  if (approved.status === "invalid" || approved.status === "ambiguous") {
    reasons.push(`invalid_date: return_approval_date "${cell("return_approval_date")}"`)
  }
  if (reasons.length) return quarantined(reasons)

  const review: string[] = []
  const record = blankRecord("return_approval_date")
  if (!approved.value) review.push("missing_effective_date: return_approval_date empty")
  else if (approved.value > refDay) review.push(`future_date: return_approval_date ${approved.value}`)
  record.effectiveReturnDate = approved.value
  const requested = parsePortalDate(cell("return_requested_date"))
  record.returnCreatedDate = requested.value

  const fulfilment = cell("fulfilment_type").toLowerCase().replace(/\s+/g, " ")
  record.model = fulfilment === "fbf" ? "FBF" : fulfilment === "non fbf" ? "NON_FBF" : ""
  if (!record.model) review.push(`unknown_fulfilment_type: "${cell("fulfilment_type")}"`)

  const rawType = cell("return_type")
  const type = rawType.toLowerCase()
  const normalized: StoredReturnType =
    type === "courier_return" ? "Courier Return" : type === "customer_return" ? "Customer Return" : "Other"
  if (normalized === "Other") review.push(`unknown_return_type: "${rawType}"`)

  const status = cell("return_status").toLowerCase()
  const completionType = cell("return_completion_type")
  const completion = completionType.toLowerCase()
  const cancellation = parseDmyDate(cell("return_cancellation_date"))
  const delivered = completion === "delivered"
  if (delivered) {
    const on = parseDmyDate(cell("return_completion_date"))
    if (on === "empty" || on === "invalid" || on > refDay || (approved.value && on < approved.value)) review.push("delivered_date_unknown")
    else record.portalDeliveryDate = on
    record.portalDelivered = true
    record.deliveryEvidence = record.portalDeliveryDate ? "return_completion_type,return_completion_date" : "return_completion_type"
  }
  if (status === "cancelled") {
    record.portalState = delivered ? "cancel_conflict" : "cancelled"
    if (delivered) review.push("delivered_and_cancelled_conflict")
  } else if (cancellation !== "empty") {
    record.portalState = "cancel_conflict"
    review.push("cancellation_date_conflict")
  } else if (completion === "lost") record.portalState = "lost"
  else if (completion && !delivered) {
    record.portalState = "status_unknown"
    review.push(`unknown_completion_type: "${completionType}"`)
  } else if (!delivered && status === "completed") record.portalState = "completion_unverified"
  else if (status !== "init" && status !== "completed") {
    record.portalState = "status_unknown"
    review.push(`unknown_return_status: "${cell("return_status")}"`)
  }

  const rawAwb = cell("reverse_logistics_tracking_id").replace(/\s+/g, "").toUpperCase()
  const awb = normalizeAwb(rawAwb.replace(/^RTR:/, ""))
  if (awb.status === "unsafe") review.push("unsafe_identifier: reverse_logistics_tracking_id")
  if (awb.status === "empty") review.push("missing_return_awb")

  Object.assign(record, {
    identityKey: `F|${returnId}|${itemId}`,
    orderLineId: itemId,
    returnId,
    returnTrackingNumber: awb.value,
    returnTrackingRaw: rawAwb && rawAwb !== awb.value ? rawAwb : "",
    rawType,
    returnType: type === "courier_return" ? "RTO" : "Return",
    returnTypeNormalized: normalized,
    portalStatus: cell("return_status"),
    portalSubStatus: completionType,
    returnReason: cell("return_reason"),
    sku: cell("sku").replace(/^SKU:/i, ""),
    marketplaceSkuCode: cell("fsn"),
    quantity: Number(qty),
    reviewReasons: review,
  } satisfies Partial<TrackingRecordInput>)
  return { record, reasons: review, status: review.length ? "review" : "accepted" }
}

export type WorkbookParser = {
  /** The header row returns null; every other row returns what happens to it. */
  push(row: SheetRow): ParsedTrackingRow | null
  finish(): WorkbookSummary
}

type Counted = { day: string; quantity: number; type: string; model: string; portalState: string; delivered: boolean; review: boolean }

export function workbookParser(profile: TrackingProfile, opts: WorkbookParserOptions): WorkbookParser {
  if (profile.id === "myntra") throw new Error("Myntra reports are CSV files.")
  const id = profile.id
  const refDay = opts.refDay || istToday()
  const fatal: string[] = []
  const counts = { accepted: 0, review: 0, quarantine: 0, outside_range: 0, duplicate: 0, skipped: 0, total: 0, customerReturns: 0, courierReturns: 0 }
  const stats: ReportStats = {
    units: 0, delivered: 0, virtual: 0, noSignal: 0, verification: 0, skippedZero: 0, types: {}, fulfilment: {},
    cancelled: 0, lost: 0, completionUnverified: 0,
  }
  const monthCounts: Record<string, number> = {}
  // Each line kept so far, with what it added to the totals: a later line that contradicts it takes that back.
  const seen = new Map<string, { content: string; counted: Counted | null }>()
  const days: Record<string, number> = {}
  const conflicted = new Set<string>()
  const sellers = new Set<string>()
  const sellerNames = new Set<string>()
  let headers: string[] | null = null
  const columns: Columns = {}
  const monthError = reportMonthError(opts.reportMonth, refDay)
  if (monthError) fatal.push(monthError)

  const typed = opts.exportAt ? parsePortalTimestamp(opts.exportAt) : null
  if (opts.exportAt && !typed) fatal.push(`The export time could not be read. Enter the date, and the time if you know it, when the report was downloaded from ${profile.label}.`)
  if (typed && Date.parse(typed) > (opts.refDay ? Date.parse(`${addDaysIso(opts.refDay, 1)}T00:00:00+05:30`) : Date.now())) {
    fatal.push(`The export time is in the future. Enter when the report was downloaded from ${profile.label}.`)
  }

  function readHeader(row: SheetRow) {
    headers = row.cells.map((h) => String(h ?? "").trim())
    headers.forEach((header, index) => {
      const name = normalizeHeader(header)
      if (!name) return
      if (columns[name] !== undefined) fatal.push(`The column "${header}" appears twice.`)
      else columns[name] = index
    })
    const missing = REQUIRED[id].filter((name) => columns[name] === undefined)
    if (missing.length) fatal.push(`This is not the ${profile.label} returns report: missing ${missing.join(", ")}.`)
  }

  function push(row: SheetRow): ParsedTrackingRow | null {
    if (!headers) {
      readHeader(row)
      return null
    }
    const raw: Record<string, string> = {}
    headers.forEach((header, index) => (raw[header || `column_${index + 1}`] = row.cells[index] ?? ""))
    const cell: Cell = (name) => (columns[name] === undefined ? "" : String(row.cells[columns[name]] ?? "").trim())
    // A wrong or incomplete header set reads nothing: the report is refused as a whole.
    if (fatal.length && REQUIRED[id].some((name) => columns[name] === undefined)) {
      return { lineNo: row.line, status: "quarantine", reasons: ["unreadable_report"], raw, record: null }
    }
    const broken: string[] = []
    for (const [name, index] of Object.entries(columns)) {
      if (row.formula.has(index)) broken.push(`formula_cell: ${name}`)
    }
    for (const name of ID_COLUMNS[id]) {
      const index = columns[name]
      if (index === undefined || !row.numeric.has(index)) continue
      const value = cell(name)
      if (!/^\d{1,15}$/.test(value)) broken.push(`unsafe_numeric_id: ${name}`)
    }
    if (id === "ajio") {
      sellers.add(cell("pob_id"))
      sellerNames.add(cell("seller_name"))
    }
    const result = broken.length ? quarantined(broken) : id === "ajio" ? ajioRow(cell, refDay) : flipkartRow(cell, refDay)
    counts.total++
    const record = result.record
    const out = (status: TrackingRowStatus, reasons: string[], keep: TrackingRecordInput | null): ParsedTrackingRow => {
      counts[status]++
      return { lineNo: row.line, status, reasons, raw, record: keep, skippedKey: result.skippedKey }
    }
    if (result.status === "skipped") stats.skippedZero++
    if (!record) return out(result.status, result.reasons, null)

    const effective = record.effectiveReturnDate
    const source = record.effectiveDateSource
    if (effective && effective < ROLLOUT_START) {
      return out("outside_range", [`outside_rollout_range: ${source} ${effective} is before ${ROLLOUT_START}`], null)
    }
    const content = createHash("sha1").update(JSON.stringify(record)).digest("base64")
    const before = seen.get(record.identityKey)
    if (before !== undefined) {
      if (before.content === content) return out("duplicate", [`duplicate_identity_in_file: ${record.identityKey}`], null)
      conflicted.add(record.identityKey)
      if (before.counted) {
        add(before.counted, -1)
        before.counted = null
      }
      return out("quarantine", [`conflicting_identity_in_file: ${record.identityKey}`], null)
    }
    if (effective) monthCounts[effective.slice(0, 7)] = (monthCounts[effective.slice(0, 7)] || 0) + 1
    if (effective && effective.slice(0, 7) !== opts.reportMonth) {
      return out("outside_range", [`other_month: ${source} ${effective} is not in ${opts.reportMonth}`], null)
    }
    const counted: Counted = {
      day: effective ?? "", quantity: record.quantity, type: record.returnTypeNormalized ?? "", model: record.model,
      portalState: record.portalState ?? "", delivered: Boolean(record.portalDelivered), review: result.status === "review",
    }
    seen.set(record.identityKey, { content, counted })
    add(counted, 1)
    return out(result.status, result.reasons, record)
  }

  function tally(map: Record<string, number>, key: string, by: number) {
    map[key] = (map[key] || 0) + by
    if (!map[key]) delete map[key]
  }

  function add(line: Counted, by: 1 | -1) {
    stats.units += by * line.quantity
    tally(stats.types, line.type, by)
    tally(stats.fulfilment, line.model, by)
    if (line.portalState === "virtual") stats.virtual += by
    else if (line.delivered) stats.delivered += by
    else stats.noSignal += by
    if (line.portalState === "cancelled" || line.portalState === "cancel_conflict") stats.cancelled += by
    if (line.portalState === "lost") stats.lost += by
    if (line.portalState === "completion_unverified") stats.completionUnverified += by
    if (line.review) stats.verification += by
    if (line.type === "Courier Return") counts.courierReturns += by
    else if (line.type === "Customer Return") counts.customerReturns += by
    if (line.day) tally(days, line.day, by)
  }

  function finish(): WorkbookSummary {
    const all = [...fatal]
    const dates = Object.keys(days).sort()
    let sellerId = ""
    let sellerName = ""
    if (!headers) all.push("The sheet is empty.")
    else if (!counts.total) all.push("The sheet has no data rows.")
    else if (id === "ajio" && !all.length) {
      if (sellers.has("")) all.push("Some rows have no POB ID.")
      if (sellers.size > 1 || sellerNames.size > 1) all.push("The file mixes seller accounts. Upload one AJIO account per file.")
      else [sellerId] = sellers, [sellerName] = sellerNames
    }
    const dated = Object.values(monthCounts).reduce((sum, n) => sum + n, 0)
    if (!monthError && dated && !monthCounts[opts.reportMonth]) {
      const found = Object.entries(monthCounts).sort(([a], [b]) => a.localeCompare(b)).map(([month, n]) => `${month} (${n})`).join(", ")
      all.push(`No line of this file belongs to ${opts.reportMonth}; its lines are dated ${found}. Choose the month the report belongs to.`)
    }
    return {
      fatal: all,
      headers: headers ?? [],
      sellerId,
      sellerName,
      reportFrom: dates[0] ?? null,
      reportTo: dates[dates.length - 1] ?? null,
      exportAt: typed,
      exportPrecision: !typed ? "unknown" : /^\d{4}-\d{2}-\d{2}$/.test(String(opts.exportAt).trim()) ? "at_least" : "supplied",
      counts,
      monthCounts,
      stats,
      conflictedKeys: [...conflicted],
    }
  }
  return { push, finish }
}

export type ParsedWorkbook = WorkbookSummary & { rows: ParsedTrackingRow[] }

/** Puts every line of a conflicted identity aside, the first one included. */
export function quarantineConflicts(rows: ParsedTrackingRow[], conflictedKeys: string[]): void {
  const keys = new Set(conflictedKeys)
  for (const row of rows) {
    if (!row.record || !keys.has(row.record.identityKey)) continue
    row.reasons = [`conflicting_identity_in_file: ${row.record.identityKey}`]
    row.record = null
    row.status = "quarantine"
  }
}

/** The whole report in memory: for small files and tests. An import streams the same parser instead. */
export async function parseWorkbookReport(file: Buffer, profile: TrackingProfile, opts: WorkbookParserOptions): Promise<ParsedWorkbook> {
  const parser = workbookParser(profile, opts)
  const rows: ParsedTrackingRow[] = []
  try {
    for await (const row of readSheetRows(file, profile.sheet!)) {
      const parsed = parser.push(row)
      if (parsed) rows.push(parsed)
    }
  } catch (error) {
    if (!(error instanceof XlsxError)) throw error
    return { ...parser.finish(), fatal: [error.message], rows: [] }
  }
  const summary = parser.finish()
  if (summary.conflictedKeys.length) {
    quarantineConflicts(rows, summary.conflictedKeys)
    summary.counts.accepted = rows.filter((r) => r.status === "accepted").length
    summary.counts.review = rows.filter((r) => r.status === "review").length
    summary.counts.quarantine = rows.filter((r) => r.status === "quarantine").length
  }
  return { ...summary, rows }
}
