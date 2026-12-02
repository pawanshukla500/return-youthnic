import type pg from "pg"
import { paymentDatabaseUrl, queryPaymentReadOnly } from "./db.js"
import { getIstDateParts } from "../email-reports.js"

export type SyncResult = {
  ran: boolean
  status: "success" | "failed" | "skipped" | "locked"
  checked: number
  matched: number
  updated: number
  totalAmount: number
  details: string
  error?: string
}

export type PaymentSyncStatus = {
  configured: boolean
  pendingCount: number
  syncedCount: number
  lastRun: {
    id: number
    status: string
    startedAt: string
    completedAt: string | null
    checked: number
    matched: number
    updated: number
    totalAmount: number
    error: string | null
  } | null
  scheduledTime: string
}

export type ScanItemToSync = {
  scanItemId: number
  returnItemId: number | null
  orderItemId: string
  orderLineId: string
  eriOrderLineId: string
  displayOrderItemId: string
  orderNumber: string
  marketplaceSku: string
  productSku: string
  marketplaceSkuIdentifier: string
  marketplaceCode: string
  marketplaceName: string
}

export type OrderAmountEntry = {
  amount: number
  source: string
  priority: number
  skus: string[]
}

export type PaymentLookupMaps = {
  itemAmountMap: Map<string, { amount: number; source: string; priority: number }>
  orderEntriesMap: Map<string, OrderAmountEntry[]>
}

export function normalizeKey(val: string | null | undefined): string {
  if (!val) return ""
  return String(val)
    .trim()
    .replace(/^="(.*)"$/, "$1")
    .replace(/^'/, "")
    .replace(/\s+/g, "")
}

export function normalizeSku(val: string | null | undefined): string {
  return normalizeKey(val).toUpperCase()
}

function isValidLookupKey(key: string): boolean {
  return Boolean(key) && key !== "—" && !/^[+-]?\d+(\.\d+)?e[+-]?\d+$/i.test(key)
}

function isValidOrderKey(key: string): boolean {
  return Boolean(key) && key !== "—"
}

export function addItemMatch(
  map: PaymentLookupMaps["itemAmountMap"],
  rawKey: string | null | undefined,
  rawAmount: string | number | null | undefined,
  source: string,
  priority: number,
): void {
  const key = normalizeKey(rawKey)
  const amount = Number(rawAmount)
  if (!isValidLookupKey(key) || !Number.isFinite(amount) || amount <= 0) return
  const existing = map.get(key)
  if (!existing || priority < existing.priority) {
    map.set(key, { amount, source, priority })
  }
}

export function addOrderEntry(
  map: PaymentLookupMaps["orderEntriesMap"],
  rawOrderId: string | null | undefined,
  rawAmount: string | number | null | undefined,
  source: string,
  priority: number,
  rawSkus: Array<string | null | undefined>,
): void {
  const orderKey = normalizeKey(rawOrderId)
  const amount = Number(rawAmount)
  if (!isValidOrderKey(orderKey) || !Number.isFinite(amount) || amount <= 0) return

  const skus = Array.from(new Set(rawSkus.map((s) => normalizeSku(s)).filter(Boolean)))
  const list = map.get(orderKey) || []
  list.push({ amount, source, priority, skus })
  map.set(orderKey, list)
}

function pickBestEntry(entries: OrderAmountEntry[]): OrderAmountEntry {
  let best = entries[0]
  for (let i = 1; i < entries.length; i++) {
    if (entries[i].priority < best.priority) {
      best = entries[i]
    }
  }
  return best
}

function itemLookupKeys(item: ScanItemToSync): string[] {
  return [
    normalizeKey(item.orderItemId),
    normalizeKey(item.orderLineId),
    normalizeKey(item.eriOrderLineId),
    normalizeKey(item.displayOrderItemId),
  ].filter(isValidLookupKey)
}

/**
 * Resolves the sale amount for a single scanned return item.
 * 1. Exact item-level key match (order_item_id / order_line_id).
 * 2. Order-level match with marketplace SKU disambiguation when an order_id appears multiple times.
 * 3. Safe single-amount order fallback only when all payment rows for that order_id agree on one amount.
 */
export function resolveMatchForScanItem(
  item: ScanItemToSync,
  maps: PaymentLookupMaps,
): { amount: number; source: string } | null {
  let bestItem: { amount: number; source: string; priority: number } | undefined
  for (const key of itemLookupKeys(item)) {
    const candidate = maps.itemAmountMap.get(key)
    if (candidate && (!bestItem || candidate.priority < bestItem.priority)) {
      bestItem = candidate
    }
  }
  if (bestItem && bestItem.amount > 0) {
    return { amount: bestItem.amount, source: bestItem.source }
  }

  const orderKey = normalizeKey(item.orderNumber)
  if (!isValidOrderKey(orderKey)) return null

  const entries = maps.orderEntriesMap.get(orderKey)
  if (!entries || entries.length === 0) return null

  const candidateSkus = Array.from(
    new Set(
      [
        normalizeSku(item.marketplaceSku),
        normalizeSku(item.marketplaceSkuIdentifier),
        normalizeSku(item.productSku),
      ].filter(Boolean),
    ),
  )

  for (const sku of candidateSkus) {
    const skuMatches = entries.filter((e) => e.skus.includes(sku))
    if (skuMatches.length > 0) {
      const best = pickBestEntry(skuMatches)
      const source = best.source.includes("+sku") ? best.source : `${best.source}+sku`
      return { amount: best.amount, source }
    }
  }

  // Only fall back to order-level without a SKU match when every row at the highest-priority
  // source for that order_id agrees on one amount. If an order_id has multiple SKUs at different
  // prices and none matched the return item's SKU, skip it rather than guessing.
  const bestPriority = Math.min(...entries.map((e) => e.priority))
  const topEntries = entries.filter((e) => e.priority === bestPriority)
  const distinctAmounts = new Set(topEntries.map((e) => e.amount))
  if (distinctAmounts.size === 1) {
    return { amount: topEntries[0].amount, source: topEntries[0].source }
  }

  return null
}

const CHUNK_SIZE = 2000
const UPDATE_BATCH_SIZE = 1000

async function fetchPaymentLookupMaps(
  candidateItems: ScanItemToSync[],
  availableTables: Set<string>,
): Promise<PaymentLookupMaps> {
  const itemAmountMap: PaymentLookupMaps["itemAmountMap"] = new Map()
  const orderEntriesMap: PaymentLookupMaps["orderEntriesMap"] = new Map()

  const allItemKeySet = new Set<string>()
  const myntraItemKeySet = new Set<string>()
  for (const item of candidateItems) {
    const isMyntra = item.marketplaceCode === "MYVB" || item.marketplaceCode === "MYEJ"
    for (const key of itemLookupKeys(item)) {
      allItemKeySet.add(key)
      if (isMyntra) myntraItemKeySet.add(key)
    }
  }
  const allItemKeys = Array.from(allItemKeySet)

  // 1. Item-level lookups (indexed base tables first)
  if (availableTables.has("orders")) {
    for (let i = 0; i < allItemKeys.length; i += CHUNK_SIZE) {
      const chunk = allItemKeys.slice(i, i + CHUNK_SIZE)
      const res = await queryPaymentReadOnly<{
        order_item_id: string
        amount: string | number
      }>(
        `SELECT order_item_id,
                COALESCE(NULLIF(final_invoice_amount, 0), NULLIF(product_amount, 0), NULLIF(total_share_amount, 0), NULLIF(my_share, 0), NULLIF(settlement_amount, 0)) AS amount
         FROM orders
         WHERE order_item_id = ANY($1)
           AND COALESCE(NULLIF(final_invoice_amount, 0), NULLIF(product_amount, 0), NULLIF(total_share_amount, 0), NULLIF(my_share, 0), NULLIF(settlement_amount, 0)) > 0`,
        [chunk],
      )
      for (const r of res.rows) {
        addItemMatch(itemAmountMap, r.order_item_id, r.amount, "orders.order_item_id", 1)
      }
    }
  }

  if (availableTables.has("mp_invoices")) {
    const remainingItemKeys = allItemKeys.filter((k) => !itemAmountMap.has(k))
    for (let i = 0; i < remainingItemKeys.length; i += CHUNK_SIZE) {
      const chunk = remainingItemKeys.slice(i, i + CHUNK_SIZE)
      const res = await queryPaymentReadOnly<{
        order_line_id: string
        invoice_amount: string | number | null
        selling_price: string | number | null
      }>(
        `SELECT order_line_id, invoice_amount, selling_price
         FROM mp_invoices
         WHERE order_line_id = ANY($1)
           AND COALESCE(order_type, '') <> 'nod'
           AND (invoice_amount > 0 OR selling_price > 0)`,
        [chunk],
      )
      for (const r of res.rows) {
        const inv = Number(r.invoice_amount)
        if (inv > 0) {
          addItemMatch(itemAmountMap, r.order_line_id, inv, "mp_invoices.order_line_id", 2)
        } else {
          addItemMatch(itemAmountMap, r.order_line_id, r.selling_price, "mp_invoices.selling_price", 4)
        }
      }
    }
  }

  if (availableTables.has("myntra_order_details")) {
    const remainingMyntraKeys = Array.from(myntraItemKeySet).filter((k) => !itemAmountMap.has(k))
    for (let i = 0; i < remainingMyntraKeys.length; i += CHUNK_SIZE) {
      const chunk = remainingMyntraKeys.slice(i, i + CHUNK_SIZE)
      const res = await queryPaymentReadOnly<{
        order_line_id: string
        final_amount: string | number
      }>(
        `SELECT order_line_id, COALESCE(NULLIF(final_amount, 0), total_mrp) AS final_amount
         FROM myntra_order_details
         WHERE marketplace = 'myntra'
           AND seller_account = ANY(ARRAY['myntra_vb', 'myntra_ej'])
           AND order_line_id = ANY($1)
           AND COALESCE(NULLIF(final_amount, 0), total_mrp) > 0`,
        [chunk],
      )
      for (const r of res.rows) {
        addItemMatch(itemAmountMap, r.order_line_id, r.final_amount, "myntra_order_details.order_line_id", 2)
      }
    }
  }

  if (availableTables.has("fk_settlement_orders")) {
    const remainingItemKeys = allItemKeys.filter((k) => !itemAmountMap.has(k))
    for (let i = 0; i < remainingItemKeys.length; i += CHUNK_SIZE) {
      const chunk = remainingItemKeys.slice(i, i + CHUNK_SIZE)
      const res = await queryPaymentReadOnly<{
        order_item_id: string
        sale_amount: string | number
      }>(
        `SELECT order_item_id, sale_amount
         FROM fk_settlement_orders
         WHERE order_item_id = ANY($1) AND sale_amount > 0`,
        [chunk],
      )
      for (const r of res.rows) {
        addItemMatch(itemAmountMap, r.order_item_id, r.sale_amount, "fk_settlement_orders.order_item_id", 3)
      }
    }
  }

  if (availableTables.has("meesho_settlement_items")) {
    const remainingItemKeys = allItemKeys.filter((k) => !itemAmountMap.has(k))
    for (let i = 0; i < remainingItemKeys.length; i += CHUNK_SIZE) {
      const chunk = remainingItemKeys.slice(i, i + CHUNK_SIZE)
      const res = await queryPaymentReadOnly<{
        order_item_id: string
        sale_amount: string | number | null
        bank_settlement: string | number | null
      }>(
        `SELECT order_item_id, sale_amount, bank_settlement
         FROM meesho_settlement_items
         WHERE order_item_id = ANY($1) AND (sale_amount > 0 OR bank_settlement > 0)`,
        [chunk],
      )
      for (const r of res.rows) {
        const sale = Number(r.sale_amount)
        if (sale > 0) {
          addItemMatch(itemAmountMap, r.order_item_id, sale, "meesho_settlement_items.order_item_id", 3)
        } else {
          addItemMatch(itemAmountMap, r.order_item_id, r.bank_settlement, "meesho_settlement_items.bank_settlement", 5)
        }
      }
    }
  }

  const hasBaseSettlementTables =
    availableTables.has("fk_settlement_orders") || availableTables.has("mp_invoices")
  const legacySettTable = !hasBaseSettlementTables
    ? availableTables.has("unified_settlements")
      ? "unified_settlements"
      : availableTables.has("settlements")
        ? "settlements"
        : null
    : availableTables.has("settlements")
      ? "settlements"
      : null

  if (legacySettTable) {
    const remainingItemKeys = allItemKeys.filter((k) => !itemAmountMap.has(k))
    for (let i = 0; i < remainingItemKeys.length; i += CHUNK_SIZE) {
      const chunk = remainingItemKeys.slice(i, i + CHUNK_SIZE)
      const res = await queryPaymentReadOnly<{
        order_item_id: string
        sale_amount: string | number | null
        bank_settlement: string | number | null
      }>(
        `SELECT order_item_id, sale_amount, bank_settlement
         FROM ${legacySettTable}
         WHERE order_item_id = ANY($1) AND (sale_amount > 0 OR bank_settlement > 0)`,
        [chunk],
      )
      for (const r of res.rows) {
        const sale = Number(r.sale_amount)
        if (sale > 0) {
          addItemMatch(itemAmountMap, r.order_item_id, sale, `${legacySettTable}.order_item_id`, 3)
        } else {
          addItemMatch(itemAmountMap, r.order_item_id, r.bank_settlement, `${legacySettTable}.bank_settlement`, 5)
        }
      }
    }
  }

  // 2. Order-level lookups (only for scan items not already resolved at item level)
  const remainingOrderKeySet = new Set<string>()
  const remainingAmazonOrderKeySet = new Set<string>()
  const remainingMyntraOrderKeySet = new Set<string>()

  for (const item of candidateItems) {
    const hasItemMatch = itemLookupKeys(item).some((k) => itemAmountMap.has(k))
    if (hasItemMatch) continue
    const orderKey = normalizeKey(item.orderNumber)
    if (!isValidOrderKey(orderKey)) continue
    remainingOrderKeySet.add(orderKey)
    if (item.marketplaceCode === "AMZ" || /^\d{3}-\d{7}-\d{7}$/.test(orderKey)) {
      remainingAmazonOrderKeySet.add(orderKey)
    }
    if (item.marketplaceCode === "MYVB" || item.marketplaceCode === "MYEJ") {
      remainingMyntraOrderKeySet.add(orderKey)
    }
  }

  const remainingOrderKeys = Array.from(remainingOrderKeySet)

  if (availableTables.has("orders") && remainingOrderKeys.length > 0) {
    for (let i = 0; i < remainingOrderKeys.length; i += CHUNK_SIZE) {
      const chunk = remainingOrderKeys.slice(i, i + CHUNK_SIZE)
      const res = await queryPaymentReadOnly<{
        order_id: string
        sku: string | null
        fsn: string | null
        amount: string | number
      }>(
        `SELECT order_id, sku, fsn,
                COALESCE(NULLIF(final_invoice_amount, 0), NULLIF(product_amount, 0), NULLIF(total_share_amount, 0), NULLIF(my_share, 0), NULLIF(settlement_amount, 0)) AS amount
         FROM orders
         WHERE order_id = ANY($1)
           AND COALESCE(NULLIF(final_invoice_amount, 0), NULLIF(product_amount, 0), NULLIF(total_share_amount, 0), NULLIF(my_share, 0), NULLIF(settlement_amount, 0)) > 0`,
        [chunk],
      )
      for (const r of res.rows) {
        addOrderEntry(orderEntriesMap, r.order_id, r.amount, "orders.order_id", 1, [r.sku, r.fsn])
      }
    }
  }

  if (availableTables.has("mp_invoices") && remainingMyntraOrderKeySet.size > 0) {
    const myntraOrderKeys = Array.from(remainingMyntraOrderKeySet).filter((k) => !orderEntriesMap.has(k))
    for (let i = 0; i < myntraOrderKeys.length; i += CHUNK_SIZE) {
      const chunk = myntraOrderKeys.slice(i, i + CHUNK_SIZE)
      const res = await queryPaymentReadOnly<{
        order_release_id: string
        sku: string | null
        invoice_amount: string | number | null
        selling_price: string | number | null
      }>(
        `SELECT order_release_id, sku, invoice_amount, selling_price
         FROM mp_invoices
         WHERE order_release_id = ANY($1)
           AND COALESCE(order_type, '') <> 'nod'
           AND (invoice_amount > 0 OR selling_price > 0)`,
        [chunk],
      )
      for (const r of res.rows) {
        const inv = Number(r.invoice_amount)
        if (inv > 0) {
          addOrderEntry(orderEntriesMap, r.order_release_id, inv, "mp_invoices.order_release_id", 2, [r.sku])
        } else {
          addOrderEntry(orderEntriesMap, r.order_release_id, r.selling_price, "mp_invoices.selling_price", 4, [r.sku])
        }
      }
    }
  }

  if (availableTables.has("amazon_settlement_reporting_rollups") && remainingAmazonOrderKeySet.size > 0) {
    const amzKeys = Array.from(remainingAmazonOrderKeySet)
    for (let i = 0; i < amzKeys.length; i += CHUNK_SIZE) {
      const chunk = amzKeys.slice(i, i + CHUNK_SIZE)
      const res = await queryPaymentReadOnly<{
        order_id: string
        sku: string | null
        sale_amount: string | number
      }>(
        `SELECT order_id, sku, sale_amount
         FROM amazon_settlement_reporting_rollups
         WHERE order_id = ANY($1) AND sale_amount > 0`,
        [chunk],
      )
      for (const r of res.rows) {
        addOrderEntry(
          orderEntriesMap,
          r.order_id,
          r.sale_amount,
          "amazon_settlement_reporting_rollups.order_id",
          3,
          [r.sku],
        )
      }
    }
  }

  if (availableTables.has("amazon_order_settlement_rollups") && remainingAmazonOrderKeySet.size > 0) {
    const missingAmzKeys = Array.from(remainingAmazonOrderKeySet).filter((k) => !orderEntriesMap.has(k))
    for (let i = 0; i < missingAmzKeys.length; i += CHUNK_SIZE) {
      const chunk = missingAmzKeys.slice(i, i + CHUNK_SIZE)
      const res = await queryPaymentReadOnly<{
        order_id: string
        sku: string | null
        amount: string | number
      }>(
        `SELECT order_id, sku,
                COALESCE(NULLIF(sale_amount, 0), NULLIF(principal_amount + COALESCE(product_tax_amount, 0), 0)) AS amount
         FROM amazon_order_settlement_rollups
         WHERE order_id = ANY($1)
           AND COALESCE(NULLIF(sale_amount, 0), NULLIF(principal_amount + COALESCE(product_tax_amount, 0), 0)) > 0`,
        [chunk],
      )
      for (const r of res.rows) {
        addOrderEntry(
          orderEntriesMap,
          r.order_id,
          r.amount,
          "amazon_order_settlement_rollups.order_id",
          3,
          [r.sku],
        )
      }
    }
  }

  if (legacySettTable && remainingOrderKeys.length > 0) {
    const missingKeys = remainingOrderKeys.filter((k) => !orderEntriesMap.has(k))
    const skuSelect = legacySettTable === "unified_settlements" ? "seller_sku" : "NULL::text AS seller_sku"
    for (let i = 0; i < missingKeys.length; i += CHUNK_SIZE) {
      const chunk = missingKeys.slice(i, i + CHUNK_SIZE)
      const res = await queryPaymentReadOnly<{
        order_id: string
        seller_sku: string | null
        sale_amount: string | number | null
        bank_settlement: string | number | null
      }>(
        `SELECT order_id, ${skuSelect}, sale_amount, bank_settlement
         FROM ${legacySettTable}
         WHERE order_id = ANY($1) AND (sale_amount > 0 OR bank_settlement > 0)`,
        [chunk],
      )
      for (const r of res.rows) {
        const sale = Number(r.sale_amount)
        if (sale > 0) {
          addOrderEntry(orderEntriesMap, r.order_id, sale, `${legacySettTable}.order_id`, 3, [r.seller_sku])
        } else {
          addOrderEntry(orderEntriesMap, r.order_id, r.bank_settlement, `${legacySettTable}.bank_settlement`, 5, [r.seller_sku])
        }
      }
    }
  }

  return { itemAmountMap, orderEntriesMap }
}

/**
 * Synchronizes sale amounts from the external Payment Database for scanned returns.
 * Safe, idempotent, uses PostgreSQL advisory locking, and updates both receipt_scan_items
 * and expected_return_items.
 */
export async function syncPaymentAmounts(
  db: pg.Pool,
  options: { forceAll?: boolean; trigger?: "cron" | "manual" | "script" | "interval" } = {},
): Promise<SyncResult> {
  const trigger = options.trigger || "cron"

  if (!paymentDatabaseUrl()) {
    return {
      ran: false,
      status: "skipped",
      checked: 0,
      matched: 0,
      updated: 0,
      totalAmount: 0,
      details: "PAYMENT_DATABASE_URL is not configured in environment.",
    }
  }

  // Acquire advisory lock to prevent concurrent sync executions
  const lockRes = await db.query<{ locked: boolean }>(
    "SELECT pg_try_advisory_lock(hashtext('payment_amount_sync_lock')) AS locked",
  )
  if (!lockRes.rows[0]?.locked) {
    return {
      ran: false,
      status: "locked",
      checked: 0,
      matched: 0,
      updated: 0,
      totalAmount: 0,
      details: "Another payment sync operation is currently running.",
    }
  }

  let runId: number | null = null
  try {
    const runInsert = await db.query<{ id: number }>(
      `INSERT INTO payment_sync_runs (trigger_type, status)
       VALUES ($1, 'running')
       RETURNING id`,
      [trigger],
    )
    runId = Number(runInsert.rows[0].id)

    // 1. Fetch scanned return items needing payment sync
    const itemsQuery = `
      SELECT
        rsi.id AS "scanItemId",
        rsi.expected_return_item_id AS "returnItemId",
        COALESCE(rsi.order_item_id, '') AS "orderItemId",
        COALESCE(rsi.order_line_id, '') AS "orderLineId",
        COALESCE(eri.order_line_id, '') AS "eriOrderLineId",
        COALESCE(eri.display_order_item_id, '') AS "displayOrderItemId",
        COALESCE(rs.order_number_snapshot, er.order_number, '') AS "orderNumber",
        COALESCE(rsi.marketplace_sku, eri.channel_listing_id, '') AS "marketplaceSku",
        COALESCE(rsi.product_sku, '') AS "productSku",
        COALESCE(rsi.marketplace_sku_identifier, eri.marketplace_sku_identifier, '') AS "marketplaceSkuIdentifier",
        COALESCE(m.code, '') AS "marketplaceCode",
        COALESCE(m.name, '') AS "marketplaceName"
      FROM receipt_scan_items rsi
      JOIN receipt_scans rs ON rs.id = rsi.receipt_scan_id
      LEFT JOIN expected_returns er ON er.id = rs.expected_return_id
      LEFT JOIN expected_return_items eri ON eri.id = rsi.expected_return_item_id
      LEFT JOIN marketplaces m ON m.id = er.marketplace_id
      ${options.forceAll ? "" : "WHERE rsi.sales_amount IS NULL OR rsi.sales_amount = 0"}
      ORDER BY rsi.id ASC
    `
    const { rows: candidateItems } = await db.query<ScanItemToSync>(itemsQuery)

    if (candidateItems.length === 0) {
      await db.query(
        `UPDATE payment_sync_runs
         SET status = 'success', completed_at = now(), scans_checked = 0, scans_matched = 0, scans_updated = 0
         WHERE id = $1`,
        [runId],
      )
      return {
        ran: true,
        status: "success",
        checked: 0,
        matched: 0,
        updated: 0,
        totalAmount: 0,
        details: "No scanned return items require payment sync.",
      }
    }

    // 2. Discover available tables in the Payment Database
    const tablesRes = await queryPaymentReadOnly<{ table_name: string }>(
      `SELECT table_name FROM information_schema.tables 
       WHERE table_schema = 'public' 
       AND table_name IN (
         'orders', 'unified_settlements', 'settlements', 'myntra_order_details',
         'meesho_settlement_items', 'fk_settlement_orders', 'mp_invoices',
         'amazon_settlement_reporting_rollups', 'amazon_order_settlement_rollups'
       )`,
    )
    const availableTables = new Set(tablesRes.rows.map((r) => r.table_name))

    const lookupMaps = await fetchPaymentLookupMaps(candidateItems, availableTables)

    // 3. Match items and batch-update Return App database
    let matchedCount = 0
    let totalAmount = 0
    const matchedScanItemIds = new Set<number>()
    const scanUpdates: Array<{ id: number; amount: number; source: string }> = []
    const returnItemUpdates = new Map<number, { id: number; amount: number; source: string }>()

    for (const item of candidateItems) {
      if (matchedScanItemIds.has(item.scanItemId)) continue
      const match = resolveMatchForScanItem(item, lookupMaps)
      if (!match || match.amount <= 0) continue

      matchedCount++
      matchedScanItemIds.add(item.scanItemId)
      totalAmount += match.amount
      scanUpdates.push({ id: item.scanItemId, amount: match.amount, source: match.source })

      if (item.returnItemId) {
        returnItemUpdates.set(item.returnItemId, {
          id: item.returnItemId,
          amount: match.amount,
          source: match.source,
        })
      }
    }

    const client = await db.connect()
    try {
      await client.query("BEGIN")

      for (let i = 0; i < scanUpdates.length; i += UPDATE_BATCH_SIZE) {
        const batch = scanUpdates.slice(i, i + UPDATE_BATCH_SIZE)
        await client.query(
          `UPDATE receipt_scan_items AS rsi
           SET sales_amount = v.amt, payment_synced_at = now(), payment_source = v.src
           FROM UNNEST($1::bigint[], $2::numeric[], $3::text[]) AS v(id, amt, src)
           WHERE rsi.id = v.id`,
          [batch.map((b) => b.id), batch.map((b) => b.amount), batch.map((b) => b.source)],
        )
      }

      const returnUpdateList = Array.from(returnItemUpdates.values())
      for (let i = 0; i < returnUpdateList.length; i += UPDATE_BATCH_SIZE) {
        const batch = returnUpdateList.slice(i, i + UPDATE_BATCH_SIZE)
        await client.query(
          `UPDATE expected_return_items AS eri
           SET sales_amount = v.amt, payment_synced_at = now(), payment_source = v.src
           FROM UNNEST($1::bigint[], $2::numeric[], $3::text[]) AS v(id, amt, src)
           WHERE eri.id = v.id`,
          [batch.map((b) => b.id), batch.map((b) => b.amount), batch.map((b) => b.source)],
        )
      }

      await client.query("COMMIT")
    } catch (err) {
      await client.query("ROLLBACK")
      throw err
    } finally {
      client.release()
    }

    const updatedCount = scanUpdates.length

    // 4. Record successful sync run
    await db.query(
      `UPDATE payment_sync_runs
       SET status = 'success', completed_at = now(),
           scans_checked = $1, scans_matched = $2, scans_updated = $3,
           total_amount_synced = $4,
           summary = $5
       WHERE id = $6`,
      [
        candidateItems.length,
        matchedCount,
        updatedCount,
        totalAmount,
        JSON.stringify({
          scansChecked: candidateItems.length,
          scansMatched: matchedCount,
          scansUpdated: updatedCount,
          totalAmountSynced: totalAmount,
          tablesChecked: Array.from(availableTables),
        }),
        runId,
      ],
    )

    return {
      ran: true,
      status: "success",
      checked: candidateItems.length,
      matched: matchedCount,
      updated: updatedCount,
      totalAmount,
      details: `Checked ${candidateItems.length} scanned return items; matched and synced payment amounts for ${matchedCount} items (totaling ₹${totalAmount.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}).`,
    }
  } catch (err: unknown) {
    const errorMsg = err instanceof Error ? err.message : String(err)
    if (runId) {
      await db.query(
        `UPDATE payment_sync_runs
         SET status = 'failed', completed_at = now(), error_message = $1
         WHERE id = $2`,
        [errorMsg, runId],
      )
    }
    return {
      ran: false,
      status: "failed",
      checked: 0,
      matched: 0,
      updated: 0,
      totalAmount: 0,
      details: `Payment amount sync failed: ${errorMsg}`,
      error: errorMsg,
    }
  } finally {
    await db.query("SELECT pg_advisory_unlock(hashtext('payment_amount_sync_lock'))")
  }
}

/**
 * Returns current sync status and metrics for the Admin UI.
 */
export async function getPaymentSyncStatus(db: pg.Pool): Promise<PaymentSyncStatus> {
  const configured = Boolean(paymentDatabaseUrl())

  const countsRes = await db.query<{ pending: string; synced: string }>(`
    SELECT
      COUNT(*) FILTER (WHERE sales_amount IS NULL OR sales_amount = 0) AS pending,
      COUNT(*) FILTER (WHERE sales_amount IS NOT NULL AND sales_amount > 0) AS synced
    FROM receipt_scan_items
  `)
  const pendingCount = Number(countsRes.rows[0]?.pending || 0)
  const syncedCount = Number(countsRes.rows[0]?.synced || 0)

  const lastRunRes = await db.query<{
    id: number
    status: string
    started_at: Date
    completed_at: Date | null
    scans_checked: number
    scans_matched: number
    scans_updated: number
    total_amount_synced: string
    error_message: string | null
  }>(`
    SELECT id, status, started_at, completed_at, scans_checked, scans_matched, scans_updated, total_amount_synced, error_message
    FROM payment_sync_runs
    ORDER BY created_at DESC
    LIMIT 1
  `)

  const r = lastRunRes.rows[0]
  const lastRun = r
    ? {
        id: Number(r.id),
        status: String(r.status),
        startedAt: new Date(r.started_at).toISOString(),
        completedAt: r.completed_at ? new Date(r.completed_at).toISOString() : null,
        checked: Number(r.scans_checked),
        matched: Number(r.scans_matched),
        updated: Number(r.scans_updated),
        totalAmount: Number(r.total_amount_synced || 0),
        error: r.error_message,
      }
    : null

  return {
    configured,
    pendingCount,
    syncedCount,
    lastRun,
    scheduledTime: "04:30 AM IST (Daily & Semi-weekly)",
  }
}

/**
 * In-process scheduler hook called every 60s from server/index.ts.
 * Checks if current time is 04:30 AM IST and executes if not yet run today.
 */
export async function runScheduledPaymentSync(db: pg.Pool): Promise<{ ran: boolean; details: string }> {
  if (!paymentDatabaseUrl()) {
    return { ran: false, details: "PAYMENT_DATABASE_URL not configured." }
  }

  const ist = getIstDateParts()
  const currentTime = ist.timeStr // e.g. "04:30"
  const TARGET_TIME = "04:30"

  // Only trigger at 04:30 IST
  if (currentTime !== TARGET_TIME) {
    return { ran: false, details: `Not due yet (current IST: ${currentTime}, scheduled: ${TARGET_TIME})` }
  }

  // Check if a sync already completed today
  const existingToday = await db.query<{ count: string }>(
    `SELECT COUNT(*) AS count
     FROM payment_sync_runs
     WHERE status = 'success'
       AND (created_at AT TIME ZONE 'Asia/Kolkata')::date = $1::date`,
    [ist.dateStr],
  )
  if (Number(existingToday.rows[0]?.count || 0) > 0) {
    return { ran: false, details: `Payment sync already completed today for ${ist.dateStr}` }
  }

  const result = await syncPaymentAmounts(db, { trigger: "cron" })
  return { ran: result.ran, details: result.details }
}
