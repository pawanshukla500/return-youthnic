// Bench receiving of recalls. Every unit scanned is one row, kept for good: a mistake is reversed, never deleted.
// What a unit counts against is worked out when the recall is read, so the order of scans does not matter and a
// re-imported expected list never rewrites a scan. Recall receipts stay apart from customer returns and claims.

import type pg from "pg"
import { accountCondition, isSupervisorOrAdminRole, type AccountScope } from "./access.js"
import { masterSkusForListings } from "./lookup-import.js"
import { recallKey } from "./recall-parse.js"
import { isValidClientKey, MAX_NOTES_LENGTH, type CategoryRule } from "./register-rules.js"
import { loadCategoryRules, loadSubIssueRules, ServiceError, writeAudit } from "./register-service.js"

export type ReceiveLine = { id: number; skuId: string; fsn: string; listingId: string; wsn: string; expected: number }
export type ReceiveUnit = { id: number; kind: "wsn" | "product" | "unlisted"; code: string }

const norm = (value: string) => value.trim().toUpperCase()
const isProduct = (line: ReceiveLine, code: string) => [line.skuId, line.fsn, line.listingId].some((v) => v !== "" && norm(v) === code)

/** The line each unit counts against; null = extra (beyond the expected quantity, or not on the recall's list). */
export function allocate(lines: ReceiveLine[], units: ReceiveUnit[]): Map<number, number | null> {
  const used = new Map<number, number>()
  const result = new Map<number, number | null>()
  const take = (candidates: ReceiveLine[], unitId: number) => {
    const line = candidates.find((c) => (used.get(c.id) ?? 0) < c.expected)
    result.set(unitId, line?.id ?? null)
    if (line) used.set(line.id, (used.get(line.id) ?? 0) + 1)
  }
  // WSN units first: a WSN names its line. Product units then fill what is left, lines without a WSN first.
  for (const unit of units) if (unit.kind === "wsn") take(lines.filter((l) => norm(l.wsn) === unit.code), unit.id)
  for (const unit of units) {
    if (unit.kind !== "product") continue
    const candidates = lines.filter((l) => isProduct(l, unit.code))
    take([...candidates.filter((l) => !l.wsn), ...candidates.filter((l) => l.wsn)], unit.id)
  }
  for (const unit of units) if (unit.kind === "unlisted") result.set(unit.id, null)
  return result
}

export type Match = { kind: "wsn" | "product"; lineId: number } | { kind: "duplicate" } | { kind: "unknown" }

/** What a scanned item code is on this recall. A WSN is one unit and never counts twice; an FSN or SKU is a product. */
export function matchCode(lines: ReceiveLine[], units: ReceiveUnit[], code: string): Match {
  const wsnLines = lines.filter((l) => l.wsn !== "" && norm(l.wsn) === code)
  if (wsnLines.length) {
    // An export that lists one WSN on two rows expects two units of it.
    const expected = Math.max(1, wsnLines.reduce((sum, l) => sum + l.expected, 0))
    if (units.filter((u) => u.kind === "wsn" && u.code === code).length >= expected) return { kind: "duplicate" }
    return { kind: "wsn", lineId: wsnLines[0].id }
  }
  const product = lines.find((l) => isProduct(l, code))
  return product ? { kind: "product", lineId: product.id } : { kind: "unknown" }
}

type Flags = Pick<CategoryRule, "code" | "isMissing" | "isOperational">

/** The same reading of an issue as Return Scan: a missing-type issue is not received, Iron Send is not an issue. */
export function receiptTotals(
  lines: ReceiveLine[],
  units: Array<{ id: number; categoryCode: string | null }>,
  counted: Map<number, number | null>,
  categories: Flags[],
) {
  const totals = { expected: lines.reduce((sum, l) => sum + l.expected, 0), arrived: 0, received: 0, pending: 0,
    missing: 0, extra: 0, issues: 0, ironSend: 0 }
  for (const unit of units) {
    const category = categories.find((c) => c.code === unit.categoryCode)
    if (counted.get(unit.id) == null) totals.extra += 1
    else {
      totals.arrived += 1
      if (category?.isMissing) totals.missing += 1
    }
    if (category?.isOperational) totals.ironSend += 1
    else if (category && !category.isMissing) totals.issues += 1
  }
  totals.received = totals.arrived - totals.missing
  totals.pending = totals.expected - totals.arrived
  return totals
}

type Db = pg.Pool | pg.PoolClient
type User = { id: number; role: string }

async function inTransaction<T>(db: pg.Pool, work: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await db.connect()
  try {
    await client.query("BEGIN")
    const result = await work(client)
    await client.query("COMMIT")
    return result
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined)
    throw error
  } finally {
    client.release()
  }
}

type Order = {
  id: number
  marketplaceId: number
  account: string
  recallId: string
  status: string
  recallType: string
  warehouseId: string
  itemsAt: Date | null
  itemsError: string
  closedAt: Date | null
  closedBy: string | null
}

/** The recall, only if it is in the user's accounts. `lock` serializes two benches scanning the same recall. */
async function loadOrder(db: Db, scope: AccountScope, orderId: number, lock = false): Promise<Order> {
  const params: unknown[] = [orderId]
  const condition = accountCondition(scope, "o.marketplace_id", params)
  const order = (await db.query<Order>(
    `SELECT o.id, o.marketplace_id AS "marketplaceId", m.name AS account, o.source_recall_id AS "recallId",
            o.source_status AS status, o.recall_type AS "recallType", o.warehouse_id AS "warehouseId",
            o.detail_imported_at AS "itemsAt", o.detail_error AS "itemsError", o.received_closed_at AS "closedAt",
            (SELECT u.name FROM users u WHERE u.id = o.received_closed_by) AS "closedBy"
       FROM recall_orders o JOIN marketplaces m ON m.id = o.marketplace_id
      WHERE o.id = $1 AND ${condition}${lock ? " FOR UPDATE OF o" : ""}`,
    params,
  )).rows[0]
  if (!order) throw new ServiceError(404, "Recall not found.")
  return order
}

function assertOpen(order: Order): void {
  if (order.closedAt) throw new ServiceError(409, "This recall is marked complete. A supervisor can reopen it.")
}

type LineRow = ReceiveLine & { productName: string; size: string; color: string; brand: string; orderId: string; returnId: string }

async function loadLines(db: Db, orderId: number): Promise<LineRow[]> {
  return (await db.query<LineRow>(
    `SELECT id, sku_id AS "skuId", fsn, listing_id AS "listingId", wsn, product_name AS "productName", size, color, brand,
            order_id AS "orderId", return_id AS "returnId", COALESCE(dispatched_qty, requested_qty, 0) AS expected
       FROM recall_lines WHERE recall_order_id = $1 AND superseded_at IS NULL ORDER BY product_name, size, id`,
    [orderId],
  )).rows
}

type UnitRow = ReceiveUnit & {
  lineId: number | null
  categoryCode: string | null
  categoryLabel: string
  subIssueId: number | null
  subIssueLabel: string
  notes: string
  receivedBy: number | null
  receivedByName: string | null
  receivedAt: Date
}

async function loadUnits(db: Db, orderId: number): Promise<UnitRow[]> {
  return (await db.query<UnitRow>(
    `SELECT r.id, r.kind, r.code, r.recall_line_id AS "lineId", r.category_code AS "categoryCode",
            r.category_label AS "categoryLabel", r.sub_issue_id AS "subIssueId", r.sub_issue_label AS "subIssueLabel",
            r.notes, r.received_by AS "receivedBy", u.name AS "receivedByName", r.received_at AS "receivedAt"
       FROM recall_receipt_units r LEFT JOIN users u ON u.id = r.received_by
      WHERE r.recall_order_id = $1 AND r.voided_at IS NULL ORDER BY r.id`,
    [orderId],
  )).rows
}

/** The recall with its expected lines, the units scanned so far and the totals. */
export async function receiptView(db: pg.Pool, scope: AccountScope, orderId: number) {
  const order = await loadOrder(db, scope, orderId)
  const client = await db.connect()
  try {
    const [lines, units, categories] = [await loadLines(client, orderId), await loadUnits(client, orderId), await loadCategoryRules(client)]
    const counted = allocate(lines, units)
    const masters = await masterSkusForListings(client, lines.map((l) => ({ listing: l.skuId, marketplace: order.account })))
    return {
      recall: {
        id: order.id, recallId: order.recallId, account: order.account, status: order.status, recallType: order.recallType,
        warehouseId: order.warehouseId, itemsAt: order.itemsAt, itemsError: order.itemsError,
        closedAt: order.closedAt, closedBy: order.closedBy,
      },
      lines: lines.map((line) => {
        const master = masters.get(`${order.account.toLowerCase()}|${line.skuId}`)
        return { ...line, masterSku: master?.masterSku ?? "", imageUrl: master?.imageUrl ?? "" }
      }),
      // `lineId` is the line the unit counts against now; `scannedLineId` is what its code pointed at when scanned.
      units: units.map(({ lineId, ...unit }) => ({
        ...unit, scannedLineId: lineId, lineId: counted.get(unit.id) ?? null, extra: counted.get(unit.id) == null,
      })),
      totals: receiptTotals(lines, units, counted, categories),
    }
  } finally {
    client.release()
  }
}

export type ReceiptView = Awaited<ReturnType<typeof receiptView>>

/** The recall a scanned Recall ID names, in the user's accounts. */
async function findRecall(db: Db, scope: AccountScope, key: string): Promise<number | null> {
  const params: unknown[] = [key]
  const condition = accountCondition(scope, "o.marketplace_id", params)
  const row = (await db.query(
    `SELECT o.id FROM recall_orders o WHERE o.recall_key = $1 AND o.adapter = 'flipkart_fbf' AND ${condition}`,
    params,
  )).rows[0]
  return row ? Number(row.id) : null
}

export async function openRecall(db: pg.Pool, scope: AccountScope, code: string): Promise<ReceiptView> {
  const key = recallKey(code)
  if (!key) throw new ServiceError(400, "Scan a Recall ID first, such as SP_123456.")
  const id = await findRecall(db, scope, key)
  if (id === null) throw new ServiceError(404, `No recall SP_${key} in your accounts. Check the ID, or use Sync now.`)
  return receiptView(db, scope, id)
}

export type ScanResult =
  | { kind: "counted" | "extra" | "duplicate"; unitId: number }
  | { kind: "unknown" }
  | { kind: "other_recall"; recallId: number }

export async function receiveScan(
  db: pg.Pool,
  scope: AccountScope,
  user: User,
  orderId: number,
  input: { code: string; clientScanKey: string; unlisted: boolean },
): Promise<{ result: ScanResult; view: ReceiptView }> {
  const code = norm(input.code)
  if (!code || code.length > 100) throw new ServiceError(400, "Scan an item code.")
  if (!isValidClientKey(input.clientScanKey)) throw new ServiceError(400, "The scan key is missing or malformed.")
  const saved = await inTransaction(db, async (client): Promise<ScanResult> => {
    const order = await loadOrder(client, scope, orderId, true)
    // A retried request returns the unit it already saved.
    const replay = (await client.query(
      "SELECT id, recall_order_id FROM recall_receipt_units WHERE client_scan_key = $1", [input.clientScanKey],
    )).rows[0]
    if (replay) {
      if (Number(replay.recall_order_id) !== orderId) throw new ServiceError(409, "This scan was already saved on another recall.")
      return { kind: "counted", unitId: Number(replay.id) }
    }
    assertOpen(order)
    const lines = await loadLines(client, orderId)
    const units = await loadUnits(client, orderId)
    const match = matchCode(lines, units, code)
    if (match.kind === "duplicate") {
      return { kind: "duplicate", unitId: units.find((u) => u.kind === "wsn" && u.code === code)!.id }
    }
    if (match.kind === "unknown") {
      const key = recallKey(code)
      const other = key ? await findRecall(client, scope, key) : null
      // Also the open recall's own ID: it reopens the screen and must never be offered as a wrong item.
      if (other !== null) return { kind: "other_recall", recallId: other }
      // With no expected items yet every code looks unknown, so none may be recorded as a wrong item.
      if (!order.itemsAt) throw new ServiceError(409, "This recall's items have not been collected yet. Use Sync now, then scan again.")
      // Nothing is recorded for a code that is not on the recall unless the operator says it is a wrong item.
      if (!input.unlisted) return { kind: "unknown" }
    }
    let wrong: CategoryRule | undefined
    if (match.kind === "unknown") {
      wrong = (await loadCategoryRules(client)).find((c) => c.code === "wrong_product" && c.active)
      if (!wrong) throw new ServiceError(409, "The Wrong product issue is switched off in Admin.")
    }
    const id = Number((await client.query(
      `INSERT INTO recall_receipt_units (recall_order_id, recall_line_id, client_scan_key, kind, code, category_code, category_label, received_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
      [orderId, match.kind === "unknown" ? null : match.lineId, input.clientScanKey,
        match.kind === "unknown" ? "unlisted" : match.kind, code, wrong?.code ?? null, wrong?.label ?? "", user.id],
    )).rows[0].id)
    return { kind: "counted", unitId: id }
  })
  const view = await receiptView(db, scope, orderId)
  const extra = saved.kind === "counted" && view.units.some((u) => u.id === saved.unitId && u.extra)
  return { result: extra ? { kind: "extra", unitId: saved.unitId } : saved, view }
}

async function openUnit(client: pg.PoolClient, scope: AccountScope, orderId: number, unitId: number) {
  assertOpen(await loadOrder(client, scope, orderId, true))
  const unit = (await client.query(
    "SELECT id, kind, code, category_code, sub_issue_id, notes, received_by FROM recall_receipt_units WHERE id = $1 AND recall_order_id = $2 AND voided_at IS NULL",
    [unitId, orderId],
  )).rows[0]
  if (!unit) throw new ServiceError(404, "This scan is no longer on the recall.")
  return unit
}

/** Sets or clears the one issue of a scanned unit, under the same category rules as Return Scan (no claim ticket). */
export async function setUnitIssue(
  db: pg.Pool,
  scope: AccountScope,
  user: User,
  orderId: number,
  unitId: number,
  input: { categoryCode: string; subIssueId: number | null; notes: string },
): Promise<ReceiptView> {
  const notes = input.notes.trim()
  if (notes.length > MAX_NOTES_LENGTH) throw new ServiceError(400, `Notes must be ${MAX_NOTES_LENGTH} characters or fewer.`)
  await inTransaction(db, async (client) => {
    const unit = await openUnit(client, scope, orderId, unitId)
    let category: CategoryRule | undefined
    let sub: { id: number; label: string } | undefined
    if (input.categoryCode) {
      category = (await loadCategoryRules(client)).find((c) => c.code === input.categoryCode && c.active)
      if (!category) throw new ServiceError(400, "That issue is not available.")
      if (category.isClear) category = undefined
    }
    if (category) {
      if (input.subIssueId !== null) {
        sub = (await loadSubIssueRules(client)).find((s) => s.id === input.subIssueId && s.active && s.categoryCode === category!.code)
        if (!sub || !category.allowsSubIssue) throw new ServiceError(400, `That detail does not belong to ${category.label}.`)
      } else if (category.requiresSubIssue) {
        throw new ServiceError(400, `Choose what is missing for ${category.label}.`)
      }
    } else if (unit.kind === "unlisted") {
      throw new ServiceError(400, "This item is not on the recall, so it stays an issue. Remove the scan if it was a mistake.")
    }
    await client.query(
      "UPDATE recall_receipt_units SET category_code = $2, category_label = $3, sub_issue_id = $4, sub_issue_label = $5, notes = $6 WHERE id = $1",
      [unitId, category?.code ?? null, category?.label ?? "", sub?.id ?? null, sub?.label ?? "", category ? notes : ""],
    )
    await writeAudit(client, user.id, "recall.unit_issue", "recall_receipt_unit", String(unitId), {
      recallOrderId: orderId, code: unit.code,
      from: { category: unit.category_code, subIssueId: unit.sub_issue_id, notes: unit.notes },
      to: { category: category?.code ?? null, subIssueId: sub?.id ?? null, notes: category ? notes : "" },
    })
  })
  return receiptView(db, scope, orderId)
}

/** Reverses a scan. The row stays, marked removed. Someone else's scan needs a supervisor. */
export async function removeUnit(db: pg.Pool, scope: AccountScope, user: User, orderId: number, unitId: number): Promise<ReceiptView> {
  await inTransaction(db, async (client) => {
    const unit = await openUnit(client, scope, orderId, unitId)
    if (Number(unit.received_by) !== user.id && !isSupervisorOrAdminRole(user.role)) {
      throw new ServiceError(403, "Only the person who scanned it, a supervisor or an Admin can remove this scan.")
    }
    await client.query("UPDATE recall_receipt_units SET voided_at = now(), voided_by = $2 WHERE id = $1", [unitId, user.id])
    await writeAudit(client, user.id, "recall.unit_removed", "recall_receipt_unit", String(unitId), { recallOrderId: orderId, code: unit.code })
  })
  return receiptView(db, scope, orderId)
}

/** Completing a recall is what makes a shortage final; reopening undoes that. Supervisors and Admins only (the route). */
export async function setRecallComplete(
  db: pg.Pool,
  scope: AccountScope,
  user: User,
  orderId: number,
  complete: boolean,
): Promise<ReceiptView> {
  await inTransaction(db, async (client) => {
    const order = await loadOrder(client, scope, orderId, true)
    if (complete === Boolean(order.closedAt)) return
    if (complete && !order.itemsAt) throw new ServiceError(409, "This recall's items have not been collected yet.")
    const lines = await loadLines(client, orderId)
    const units = await loadUnits(client, orderId)
    const totals = receiptTotals(lines, units, allocate(lines, units), await loadCategoryRules(client))
    await client.query(
      "UPDATE recall_orders SET received_closed_at = CASE WHEN $2 THEN now() END, received_closed_by = CASE WHEN $2 THEN $3::int END WHERE id = $1",
      [orderId, complete, user.id],
    )
    await writeAudit(client, user.id, complete ? "recall.completed" : "recall.reopened", "recall_order", String(orderId), {
      recallId: order.recallId, ...totals, short: totals.pending,
    })
  })
  return receiptView(db, scope, orderId)
}
