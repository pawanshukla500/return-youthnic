// Pure parsing and scheduling rules for Flipkart FBF recalls. No database, no browser.

import crypto from "node:crypto"
import * as XLSX from "xlsx"
import { IST_OFFSET_MS } from "./nightly-window.js"
import { ServiceError } from "./register-service.js"
import { parseCsv } from "./return-tracking.js"

export const PARSER_VERSION = "flipkart-fbf-1"
export const ELIGIBLE_STATUSES = ["PL_DISPATCHED", "READY_FOR_PICK_UP", "COMPLETED"]

export const BULK_HEADERS = [
  "Recall Id", "Seller Id", "Current Status", "Warehouse Id", "Recall Type", "Created By", "Recall Creation Date",
  "Last Action Taken On", "Destination Address", "E-Invoice Status", "Return Request Approved At", "Scheduled At",
  "Packed At", "WH Dispatched At", "Ready for Pick Up At", "PL Received At", "PL Dispatched At", "Completed At",
  "Requested Units", "Warehouse Confirmed Units", "Packed Qty", "Transfer Type", "Document Status", "Reject Reason",
  "IS SRR", "Remark",
]

export const DETAIL_HEADERS = [
  "Product Name", "FSN", "Listing ID", "SKU Id", "Model Id", "Style Code", "Size", "Color", "Isbn", "Brand",
  "Requested Quantity", "Dispatched Quantity", "Delivered Quantity", "WSN", "Order ID", "Return ID",
  "Investigation Reason", "Return Reason", "SPF",
]

const MAX_DETAIL_ROWS = 20_000

/** "SP_123" / "sp-123" / " 123 " to "123"; "" when it is not a recall number. */
export function recallKey(value: string): string {
  const key = value.trim().replace(/^SP[_-]?/i, "")
  return /^\d{1,20}$/.test(key) ? key : ""
}

export function normalizeStatus(value: string): string {
  return value.trim().toUpperCase().replace(/\s+/g, "_")
}

/** Flipkart writes its times without a zone; they are India time. */
export function parseFlipkartDate(value: string): string | null {
  const match = value.trim().match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)$/)
  if (!match) return null
  const at = new Date(`${match[1]}T${match[2]}+05:30`)
  return Number.isNaN(at.getTime()) ? null : at.toISOString()
}

function quantity(value: string, where: string): number | null {
  const text = value.trim()
  if (!text) return null
  if (!/^\d{1,9}$/.test(text)) throw new ServiceError(422, `${where} is not a whole number.`)
  return Number(text)
}

function missingAndExtra(headers: string[], expected: string[]): { missing: string[]; extra: string[] } {
  return { missing: expected.filter((h) => !headers.includes(h)), extra: headers.filter((h) => h && !expected.includes(h)) }
}

export type BulkRecall = {
  recallKey: string
  sourceRecallId: string
  status: string
  recallType: string
  warehouseId: string
  requestedUnits: number | null
  confirmedUnits: number | null
  packedUnits: number | null
  createdAt: string | null
  actionAt: string | null
  /** The source row without the destination address. */
  row: Record<string, string>
}

export type BulkReport = {
  rows: number
  recalls: BulkRecall[]
  statusCounts: Record<string, number>
  warnings: string[]
}

export function parseBulkReport(csv: string, sellerId: string): BulkReport {
  if (/^\s*</.test(csv)) throw new ServiceError(422, "The recall report is a web page, not a CSV file.")
  const { records, error } = parseCsv(csv)
  if (error) throw new ServiceError(422, error)
  if (records.length < 2) throw new ServiceError(422, "The recall report has no rows.")
  const headers = records[0].cells.map((h) => h.trim())
  const { missing, extra } = missingAndExtra(headers, BULK_HEADERS)
  if (missing.length) throw new ServiceError(422, `The recall report is missing columns: ${missing.join(", ")}.`)

  const byKey = new Map<string, BulkRecall>()
  const statusCounts: Record<string, number> = {}
  let invalid = 0
  for (const record of records.slice(1)) {
    const row: Record<string, string> = {}
    headers.forEach((header, i) => { if (header) row[header] = (record.cells[i] ?? "").trim() })
    if (row["Seller Id"] !== sellerId) throw new ServiceError(422, "The recall report belongs to a different seller account.")
    const status = normalizeStatus(row["Current Status"])
    statusCounts[status] = (statusCounts[status] ?? 0) + 1
    const key = recallKey(row["Recall Id"])
    if (!key || !status) { invalid++; continue }
    const { "Destination Address": _address, ...kept } = row
    const next: BulkRecall = {
      recallKey: key,
      sourceRecallId: row["Recall Id"],
      status,
      recallType: row["Recall Type"],
      warehouseId: row["Warehouse Id"],
      requestedUnits: quantity(row["Requested Units"], `Line ${record.line}: Requested Units`),
      confirmedUnits: quantity(row["Warehouse Confirmed Units"], `Line ${record.line}: Warehouse Confirmed Units`),
      packedUnits: quantity(row["Packed Qty"], `Line ${record.line}: Packed Qty`),
      createdAt: parseFlipkartDate(row["Recall Creation Date"]),
      actionAt: parseFlipkartDate(row["Last Action Taken On"]),
      row: kept,
    }
    const seen = byKey.get(key)
    if (!seen || String(next.actionAt) >= String(seen.actionAt)) byKey.set(key, next)
  }
  const warnings: string[] = []
  if (extra.length) warnings.push(`New columns in the report: ${extra.join(", ")}.`)
  if (invalid) warnings.push(`${invalid} row(s) had no recall number or status and were left out.`)
  return { rows: records.length - 1, recalls: [...byKey.values()], statusCounts, warnings }
}

export type RecallLine = {
  lineKey: string
  occurrence: number
  requestedQty: number | null
  dispatchedQty: number | null
  deliveredQty: number | null
  row: Record<string, string>
}

/**
 * Row identity: a hash of the identifiers, plus an occurrence number among rows that share them, ordered by the whole
 * row's content. The position in the file plays no part, so a reordered export gives the same identities. WSN is part of
 * the key because rows can differ by WSN only; equal rows are each kept, never merged.
 */
export function identifyLines(rows: Record<string, string>[]): Array<{ lineKey: string; occurrence: number; row: Record<string, string> }> {
  const keyed = rows.map((row) => {
    const identity = ["Return ID", "Order ID", "WSN", "Listing ID", "SKU Id", "FSN"].map((h) => (row[h] ?? "").trim().toUpperCase())
    return {
      lineKey: crypto.createHash("sha256").update(JSON.stringify(identity)).digest("hex"),
      content: JSON.stringify(DETAIL_HEADERS.map((h) => row[h] ?? "")),
      row,
    }
  })
  keyed.sort((a, b) => (a.lineKey + a.content < b.lineKey + b.content ? -1 : 1))
  let previous = ""
  let occurrence = 0
  return keyed.map(({ lineKey, row }) => {
    occurrence = lineKey === previous ? occurrence + 1 : 1
    previous = lineKey
    return { lineKey, occurrence, row }
  })
}

export function parseDetailWorkbook(file: Buffer): RecallLine[] {
  // An XLSX is a ZIP: anything else (a sign-in page, an error page) is refused before it is parsed.
  if (file.length < 4 || file.readUInt32LE(0) !== 0x04034b50) throw new ServiceError(422, "The recall file is not an XLSX workbook.")
  let grid: unknown[][]
  try {
    const book = XLSX.read(file, { type: "buffer", sheetRows: MAX_DETAIL_ROWS + 2 })
    grid = XLSX.utils.sheet_to_json<unknown[]>(book.Sheets[book.SheetNames[0]], { header: 1, raw: true, defval: "", blankrows: false })
  } catch {
    throw new ServiceError(422, "The recall file could not be read as a workbook.")
  }
  const headers = (grid[0] ?? []).map((cell) => String(cell).trim())
  const { missing, extra } = missingAndExtra(headers, DETAIL_HEADERS)
  if (missing.length || extra.length) {
    throw new ServiceError(422, `The recall file's columns changed.${missing.length ? ` Missing: ${missing.join(", ")}.` : ""}${extra.length ? ` New: ${extra.join(", ")}.` : ""}`)
  }
  if (grid.length < 2) throw new ServiceError(422, "The recall file has no rows.")
  if (grid.length > MAX_DETAIL_ROWS + 1) throw new ServiceError(422, "The recall file has too many rows.")
  const rows = grid.slice(1).map((cells) => Object.fromEntries(headers.map((h, i) => [h, String(cells[i] ?? "").trim()])))
  return identifyLines(rows).map(({ lineKey, occurrence, row }) => ({
    lineKey,
    occurrence,
    requestedQty: quantity(row["Requested Quantity"], "Requested Quantity"),
    dispatchedQty: quantity(row["Dispatched Quantity"], "Dispatched Quantity"),
    deliveredQty: quantity(row["Delivered Quantity"], "Delivered Quantity"),
    row,
  }))
}

// ---------------------------------------------------------------------------------------------------------------
// Schedule: one collection a day, due from 03:00 India time. A day the desktop missed (asleep, closed, paused) is
// collected as soon as it asks again; the bulk report is cumulative, so several missed days need only one run.
// ---------------------------------------------------------------------------------------------------------------

export const RECALL_RUN_HOUR_IST = 3
export const RECALL_RETRY_AFTER_MS = 60 * 60_000
export const RECALL_MAX_ATTEMPTS = 3
const DAY_MS = 24 * 60 * 60_000

/** The latest 03:00 India time at or before `now`. */
export function recallDayStart(now: Date): Date {
  const shifted = now.getTime() + IST_OFFSET_MS - RECALL_RUN_HOUR_IST * 60 * 60_000
  return new Date(Math.floor(shifted / DAY_MS) * DAY_MS - IST_OFFSET_MS + RECALL_RUN_HOUR_IST * 60 * 60_000)
}

export type LatestRun = { status: string; startedAt: Date | null; finishedAt: Date | null; attempts: number }

/**
 * What the active desktop does next. "continue": the running run has more to do. "start": run the queued request, or
 * retry a run that failed or needed a sign-in. "new": today's run has not happened. "close": a run left running from an
 * earlier day is closed first, then a new one starts. null: nothing is due.
 */
export function nextRecallStep(latest: LatestRun | null, now: Date): "continue" | "start" | "new" | "close" | null {
  if (!latest) return "new"
  if (latest.status === "queued") return "start"
  const today = latest.startedAt !== null && latest.startedAt >= recallDayStart(now)
  if (latest.status === "running") return today ? "continue" : "close"
  if (!today) return "new"
  const retryable = latest.status === "needs_login" || latest.status === "failed"
  const waited = latest.finishedAt !== null && now.getTime() - latest.finishedAt.getTime() >= RECALL_RETRY_AFTER_MS
  return retryable && waited && latest.attempts < RECALL_MAX_ATTEMPTS ? "start" : null
}
