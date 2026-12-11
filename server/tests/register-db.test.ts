// Database checks for the return scan register. They run only against a dedicated test database:
//   TEST_DATABASE_URL must be set, and its database name must contain "test". Otherwise every check is skipped.
// Nothing here uses real data. Every value starts with SYN.
//
// The checks run in order, because later checks build on the uploads of earlier ones.

import { after, before, test } from "node:test"
import assert from "node:assert/strict"
import pg from "pg"
import { ALL_ACCOUNTS } from "../access.js"
import { applySchema, connectionSettingsFor } from "../db.js"
import { commitLookupUpload, type ProductSource } from "../lookup-import.js"
import { ensureReferenceData } from "../reference-data.js"
import {
  ACTIVE_MATCH_SQL,
  SCAN_MATCH_SQL,
  ServiceError,
  exportRegister,
  listRegister,
  correctScanIssue,
  lookupShipment,
  recordScan,
  ticketHistory,
  updateTicketStatus,
  type Actor,
} from "../register-service.js"
import type { ScanSubmission } from "../register-rules.js"
import type { ParsedRow } from "../sheets.js"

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
const KEY_PREFIX = `SYN-${run}`

let pool: pg.Pool
let actor: Actor

function row(overrides: Partial<ParsedRow>): ParsedRow {
  return {
    trackingId: "",
    altTrackingId: "",
    orderId: "SYN-ORDER",
    orderLineId: "SYN-LINE",
    channelListingId: "SYN-LISTING",
    channelSku: "SYN-LISTING",
    sku: "SYN-LISTING",
    productName: "SYN product",
    qty: 1,
    courier: "SYN-COURIER",
    returnType: "Customer Return",
    returnReason: "SYN reason",
    colorName: "—",
    keyDetail: "",
    brandLabel: "",
    setContents: "",
    marketplace: "",
    cancelled: false,
    valid: true,
    error: "",
    warnings: [],
    pendingReasons: [],
    raw: {},
    ...overrides,
  }
}

async function upload(marketplace: string, rows: ParsedRow[], label: string, sources?: Map<string, ProductSource>) {
  return commitLookupUpload(pool, {
    marketplaceName: marketplace,
    filename: `SYN-${label}.csv`,
    uploadedBy: actor.id,
    uploadedLabel: label,
    rows,
    images: new Map(),
    sources: sources ?? new Map(),
  })
}

async function expectError(work: Promise<unknown>, status: number, pattern: RegExp): Promise<ServiceError> {
  try {
    await work
  } catch (error) {
    assert.ok(error instanceof ServiceError, `expected a ServiceError, got ${String(error)}`)
    assert.equal(error.status, status, error.message)
    assert.match(error.message, pattern)
    return error
  }
  assert.fail(`expected a ${status} error`)
}

type FoundShipment = Extract<Awaited<ReturnType<typeof lookupShipment>>, { status: "found" }>["shipment"]

async function found(tracking: string, marketplace: string): Promise<FoundShipment> {
  const result = await lookupShipment(pool, { tracking, marketplace, shipmentId: null }, ALL_ACCOUNTS)
  assert.equal(result.status, "found", `lookup of ${tracking} in ${marketplace} returned ${result.status}`)
  if (result.status !== "found") throw new Error("unreachable")
  return result.shipment
}

function submission(shipmentId: number, key: string, items: ScanSubmission["items"]): ScanSubmission {
  return { shipmentId, clientScanKey: key, notes: "", items }
}

async function countScans(expectedReturnId: number): Promise<number> {
  const result = await pool.query("SELECT COUNT(*)::int AS n FROM receipt_scans WHERE expected_return_id = $1", [expectedReturnId])
  return Number(result.rows[0].n)
}

const TRACK = {
  shared: `SYN-${run}-SHARED`,
  multi: `SYN-${run}-MULTI`,
  scan: `SYN-${run}-SCAN`,
  gone: `SYN-${run}-GONE`,
  concurrent: `SYN-${run}-CONC`,
  fresh: `SYN-${run}-NEW`,
}

// These checks exercise the ticket rules. Production switches the ticket requirement off at the bench on every start
// (schema-import.sql), so a ticket check turns it back on in the test database first. A later schema run turns it off.
async function ticketRulesOn(): Promise<void> {
  await pool.query(
    "UPDATE receipt_issue_categories SET requires_ticket = true WHERE code IN ('missing_component', 'wrong_product', 'damaged_product')",
  )
}

before(async () => {
  if (skip) return
  const settings = connectionSettingsFor(rawUrl)
  pool = new pg.Pool({ connectionString: settings.connectionString, ssl: settings.ssl, connectionTimeoutMillis: 8000 })
  await applySchema(pool)
  await ensureReferenceData(pool)
  const user = await pool.query(
    `INSERT INTO users (initials, name, email, password_hash, role, sidebar_label, has_all_marketplaces)
     VALUES ('SS', 'SYN Scanner', $1, 'SYN-HASH', 'Scanner', 'Scanner', true)
     RETURNING id`,
    [`syn-scanner-${run}@example.test`],
  )
  actor = { id: Number(user.rows[0].id), name: "SYN Scanner" }
})

after(async () => {
  if (pool) await pool.end()
})

test("the same AWB can exist in Myntra EJ and Myntra VB without touching each other", { skip: skip || false }, async () => {
  await upload(
    "Myntra EJ",
    [row({ trackingId: TRACK.shared, marketplace: "Myntra EJ", channelListingId: "SYN-EJ-A", sku: "SYN-EJ-A", orderLineId: "SYN-EJ-L1" })],
    "EJ-1",
  )
  const tracking = await pool.query(
    `INSERT INTO upload_batches (filename, marketplace_id, row_count, uploaded_label, status, report_kind)
     SELECT 'SYN-tracking.csv', id, 1, 'SYN', 'tracking_committed', 'SYN-report' FROM marketplaces WHERE name = 'Myntra VB' RETURNING id`,
  )
  await upload(
    "Myntra VB",
    [row({ trackingId: TRACK.shared, marketplace: "Myntra VB", channelListingId: "SYN-VB-A", sku: "SYN-VB-A", orderLineId: "SYN-VB-L1" })],
    "VB-1",
  )
  const kept = await pool.query("SELECT status FROM upload_batches WHERE id = $1", [tracking.rows[0].id])
  assert.equal(kept.rows[0].status, "tracking_committed", "a lookup upload never retires a return tracking report")
  const both = await lookupShipment(pool, { tracking: TRACK.shared, marketplace: "Auto detect", shipmentId: null }, ALL_ACCOUNTS)
  assert.equal(both.status, "choose", "one AWB in two accounts must not be picked silently")
  if (both.status !== "choose") throw new Error("unreachable")
  assert.deepEqual(both.candidates.map((candidate) => candidate.accountName).sort(), ["Myntra EJ", "Myntra VB"])

  const ej = await found(TRACK.shared, "Myntra EJ")
  assert.equal(ej.marketplace, "Myntra EJ")
  const vb = await found(TRACK.shared, "Myntra VB")
  assert.equal(vb.marketplace, "Myntra VB")
  assert.notEqual(ej.shipmentId, vb.shipmentId)
})

test("a return with two lines lists every line with its own order item and quantity", { skip: skip || false }, async () => {
  await upload(
    "Myntra EJ",
    [
      row({ trackingId: TRACK.multi, marketplace: "Myntra EJ", channelListingId: "SYN-EJ-B", sku: "SYN-EJ-B", orderLineId: "SYN-EJ-L2", qty: 1 }),
      row({ trackingId: TRACK.multi, marketplace: "Myntra EJ", channelListingId: "SYN-EJ-C", sku: "SYN-EJ-C", orderLineId: "SYN-EJ-L3", qty: 2 }),
      row({ trackingId: TRACK.scan, marketplace: "Myntra EJ", channelListingId: "SYN-EJ-D", sku: "SYN-EJ-D", orderLineId: "SYN-EJ-L4", qty: 2 }),
      row({ trackingId: TRACK.gone, marketplace: "Myntra EJ", channelListingId: "SYN-EJ-E", sku: "SYN-EJ-E", orderLineId: "SYN-EJ-L5", qty: 1 }),
      row({ trackingId: TRACK.concurrent, marketplace: "Myntra EJ", channelListingId: "SYN-EJ-F", sku: "SYN-EJ-F", orderLineId: "SYN-EJ-L6", qty: 1 }),
      // An activation replaces the account's whole active lookup, so the file keeps the shared AWB from EJ-1.
      row({ trackingId: TRACK.shared, marketplace: "Myntra EJ", channelListingId: "SYN-EJ-A", sku: "SYN-EJ-A", orderLineId: "SYN-EJ-L1" }),
    ],
    "EJ-2",
  )
  const multi = await found(TRACK.multi, "Myntra EJ")
  assert.equal(multi.items.length, 2)
  assert.deepEqual(multi.items.map((item) => item.expectedQty), [1, 2])
  assert.deepEqual(multi.items.map((item) => item.orderItemId), ["SYN-EJ-L2", "SYN-EJ-L3"])
  assert.equal(multi.isMulti, true)
  // A line's order item, in any letter case, finds the same return through the item-table rule.
  assert.equal((await found("syn-ej-l3", "Myntra EJ")).shipmentId, multi.shipmentId)
})

test("a clean scan is saved once, a retry with the same key is idempotent, and a second scan is refused", { skip: skip || false }, async () => {
  const shipment = await found(TRACK.scan, "Myntra EJ")
  const key = `${KEY_PREFIX}-CLEAN`
  const items = shipment.items.map((item) => ({
    itemId: item.itemId,
    receivedQty: item.expectedQty,
    verified: true,
    issues: [],
  }))
  const first = await recordScan(pool, actor, { submission: submission(shipment.shipmentId, key, items), photoCount: 2, hasVideo: false }, ALL_ACCOUNTS)
  assert.equal(first.replayed, false)
  assert.equal(first.itemCount, 1)
  assert.equal(first.issueCount, 0)
  assert.equal(first.scan.status, "Clear")

  const retry = await recordScan(pool, actor, { submission: submission(shipment.shipmentId, key, items), photoCount: 2, hasVideo: false }, ALL_ACCOUNTS)
  assert.equal(retry.replayed, true)
  assert.equal(retry.scan.id, first.scan.id)
  assert.equal(await countScans(shipment.shipmentId), 1, "a retry must not create a second scan")

  const second = await expectError(
    recordScan(pool, actor, { submission: submission(shipment.shipmentId, `${KEY_PREFIX}-OTHER`, items), photoCount: 0, hasVideo: false }, ALL_ACCOUNTS),
    409,
    /already been received/,
  )
  assert.equal(second.extra.scannedBy, "SYN Scanner")

  const looked = await lookupShipment(pool, { tracking: TRACK.scan, marketplace: "Myntra EJ", shipmentId: null }, ALL_ACCOUNTS)
  assert.equal(looked.status, "duplicate")
})

test("concurrent saves of one return: exactly one scan is kept, and the other save is refused", { skip: skip || false }, async () => {
  const shipment = await found(TRACK.concurrent, "Myntra EJ")
  const items = shipment.items.map((item) => ({ itemId: item.itemId, receivedQty: item.expectedQty, verified: true, issues: [] }))
  const results = await Promise.allSettled([
    recordScan(pool, actor, { submission: submission(shipment.shipmentId, `${KEY_PREFIX}-RACE-A`, items), photoCount: 0, hasVideo: false }, ALL_ACCOUNTS),
    recordScan(pool, actor, { submission: submission(shipment.shipmentId, `${KEY_PREFIX}-RACE-B`, items), photoCount: 0, hasVideo: false }, ALL_ACCOUNTS),
  ])
  const saved = results.filter((result) => result.status === "fulfilled")
  const refused = results.filter((result): result is PromiseRejectedResult => result.status === "rejected")
  assert.equal(saved.length, 1, "exactly one concurrent save may succeed")
  assert.equal(refused.length, 1)
  const reason: unknown = refused[0].reason
  assert.ok(reason instanceof ServiceError && reason.status === 409, "the other save must be a 409")
  assert.equal(await countScans(shipment.shipmentId), 1)
})

test("a partly received return needs a sub-issue for the missing unit, and then saves with a ticket", { skip: skip || false }, async () => {
  await ticketRulesOn()
  const shipment = await found(TRACK.multi, "Myntra EJ")
  const [lineOne, lineTwo] = shipment.items
  const refused: unknown = await recordScan(pool, actor, {
    submission: submission(shipment.shipmentId, `${KEY_PREFIX}-PARTIAL-1`, [
      { itemId: lineOne.itemId, receivedQty: 1, verified: true, issues: [] },
      {
        itemId: lineTwo.itemId,
        receivedQty: 1,
        verified: true,
        issues: [{ categoryCode: "missing_component", subIssueId: null, qty: 1, ticketCode: "", notes: "" }],
      },
    ]),
    photoCount: 1,
    hasVideo: true,
  }, ALL_ACCOUNTS).catch((error: unknown) => error)
  assert.ok(refused instanceof ServiceError)
  assert.equal(refused.status, 400)
  assert.ok(refused.details.some((detail) => detail.includes("choose what is missing")))
  assert.equal(await countScans(shipment.shipmentId), 0, "a refused save must leave nothing behind")

  const sub = await pool.query(
    `INSERT INTO missing_component_options (label, active, sort_order, category_code)
     VALUES ($1, true, 900, 'missing_component') RETURNING id`,
    [`SYN-SUB-${run}`],
  )
  const subId = Number(sub.rows[0].id)
  const saved = await recordScan(pool, actor, {
    submission: submission(shipment.shipmentId, `${KEY_PREFIX}-PARTIAL-2`, [
      { itemId: lineOne.itemId, receivedQty: 1, verified: true, issues: [] },
      {
        itemId: lineTwo.itemId,
        receivedQty: 1,
        verified: true,
        issues: [{ categoryCode: "missing_component", subIssueId: subId, qty: 1, ticketCode: `SYN-${run}-TKT-P`, notes: "SYN note" }],
      },
    ]),
    photoCount: 1,
    hasVideo: true,
  }, ALL_ACCOUNTS)
  assert.equal(saved.scan.status, "Raised")
  assert.equal(saved.issueCount, 1)

  const register = await listRegister(pool, { tracking: TRACK.multi }, 1, 50, {}, ALL_ACCOUNTS)
  assert.equal(register.total, 2)
  const missingLine = register.rows.find((line) => line.expectedQty === 2)
  assert.ok(missingLine, "the register must show the line with the missing unit")
  assert.equal(missingLine.receivedQty, 1)
  assert.equal(missingLine.issues[0].subIssueLabel, `SYN-SUB-${run}`)
  assert.equal(missingLine.issues[0].ticket?.code, `SYN-${run}-TKT-P`)
  assert.equal(missingLine.issues[0].ticket?.status, "Raised")
})

test("a ticket is created with its first history row, a rejection needs a reason, and a used ticket cannot be reused", { skip: skip || false }, async () => {
  await ticketRulesOn()
  const shipment = await found(TRACK.shared, "Myntra VB")
  const ticketCode = `SYN-${run}-TKT-V`
  // One unit, received, with a damaged issue that needs a ticket. Every unit is accounted for, so this must save.
  const saved = await recordScan(pool, actor, {
    submission: submission(shipment.shipmentId, `${KEY_PREFIX}-VB-DAMAGED`, [
      {
        itemId: shipment.items[0].itemId,
        receivedQty: 1,
        verified: true,
        issues: [{ categoryCode: "damaged_product", subIssueId: null, qty: 1, ticketCode, notes: "" }],
      },
    ]),
    photoCount: 0,
    hasVideo: false,
  }, ALL_ACCOUNTS)
  assert.equal(saved.scan.status, "Raised")
  const ticket = await pool.query("SELECT id, status FROM claim_tickets WHERE ticket_code = $1", [ticketCode])
  assert.equal(ticket.rows[0].status, "Raised")
  const ticketId = Number(ticket.rows[0].id)

  // The same ticket on another return in the same account is refused: the ticket is already in the register.
  const ejShipment = await found(TRACK.shared, "Myntra EJ")
  const reuse = await expectError(
    recordScan(pool, actor, {
      submission: submission(ejShipment.shipmentId, `${KEY_PREFIX}-EJ-REUSE`, [
        {
          itemId: ejShipment.items[0].itemId,
          receivedQty: 1,
          verified: true,
          issues: [{ categoryCode: "damaged_product", subIssueId: null, qty: 1, ticketCode, notes: "" }],
        },
      ]),
      photoCount: 0,
      hasVideo: false,
    }, ALL_ACCOUNTS),
    409,
    /already recorded/,
  )
  assert.ok(reuse.message.includes(ticketCode))

  await expectError(updateTicketStatus(pool, actor, ticketId, "Rejected", "   ", ALL_ACCOUNTS), 400, /rejection reason is required/)
  const rejected = await updateTicketStatus(pool, actor, ticketId, "Rejected", "SYN photo does not match the order", ALL_ACCOUNTS)
  assert.equal(rejected.status, "Rejected")
  assert.equal(rejected.rejectionReason, "SYN photo does not match the order")

  const history = await ticketHistory(pool, ticketId, ALL_ACCOUNTS)
  assert.deepEqual(history.map((entry) => entry.toStatus), ["Raised", "Rejected"])
  assert.equal(history[1].reason, "SYN photo does not match the order")
})

test("invalid lookup references are refused and nothing is written", { skip: skip || false }, async () => {
  // Myntra EJ TRACK.shared has not been scanned, so it is the right return to test the references against.
  const shipment = await found(TRACK.shared, "Myntra EJ")
  const before = await pool.query("SELECT COUNT(*)::int AS n FROM receipt_scans")
  const unknownItem = await expectError(
    recordScan(pool, actor, {
      submission: submission(shipment.shipmentId, `${KEY_PREFIX}-BAD-ITEM`, [{ itemId: 999999999, receivedQty: 1, verified: true, issues: [] }]),
      photoCount: 0,
      hasVideo: false,
    }, ALL_ACCOUNTS),
    400,
    /Fix the items/,
  )
  assert.ok(unknownItem.details.some((detail) => detail.includes("does not belong to this return")))

  await expectError(
    recordScan(pool, actor, {
      submission: submission(999999999, `${KEY_PREFIX}-NO-SHIPMENT`, [{ itemId: 1, receivedQty: 1, verified: true, issues: [] }]),
      photoCount: 0,
      hasVideo: false,
    }, ALL_ACCOUNTS),
    404,
    /Return not found/,
  )
  const after = await pool.query("SELECT COUNT(*)::int AS n FROM receipt_scans")
  assert.equal(after.rows[0].n, before.rows[0].n, "refused saves must not change the scan history")
})

test("a new upload replaces only its own account's active lookup data, and the scan history stays", { skip: skip || false }, async () => {
  const scanned = await pool.query("SELECT er.id AS shipment_id FROM expected_returns er WHERE er.tracking_id = $1 ORDER BY er.id", [TRACK.scan])
  const scannedShipment = Number(scanned.rows[0].shipment_id)

  // Second Myntra EJ file. It leaves out TRACK.gone, adds a fresh AWB that carries an FSN, and keeps the rest.
  const second = await upload(
    "Myntra EJ",
    [
      row({ trackingId: TRACK.scan, marketplace: "Myntra EJ", channelListingId: "SYN-EJ-D", sku: "SYN-EJ-D", orderLineId: "SYN-EJ-L4", qty: 2 }),
      row({ trackingId: TRACK.multi, marketplace: "Myntra EJ", channelListingId: "SYN-EJ-B", sku: "SYN-EJ-B", orderLineId: "SYN-EJ-L2" }),
      row({ trackingId: TRACK.multi, marketplace: "Myntra EJ", channelListingId: "SYN-EJ-C", sku: "SYN-EJ-C", orderLineId: "SYN-EJ-L3", qty: 2 }),
      row({
        trackingId: TRACK.fresh,
        marketplace: "Myntra EJ",
        channelListingId: "SYN-EJ-G",
        sku: "SYN-EJ-G",
        orderLineId: "SYN-EJ-L7",
        marketplaceSkuIdentifier: "SYN-FSN-1",
        marketplaceSkuIdentifierKind: "fsn",
      }),
      row({ trackingId: TRACK.concurrent, marketplace: "Myntra EJ", channelListingId: "SYN-EJ-F", sku: "SYN-EJ-F", orderLineId: "SYN-EJ-L6" }),
    ],
    "EJ-3",
  )
  assert.ok(second.supersededRows >= 4, "the earlier active rows are superseded, not deleted")

  const gone = await lookupShipment(pool, { tracking: TRACK.gone, marketplace: "Myntra EJ", shipmentId: null }, ALL_ACCOUNTS)
  assert.equal(gone.status, "not_found", "an AWB left out of the new file is no longer available")

  const fresh = await found(TRACK.fresh, "Myntra EJ")
  assert.equal(fresh.items[0].marketplaceSkuIdentifier, "SYN-FSN-1")

  const supersededGone = await pool.query(
    "SELECT id FROM expected_returns WHERE tracking_id = $1 AND lookup_status = 'superseded' ORDER BY id DESC LIMIT 1",
    [TRACK.gone],
  )
  await expectError(
    recordScan(pool, actor, {
      submission: submission(Number(supersededGone.rows[0].id), `${KEY_PREFIX}-SUPERSEDED`, [{ itemId: 1, receivedQty: 1, verified: true, issues: [] }]),
      photoCount: 0,
      hasVideo: false,
    }, ALL_ACCOUNTS),
    409,
    /no longer in the active lookup data/,
  )

  // The scan made before the replacement is still in the register, with its own snapshot.
  const history = await listRegister(pool, { tracking: TRACK.scan }, 1, 50, {}, ALL_ACCOUNTS)
  assert.ok(history.total >= 1)
  assert.ok(history.rows.every((line) => line.trackingId === TRACK.scan))
  const snapshot = await pool.query("SELECT tracking_id_snapshot FROM receipt_scans WHERE expected_return_id = $1", [scannedShipment])
  assert.equal(snapshot.rows[0].tracking_id_snapshot, TRACK.scan)
})

test("a failed upload rolls back, and the previous active lookup data stays in place", { skip: skip || false }, async () => {
  const before = await found(TRACK.fresh, "Myntra EJ")
  await assert.rejects(
    upload(
      "Myntra EJ",
      [row({ trackingId: `SYN-${run}-BROKEN`, marketplace: "Myntra EJ", channelListingId: "SYN-EJ-X", sku: "SYN-EJ-X", orderLineId: "SYN-EJ-LX", qty: 0 })],
      "EJ-BROKEN",
    ),
  )
  const after = await found(TRACK.fresh, "Myntra EJ")
  assert.equal(after.shipmentId, before.shipmentId, "the active row must be the same one as before the failed upload")
  const broken = await pool.query("SELECT COUNT(*)::int AS n FROM expected_returns WHERE tracking_id = $1", [`SYN-${run}-BROKEN`])
  assert.equal(broken.rows[0].n, 0, "nothing from the failed upload may remain")
  const staged = await pool.query("SELECT COUNT(*)::int AS n FROM expected_returns WHERE lookup_status = 'staging'")
  assert.equal(staged.rows[0].n, 0, "no staging rows may be left behind")
})

test("the register lists item rows with their issues, and the export matches the filters", { skip: skip || false }, async () => {
  const marketplace = await pool.query("SELECT id FROM marketplaces WHERE name = 'Myntra EJ'")
  const list = await listRegister(pool, { marketplaceId: Number(marketplace.rows[0].id), scannerId: actor.id }, 1, 200, {}, ALL_ACCOUNTS)
  assert.ok(list.total >= 3)
  assert.ok(list.rows.every((line) => line.scannedBy === "SYN Scanner"))
  assert.ok(list.rows.some((line) => line.issues.length > 0), "the partly received return must show its issue")

  const csv = await exportRegister(pool, { tracking: TRACK.multi }, ALL_ACCOUNTS)
  const lines = csv.trimEnd().split("\n")
  assert.equal(lines.length, 3, "one header and two item rows for the multi-line return")
  assert.match(lines[0], /"Return Received Sub Issue/)
  assert.ok(csv.includes(`"SYN-${run}-TKT-P"`))
})

// A return tracking row for one account, in a state the scan sync would change.
async function trackingRow(marketplace: string, tracking: string, order: string, line: string): Promise<number> {
  const result = await pool.query(
    `INSERT INTO return_tracking_records (marketplace_id, order_id, tracking_id, return_tracking_number,
       order_line_id, return_id, identity_key, return_type_normalized, effective_return_date, claim_eligibility_status)
     SELECT id, $2, $3, $3, $4, $2, 'R|' || $2 || '|' || $4, 'Customer Return', current_date, 'eligible_rnr'
     FROM marketplaces WHERE name = $1 RETURNING id, marketplace_id`,
    [marketplace, order, tracking, line],
  )
  await pool.query(`INSERT INTO return_tracking_awb_aliases (marketplace_id,alias_kind,raw_value,normalized,tracking_record_id)
    VALUES ($1,'return',$2,$2,$3)`, [result.rows[0].marketplace_id, tracking, result.rows[0].id])
  return Number(result.rows[0].id)
}

async function trackingState(id: number): Promise<Record<string, unknown>> {
  const result = await pool.query(
    `SELECT is_physically_received, physical_scan_id, physical_scanned_by, physical_outcome, first_receipt_at, updated_at
     FROM return_tracking_records WHERE id = $1`,
    [id],
  )
  return result.rows[0]
}

test("a return tracking sync error rolls back only the sync: the scan, its items and its audit row are kept", { skip: skip || false }, async (t) => {
  const tracking = `SYN-${run}-SAVEPOINT`
  await upload(
    "Myntra EJ",
    [row({ trackingId: tracking, orderId: `SYN-${run}-ORD-SP`, marketplace: "Myntra EJ", channelListingId: "SYN-EJ-SP", sku: "SYN-EJ-SP", orderLineId: "SYN-EJ-LSP" })],
    "EJ-SAVEPOINT",
  )
  const trackingId = await trackingRow("Myntra EJ", tracking, `SYN-${run}-ORD-SP`, "SYN-EJ-LSP")
  const shipment = await found(tracking, "Myntra EJ")
  const items = shipment.items.map((item) => ({ itemId: item.itemId, receivedQty: item.expectedQty, verified: true, issues: [] }))

  // Force the sync's UPDATE to fail with a real SQL error inside the scan's transaction.
  await pool.query(`
    CREATE OR REPLACE FUNCTION syn_fail_tracking_sync() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW.tracking_id LIKE 'SYN-%-SAVEPOINT' THEN RAISE EXCEPTION 'SYN forced tracking sync failure'; END IF;
      RETURN NEW;
    END $$`)
  await pool.query("DROP TRIGGER IF EXISTS syn_fail_tracking_sync ON return_tracking_records")
  await pool.query(
    "CREATE TRIGGER syn_fail_tracking_sync BEFORE UPDATE ON return_tracking_records FOR EACH ROW EXECUTE FUNCTION syn_fail_tracking_sync()",
  )
  const logged = t.mock.method(console, "error", () => undefined)
  let receipt: Awaited<ReturnType<typeof recordScan>>
  try {
    receipt = await recordScan(pool, actor, { submission: submission(shipment.shipmentId, `${KEY_PREFIX}-SAVEPOINT`, items), photoCount: 0, hasVideo: false }, ALL_ACCOUNTS)
  } finally {
    await pool.query("DROP TRIGGER IF EXISTS syn_fail_tracking_sync ON return_tracking_records")
    await pool.query("DROP FUNCTION IF EXISTS syn_fail_tracking_sync()")
  }
  assert.equal(logged.mock.callCount(), 1, "the sync error is still logged")
  assert.equal(receipt.replayed, false)

  const scanId = receipt.scan.id
  const scan = await pool.query("SELECT expected_return_id FROM receipt_scans WHERE id = $1", [scanId])
  assert.equal(Number(scan.rows[0]?.expected_return_id), shipment.shipmentId, "the scan is kept")
  const scanItems = await pool.query("SELECT COUNT(*)::int AS n FROM receipt_scan_items WHERE receipt_scan_id = $1", [scanId])
  assert.equal(scanItems.rows[0].n, items.length, "the scan's items are kept")
  const audit = await pool.query(
    "SELECT COUNT(*)::int AS n FROM register_audit_log WHERE action = 'scan.record' AND entity_type = 'receipt_scan' AND entity_id = $1",
    [String(scanId)],
  )
  assert.equal(audit.rows[0].n, 1, "the scan's audit row is kept")
  const state = await trackingState(trackingId)
  assert.equal(state.is_physically_received, false, "only the failed sync is rolled back")
})

test("one AWB in Myntra EJ and Myntra VB: a scan in one account leaves the other account's tracking row unchanged", { skip: skip || false }, async () => {
  const tracking = `SYN-${run}-TWIN`
  const order = `SYN-${run}-ORD-TWIN`
  await upload(
    "Myntra EJ",
    [row({ trackingId: tracking, orderId: order, marketplace: "Myntra EJ", channelListingId: "SYN-EJ-TW", sku: "SYN-EJ-TW", orderLineId: "SYN-EJ-LTW" })],
    "EJ-TWIN",
  )
  await upload(
    "Myntra VB",
    [row({ trackingId: tracking, orderId: order, marketplace: "Myntra VB", channelListingId: "SYN-VB-TW", sku: "SYN-VB-TW", orderLineId: "SYN-VB-LTW" })],
    "VB-TWIN",
  )
  const ejTracking = await trackingRow("Myntra EJ", tracking, order, "SYN-EJ-LTW")
  const vbTracking = await trackingRow("Myntra VB", tracking, order, "SYN-VB-LTW")
  const vbBefore = await trackingState(vbTracking)

  const shipment = await found(tracking, "Myntra EJ")
  const items = shipment.items.map((item) => ({ itemId: item.itemId, receivedQty: item.expectedQty, verified: true, issues: [] }))
  const receipt = await recordScan(pool, actor, { submission: submission(shipment.shipmentId, `${KEY_PREFIX}-TWIN`, items), photoCount: 0, hasVideo: false }, ALL_ACCOUNTS)

  const ej = await trackingState(ejTracking)
  assert.equal(ej.is_physically_received, true, "the scanned account's tracking row is reconciled")
  assert.equal(Number(ej.physical_scan_id), receipt.scan.id)
  assert.ok(ej.first_receipt_at, "the verified receipt is retained")
  assert.deepEqual(await trackingState(vbTracking), vbBefore, "the other account's row with the same AWB and order is unchanged")
})

test("the bench lookup reads no lookup table in full: every match rule has its index", { skip: skip || false }, async () => {
  const client = await pool.connect()
  try {
    await client.query("BEGIN")
    // These test tables are small, so the planner would read them in full anyway. With full reads switched off, a
    // rule that has no matching index still plans one (at a huge cost), which is what this check catches.
    await client.query("SET LOCAL enable_seqscan = off")
    const plans: [string, unknown[]][] = [
      [ACTIVE_MATCH_SQL, ["SYN-PLAN-0001", "", null, null]],
      [SCAN_MATCH_SQL, ["SYN-PLAN-0001", "", null]],
      ["SELECT listing_sku FROM product_master WHERE replace(lower(listing_sku), ' ', '') = ANY($1::text[])", [["syn-plan"]]],
    ]
    for (const [sql, params] of plans) {
      const plan = (await client.query(`EXPLAIN ${sql}`, params)).rows.map((row) => String(row["QUERY PLAN"])).join("\n")
      for (const table of ["expected_returns", "expected_return_items", "product_master"]) {
        assert.ok(!new RegExp(`Seq Scan on ${table}\\b`).test(plan), `the lookup reads ${table} in full:\n${plan}`)
      }
    }
  } finally {
    await client.query("ROLLBACK")
    client.release()
  }
})

test("persistence: a new connection and a second schema run keep every scan", { skip: skip || false }, async () => {
  const before = await listRegister(pool, { tracking: TRACK.multi }, 1, 50, {}, ALL_ACCOUNTS)
  await pool.end()
  const settings = connectionSettingsFor(rawUrl)
  pool = new pg.Pool({ connectionString: settings.connectionString, ssl: settings.ssl, connectionTimeoutMillis: 8000 })
  await applySchema(pool)
  const after = await listRegister(pool, { tracking: TRACK.multi }, 1, 50, {}, ALL_ACCOUNTS)
  assert.equal(after.total, before.total)
  assert.deepEqual(after.rows.map((line) => line.scanId), before.rows.map((line) => line.scanId))
})

// ---- Flipkart Open Box Delivery (OBD) remarks. The "OBD Remarks" column reaches upload_rows.row_data as obd_remarks.

const OBD = { damaged: `SYN-${run}-OBD-DMG`, blank: `SYN-${run}-OBD-BLANK`, fix: `SYN-${run}-OBD-FIX` }

function flipkartRow(trackingId: string, line: string, remarks: string): ParsedRow {
  return row({
    trackingId,
    marketplace: "Flipkart",
    channelListingId: `SYN-FK-${line}`,
    sku: `SYN-FK-${line}`,
    orderLineId: `SYN-FK-${run}-${line}`,
    raw: { tracking_id: trackingId, obd_remarks: remarks },
  })
}

async function obdColumns(scanId: number): Promise<{ check: string; remarks: string }> {
  const result = await pool.query("SELECT obd_check, obd_remarks_snapshot FROM receipt_scans WHERE id = $1", [scanId])
  return { check: String(result.rows[0].obd_check), remarks: String(result.rows[0].obd_remarks_snapshot) }
}

test("Flipkart OBD: lookup shows the remarks as uploaded, and the save stores the server's advisory check", { skip: skip || false }, async () => {
  // Production switches the ticket requirement off on every start; earlier checks here turned it on.
  await pool.query(
    "UPDATE receipt_issue_categories SET requires_ticket = false WHERE code IN ('missing_component', 'wrong_product', 'damaged_product')",
  )
  await upload(
    "Flipkart",
    [flipkartRow(OBD.damaged, "D1", "Damaged Product"), flipkartRow(OBD.blank, "B1", ""), flipkartRow(OBD.fix, "F1", "Missing Item")],
    "FK-OBD-1",
  )

  const damaged = await found(OBD.damaged, "Flipkart")
  assert.equal(damaged.obd.applicable, true)
  assert.equal(damaged.obd.remarks, "Damaged Product")
  assert.equal(damaged.obd.state, "recorded")
  assert.equal(damaged.obd.covers.damaged_product, true)
  assert.equal(damaged.obd.covers.wrong_product, false)

  const verified = await recordScan(pool, actor, {
    submission: submission(damaged.shipmentId, `${KEY_PREFIX}-OBD-DMG`, [
      { itemId: damaged.items[0].itemId, receivedQty: 1, verified: true, issues: [{ categoryCode: "damaged_product", subIssueId: null, qty: 1, ticketCode: "", notes: "" }] },
    ]),
    photoCount: 0,
    hasVideo: false,
  }, ALL_ACCOUNTS)
  assert.deepEqual(verified.obd, { check: "verified", remarks: "Damaged Product" })
  assert.deepEqual(await obdColumns(verified.scan.id), { check: "verified", remarks: "Damaged Product" })

  // Blank remarks: the issue is still recorded for review, but the scan is not OBD-backed.
  const blank = await found(OBD.blank, "Flipkart")
  assert.equal(blank.obd.state, "blank")
  const notRecorded = await recordScan(pool, actor, {
    submission: submission(blank.shipmentId, `${KEY_PREFIX}-OBD-BLANK`, [
      { itemId: blank.items[0].itemId, receivedQty: 1, verified: true, issues: [{ categoryCode: "wrong_product", subIssueId: null, qty: 1, ticketCode: "", notes: "" }] },
    ]),
    photoCount: 0,
    hasVideo: false,
  }, ALL_ACCOUNTS)
  assert.ok(notRecorded.scan.id > 0)
  assert.equal(notRecorded.scan.outcome, "issue")
  assert.equal(notRecorded.obd.check, "not_recorded")
  const audit = await pool.query(
    "SELECT details->>'obdCheck' AS obd FROM register_audit_log WHERE action = 'scan.record' AND entity_id = $1",
    [String(notRecorded.scan.id)],
  )
  assert.equal(audit.rows[0]?.obd, "not_recorded")
})

test("Flipkart OBD: a bench correction re-checks the issues, and a later upload never changes a saved scan's remarks", { skip: skip || false }, async () => {
  const fix = await found(OBD.fix, "Flipkart")
  const key = `${KEY_PREFIX}-OBD-FIX`
  const itemId = fix.items[0].itemId
  const clear = await recordScan(pool, actor, {
    submission: submission(fix.shipmentId, key, [{ itemId, receivedQty: 1, verified: true, issues: [] }]),
    photoCount: 0,
    hasVideo: false,
  }, ALL_ACCOUNTS)
  assert.equal(clear.obd.check, "not_applicable", "a clear scan has nothing to check")
  assert.equal(clear.obd.remarks, "Missing Item")

  const sub = await pool.query(
    `INSERT INTO missing_component_options (label, active, sort_order, category_code)
     VALUES ($1, true, 901, 'missing_component') RETURNING id`,
    [`SYN-OBD-SUB-${run}`],
  )
  const missing = (subIssueId: number) =>
    submission(fix.shipmentId, key, [
      { itemId, receivedQty: 0, verified: true, issues: [{ categoryCode: "missing_component", subIssueId, qty: 1, ticketCode: "", notes: "" }] },
    ])
  const corrected = await correctScanIssue(pool, actor, missing(Number(sub.rows[0].id)), ALL_ACCOUNTS)
  assert.equal(corrected.scan.id, clear.scan.id, "a correction keeps the same scan")
  assert.equal(corrected.obd.check, "verified")

  const mismatch = await correctScanIssue(pool, actor, submission(fix.shipmentId, key, [
    { itemId, receivedQty: 1, verified: true, issues: [{ categoryCode: "damaged_product", subIssueId: null, qty: 1, ticketCode: "", notes: "" }] },
  ]), ALL_ACCOUNTS)
  assert.equal(mismatch.obd.check, "mismatch")

  // A new Flipkart file with other remarks: saved scans keep the remarks of the file they were matched against.
  await upload(
    "Flipkart",
    [flipkartRow(OBD.damaged, "D1", "NoIssues"), flipkartRow(OBD.fix, "F1", "NoIssues")],
    "FK-OBD-2",
  )
  const damagedScan = await pool.query(
    "SELECT rs.id FROM receipt_scans rs JOIN expected_returns er ON er.id = rs.expected_return_id WHERE er.tracking_id = $1",
    [OBD.damaged],
  )
  assert.deepEqual(await obdColumns(Number(damagedScan.rows[0].id)), { check: "verified", remarks: "Damaged Product" })
  const again = await correctScanIssue(pool, actor, missing(Number(sub.rows[0].id)), ALL_ACCOUNTS)
  assert.deepEqual(again.obd, { check: "verified", remarks: "Missing Item" })

  const reverted = await correctScanIssue(pool, actor, submission(fix.shipmentId, key, [{ itemId, receivedQty: 1, verified: true, issues: [] }]), ALL_ACCOUNTS)
  assert.equal(reverted.obd.check, "not_applicable")
})

test("volume: two workstations scan the same 1,000 returns at once; each return is saved exactly once", { skip: skip || false }, async () => {
  const COUNT = 1000
  const awbs = Array.from({ length: COUNT }, (_, index) => `SYN-${run}-VOL-${String(index).padStart(4, "0")}`)
  await upload(
    "Ajio",
    awbs.map((trackingId, index) =>
      row({ trackingId, marketplace: "Ajio", channelListingId: `SYN-VOL-${index}`, sku: `SYN-VOL-${index}`, orderLineId: `SYN-VOL-${run}-${index}` }),
    ),
    "AJ-VOL",
  )
  const second = await pool.query(
    `INSERT INTO users (initials, name, email, password_hash, role, sidebar_label, has_all_marketplaces)
     VALUES ('S2', 'SYN Scanner 2', $1, 'SYN-HASH', 'Scanner', 'Scanner', true)
     RETURNING id`,
    [`syn-scanner-2-${run}@example.test`],
  )
  const benches: Actor[] = [actor, { id: Number(second.rows[0].id), name: "SYN Scanner 2" }]
  // Each save holds one connection and reads its receipt on a second one, so the pool has room for every bench.
  const settings = connectionSettingsFor(rawUrl)
  const wide = new pg.Pool({ connectionString: settings.connectionString, ssl: settings.ssl, connectionTimeoutMillis: 15000, max: 24 })
  const tally = { saved: 0, replayed: 0, duplicateLookup: 0, alreadyReceived: 0, other: [] as string[] }
  async function bench(scanner: Actor, benchNo: number) {
    let next = 0
    const worker = async () => {
      while (next < awbs.length) {
        const tracking = awbs[next++]
        try {
          const looked = await lookupShipment(wide, { tracking, marketplace: "Ajio", shipmentId: null }, ALL_ACCOUNTS, scanner)
          if (looked.status === "duplicate") {
            tally.duplicateLookup += 1
            continue
          }
          if (looked.status !== "found") throw new Error(`lookup ${looked.status}`)
          const items = looked.shipment.items.map((item) => ({ itemId: item.itemId, receivedQty: item.expectedQty, verified: true, issues: [] }))
          const receipt = await recordScan(wide, scanner, {
            submission: submission(looked.shipment.shipmentId, `${KEY_PREFIX}-VOL-${benchNo}-${tracking.slice(-4)}`, items),
            photoCount: 0,
            hasVideo: false,
          }, ALL_ACCOUNTS)
          if (receipt.replayed) tally.replayed += 1
          else tally.saved += 1
        } catch (error) {
          if (error instanceof ServiceError && error.status === 409 && /already been received/.test(error.message)) tally.alreadyReceived += 1
          else tally.other.push(`${tracking}: ${String(error)}`)
        }
      }
    }
    await Promise.all(Array.from({ length: 4 }, worker))
  }
  try {
    await Promise.all(benches.map((scanner, index) => bench(scanner, index + 1)))
  } finally {
    await wide.end()
  }
  assert.deepEqual(tally.other, [], "no save may fail with anything but a duplicate refusal")
  assert.equal(tally.saved, COUNT, "every return is saved once")
  assert.equal(tally.replayed, 0)
  assert.equal(tally.duplicateLookup + tally.alreadyReceived, COUNT, "every second attempt is refused as a duplicate")
  const perReturn = await pool.query(
    `SELECT COUNT(*)::int AS returns, COALESCE(MAX(n), 0)::int AS most
     FROM (SELECT er.id, COUNT(rs.id) AS n FROM expected_returns er
           LEFT JOIN receipt_scans rs ON rs.expected_return_id = er.id
           WHERE er.tracking_id = ANY($1::text[]) GROUP BY er.id) counts
     WHERE n = 1`,
    [awbs],
  )
  assert.equal(perReturn.rows[0].returns, COUNT, "exactly one scan per return")
  assert.equal(perReturn.rows[0].most, 1)
})
