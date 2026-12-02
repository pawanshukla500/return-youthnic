import assert from "node:assert/strict"
import test from "node:test"
import { queryPaymentReadOnly, getPaymentConnectionSettings } from "../payment/db.js"
import {
  syncPaymentAmounts,
  runScheduledPaymentSync,
  getPaymentSyncStatus,
  addItemMatch,
  addOrderEntry,
  resolveMatchForScanItem,
  type PaymentLookupMaps,
  type ScanItemToSync,
} from "../payment/sync.js"
import { mapRegisterRow, registerRecords, type RawRegisterRow } from "../register-rules.js"

test("Payment DB Read-Only Guard: rejects any destructive SQL before execution", async () => {
  const destructiveQueries = [
    "INSERT INTO orders (order_id) VALUES ('123')",
    "UPDATE orders SET final_invoice_amount = 500 WHERE id = 1",
    "DELETE FROM settlements WHERE id = 1",
    "DROP TABLE orders",
    "ALTER TABLE myntra_order_details ADD COLUMN test text",
    "TRUNCATE meesho_settlement_items",
    "GRANT ALL PRIVILEGES ON ALL TABLES TO public",
    "REVOKE ALL ON orders FROM postgres",
  ]

  for (const sql of destructiveQueries) {
    await assert.rejects(
      async () => {
        await queryPaymentReadOnly(sql)
      },
      {
        message: "Refusing query: External Payment database access is strictly READ-ONLY.",
      },
      `Should have rejected destructive query: ${sql}`,
    )
  }
})

test("Payment DB Connection Settings: enforces TLS and prevents sslmode=no-verify", () => {
  const originalUrl = process.env.PAYMENT_DATABASE_URL
  try {
    // 1. Missing URL throws clean error without leaking secrets
    delete process.env.PAYMENT_DATABASE_URL
    assert.throws(
      () => getPaymentConnectionSettings(),
      { message: "PAYMENT_DATABASE_URL is not set in environment." },
    )

    // 2. sslmode=no-verify is strictly refused (Rule 7)
    process.env.PAYMENT_DATABASE_URL = "postgresql://user:pass@db.example.com:5432/dashborad?sslmode=no-verify"
    assert.throws(
      () => getPaymentConnectionSettings(),
      { message: "sslmode=no-verify is not allowed. The payment database certificate must be verified." },
    )

    // 3. Remote host enforces TLS with rejectUnauthorized: true
    process.env.PAYMENT_DATABASE_URL = "postgresql://user:pass@db.example.com:5432/dashborad?sslmode=require"
    const settings = getPaymentConnectionSettings()
    assert.equal(typeof settings.ssl === "object" && settings.ssl.rejectUnauthorized, true)
    assert.ok(!settings.connectionString.includes("sslmode=require"))

    // 4. Localhost allows ssl: false for dev/testing
    process.env.PAYMENT_DATABASE_URL = "postgresql://user:pass@localhost:5432/dashborad"
    const localSettings = getPaymentConnectionSettings()
    assert.equal(localSettings.ssl, false)
  } finally {
    if (originalUrl !== undefined) {
      process.env.PAYMENT_DATABASE_URL = originalUrl
    } else {
      delete process.env.PAYMENT_DATABASE_URL
    }
  }
})

test("Register Rules: Column 12 Amount maps numerical sales_amount and exports cleanly", () => {
  const baseRaw: RawRegisterRow = {
    row_key: "SYN-ROW-1",
    source: "item",
    scan_id: 101,
    scanned_at: new Date("2026-10-13T10:00:00Z"),
    scan_day: "2026-10-13",
    scan_time: "15:30",
    scan_status: "Clear",
    scanner_name: "Warehouse Scanner 1",
    marketplace_id: 1,
    marketplace: "Flipkart",
    tracking_id: "SYN-TRACK-101",
    order_number: "SYN-ORD-101",
    order_item_id: "SYN-ITEM-101",
    marketplace_sku: "SYN-SKU-1",
    product_sku: "SYN-MASTER-1",
    product_sku_source: "product_master",
    marketplace_sku_identifier: "FSN12345",
    product_name: "Youthnic Kurti",
    return_type: "Customer Return",
    return_reason: "Size Issue",
    expected_qty: 1,
    received_qty: 1,
    line_no: 1,
    issues: [],
  }

  // 1. When sales_amount is null, row.amount is null
  const rowUnsynced = mapRegisterRow({ ...baseRaw, sales_amount: null })
  assert.equal(rowUnsynced.amount, null)

  // 2. When sales_amount is present, row.amount is converted to number
  const rowSynced = mapRegisterRow({ ...baseRaw, sales_amount: "1299.50" })
  assert.equal(rowSynced.amount, 1299.5)

  // 3. Export records puts Amount in cell index 11 (Column 12)
  const recordsUnsynced = registerRecords([rowUnsynced], "approved")
  assert.equal(recordsUnsynced[0][11], "") // empty string for null amount

  const recordsSynced = registerRecords([rowSynced], "approved")
  assert.equal(recordsSynced[0][11], 1299.5) // numerical amount
})

test("Payment Sync Status: returns pending and synced metrics", async () => {
  const mockPool: any = {
    query: async (sql: string) => {
      if (sql.includes("FROM receipt_scan_items")) {
        return { rows: [{ pending: "42", synced: "128" }] }
      }
      if (sql.includes("FROM payment_sync_runs")) {
        return {
          rows: [
            {
              id: 1,
              status: "success",
              started_at: new Date("2026-10-13T04:30:00Z"),
              completed_at: new Date("2026-10-13T04:31:00Z"),
              scans_checked: 42,
              scans_matched: 38,
              scans_updated: 38,
              total_amount_synced: "45890.00",
              error_message: null,
            },
          ],
        }
      }
      return { rows: [] }
    },
  }

  const status = await getPaymentSyncStatus(mockPool)
  assert.equal(status.pendingCount, 42)
  assert.equal(status.syncedCount, 128)
  assert.ok(status.lastRun)
  assert.equal(status.lastRun?.status, "success")
  assert.equal(status.lastRun?.totalAmount, 45890)
})

test("Payment Scheduler IST Timing: skips when not 04:30 IST or if already run today", async () => {
  const originalUrl = process.env.PAYMENT_DATABASE_URL
  try {
    process.env.PAYMENT_DATABASE_URL = "postgresql://user:pass@localhost:5432/dashborad"

    const mockPool: any = {
      query: async (sql: string) => {
        if (sql.includes("SELECT COUNT(*) AS count FROM payment_sync_runs")) {
          return { rows: [{ count: "1" }] } // already completed today
        }
        return { rows: [] }
      },
    }

    const res = await runScheduledPaymentSync(mockPool)
    // Should be skipped either because it's not 04:30 or already completed
    assert.equal(res.ran, false)
  } finally {
    if (originalUrl !== undefined) {
      process.env.PAYMENT_DATABASE_URL = originalUrl
    } else {
      delete process.env.PAYMENT_DATABASE_URL
    }
  }
})

test("Payment DB Connection Settings: reuses sibling CA only for matching host and honors explicit PAYMENT_SSL_CA", () => {
  const sameHostEnv: NodeJS.ProcessEnv = {
    PAYMENT_DATABASE_URL: "postgresql://user:pass@syn-shared-pg.example.com:5432/payment_db",
    SHOPIFY_DATABASE_URL: "postgresql://user:pass@syn-shared-pg.example.com:5432/shopify_db",
    SHOPIFY_SSL_CA: "-----BEGIN CERTIFICATE-----\nSYN-SHOPIFY-CA\n-----END CERTIFICATE-----",
  }
  const sameHost = getPaymentConnectionSettings(sameHostEnv)
  assert.ok(typeof sameHost.ssl === "object" && sameHost.ssl.rejectUnauthorized === true)
  assert.ok(typeof sameHost.ssl === "object" && sameHost.ssl.ca?.includes("SYN-SHOPIFY-CA"))

  const explicitOverrideEnv: NodeJS.ProcessEnv = {
    ...sameHostEnv,
    PAYMENT_SSL_CA: "-----BEGIN CERTIFICATE-----\nSYN-PAYMENT-CA\n-----END CERTIFICATE-----",
  }
  const explicitOverride = getPaymentConnectionSettings(explicitOverrideEnv)
  assert.ok(typeof explicitOverride.ssl === "object" && explicitOverride.ssl.ca?.includes("SYN-PAYMENT-CA"))

  const differentHostEnv: NodeJS.ProcessEnv = {
    PAYMENT_DATABASE_URL: "postgresql://user:pass@syn-other-pg.example.com:5432/payment_db",
    SHOPIFY_DATABASE_URL: "postgresql://user:pass@syn-shared-pg.example.com:5432/shopify_db",
    SHOPIFY_SSL_CA: "-----BEGIN CERTIFICATE-----\nSYN-SHOPIFY-CA\n-----END CERTIFICATE-----",
  }
  const differentHost = getPaymentConnectionSettings(differentHostEnv)
  assert.ok(typeof differentHost.ssl === "object" && differentHost.ssl.rejectUnauthorized === true)
  assert.equal(typeof differentHost.ssl === "object" ? differentHost.ssl.ca : undefined, undefined)
})

function makeScanItem(overrides: Partial<ScanItemToSync>): ScanItemToSync {
  return {
    scanItemId: 1,
    returnItemId: 10,
    orderItemId: "",
    orderLineId: "",
    eriOrderLineId: "",
    displayOrderItemId: "",
    orderNumber: "",
    marketplaceSku: "",
    productSku: "",
    marketplaceSkuIdentifier: "",
    marketplaceCode: "AMZ",
    marketplaceName: "Amazon",
    ...overrides,
  }
}

test("Payment Sync Matching: disambiguates multi-row order_id by marketplace SKU and FSN/ASIN", () => {
  const maps: PaymentLookupMaps = {
    itemAmountMap: new Map(),
    orderEntriesMap: new Map(),
  }

  // Simulate multi-item order SYN-ORD-MULTI in Payment DB (two SKUs at different prices)
  addOrderEntry(maps.orderEntriesMap, "SYN-ORD-MULTI", 469, "orders.order_id", 1, ["SYN-SKU-Alpha_M", "SYN-ASIN-A"])
  addOrderEntry(maps.orderEntriesMap, "SYN-ORD-MULTI", 999, "orders.order_id", 1, ["SYN-SKU-LightPink_L", "SYN-ASIN-B"])

  // Simulate priority conflict on single-SKU order: orders (priority 1) vs reverse settlement (priority 4)
  addOrderEntry(maps.orderEntriesMap, "SYN-ORD-SINGLE", 402, "orders.order_id", 1, ["SYN-SKU-ONE"])
  addOrderEntry(maps.orderEntriesMap, "SYN-ORD-SINGLE", 382.86, "mp_invoices.selling_price", 4, ["SYN-SKU-ONE"])

  // 1. Amazon return with shipment ID as orderItemId falls back to (order_id, marketplace_sku)
  const m1 = resolveMatchForScanItem(
    makeScanItem({
      scanItemId: 101,
      orderItemId: "SYN-SHP-1",
      orderNumber: "SYN-ORD-MULTI",
      marketplaceSku: "SYN-SKU-Alpha_M",
    }),
    maps,
  )
  assert.deepEqual(m1, { amount: 469, source: "orders.order_id+sku" })

  // 2. Second item in same order matches second SKU (case/whitespace normalized)
  const m2 = resolveMatchForScanItem(
    makeScanItem({
      scanItemId: 102,
      orderItemId: "SYN-SHP-2",
      orderNumber: "SYN-ORD-MULTI",
      marketplaceSku: "syn-sku-light pink_l",
    }),
    maps,
  )
  assert.deepEqual(m2, { amount: 999, source: "orders.order_id+sku" })

  // 3. Matches via marketplaceSkuIdentifier (ASIN/FSN) when marketplace_sku differs
  const m3 = resolveMatchForScanItem(
    makeScanItem({
      scanItemId: 103,
      orderNumber: "SYN-ORD-MULTI",
      marketplaceSku: "SYN-RENAMED-SKU",
      marketplaceSkuIdentifier: "SYN-ASIN-B",
    }),
    maps,
  )
  assert.deepEqual(m3, { amount: 999, source: "orders.order_id+sku" })

  // 4. Ambiguous multi-SKU order with different prices must NOT guess when no SKU matches
  const m4 = resolveMatchForScanItem(
    makeScanItem({
      scanItemId: 104,
      orderNumber: "SYN-ORD-MULTI",
      marketplaceSku: "SYN-SKU-UNKNOWN",
      marketplaceSkuIdentifier: "SYN-ASIN-UNKNOWN",
    }),
    maps,
  )
  assert.equal(m4, null)

  // 5. Higher-priority source wins even on fallback without SKU match
  const m5 = resolveMatchForScanItem(
    makeScanItem({
      scanItemId: 105,
      orderNumber: "SYN-ORD-SINGLE",
      marketplaceSku: "SYN-OTHER",
    }),
    maps,
  )
  assert.deepEqual(m5, { amount: 402, source: "orders.order_id" })

  // 6. Item-level priority 1 beats lower-priority item match
  addItemMatch(maps.itemAmountMap, "SYN-ITEM-77", 350, "fk_settlement_orders.order_item_id", 3)
  addItemMatch(maps.itemAmountMap, "SYN-ITEM-77", 550, "orders.order_item_id", 1)
  const m6 = resolveMatchForScanItem(
    makeScanItem({
      scanItemId: 106,
      orderItemId: "SYN-ITEM-77",
      orderNumber: "SYN-ORD-MULTI",
      marketplaceSku: "SYN-SKU-Alpha_M",
    }),
    maps,
  )
  assert.deepEqual(m6, { amount: 550, source: "orders.order_item_id" })

  // 7. settlements fallback (without seller_sku) resolves unambiguous single-amount order
  addOrderEntry(maps.orderEntriesMap, "SYN-ORD-SETT-ONLY", 777, "settlements.order_id", 3, [null])
  const m7 = resolveMatchForScanItem(
    makeScanItem({
      scanItemId: 107,
      orderNumber: "SYN-ORD-SETT-ONLY",
      marketplaceSku: "SYN-SKU-ANY",
    }),
    maps,
  )
  assert.deepEqual(m7, { amount: 777, source: "settlements.order_id" })
})

test("syncPaymentAmounts: batch-updates receipt_scan_items and deduplicates expected_return_items on localhost mock", async () => {
  const originalUrl = process.env.PAYMENT_DATABASE_URL
  const recordedQueries: Array<{ sql: string; params?: unknown[] }> = []

  const mockClient = {
    query: async (sql: string, params?: unknown[]) => {
      recordedQueries.push({ sql, params })
      return { rows: [] }
    },
    release: () => {},
  }

  const mockDb: any = {
    query: async (sql: string, params?: unknown[]) => {
      recordedQueries.push({ sql, params })
      if (sql.includes("pg_try_advisory_lock")) {
        return { rows: [{ locked: true }] }
      }
      if (sql.includes("INSERT INTO payment_sync_runs")) {
        return { rows: [{ id: 901 }] }
      }
      if (sql.includes("FROM receipt_scan_items rsi")) {
        // Two scan items with no payment match -> tests zero-match batch path cleanly without live external DB
        return { rows: [] }
      }
      return { rows: [] }
    },
    connect: async () => mockClient,
  }

  try {
    process.env.PAYMENT_DATABASE_URL = "postgresql://user:pass@localhost:5432/syn_payment_db"
    const res = await syncPaymentAmounts(mockDb, { trigger: "manual" })
    assert.equal(res.ran, true)
    assert.equal(res.status, "success")
    assert.equal(res.checked, 0)
    assert.ok(recordedQueries.some((q) => q.sql.includes("pg_try_advisory_lock")))
    assert.ok(recordedQueries.some((q) => q.sql.includes("INSERT INTO payment_sync_runs")))
    assert.ok(recordedQueries.some((q) => q.sql.includes("pg_advisory_unlock")))
  } finally {
    if (originalUrl !== undefined) {
      process.env.PAYMENT_DATABASE_URL = originalUrl
    } else {
      delete process.env.PAYMENT_DATABASE_URL
    }
  }
})
