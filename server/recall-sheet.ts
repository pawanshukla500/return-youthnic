// The recall register in the layout of the team's "Flipkart Recall" sheet: one row per expected line, columns A to V as
// the recall's files gave them, W to Z from the bench scans, then the boxes they were scanned in. A scanned unit that counts against no line (a wrong or
// surplus item) gets its own row under its recall, so it is not lost from the sheet.

import type pg from "pg"
import * as XLSX from "xlsx"
import { accountCondition, type AccountScope } from "./access.js"
import { DETAIL_HEADERS, recallKey } from "./recall-parse.js"
import { allocate, type ReceiveLine, type ReceiveUnit } from "./recall-receive.js"
import type { CategoryRule } from "./register-rules.js"
import { loadCategoryRules } from "./register-service.js"

export const SHEET_HEADERS = ["Warehouse ID", "Recall ID", "Date", ...DETAIL_HEADERS,
  "Delivered Status", "Delivered Date", "QC Pass Status", "Any Remark", "Box ID"]
/** Recalls shown per page on screen; the download has all of them. */
export const SHEET_PAGE_SIZE = 10

export type SheetOrder = { id: number; key: string; recallId: string; warehouseId: string; date: string; closed: boolean }
export type SheetLine = ReceiveLine & { row: Record<string, string> }
export type SheetUnit = ReceiveUnit & {
  categoryCode: string | null; categoryLabel: string; subIssueLabel: string; notes: string; box: string
  /** India time, "YYYY-MM-DD HH:MM:SS". */
  at: string
}
type Cell = string | number

const distinct = (values: string[]) => [...new Set(values.filter(Boolean))].join("; ")

/** W to AA for the units counted against one line. */
function benchCells(expected: number, units: SheetUnit[], closed: boolean, categories: CategoryRule[]): Cell[] {
  const rule = (unit: SheetUnit) => categories.find((c) => c.code === unit.categoryCode)
  const label = (unit: SheetUnit) => [unit.categoryLabel, unit.subIssueLabel].filter(Boolean).join(": ")
  const received = units.filter((u) => !rule(u)?.isMissing)
  const issues = distinct(units.filter((u) => !rule(u)?.isOperational).map(label))
  const operational = distinct(units.filter((u) => rule(u)?.isOperational).map(label))
  // Nothing scanned is only "Not received" once the recall is completed; before that it is still to come.
  const status = !expected ? ""
    : received.length >= expected ? "Received"
    : received.length ? `Part received (${received.length} of ${expected})`
    : units.length || closed ? "Not received" : ""
  const qc = issues || (received.length ? (operational ? `OK (${operational})` : "OK") : "")
  // Units come oldest first, so the last one carries the latest date.
  return [status, received.at(-1)?.at ?? "", qc, distinct(units.map((u) => u.notes)), distinct(units.map((u) => u.box))]
}

/** One recall's rows. `term` (upper case) keeps every row for its Recall ID, or only the rows with that WSN or FSN. */
export function recallRows(order: SheetOrder, lines: SheetLine[], units: SheetUnit[], categories: CategoryRule[], term = ""): Cell[][] {
  const counted = allocate(lines, units)
  const head = [order.warehouseId, order.recallId, order.date]
  const all = !term || recallKey(term) === order.key
  const matches = (...values: string[]) => all || values.some((v) => v.trim().toUpperCase() === term)
  const rows = lines.filter((line) => matches(line.wsn, line.fsn)).map((line): Cell[] => [
    ...head,
    // The import refuses a quantity that is not a whole number or blank.
    ...DETAIL_HEADERS.map((h) => (h.endsWith("Quantity") && line.row[h] ? Number(line.row[h]) : line.row[h] ?? "")),
    ...benchCells(line.expected, units.filter((u) => counted.get(u.id) === line.id), order.closed, categories),
  ])
  for (const unit of units) {
    if (counted.get(unit.id) != null || !matches(unit.code)) continue
    // Same date rule as a line: a missing-type issue means it was not received.
    const [, received, qc, notes, box] = benchCells(1, [unit], order.closed, categories)
    rows.push([...head, ...DETAIL_HEADERS.map(() => ""), "Extra (not expected)", received, qc,
      [`Scanned ${unit.code}`, notes].filter(Boolean).join("; "), box])
  }
  return rows
}

/** The recalls that have rows for this search, newest first, in the user's accounts. */
async function sheetOrders(db: pg.PoolClient, scope: AccountScope, term: string): Promise<SheetOrder[]> {
  const params: unknown[] = []
  const condition = accountCondition(scope, "o.marketplace_id", params)
  let lineMatch = "true"
  let unitMatch = "true"
  let keyMatch = "false"
  if (term) {
    params.push(term, recallKey(term))
    const exact = `$${params.length - 1}`
    lineMatch = `${exact} IN (upper(l.wsn), upper(l.fsn))`
    unitMatch = `upper(r.code) = ${exact}`
    keyMatch = `o.recall_key = $${params.length}`
  }
  return (await db.query<SheetOrder>(
    `SELECT o.id, o.recall_key AS key, o.source_recall_id AS "recallId", o.warehouse_id AS "warehouseId",
            COALESCE(o.source_row->>'Recall Creation Date', '') AS date, o.received_closed_at IS NOT NULL AS closed
       FROM recall_orders o
      WHERE o.adapter = 'flipkart_fbf' AND ${condition} AND (${keyMatch}
         OR EXISTS (SELECT 1 FROM recall_lines l WHERE l.recall_order_id = o.id AND l.superseded_at IS NULL AND ${lineMatch})
         OR EXISTS (SELECT 1 FROM recall_receipt_units r WHERE r.recall_order_id = o.id AND r.voided_at IS NULL AND ${unitMatch}))
      ORDER BY o.created_at_source DESC NULLS LAST, o.id DESC`,
    params,
  )).rows
}

function byOrder<T extends { orderId: number }>(rows: T[]): Map<number, T[]> {
  const map = new Map<number, T[]>()
  for (const row of rows) {
    const group = map.get(row.orderId)
    if (group) group.push(row)
    else map.set(row.orderId, [row])
  }
  return map
}

async function rowsFor(db: pg.PoolClient, orders: SheetOrder[], term: string): Promise<Cell[][]> {
  const ids = [orders.map((o) => o.id)]
  const lines = (await db.query<SheetLine & { orderId: number }>(
    `SELECT recall_order_id AS "orderId", id, sku_id AS "skuId", fsn, listing_id AS "listingId", wsn, source_row AS row,
            COALESCE(dispatched_qty, requested_qty, 0) AS expected
       FROM recall_lines WHERE recall_order_id = ANY($1::int[]) AND superseded_at IS NULL ORDER BY product_name, sku_id, wsn, id`,
    ids,
  )).rows
  const units = (await db.query<SheetUnit & { orderId: number }>(
    `SELECT recall_order_id AS "orderId", id, kind, code, category_code AS "categoryCode", category_label AS "categoryLabel",
            sub_issue_label AS "subIssueLabel", notes,
            COALESCE((SELECT b.code FROM recall_boxes b WHERE b.id = box_id), '') AS box, to_char(received_at AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD HH24:MI:SS') AS at
       FROM recall_receipt_units WHERE recall_order_id = ANY($1::int[]) AND voided_at IS NULL ORDER BY id`,
    ids,
  )).rows
  const categories = await loadCategoryRules(db)
  const linesOf = byOrder(lines)
  const unitsOf = byOrder(units)
  return orders.flatMap((order) => recallRows(order, linesOf.get(order.id) ?? [], unitsOf.get(order.id) ?? [], categories, term))
}

async function withSheet<T>(db: pg.Pool, scope: AccountScope, search: string, work: (client: pg.PoolClient, orders: SheetOrder[], term: string) => Promise<T>): Promise<T> {
  const term = search.trim().toUpperCase().slice(0, 100)
  const client = await db.connect()
  try {
    return await work(client, await sheetOrders(client, scope, term), term)
  } finally {
    client.release()
  }
}

export async function recallSheetPage(db: pg.Pool, scope: AccountScope, search: string, page: number) {
  return withSheet(db, scope, search, async (client, orders, term) => {
    const current = Math.max(1, Math.floor(page || 1))
    const shown = orders.slice((current - 1) * SHEET_PAGE_SIZE, current * SHEET_PAGE_SIZE)
    return { headers: SHEET_HEADERS, rows: await rowsFor(client, shown, term), recalls: orders.length, page: current, pageSize: SHEET_PAGE_SIZE }
  })
}

/** The whole search as a workbook, oldest recall first, as the team's sheet grows downwards. */
export async function recallSheetFile(db: pg.Pool, scope: AccountScope, search: string): Promise<Buffer> {
  return withSheet(db, scope, search, async (client, orders, term) => {
    const book = XLSX.utils.book_new()
    // aoa_to_sheet stores a string as a text cell, never as a formula, so long IDs are not rounded either.
    XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([SHEET_HEADERS, ...await rowsFor(client, orders.reverse(), term)]), "Flipkart")
    return XLSX.write(book, { type: "buffer", bookType: "xlsx", compression: true }) as Buffer
  })
}
