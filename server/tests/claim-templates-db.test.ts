// One claim template per marketplace (Phase 2 item 2.7, owner decision 2026-11-20).
// The schema-order check runs everywhere. The database checks run only when TEST_DATABASE_URL is set to a dedicated
// test database whose name contains "test"; otherwise they are skipped. Every value this file creates starts with SYN.
//
// What the database checks cover, against a real PostgreSQL:
//  - Myntra VB, Myntra EJ, Ajio and Amazon resolve to the one 'Standard Claim Template' with the five slots.
//    Flipkart resolves to its 2-section Standard Claim Template (Evidence Images min 4 + Shipping Label) since 2026-12-03.
//    The older 'Default claim template' is switched off and kept with its fields.
//  - Amazon is enabled for Claim Image Store (2026-12-02), with its five active evidence slots; a marketplace with no
//    active template (e.g. Shopify) still resolves to null and is refused with 422 "not supported yet".
//  - A requested switched-off template falls back to the marketplace's one template.
//  - The claim return-lookup offers only that one template (active fields only) across all 6 Claim Image Store marketplaces.
//  - Meesho is unchanged: its 'Default claim template' with the five portal slots, and no Meesho template switched off.
//  - Meesho's unpacking video is limited to 23 MB, what Meesho's upload box takes.
//  - The switch-off only touches seeded rows: an Admin-edited template stays on and field rows are never changed.
//  - Re-applying the schema changes nothing, and a template an Admin turns back on or switches off stays that way.
import { after, before, test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import pg from "pg"
import { SCHEMA_FILES, applySchema, connectionSettingsFor } from "../db.js"
import { ensureReferenceData } from "../reference-data.js"
import { addClaimMedia, createClaim, deactivateTemplateField, getClaim, prepareClaimMediaUpload, resolveClaimTemplateId, updateClaimTemplate } from "../claims-service.js"
import {
  createOrQueueAutomationJob,
  lookupReturnForClaim,
  updateExistingClaimForSubmission,
} from "../claim-automation-service.js"
import { ServiceError, type Actor } from "../register-service.js"
import type { AccountScope } from "../access.js"

const rawUrl = process.env.TEST_DATABASE_URL?.trim() || ""

function skipReason(): string {
  if (!rawUrl) return "Set TEST_DATABASE_URL to a dedicated test database to run these checks."
  try {
    const name = decodeURIComponent(new URL(rawUrl).pathname.replace(/^\//, ""))
    if (!/test/i.test(name)) return "TEST_DATABASE_URL must point to a database whose name contains 'test'."
  } catch {
    return "TEST_DATABASE_URL is not a valid postgresql:// URL."
  }
  return ""
}

const skip = skipReason()
const run = Date.now().toString(36).toUpperCase()
const scope: AccountScope = { all: true }
const SWITCH_OFF = "claim_template.seed_switch_off"
const FIVE_SLOTS = ["product_images", "barcode_image", "reverse_waybill", "unboxing_video", "attachments"]
// Myntra SPF store: Shipping Label + Product & Outer Packing + damaged video.
const MYNTRA_SLOTS = ["shipping_label", "product_outer_packing", "damaged_product_outer_packaging_video"]
// Flipkart 2-section store (2026-12-03): Evidence Images min 4 + Shipping Label single, no video slot.
const FLIPKART_SLOTS = ["product_images", "reverse_waybill"]
// Amazon SAFE-T 3-category store: Contents + Package/Label (max 2 each) + Serial (max 1, optional), no video slot.
const AMAZON_SAFE_T_SLOTS = ["return_contents", "return_package_with_shipping_label", "item_serial_number"]
const MEESHO_SLOTS = ["barcode_image", "product_images", "reverse_waybill", "unboxing_video", "attachments"]

let pool: pg.Pool
let admin: Actor

async function marketplaceId(name: string): Promise<number> {
  return Number((await pool.query(`SELECT id FROM marketplaces WHERE name = $1`, [name])).rows[0].id)
}

async function templateId(db: pg.Pool | pg.PoolClient, marketplace: number, name: string): Promise<number> {
  const res = await db.query(`SELECT id FROM claim_templates WHERE marketplace_id = $1 AND name = $2`, [marketplace, name])
  assert.equal(res.rows.length, 1, `one '${name}' row for marketplace ${marketplace}`)
  return Number(res.rows[0].id)
}

async function isActive(db: pg.Pool | pg.PoolClient, id: number): Promise<boolean> {
  return Boolean((await db.query(`SELECT is_active FROM claim_templates WHERE id = $1`, [id])).rows[0].is_active)
}

async function activeFieldKeys(id: number): Promise<string[]> {
  const res = await pool.query(
    `SELECT field_key FROM claim_template_fields WHERE template_id = $1 AND is_active = true ORDER BY sort_order, id`,
    [id],
  )
  return res.rows.map((r) => String(r.field_key))
}

async function switchOffAudits(db: pg.Pool | pg.PoolClient, id: number): Promise<number> {
  const res = await db.query(
    `SELECT count(*)::int AS n FROM register_audit_log
     WHERE action = $1 AND entity_type = 'claim_template' AND entity_id = $2`,
    [SWITCH_OFF, String(id)],
  )
  return Number(res.rows[0].n)
}

async function makeScan(label: string, marketplace: number): Promise<number> {
  const courier = await pool.query(`INSERT INTO couriers (name) VALUES ($1) RETURNING id`, [`SYN-${run}-${label}-C`])
  const er = await pool.query(
    `INSERT INTO expected_returns (tracking_id, marketplace_id, order_number, courier_id, return_type, matched_from)
     VALUES ($1, $2, $3, $4, 'Customer Return', 'SYN') RETURNING id`,
    [`SYN-${run}-${label}-AWB`, marketplace, `SYN-${run}-${label}-ORD`, Number(courier.rows[0].id)],
  )
  const scan = await pool.query(
    `INSERT INTO receipt_scans (expected_return_id, scanned_by, scanned_time_label, outcome, issue_label, status)
     VALUES ($1, $2, 'SYN', 'clear', '', 'Clear') RETURNING id`,
    [Number(er.rows[0].id), admin.id],
  )
  return Number(scan.rows[0].id)
}

function claimInput(receiptScanId: number, claimTemplateId?: number) {
  return {
    receiptScanId,
    claimReason: "SYN damaged return",
    claimTitle: `SYN-${run} claim`,
    claimDescription: "SYN description",
    remarks: "",
    claimTemplateId,
  }
}

test("schema order: Meesho claim fields apply after the claim-automation templates", () => {
  const order: string[] = [...SCHEMA_FILES]
  assert.ok(order.indexOf("schema-claims.sql") < order.indexOf("schema-claim-automation.sql"))
  assert.ok(order.indexOf("schema-claim-automation.sql") < order.indexOf("schema-meesho-claims.sql"))
})

before(async () => {
  if (skip) return
  const settings = connectionSettingsFor(rawUrl)
  pool = new pg.Pool({ connectionString: settings.connectionString, ssl: settings.ssl, connectionTimeoutMillis: 8000 })
  // Marketplaces are added after the schema, so a fresh database needs a second apply for the template seeds.
  await applySchema(pool)
  await ensureReferenceData(pool)
  await applySchema(pool)
  const user = await pool.query(
    `INSERT INTO users (initials, name, email, password_hash, role, sidebar_label, has_all_marketplaces)
     VALUES ('SA', $1, $2, 'SYN-HASH', 'Admin', 'Admin', true) RETURNING id`,
    [`SYN admin ${run}`, `syn-admin-${run}@example.test`],
  )
  admin = { id: Number(user.rows[0].id), name: `SYN admin ${run}` } as Actor
})

after(async () => {
  if (pool) await pool.end()
})

test("db: Myntra VB, Myntra EJ, Ajio and Flipkart each resolve to one template with the agreed slots", { skip: skip || false }, async () => {
  for (const [name, slots] of [
    ["Myntra VB", MYNTRA_SLOTS],
    ["Myntra EJ", MYNTRA_SLOTS],
    ["Ajio", FIVE_SLOTS],
    ["Flipkart", FLIPKART_SLOTS],
  ] as const) {
    const mkt = await marketplaceId(name)
    const resolved = await resolveClaimTemplateId(pool, mkt)
    assert.equal(resolved, await templateId(pool, mkt, "Standard Claim Template"), `${name} uses its Standard template`)
    assert.deepEqual(await activeFieldKeys(resolved!), slots, `${name} slots`)

    const usable = await pool.query(
      `SELECT count(*)::int AS n FROM claim_templates t
       WHERE t.marketplace_id = $1 AND t.is_active = true
         AND EXISTS (SELECT 1 FROM claim_template_fields f WHERE f.template_id = t.id AND f.is_active AND f.required)`,
      [mkt],
    )
    assert.equal(usable.rows[0].n, 1, `${name} has exactly one usable template`)

    if (name === "Flipkart") {
      const mins = await pool.query(
        `SELECT field_key, min_count FROM claim_template_fields WHERE template_id = $1 AND is_active = true ORDER BY sort_order`,
        [resolved!],
      )
      assert.deepEqual(
        mins.rows.map((r) => [String(r.field_key), Number(r.min_count)]),
        [
          ["product_images", 4],
          ["reverse_waybill", 1],
        ],
        "Flipkart evidence minimum is 4, shipping label single",
      )
    }
    if (name === "Myntra VB" || name === "Myntra EJ") {
      const mins = await pool.query(
        `SELECT field_key, min_count FROM claim_template_fields WHERE template_id = $1 AND is_active = true ORDER BY sort_order`,
        [resolved!],
      )
      assert.deepEqual(
        mins.rows.map((r) => [String(r.field_key), Number(r.min_count)]),
        [
          ["shipping_label", 1],
          ["product_outer_packing", 4],
          ["damaged_product_outer_packaging_video", 1],
        ],
        `${name}: Myntra's SPF form needs a label plus at least 4 product photos`,
      )
    }

    // The older template is switched off, audited once, and kept with its fields.
    const old = await templateId(pool, mkt, "Default claim template")
    assert.equal(await isActive(pool, old), false, `${name} Default is switched off`)
    assert.equal(await switchOffAudits(pool, old), 1, `${name} switch-off is audited once`)
    const fields = await pool.query(`SELECT count(*)::int AS n FROM claim_template_fields WHERE template_id = $1`, [old])
    assert.ok(fields.rows[0].n > 0, `${name} Default keeps its fields`)
  }
})

test("db: Amazon resolves to its SAFE-T 3-category Standard Claim Template and an unsupported marketplace is refused with 422", { skip: skip || false }, async () => {
  const amazon = await marketplaceId("Amazon")
  const amazonTemplate = await templateId(pool, amazon, "Standard Claim Template")
  assert.equal(await resolveClaimTemplateId(pool, amazon), amazonTemplate)
  assert.equal(await isActive(pool, amazonTemplate), true, "Amazon Standard Claim Template is active")
  assert.deepEqual(await activeFieldKeys(amazonTemplate), AMAZON_SAFE_T_SLOTS, "Amazon has the three SAFE-T evidence categories")

  const amazonScanId = await makeScan("AMZ", amazon)
  const amazonClaim = await createClaim(pool, admin, scope, claimInput(amazonScanId))
  assert.equal(amazonClaim.claimTemplateId, amazonTemplate)
  assert.equal(amazonClaim.status, "pending_evidence")

  // A marketplace without any active claim template (e.g. Shopify) is still refused with 422.
  const shopifyRes = await pool.query(
    `INSERT INTO marketplaces (code, name, status, last_synced_label, sort_order)
     VALUES ($1, $2, 'Active', 'SYN', 999)
     ON CONFLICT (name) DO UPDATE SET name = EXCLUDED.name
     RETURNING id`,
    [`SYN-${run}-NOTPL`, `SYN-${run}-NoTemplate`],
  )
  const noTemplateMkt = Number(shopifyRes.rows[0].id)
  assert.equal(await resolveClaimTemplateId(pool, noTemplateMkt), null)
  const unsupportedScanId = await makeScan("NOTPL", noTemplateMkt)
  await assert.rejects(createClaim(pool, admin, scope, claimInput(unsupportedScanId)), (err: unknown) => {
    assert.ok(err instanceof ServiceError)
    assert.equal(err.status, 422)
    assert.match(err.message, /are not supported yet/)
    return true
  })
  const claims = await pool.query(`SELECT 1 FROM claims WHERE receipt_scan_id = $1`, [unsupportedScanId])
  assert.equal(claims.rows.length, 0, "no claim is left waiting for evidence that cannot be uploaded")
})

test("db: a requested switched-off template falls back to the marketplace's one template", { skip: skip || false }, async () => {
  const myntra = await marketplaceId("Myntra VB")
  const oldDefault = await templateId(pool, myntra, "Default claim template")
  const claim = await createClaim(pool, admin, scope, claimInput(await makeScan("MYVB", myntra), oldDefault))
  assert.equal(claim.claimTemplateId, await templateId(pool, myntra, "Standard Claim Template"))
  assert.equal(claim.status, "pending_evidence")
})

test("db: the claim return-lookup offers exactly the one template a claim will use", { skip: skip || false }, async () => {
  const ajio = await marketplaceId("Ajio")
  await makeScan("AJIO", ajio)
  const found = await lookupReturnForClaim(pool, scope, `SYN-${run}-AJIO-AWB`, ajio)
  assert.ok(found)
  assert.deepEqual(found.templates.map((t) => t.id), [await templateId(pool, ajio, "Standard Claim Template")])
  assert.deepEqual(found.templates[0].fields.map((f) => f.fieldKey), FIVE_SLOTS)

  const amazon = await marketplaceId("Amazon")
  await makeScan("AMZ-LOOKUP", amazon)
  const amazonFound = await lookupReturnForClaim(pool, scope, `SYN-${run}-AMZ-LOOKUP-AWB`, amazon)
  assert.ok(amazonFound)
  assert.deepEqual(amazonFound.templates.map((t) => t.id), [await templateId(pool, amazon, "Standard Claim Template")])
  assert.deepEqual(amazonFound.templates[0].fields.map((f) => f.fieldKey), AMAZON_SAFE_T_SLOTS)
  assert.equal(amazonFound.tatDays, 15)
})

test("db: Meesho is unchanged", { skip: skip || false }, async () => {
  const meesho = await marketplaceId("Meesho")
  const resolved = await resolveClaimTemplateId(pool, meesho)
  assert.equal(resolved, await templateId(pool, meesho, "Default claim template"))
  assert.deepEqual(await activeFieldKeys(resolved!), MEESHO_SLOTS)
  const off = await pool.query(`SELECT count(*)::int AS n FROM claim_templates WHERE marketplace_id = $1 AND is_active = false`, [meesho])
  assert.equal(off.rows[0].n, 0, "no Meesho template is switched off")
  const video = await pool.query(`SELECT max_file_size_mb FROM claim_template_fields WHERE template_id = $1 AND field_key = 'unboxing_video'`, [resolved])
  assert.equal(video.rows[0].max_file_size_mb, 23, "Meesho refuses a video over 23 MB")
})

test("db: the switch-off touches only seeded, unedited templates and never changes fields", { skip: skip || false }, async () => {
  // Fresh seeded-looking rows are made inside a transaction that is rolled back, so the shared state is untouched.
  const sql = fs.readFileSync(
    path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "schema-claim-automation.sql"),
    "utf8",
  )
  const client = await pool.connect()
  try {
    await client.query("BEGIN")
    const fresh = async (marketplace: string, name: string, fieldKeys: string[]): Promise<number> => {
      const mkt = await marketplaceId(marketplace)
      await client.query(`UPDATE claim_templates SET name = $3 WHERE marketplace_id = $1 AND name = $2`, [
        mkt,
        name,
        `SYN-${run} moved ${name}`,
      ])
      const t = await client.query(
        `INSERT INTO claim_templates (marketplace_id, name, description, is_active, sort_order)
         VALUES ($1, $2, 'SYN seeded-looking template', true, 1) RETURNING id`,
        [mkt, name],
      )
      const id = Number(t.rows[0].id)
      for (const key of fieldKeys) {
        await client.query(
          `INSERT INTO claim_template_fields (template_id, field_key, field_label) VALUES ($1, $2, $3)`,
          [id, key, `SYN ${key}`],
        )
      }
      return id
    }
    const seeded = await fresh("Flipkart", "Default claim template", ["product_images"])
    const adminAddedField = await fresh("Ajio", "Default claim template", ["product_images", "unboxing_video"])
    await client.query(
      `INSERT INTO register_audit_log (actor_user_id, action, entity_type, entity_id, details)
       VALUES ($1, 'claim_template_field.add', 'claim_template', $2, '{"fieldKey":"syn_admin_slot"}'::jsonb)`,
      [admin.id, String(adminAddedField)],
    )
    const adminDeactivatedField = await fresh("Myntra EJ", "Default claim template", ["product_images", "unboxing_video"])
    const fieldId = (await client.query(`SELECT id FROM claim_template_fields WHERE template_id = $1 LIMIT 1`, [adminDeactivatedField]))
      .rows[0].id
    await client.query(
      `INSERT INTO register_audit_log (actor_user_id, action, entity_type, entity_id, details)
       VALUES ($1, 'claim_template_field.deactivate', 'claim_template_field', $2, '{}'::jsonb)`,
      [admin.id, String(fieldId)],
    )
    const inactiveAmazon = await fresh("Amazon", "Standard Claim Template", [])
    await client.query(`UPDATE claim_templates SET is_active = false WHERE id = $1`, [inactiveAmazon])
    const videoRow = await client.query(
      `INSERT INTO claim_template_fields (template_id, field_key, field_label, required)
       VALUES ($1, 'unboxing_video', 'SYN video', true) RETURNING id`,
      [inactiveAmazon],
    )
    await client.query(
      `INSERT INTO register_audit_log (actor_user_id, action, entity_type, entity_id, details)
       VALUES ($1, 'claim_template_field.edit', 'claim_template_field', $2, '{}'::jsonb)`,
      [admin.id, String(videoRow.rows[0].id)],
    )
    const fieldsBefore = await client.query(`SELECT * FROM claim_template_fields WHERE template_id = $1 ORDER BY id`, [seeded])

    await client.query(sql)
    await client.query(sql)

    assert.equal(await isActive(client, seeded), false, "a seeded Default is switched off")
    assert.equal(await switchOffAudits(client, seeded), 1, "once, with one audit row")
    assert.equal(await isActive(client, inactiveAmazon), true, "an unedited inactive Amazon Standard template is enabled with its 5 slots")
    assert.equal((await client.query(`SELECT is_active FROM claim_template_fields WHERE id = $1`, [videoRow.rows[0].id])).rows[0].is_active, false, "an audited old Amazon slot is switched off so the Ready gate matches the app")
    assert.equal(await isActive(client, adminAddedField), true, "a template whose fields an Admin changed stays on")
    assert.equal(await isActive(client, adminDeactivatedField), true, "a template with an Admin field change stays on")
    // The seeds may add missing slots to any template; the rows that were there are never changed.
    const fieldsAfter = await client.query(`SELECT * FROM claim_template_fields WHERE id = ANY($1::int[]) ORDER BY id`, [
      fieldsBefore.rows.map((r) => r.id),
    ])
    assert.deepEqual(fieldsAfter.rows, fieldsBefore.rows, "existing field rows are never changed")
  } finally {
    await client.query("ROLLBACK")
    client.release()
  }
})

test("db: re-applying the schema changes nothing, and an Admin can turn a switched-off template back on", { skip: skip || false }, async () => {
  const ej = await marketplaceId("Myntra EJ")
  const oldDefault = await templateId(pool, ej, "Default claim template")
  await applySchema(pool)
  assert.equal(await isActive(pool, oldDefault), false)
  assert.equal(await switchOffAudits(pool, oldDefault), 1)

  await updateClaimTemplate(pool, admin, oldDefault, { isActive: true })
  try {
    await applySchema(pool)
    assert.equal(await isActive(pool, oldDefault), true, "the schema never switches it off again")
    assert.equal(await switchOffAudits(pool, oldDefault), 1)
  } finally {
    await updateClaimTemplate(pool, admin, oldDefault, { isActive: false })
  }
})

test("db: all 6 Claim Image Store marketplaces accept claim creation and complete required evidence uploads", { skip: skip || false }, async () => {
  const allSix = ["Meesho", "Myntra VB", "Myntra EJ", "Amazon", "Ajio", "Flipkart"] as const
  for (const name of allSix) {
    const mkt = await marketplaceId(name)
    const label = name.replace(/\s+/g, "").toUpperCase()
    const scanId = await makeScan(`E2E-${label}`, mkt)

    const lookup = await lookupReturnForClaim(pool, scope, `SYN-${run}-E2E-${label}-AWB`, mkt)
    assert.ok(lookup, `${name} return-lookup found`)
    assert.equal(lookup.templates.length, 1, `${name} has exactly one active template`)

    const claim = await createClaim(pool, admin, scope, {
      ...claimInput(scanId, lookup.templates[0].id),
      marketplaceIssueCode: "wrong_return",
      packetState: "Tampered",
      packetId: `SYN-PKT-${label}`,
    })
    assert.equal(claim.status, "pending_evidence", `${name} starts pending_evidence`)

    const uploads =
      name === "Flipkart"
        ? [
            { key: "product_images", mime: "image/jpeg", ext: ".jpg", hash: `syn-img1-${run}-${label}` },
            { key: "product_images", mime: "image/jpeg", ext: ".jpg", hash: `syn-img2-${run}-${label}` },
            { key: "product_images", mime: "image/jpeg", ext: ".jpg", hash: `syn-img3-${run}-${label}` },
            { key: "product_images", mime: "image/jpeg", ext: ".jpg", hash: `syn-img4-${run}-${label}` },
            { key: "reverse_waybill", mime: "image/jpeg", ext: ".jpg", hash: `syn-way-${run}-${label}` },
          ]
        : name === "Amazon"
          ? [
              { key: "return_contents", mime: "image/jpeg", ext: ".jpg", hash: `syn-safe1-${run}-${label}` },
              { key: "return_package_with_shipping_label", mime: "image/jpeg", ext: ".jpg", hash: `syn-safe2-${run}-${label}` },
              { key: "item_serial_number", mime: "image/jpeg", ext: ".jpg", hash: `syn-safe3-${run}-${label}` },
            ]
          : name === "Myntra VB" || name === "Myntra EJ"
            ? [
                { key: "shipping_label", mime: "image/jpeg", ext: ".jpg", hash: `syn-myn-label-${run}-${label}` },
                ...[1, 2, 3, 4].map((n) => ({ key: "product_outer_packing", mime: "image/jpeg", ext: ".jpg", hash: `syn-myn-pack${n}-${run}-${label}` })),
                { key: "damaged_product_outer_packaging_video", mime: "video/mp4", ext: ".mp4", hash: `syn-myn-vid-${run}-${label}` },
              ]
          : [
              { key: "product_images", mime: "image/jpeg", ext: ".jpg", hash: `syn-img-${run}-${label}` },
              { key: "reverse_waybill", mime: "image/jpeg", ext: ".jpg", hash: `syn-way-${run}-${label}` },
              { key: "unboxing_video", mime: "video/mp4", ext: ".mp4", hash: `syn-vid-${run}-${label}` },
            ]
    for (const u of uploads) {
      const target = await prepareClaimMediaUpload(pool, scope, claim.id, {
        fieldKey: u.key,
        contentHash: u.hash,
        mimeType: u.mime,
        extension: u.ext,
        sizeBytes: 1024,
      })
      assert.ok(target.objectPath.includes(`claim-${claim.id}`), `${name} ${u.key} storage path`)
      await addClaimMedia(pool, admin, scope, claim.id, {
        fieldKey: u.key,
        storageObjectPath: target.objectPath,
        contentHash: u.hash,
        sizeBytes: 1024,
        mimeType: u.mime,
        originalFilename: `SYN-${u.key}${u.ext}`,
        capturedAt: new Date().toISOString(),
      })
    }

    const detail = await getClaim(pool, scope, claim.id)
    assert.equal(detail.evidenceComplete, true, `${name} evidence complete after required uploads`)
    assert.equal(detail.status, "ready_for_claim", `${name} transitions automatically to ready_for_claim`)
    assert.equal(detail.mediaCount, name === "Flipkart" ? 5 : name.startsWith("Myntra") ? 6 : 3, `${name} stored all required media records`)
  }
})

test("db: an Admin-added custom required Amazon field does not block Ready (app only captures the SAFE-T 3)", { skip: skip || false }, async () => {
  const amazon = await marketplaceId("Amazon")
  const amazonTemplate = await templateId(pool, amazon, "Standard Claim Template")
  const scanId = await makeScan("AMZ-CUSTOM", amazon)
  const claim = await createClaim(pool, admin, scope, claimInput(scanId))
  assert.equal(claim.status, "pending_evidence")
  await pool.query(
    `INSERT INTO claim_template_fields (template_id, field_key, field_label, required, min_count)
     VALUES ($1, 'syn_custom_required', 'SYN custom required', true, 1)`,
    [amazonTemplate],
  )
  for (const u of [
    { key: "return_contents", hash: `syn-c1-${run}` },
    { key: "return_package_with_shipping_label", hash: `syn-c2-${run}` },
    { key: "item_serial_number", hash: `syn-c3-${run}` },
  ]) {
    const target = await prepareClaimMediaUpload(pool, scope, claim.id, {
      fieldKey: u.key, contentHash: u.hash, mimeType: "image/jpeg", extension: ".jpg", sizeBytes: 1024,
    })
    await addClaimMedia(pool, admin, scope, claim.id, {
      fieldKey: u.key, storageObjectPath: target.objectPath, contentHash: u.hash,
      sizeBytes: 1024, mimeType: "image/jpeg", originalFilename: `SYN-${u.key}.jpg`,
      capturedAt: new Date().toISOString(),
    })
  }
  const detail = await getClaim(pool, scope, claim.id)
  assert.equal(detail.evidenceComplete, true, "SAFE-T evidence completes despite the custom required field")
  assert.equal(detail.status, "ready_for_claim", `${detail.status} must be ready_for_claim`)
  await pool.query(`UPDATE claim_template_fields SET is_active = false WHERE template_id = $1 AND field_key = 'syn_custom_required'`, [amazonTemplate])
})

test("db: the two required Amazon SAFE-T categories cannot be switched off", { skip: skip || false }, async () => {
  const amazon = await marketplaceId("Amazon")
  const amazonTemplate = await templateId(pool, amazon, "Standard Claim Template")
  for (const key of ["return_contents", "return_package_with_shipping_label"]) {
    const field = await pool.query(`SELECT id FROM claim_template_fields WHERE template_id = $1 AND field_key = $2`, [amazonTemplate, key])
    await assert.rejects(
      deactivateTemplateField(pool, admin, Number(field.rows[0].id)),
      (err: unknown) => err instanceof ServiceError && err.status === 400,
    )
  }
  const serial = await pool.query(`SELECT id FROM claim_template_fields WHERE template_id = $1 AND field_key = 'item_serial_number'`, [amazonTemplate])
  await deactivateTemplateField(pool, admin, Number(serial.rows[0].id))
  assert.equal((await pool.query(`SELECT is_active FROM claim_template_fields WHERE id = $1`, [serial.rows[0].id])).rows[0].is_active, false)
  await pool.query(`UPDATE claim_template_fields SET is_active = true, required = false WHERE id = $1`, [serial.rows[0].id])
})

test("db: updating an existing claim issue from wrong_return to missing_items updates claim fields, re-queues job, and blocks post-submit edits", { skip: skip || false }, async () => {
  const meesho = await marketplaceId("Meesho")
  const scanId = await makeScan("ISSUE-SWITCH", meesho)
  const initial = await createClaim(pool, admin, scope, {
    ...claimInput(scanId),
    marketplaceIssueCode: "wrong_return",
    packetState: "Intact",
    packetId: `SYN-PKT-SWITCH-${run}`,
  })
  assert.equal(initial.marketplaceIssueCode, "wrong_return")

  for (const u of [
    { key: "product_images", mime: "image/jpeg", ext: ".jpg", hash: `syn-sw-img-${run}` },
    { key: "reverse_waybill", mime: "image/jpeg", ext: ".jpg", hash: `syn-sw-way-${run}` },
    { key: "unboxing_video", mime: "video/mp4", ext: ".mp4", hash: `syn-sw-vid-${run}` },
  ]) {
    const target = await prepareClaimMediaUpload(pool, scope, initial.id, {
      fieldKey: u.key,
      contentHash: u.hash,
      mimeType: u.mime,
      extension: u.ext,
      sizeBytes: 1024,
    })
    await addClaimMedia(pool, admin, scope, initial.id, {
      fieldKey: u.key,
      storageObjectPath: target.objectPath,
      contentHash: u.hash,
      sizeBytes: 1024,
      mimeType: u.mime,
      originalFilename: `SYN-${u.key}${u.ext}`,
      capturedAt: new Date().toISOString(),
    })
  }

  const jobId = await createOrQueueAutomationJob(pool, initial.id)
  assert.ok(jobId && jobId > 0, "Meesho claim enters automation queue")

  // Simulate desktop holding claim in prepared / waiting_for_approval before operator notices wrong issue
  await pool.query(`UPDATE claims SET status = 'waiting_for_approval' WHERE id = $1`, [initial.id])
  await pool.query(`UPDATE claim_automation_jobs SET stage = 'prepared' WHERE id = $1`, [jobId])

  const updated = await updateExistingClaimForSubmission(pool, admin, scope, initial.id, {
    marketplaceIssueCode: "missing_items",
    packetState: "Tampered",
    packetId: `SYN-PKT-SWITCH-${run}`,
  })
  assert.equal(updated.updatedIssue, true)
  assert.equal(updated.requeued, true)
  assert.equal(updated.claim.status, "ready_for_claim")
  assert.equal(updated.claim.marketplaceIssueCode, "missing_items")
  assert.equal(updated.claim.claimReason, "Item/s are missing in my return")
  assert.equal(updated.claim.packetState, "Tampered")

  const jobRes = await pool.query(`SELECT stage FROM claim_automation_jobs WHERE id = $1`, [jobId])
  assert.equal(jobRes.rows[0].stage, "queued")

  // Return lookup reflects enriched existingClaim metadata & per-field media counts
  const refreshedLookup = await lookupReturnForClaim(pool, scope, `SYN-${run}-ISSUE-SWITCH-AWB`, meesho)
  assert.ok(refreshedLookup?.existingClaim)
  assert.equal(refreshedLookup!.existingClaim!.issueCode, "missing_items")
  assert.equal(refreshedLookup!.existingClaim!.evidenceComplete, true)
  assert.equal(refreshedLookup!.existingClaim!.mediaCountsByField.unboxing_video, 1)

  // Once submitted on marketplace, automatic issue changes must be blocked with 409
  await pool.query(`UPDATE claims SET status = 'submitted' WHERE id = $1`, [initial.id])
  await assert.rejects(
    updateExistingClaimForSubmission(pool, admin, scope, initial.id, { marketplaceIssueCode: "damaged_return" }),
    (err: unknown) => err instanceof ServiceError && err.status === 409,
  )
})

test("db: an existing Myntra minimum of 1 is raised to 4 once, audited; an Admin's own minimum is kept", { skip: skip || false }, async () => {
  const fieldId = async (name: string) => {
    const mkt = await marketplaceId(name)
    const t = await templateId(pool, mkt, "Standard Claim Template")
    return Number((await pool.query(`SELECT id FROM claim_template_fields WHERE template_id = $1 AND field_key = 'product_outer_packing'`, [t])).rows[0].id)
  }
  const audits = async (id: number, action?: string) =>
    Number((await pool.query(
      `SELECT count(*)::int AS n FROM register_audit_log WHERE entity_type = 'claim_template_field' AND entity_id = $1${action ? " AND action = $2" : ""}`,
      action ? [String(id), action] : [String(id)],
    )).rows[0].n)
  const minOf = async (id: number) => Number((await pool.query(`SELECT min_count FROM claim_template_fields WHERE id = $1`, [id])).rows[0].min_count)
  const vb = await fieldId("Myntra VB")
  const ej = await fieldId("Myntra EJ")
  // A database seeded before the change: VB still at 1 with no audit row; EJ at 2, set by an Admin (audited).
  await pool.query(`DELETE FROM register_audit_log WHERE entity_type = 'claim_template_field' AND entity_id = ANY($1::text[])`, [[String(vb), String(ej)]])
  await pool.query(`UPDATE claim_template_fields SET min_count = 1 WHERE id = $1`, [vb])
  await pool.query(`UPDATE claim_template_fields SET min_count = 2 WHERE id = $1`, [ej])
  await pool.query(
    `INSERT INTO register_audit_log (actor_user_id, action, entity_type, entity_id, details) VALUES (NULL, 'claim_template_field.updated', 'claim_template_field', $1, '{"by":"SYN-admin"}'::jsonb)`,
    [String(ej)],
  )
  try {
    await applySchema(pool)
    assert.equal(await minOf(vb), 4, "the seeded VB minimum is raised")
    assert.equal(await audits(vb, "claim_template_field.myntra_spf_min"), 1, "and audited once")
    assert.equal(await minOf(ej), 2, "an Admin's own minimum is kept")
    assert.equal(await audits(ej, "claim_template_field.myntra_spf_min"), 0)
    await applySchema(pool)
    assert.equal(await audits(vb, "claim_template_field.myntra_spf_min"), 1, "re-applying changes nothing")
  } finally {
    await pool.query(`UPDATE claim_template_fields SET min_count = 4 WHERE id = ANY($1::int[])`, [[vb, ej]])
  }
})
