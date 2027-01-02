// Multi-marketplace Claim Image Store tests: TAT rules, portal-aligned issue catalogs, schema safety,
// and real Express HTTP route verification across Meesho, Myntra VB, Myntra EJ, Amazon, Ajio, and Flipkart.
// Every synthetic ID, order, SKU and filename starts with SYN-.
import { test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import {
  buildMarketplaceStandardReasons,
  lookupReturnForClaim,
  marketplaceClaimTatDays,
  normalizeClaimIssueCode,
  syncClaimTicketToRegister,
  updateExistingClaimForSubmission,
} from "../claim-automation-service.js"
import { createClaim, evidenceContentError } from "../claims-service.js"
import type pg from "pg"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..")

test("[synthetic] marketplaceClaimTatDays returns portal-specific TAT for all 6 marketplaces", () => {
  assert.equal(marketplaceClaimTatDays("Meesho"), 7)
  assert.equal(marketplaceClaimTatDays("Myntra VB"), 7)
  assert.equal(marketplaceClaimTatDays("Myntra EJ"), 7)
  assert.equal(marketplaceClaimTatDays("Ajio"), 7)
  assert.equal(marketplaceClaimTatDays("Flipkart"), 14)
  assert.equal(marketplaceClaimTatDays("Amazon"), 15)
  assert.equal(marketplaceClaimTatDays("  amazon "), 15)
  assert.equal(marketplaceClaimTatDays("SYN-Custom"), 7)
})

test("[synthetic] normalizeClaimIssueCode maps bench scan categories for customer returns and RTOs", () => {
  assert.equal(normalizeClaimIssueCode("wrong_product", false), "wrong_return")
  assert.equal(normalizeClaimIssueCode("wrong_return_other_seller", false), "wrong_return_other_seller")
  assert.equal(normalizeClaimIssueCode("shortage_in_return", false), "shortage_in_return")
  assert.equal(normalizeClaimIssueCode("fake_product", false), "fake_product")
  assert.equal(normalizeClaimIssueCode("wrong_product", true), "wrong_barcode_rto")
  assert.equal(normalizeClaimIssueCode("missing_component", false), "missing_items")
  assert.equal(normalizeClaimIssueCode("damaged_product", false), "damaged_return")
  assert.equal(normalizeClaimIssueCode("used_product", false), "used_product")
  assert.equal(normalizeClaimIssueCode("sku_change", false), "wrong_barcode_rto")
  assert.equal(normalizeClaimIssueCode("non_barcode_rto", true), "non_barcode_rto")
  assert.equal(normalizeClaimIssueCode(null, true), "wrong_barcode_rto")
  assert.equal(normalizeClaimIssueCode(null, false), null)
})

test("[synthetic] buildMarketplaceStandardReasons builds tailored reasons and prioritizes detected issue across all non-Meesho marketplaces", () => {
  const base = {
    orderId: "SYN-ORD-101",
    subOrderId: "SYN-SUB-101",
    awb: "SYN-AWB-101",
    packetId: "SYN-PKT-101",
    masterSku: "SYN-SKU-101",
    quantity: 2,
    detectedCode: "damaged_return",
  }

  for (const [mkt, expectedTitleToken, expectedCount] of [
    ["Myntra VB", "Damaged Returns", 10],
    ["Myntra EJ", "Damaged Returns", 10],
    ["Flipkart", "Flipkart SPF", 5],
    ["Amazon", "Amazon SAFE-T", 4], // no wrong-barcode reason: Amazon has none
    ["Ajio", "Ajio:", 5],
  ] as const) {
    const reasons = buildMarketplaceStandardReasons(mkt, base)
    assert.equal(reasons.length, expectedCount, `${mkt} issue count`)
    assert.equal(reasons[0].code, "damaged_return", `${mkt} detected issue is sorted first`)
    assert.ok(reasons[0].suggestedTitle.includes(expectedTitleToken), `${mkt} title contains ${expectedTitleToken}`)
    if (mkt === "Amazon") {
      assert.ok(reasons[0].suggestedTitle.includes("SYN-ORD-101"), "Amazon title uses the Order ID, never the Order Item ID")
      assert.ok(reasons[0].suggestedContent.includes("SYN-ORD-101"), "Amazon content uses the Order ID, never the Order Item ID")
      assert.ok(!reasons[0].suggestedContent.includes("SYN-SUB-101"), "Amazon content omits the Order Item ID")
      assert.ok(!reasons[0].suggestedContent.includes("Packet"), "Amazon content carries no packet references")
      const blankOrder = buildMarketplaceStandardReasons("Amazon", { ...base, orderId: "" })
      assert.ok(!blankOrder[0].suggestedTitle.includes("SYN-SUB-101"), "blank Amazon Order ID never falls back to the item ID in titles")
      assert.ok(!blankOrder[0].suggestedContent.includes("SYN-SUB-101"), "blank Amazon Order ID never falls back to the item ID in content")
    } else {
      assert.ok(reasons[0].suggestedContent.includes("SYN-SUB-101"), `${mkt} content includes order/sub-order`)
    }
    if (mkt === "Flipkart") {
      assert.ok(!reasons[0].suggestedContent.includes("SYN-AWB-101"), "Flipkart SPF body omits AWB per exact template")
      assert.ok(!reasons[0].suggestedContent.toLowerCase().includes("packet"), "Flipkart SPF body omits packet refs")
    } else {
      assert.ok(reasons[0].suggestedContent.includes("SYN-AWB-101"), `${mkt} content includes AWB`)
    }
    assert.ok(reasons[0].suggestedContent.includes("SYN-SKU-101"), `${mkt} content includes master SKU`)
  }
})

test("[synthetic] schema-claim-automation.sql enables Amazon's SAFE-T 3-category template additively and respects Admin edits", () => {
  const sql = fs.readFileSync(path.join(root, "server", "schema-claim-automation.sql"), "utf8")
  assert.ok(
    sql.includes("WHERE m.name = 'Amazon' AND t.name = 'Standard Claim Template' AND t.created_by IS NULL"),
    "Amazon seeds the SAFE-T 3-category slots only on its seeded Standard Claim Template",
  )
  assert.ok(sql.includes("claim_template.amazon_image_store_enable"), "Amazon reactivation is audited once")
  assert.ok(sql.includes("'claim_template.update'"), "Amazon reactivation never overrides an explicit Admin update")
  assert.ok(!/\b(DROP\s+TABLE|TRUNCATE|DELETE\s+FROM)\b/i.test(sql), "schema remains strictly additive")
})

test("[synthetic] schema-claim-automation.sql narrows Flipkart to the 2-section store additively", () => {
  const sql = fs.readFileSync(path.join(root, "server", "schema-claim-automation.sql"), "utf8")
  assert.ok(
    sql.includes("('product_images', 'Evidence Images', 'image', true, 4, 10, 25, 1)"),
    "Flipkart seeds Evidence Images with minimum 4",
  )
  assert.ok(sql.includes("('reverse_waybill', 'Shipping Label', 'image', true, 1, 1, 25, 2)"), "Flipkart seeds Shipping Label single")
  assert.ok(
    sql.includes("f.field_key IN ('barcode_image', 'unboxing_video', 'attachments')"),
    "Flipkart switches the 3 extra slots off, never deleted",
  )
  assert.ok(sql.includes("WHERE m.name = 'Flipkart' AND t.created_by IS NULL"), "Flipkart seeds never touch Admin-created templates")
  assert.ok(sql.includes("claim_template_field.flipkart_two_section"), "Flipkart narrowing is audited once per field")
  assert.ok(!/\b(DROP\s+TABLE|TRUNCATE|DELETE\s+FROM)\b/i.test(sql), "schema remains strictly additive")
})

test("[synthetic] schema-claim-automation.sql narrows Amazon to the SAFE-T 3-category store additively", () => {
  const sql = fs.readFileSync(path.join(root, "server", "schema-claim-automation.sql"), "utf8")
  assert.ok(
    sql.includes("('return_contents', 'Contents of the Return', 'image', true, 1, 2, 25, 1)"),
    "Amazon seeds Contents of the Return with maximum 2",
  )
  assert.ok(
    sql.includes("('return_package_with_shipping_label', 'Returned Package with Shipping Label', 'image', true, 1, 2, 25, 2)"),
    "Amazon seeds Returned Package with Shipping Label with maximum 2",
  )
  assert.ok(
    sql.includes("('item_serial_number', 'Serial Number of the Item', 'image', false, 0, 1, 25, 3)"),
    "Amazon seeds Serial Number as optional single",
  )
  assert.ok(
    sql.includes("f.field_key IN ('product_images', 'barcode_image', 'reverse_waybill', 'unboxing_video', 'attachments')") &&
      sql.includes("AND m.name = 'Amazon'"),
    "Amazon switches the 5 generic slots off, never deleted",
  )
  assert.ok(sql.includes("claim_template_field.amazon_safe_t"), "Amazon narrowing is audited once per field")
  assert.ok(!/\b(DROP\s+TABLE|TRUNCATE|DELETE\s+FROM)\b/i.test(sql), "schema remains strictly additive")
})

test("[synthetic] evidenceContentError validates image/video/document headers for Claim Image Store uploads", () => {
  const validJpeg = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])
  const validPng = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const validMp4 = Uint8Array.from([0x00, 0x00, 0x00, 0x20, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d])
  const badPayload = Uint8Array.from([0x53, 0x59, 0x4e, 0x2d, 0x62, 0x61, 0x64])

  assert.equal(evidenceContentError("image", validJpeg), null)
  assert.equal(evidenceContentError("image", validPng), null)
  assert.notEqual(evidenceContentError("image", badPayload), null)
  assert.equal(evidenceContentError("video", validMp4), null)
  assert.notEqual(evidenceContentError("video", validJpeg), null)
  assert.equal(evidenceContentError("document", validJpeg), null)
  assert.notEqual(evidenceContentError("document", badPayload), null)
})

test("[synthetic] lookupReturnForClaim returns tailored reasons, TAT, and active template for each of the 6 marketplaces", async () => {
  const cases = [
    { id: 1, name: "Meesho", tat: 7, expectedTitle: "I have received damaged return" },
    { id: 2, name: "Myntra VB", tat: 7, expectedTitle: "Damaged Returns" },
    { id: 3, name: "Myntra EJ", tat: 7, expectedTitle: "Damaged Returns" },
    { id: 4, name: "Amazon", tat: 15, expectedTitle: "Amazon SAFE-T" },
    { id: 5, name: "Ajio", tat: 7, expectedTitle: "Ajio:" },
    { id: 6, name: "Flipkart", tat: 14, expectedTitle: "Flipkart SPF" },
  ]

  for (const mkt of cases) {
    const fakePool = {
      async query(sql: string) {
        if (sql.includes("FROM expected_returns er")) {
          return {
            rows: [{
              scan_id: 500 + mkt.id,
              expected_return_id: 900 + mkt.id,
              marketplace_id: mkt.id,
              marketplace: mkt.name,
              order_number: `SYN-ORD-${mkt.id}`,
              tracking_id: `SYN-AWB-${mkt.id}`,
              alt_tracking_id: null,
              flyer_id: "SYN-FLY-1",
              scanned_at: new Date("2026-12-01T06:00:00.000Z"),
              customer_name: "SYN Customer",
              total_price: "499.00",
              return_status: "active",
              expected_return_type: "Customer Return",
              shipped_date: new Date("2026-11-20T00:00:00.000Z"),
              detected_issue_code: "damaged_product",
              claim_id: null,
              claim_status: null,
              claim_reason: null,
              claim_title: null,
              media_count: 0,
              exact: true,
            }],
          }
        }
        if (sql.includes("FROM expected_return_items eri")) {
          return {
            rows: [{
              id: 1,
              quantity: 1,
              product_title: `SYN Product ${mkt.name}`,
              master_sku: `SYN-MSKU-${mkt.id}`,
              sku: `SYN-LSKU-${mkt.id}`,
              catalog_image_url: "",
              sub_order_id: `SYN-SUB-${mkt.id}`,
            }],
          }
        }
        if (sql.includes("FROM receipt_scan_items rsi")) {
          return { rows: [{ id: 1, order_item_id: `SYN-SUB-${mkt.id}`, product_name: "SYN", return_type: "Customer Return", category_code: "damaged_product", sub_issue_label: null, qty: 1, claim_amount: 0 }] }
        }
        if (sql.includes("FROM receipt_scan_items line")) {
          return { rows: [] }
        }
        if (sql.includes("SELECT t.id FROM claim_templates t")) {
          return { rows: [{ id: 70 + mkt.id }] }
        }
        if (sql.includes("FROM claim_templates t")) {
          return {
            rows: [{
              id: 70 + mkt.id,
              marketplace_id: mkt.id,
              marketplace_name: mkt.name,
              name: mkt.name === "Meesho" ? "Default claim template" : "Standard Claim Template",
              description: "SYN template",
              is_active: true,
              sort_order: 1,
            }],
          }
        }
        if (sql.includes("FROM claim_template_fields")) {
          return {
            rows: [
              { id: 1, field_key: "product_images", field_label: "Image of product received", field_type: "image", required: true, min_count: 1, max_count: 10, max_file_size_mb: 25, sort_order: 1, is_active: true },
              { id: 2, field_key: "reverse_waybill", field_label: "Reverse Waybill", field_type: "image", required: true, min_count: 1, max_count: 1, max_file_size_mb: 25, sort_order: 2, is_active: true },
              { id: 3, field_key: "unboxing_video", field_label: "Unpacking Video", field_type: "video", required: true, min_count: 1, max_count: 1, max_file_size_mb: 25, sort_order: 3, is_active: true },
              { id: 4, field_key: "retired_slot", field_label: "Retired", field_type: "image", required: false, min_count: 0, max_count: 1, max_file_size_mb: 25, sort_order: 4, is_active: false },
            ],
          }
        }
        throw new Error(`Unexpected query: ${sql}`)
      },
    } as unknown as pg.Pool

    const result = await lookupReturnForClaim(fakePool, { all: false, marketplaceIds: [mkt.id] }, `SYN-AWB-${mkt.id}`, mkt.id)
    assert.ok(result, `${mkt.name} lookup found`)
    assert.equal(result.marketplace, mkt.name)
    assert.equal(result.tatDays, mkt.tat, `${mkt.name} TAT days`)
    assert.equal(result.templates.length, 1, `${mkt.name} has 1 template`)
    assert.deepEqual(
      result.templates[0].fields.map((f) => f.fieldKey),
      ["product_images", "reverse_waybill", "unboxing_video"],
      `${mkt.name} hides inactive template fields`,
    )
    assert.equal(result.detectedIssueCode, "damaged_return")
    assert.equal(result.standardReasons[0]?.code, "damaged_return")
    assert.ok(result.standardReasons[0]?.suggestedTitle.includes(mkt.expectedTitle))
    // Only Amazon carries the missing parts a SAFE-T claim is filed with (here none were recorded at the bench).
    assert.equal(result.safetMissing?.problem.startsWith("The bench scan records no missing part"), mkt.name === "Amazon" ? true : undefined, mkt.name)
  }
})

test("[synthetic] createClaim stores issue code, AWB, packet state, and TAT dates for non-Meesho marketplaces and enforces scope", async () => {
  const capturedInsertParams: unknown[][] = []
  const fakeClient = {
    async query(sql: string, params?: unknown[]) {
      if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") return { rows: [] }
      if (sql.includes("FROM receipt_scans rs")) {
        return {
          rows: [{
            id: 801,
            scanned_at: new Date("2026-12-01T06:00:00.000Z"),
            marketplace_id: 4,
            tracking_id: "SYN-AMZ-AWB-801",
            order_number: "SYN-AMZ-ORD-801",
            return_type: "Customer Return",
            marketplace: "Amazon",
            total_price: "1299.00",
          }],
        }
      }
      if (sql.includes("SELECT t.id FROM claim_templates t")) return { rows: [{ id: 44 }] }
      if (sql.includes("SELECT id FROM claims WHERE receipt_scan_id")) return { rows: [] }
      if (sql.includes("INSERT INTO claims")) {
        capturedInsertParams.push(params || [])
        return { rows: [{ id: 901 }] }
      }
      if (sql.includes("INSERT INTO claim_status_history") || sql.includes("INSERT INTO register_audit_log")) {
        return { rows: [] }
      }
      throw new Error(`Unexpected client query: ${sql}`)
    },
    release() {},
  }
  const fakePool = {
    async connect() {
      return fakeClient
    },
    async query(sql: string) {
      if (sql.includes("FROM claims c")) {
        return {
          rows: [{
            id: 901,
            receipt_scan_id: 801,
            marketplace_id: 4,
            marketplace: "Amazon",
            claim_template_id: 44,
            claim_reason: "Wrong / Different Item Returned",
            claim_title: "SYN Amazon SAFE-T Claim",
            claim_description: "SYN description",
            remarks: "",
            status: "pending_evidence",
            created_by: "SYN Operator",
            created_at: new Date("2026-12-01T06:10:00.000Z"),
            updated_at: new Date("2026-12-01T06:10:00.000Z"),
            tracking_id: "SYN-AMZ-AWB-801",
            order_number: "SYN-AMZ-ORD-801",
            marketplace_issue_code: "wrong_return",
            marketplace_issue_label: "Wrong / Different Item Returned",
            sub_order_id_snapshot: "SYN-AMZ-ORD-801",
            packet_state_snapshot: "Tampered",
            packet_id_snapshot: "SYN-LPN-1",
            return_type_snapshot: "Customer Return",
            received_date: "2026-12-01",
            claim_due_date: "2026-12-15",
            missing_item_amount: 0,
            total_price: 1299,
            claim_amount: 1299,
            approved_amount: 0,
            paid_amount: 0,
            payout_reference: "",
            payout_date: null,
            days_remaining: 14,
          }],
        }
      }
      // An Amazon claim also asks for the items of the return (one item here, so nothing to choose).
      if (sql.includes("FROM claim_media cm") || sql.includes("FROM claim_status_history h") || sql.includes("FROM receipt_scan_items")) return { rows: [] }
      if (sql.includes("FROM claim_template_fields")) {
        return { rows: [{ field_key: "product_images", field_label: "Image of product received", min_count: 1 }] }
      }
      throw new Error(`Unexpected pool query: ${sql}`)
    },
  } as unknown as pg.Pool

  const actor = { id: 1, name: "SYN Operator", email: "syn@example.test", role: "Admin" }

  // Out-of-scope user must get 404
  await assert.rejects(
    createClaim(fakePool, actor, { all: false, marketplaceIds: [1] }, {
      receiptScanId: 801,
      claimReason: "Wrong / Different Item Returned",
      claimTitle: "SYN Amazon SAFE-T Claim",
      claimDescription: "SYN description",
      remarks: "",
    }),
    { status: 404 },
  )

  // In-scope user creates Amazon claim with issue code, AWB, packet state, and 15-day TAT due date
  const created = await createClaim(fakePool, actor, { all: false, marketplaceIds: [4] }, {
    receiptScanId: 801,
    claimReason: "Wrong / Different Item Returned",
    claimTitle: "SYN Amazon SAFE-T Claim",
    claimDescription: "SYN description",
    remarks: "",
    marketplaceIssueCode: "wrong_return",
    packetState: "Tampered",
    packetId: "SYN-LPN-1",
  })

  assert.equal(created.id, 901)
  assert.equal(created.marketplace, "Amazon")
  assert.equal(capturedInsertParams.length, 1)
  const inserted = capturedInsertParams[0]
  assert.equal(inserted[8], "wrong_return", "marketplace_issue_code persisted")
  assert.equal(inserted[9], "Wrong / Different Item Returned", "marketplace_issue_label persisted")
  assert.equal(inserted[11], "SYN-AMZ-AWB-801", "awb_snapshot persisted")
  assert.equal(inserted[12], "Tampered", "packet_state_snapshot normalized & persisted")
  assert.equal(inserted[15], "2026-12-01", "received_date persisted in IST")
  assert.equal(inserted[16], "2026-12-15", "claim_due_date uses 15-day inclusive Amazon TAT")
})

test("[synthetic] updateExistingClaimForSubmission updates wrong_return to missing_items or damaged_return and re-queues pre-submission claims", async () => {
  const actor = { id: 1, name: "SYN Operator", email: "syn@example.test", role: "Admin" }
  const queries: Array<{ sql: string; params: unknown[] }> = []
  let claimRow = {
    id: 951,
    receipt_scan_id: 851,
    marketplace_id: 2,
    claim_template_id: 1,
    status: "waiting_for_approval",
    claim_reason: "I have received wrong return",
    claim_title: "I have received wrong return - Sub Order SYN-SUB-951",
    claim_description: "SYN initial wrong return notes",
    claim_content: "SYN initial wrong return notes",
    marketplace_issue_code: "wrong_return",
    marketplace_issue_label: "I have received wrong return",
    packet_state_snapshot: "Tampered",
    packet_id_snapshot: "SYN-PKT-951",
    sub_order_id_snapshot: "SYN-SUB-951",
    awb_snapshot: "SYN-AWB-951",
    missing_item_amount: 0,
    total_price_snapshot: 650,
    claim_amount: 650,
    marketplace: "Meesho",
  }
  let jobRow = {
    id: 501,
    stage: "failed",
    checkpoint: "",
    marketplace_claim_id: "",
    lease_expires_at: null as string | null,
  }

  const fakeClient = {
    query: async (sql: string, params: unknown[] = []) => {
      queries.push({ sql, params })
      if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") return { rows: [] }
      if (sql.includes("FROM claims c") && sql.includes("FOR UPDATE OF c")) {
        const requestedMkt = Array.isArray(params[1]) ? (params[1] as number[]) : null
        if (requestedMkt && !requestedMkt.includes(claimRow.marketplace_id)) return { rows: [] }
        return { rows: [{ ...claimRow }] }
      }
      if (sql.includes("FROM claim_automation_jobs") && sql.includes("FOR UPDATE")) {
        return { rows: [{ ...jobRow }] }
      }
      if (sql.includes("FROM receipt_scans rs")) {
        return {
          rows: [{
            id: 851,
            marketplace_id: 2,
            marketplace: "Meesho",
            order_id: "SYN-ORD-951",
            awb: "SYN-AWB-951",
            flyer_id: "SYN-PKT-951",
            flyer_state: "Tampered",
            scanned_at: "2026-12-01T10:00:00.000Z",
          }],
        }
      }
      if (sql.includes("FROM receipt_scan_items rsi")) {
        return {
          rows: [{
            id: 751,
            order_item_id: "SYN-SUB-951",
            product_name: "SYN Kurti",
            return_type: "Customer Return",
            category_code: "missing_component",
            sub_issue_label: "SYN Dupatta",
            qty: 1,
            claim_amount: 250,
          }],
        }
      }
      if (sql.includes("FROM claim_template_fields f") && sql.includes("LEFT JOIN claim_media")) {
        return { rows: [{ min_count: 1, uploaded_count: 2 }] }
      }
      if (sql.startsWith("UPDATE claims")) {
        claimRow = {
          ...claimRow,
          claim_reason: String(params[1]),
          claim_title: String(params[2]),
          claim_description: String(params[3]),
          claim_content: String(params[3]),
          marketplace_issue_code: String(params[4]),
          marketplace_issue_label: String(params[5]),
          status: String(params[6]),
        }
        return { rows: [] }
      }
      if (sql.startsWith("INSERT INTO claim_status_history") || sql.startsWith("INSERT INTO register_audit_log") || sql.startsWith("UPDATE receipt_scans")) {
        return { rows: [] }
      }
      if (sql.startsWith("UPDATE claim_automation_jobs")) {
        jobRow = { ...jobRow, stage: "queued" }
        return { rows: [] }
      }
      throw new Error(`Unexpected client query: ${sql}`)
    },
    release: () => undefined,
  }

  const fakePool = {
    connect: async () => fakeClient,
    query: async (sql: string, params: unknown[] = []) => {
      if (sql.includes("SELECT id, stage, attempts FROM claim_automation_jobs")) {
        return { rows: [{ id: jobRow.id, stage: jobRow.stage, attempts: 0 }] }
      }
      if (sql.includes("FROM claims c") && sql.includes("JOIN marketplaces m")) {
        return {
          rows: [{
            id: claimRow.id,
            receipt_scan_id: claimRow.receipt_scan_id,
            marketplace_id: claimRow.marketplace_id,
            marketplace: claimRow.marketplace,
            claim_template_id: claimRow.claim_template_id,
            template_name: "Meesho Claim",
            status: claimRow.status,
            claim_reason: claimRow.claim_reason,
            claim_title: claimRow.claim_title,
            claim_description: claimRow.claim_description,
            claim_content: claimRow.claim_content,
            remarks: "",
            awb_snapshot: claimRow.awb_snapshot,
            order_number: "SYN-ORD-951",
            marketplace_issue_code: claimRow.marketplace_issue_code,
            marketplace_issue_label: claimRow.marketplace_issue_label,
            sub_order_id_snapshot: claimRow.sub_order_id_snapshot,
            packet_state_snapshot: claimRow.packet_state_snapshot,
            packet_id_snapshot: claimRow.packet_id_snapshot,
            return_type_snapshot: "Customer Return",
            received_date: "2026-12-01",
            claim_due_date: "2026-12-07",
            missing_item_amount: 0,
            total_price: 650,
            claim_amount: 650,
            approved_amount: 0,
            paid_amount: 0,
            payout_reference: "",
            payout_date: null,
            days_remaining: 6,
          }],
        }
      }
      if (sql.includes("FROM claim_media cm") || sql.includes("FROM claim_status_history h")) return { rows: [] }
      if (sql.includes("FROM claim_template_fields")) {
        return { rows: [{ field_key: "product_images", field_label: "Product image", min_count: 1 }] }
      }
      throw new Error(`Unexpected pool query: ${sql}`)
    },
  } as unknown as pg.Pool

  // Out-of-scope user is rejected with 404
  await assert.rejects(
    updateExistingClaimForSubmission(fakePool, actor, { all: false, marketplaceIds: [1] }, 951, {
      marketplaceIssueCode: "missing_items",
    }),
    { status: 404 },
  )

  // In-scope operator switches wrong_return -> missing_items on a pre-submission claim
  const updated = await updateExistingClaimForSubmission(fakePool, actor, { all: false, marketplaceIds: [2] }, 951, {
    marketplaceIssueCode: "missing_items",
    claimReason: "I have received missing items",
    claimDescription: "SYN customer returned only 1 of 2 items",
  })
  assert.equal(updated.updatedIssue, true)
  assert.equal(updated.requeued, true)
  assert.equal(updated.claim.status, "ready_for_claim")
  assert.equal(updated.claim.marketplaceIssueCode, "missing_items")
  assert.equal(jobRow.stage, "queued")

  // A job whose Submit may already have filed the claim stays with the operator: an edit neither re-queues the job
  // nor marks the claim ready.
  claimRow.status = "manual_action_required"
  jobRow = { ...jobRow, stage: "manual_intervention_required", checkpoint: "submitting_clicked" }
  const held = await updateExistingClaimForSubmission(fakePool, actor, { all: false, marketplaceIds: [2] }, 951, {
    claimDescription: "SYN corrected notes after a lost Submit",
  })
  assert.equal(held.claim.status, "manual_action_required")
  assert.equal(jobRow.stage, "manual_intervention_required")
  jobRow = { ...jobRow, checkpoint: "" }

  // Portal-submitted claim refuses issue modification with 409 Conflict
  claimRow.status = "submitted"
  jobRow.stage = "completed"
  jobRow.marketplace_claim_id = "SYN-TICKET-951"
  await assert.rejects(
    updateExistingClaimForSubmission(fakePool, actor, { all: false, marketplaceIds: [2] }, 951, {
      marketplaceIssueCode: "damaged_return",
      claimReason: "I have received damaged return",
    }),
    { status: 409 },
  )
})

test("[synthetic] syncClaimTicketToRegister updates existing receipt_scan_issues category when issue changes", async () => {
  let updatedIssueArgs: unknown[] | null = null
  const fakeDb = {
    query: async (sql: string, params: unknown[] = []) => {
      if (sql.includes("FROM claim_tickets WHERE receipt_scan_id")) {
        return { rows: [{ id: 301, ticket_code: "SYN-TKT-301", status: "Raised" }] }
      }
      if (sql.startsWith("UPDATE receipt_scans")) return { rows: [] }
      if (sql.includes("FROM receipt_scan_items")) return { rows: [{ id: 401 }] }
      if (sql.includes("FROM receipt_scan_issues WHERE receipt_scan_item_id")) {
        return { rows: [{ id: 501, claim_ticket_id: 301 }] }
      }
      if (sql.includes("FROM receipt_scan_issues WHERE claim_ticket_id")) {
        return { rows: [{ id: 501 }] }
      }
      if (sql.startsWith("UPDATE receipt_scan_issues")) {
        updatedIssueArgs = params
        return { rows: [] }
      }
      throw new Error(`Unexpected syncClaimTicketToRegister query: ${sql}`)
    },
  } as unknown as pg.Pool

  const ticketId = await syncClaimTicketToRegister(fakeDb, {
    receiptScanId: 851,
    ticketCode: "SYN-TKT-301",
    status: "Raised",
    issueCategoryCode: "damaged_return",
    issueCategoryLabel: "Damaged Product",
    notes: "SYN torn fabric discovered after capture",
  })

  assert.equal(ticketId, 301)
  assert.ok(updatedIssueArgs, "existing receipt_scan_issues row should be updated")
  assert.equal(updatedIssueArgs[0], "damaged_product")
  assert.equal(updatedIssueArgs[1], "Damaged product")
})
