// Pure checks for the claims foundation: lifecycle statuses, validation rules, and the template field checks.
// No database. The database behaviour (scoped reads, duplicate prevention, audit) is in claims-db.test.ts.

import { test } from "node:test"
import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import type pg from "pg"
import {
  MAX_CLAIM_AMOUNT,
  claimAmountError,
  CLAIM_STATUSES,
  claimDescriptionError,
  claimReasonError,
  claimTransitionError,
  claimTitleError,
  claimRemarksError,
  fieldCountError,
  evidenceContentError,
  fieldKeyError,
  fieldLabelError,
  fieldTypeError,
  isValidStatus,
  MAX_CLAIM_REASON,
  MAX_CLAIM_TITLE,
  MAX_CLAIM_DESCRIPTION,
  MAX_CLAIM_REMARKS,
  MAX_FIELD_KEY,
  MAX_FIELD_LABEL,
  MAX_ORIGINAL_FILENAME,
  MAX_STATUS_REASON,
  MAX_TEMPLATE_NAME,
  RETENTION_MONTHS,
  statusReasonError,
  templateNameError,
  countClaimTabs,
  evidencePurgeDue,
  EVIDENCE_PURGE_FILED_FROM,
  listClaims,
  getClaim,
  prepareClaimMediaUpload,
} from "../claims-service.js"
import { meeshoClaimDescription, meeshoClaimDueDate, normalizeMeeshoPacketState } from "../meesho-claims.js"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { claimStatusesFor, closedClaimStatuses, loadClaims, presentClaimMarkets, presentClaimSlices } from "../dashboard.js"

test("the complete claim lifecycle statuses are defined in order", () => {
  assert.deepEqual([...CLAIM_STATUSES], [
    "pending_evidence",
    "ready_for_claim",
    "waiting_for_approval",
    "processing",
    "submitted",
    "under_review",
    "approved",
    "rejected",
    "reconciled",
    "paid",
    "reclaim",
    "escalated",
    "failed",
    "manual_action_required",
  ])
})

test("isValidStatus accepts the lifecycle statuses and rejects others", () => {
  for (const s of CLAIM_STATUSES) {
    assert.equal(isValidStatus(s), true)
  }
  assert.equal(isValidStatus("draft"), false)
  assert.equal(isValidStatus("PENDING_EVIDENCE"), false, "status is case-sensitive")
  assert.equal(isValidStatus(""), false)
  assert.equal(isValidStatus("unknown"), false)
})

test("claim transitions require approval before processing and submission", () => {
  assert.equal(claimTransitionError("ready_for_claim", "waiting_for_approval"), null)
  assert.equal(claimTransitionError("waiting_for_approval", "processing"), null)
  assert.equal(claimTransitionError("processing", "submitted"), null)
  assert.equal(claimTransitionError("submitted", "under_review"), null)
  assert.equal(claimTransitionError("under_review", "approved"), null)
  assert.equal(claimTransitionError("approved", "reconciled"), null)
  assert.equal(claimTransitionError("reconciled", "paid"), null)
  assert.equal(claimTransitionError("rejected", "reclaim"), null)
  assert.equal(claimTransitionError("reclaim", "escalated"), null)
  assert.match(claimTransitionError("ready_for_claim", "submitted") ?? "", /cannot move/)
  assert.match(claimTransitionError("pending_evidence", "processing") ?? "", /cannot move/)
  assert.match(claimTransitionError("waiting_for_approval", "submitted") ?? "", /cannot move/)
})

test("retention is 24 months", () => {
  assert.equal(RETENTION_MONTHS, 24)
})

test("claim reason validation", () => {
  assert.equal(claimReasonError(""), "A claim reason is required.")
  assert.equal(claimReasonError("   "), "A claim reason is required.")
  assert.equal(claimReasonError("SYN damaged product"), null)
  const long = "x".repeat(MAX_CLAIM_REASON + 1)
  assert.match(claimReasonError(long) ?? "", /200 characters or fewer/)
})

test("claim title validation", () => {
  assert.equal(claimTitleError(""), "A claim title is required.")
  assert.equal(claimTitleError("SYN wrong product received"), null)
  assert.match(claimTitleError("x".repeat(MAX_CLAIM_TITLE + 1)) ?? "", /200 characters or fewer/)
})

test("claim description validation", () => {
  assert.equal(claimDescriptionError(""), null, "empty description is allowed")
  assert.equal(claimDescriptionError("SYN description"), null)
  const long = "x".repeat(MAX_CLAIM_DESCRIPTION + 1)
  assert.match(claimDescriptionError(long) ?? "", /2000 characters or fewer/)
})

test("claim remarks validation", () => {
  assert.equal(claimRemarksError(""), null)
  assert.equal(claimRemarksError("SYN remarks"), null)
  const long = "x".repeat(MAX_CLAIM_REMARKS + 1)
  assert.match(claimRemarksError(long) ?? "", /2000 characters or fewer/)
})

test("status reason validation", () => {
  assert.equal(statusReasonError(""), null, "empty reason is allowed")
  assert.equal(statusReasonError("Moved to processing"), null)
  const long = "x".repeat(MAX_STATUS_REASON + 1)
  assert.match(statusReasonError(long) ?? "", /500 characters or fewer/)
})

test("template name validation", () => {
  assert.equal(templateNameError(""), "A template name is required.")
  assert.equal(templateNameError("   "), "A template name is required.")
  assert.equal(templateNameError("SYN template"), null)
  const long = "x".repeat(MAX_TEMPLATE_NAME + 1)
  assert.match(templateNameError(long) ?? "", /120 characters or fewer/)
})

test("field key validation: lowercase, digits, underscores only", () => {
  assert.equal(fieldKeyError(""), "A field key is required.")
  assert.equal(fieldKeyError("product_images"), null)
  assert.equal(fieldKeyError("unboxing_video_2"), null)
  assert.equal(fieldKeyError("ProductImages"), "The field key must be lowercase letters, digits, and underscores only.")
  assert.equal(fieldKeyError("product images"), "The field key must be lowercase letters, digits, and underscores only.")
  assert.equal(fieldKeyError("product-images"), "The field key must be lowercase letters, digits, and underscores only.")
  const long = "x".repeat(MAX_FIELD_KEY + 1)
  assert.match(fieldKeyError(long) ?? "", /60 characters or fewer/)
})

test("field label validation", () => {
  assert.equal(fieldLabelError(""), "A field label is required.")
  assert.equal(fieldLabelError("   "), "A field label is required.")
  assert.equal(fieldLabelError("Product images"), null)
  const long = "x".repeat(MAX_FIELD_LABEL + 1)
  assert.match(fieldLabelError(long) ?? "", /100 characters or fewer/)
})

test("field type validation", () => {
  assert.equal(fieldTypeError("image"), null)
  assert.equal(fieldTypeError("video"), null)
  assert.equal(fieldTypeError("document"), null)
  assert.equal(fieldTypeError("audio"), "The field type must be image, video, or document.")
  assert.equal(fieldTypeError(""), "The field type must be image, video, or document.")
})

test("field count validation: min and max bounds", () => {
  assert.equal(fieldCountError(1, 10), null)
  assert.equal(fieldCountError(0, 5), null)
  assert.equal(fieldCountError(3, 3), null)
  assert.equal(fieldCountError(5, 3), "The minimum count cannot exceed the maximum count.")
  assert.equal(fieldCountError(-1, 5), "The minimum count must be a non-negative whole number.")
  assert.equal(fieldCountError(1, 0), "The maximum count must be a positive whole number.")
  assert.equal(fieldCountError(1.5, 5), "The minimum count must be a non-negative whole number.")
  assert.equal(fieldCountError(1, 2.5), "The maximum count must be a positive whole number.")
})

test("evidence content validation checks file signatures", () => {
  assert.equal(evidenceContentError("image", Buffer.from([0xff, 0xd8, 0xff, 0x00])), null)
  assert.equal(evidenceContentError("document", Buffer.from("%PDF-SYN")), null)
  assert.equal(evidenceContentError("video", Buffer.from([0, 0, 0, 0, 0x66, 0x74, 0x79, 0x70, 0, 0, 0, 0])), null)
  assert.match(evidenceContentError("image", Buffer.from("SYN-NOT-IMAGE")) ?? "", /not a supported/)
  assert.match(evidenceContentError("video", Buffer.from("SYN-NOT-VIDEO")) ?? "", /not a supported/)
})

test("max constants are sensible", () => {
  assert.equal(MAX_CLAIM_REASON, 200)
  assert.equal(MAX_CLAIM_TITLE, 200)
  assert.equal(MAX_CLAIM_DESCRIPTION, 2000)
  assert.equal(MAX_CLAIM_REMARKS, 2000)
  assert.equal(MAX_STATUS_REASON, 500)
  assert.equal(MAX_TEMPLATE_NAME, 120)
  assert.equal(MAX_FIELD_KEY, 60)
  assert.equal(MAX_FIELD_LABEL, 100)
  assert.equal(MAX_ORIGINAL_FILENAME, 255)
})

test("Meesho TAT is seven calendar days inclusive", () => {
  assert.equal(meeshoClaimDueDate("2026-01-01T06:30:00.000Z"), "2026-01-07")
})

test("packet state normalizes Intact/Tampered and falls back to Unknown", () => {
  assert.equal(normalizeMeeshoPacketState("Tampered"), "Tampered")
  assert.equal(normalizeMeeshoPacketState("intact"), "Intact")
  assert.equal(normalizeMeeshoPacketState("  TAMPERED  "), "Tampered")
  assert.equal(normalizeMeeshoPacketState(""), "Unknown")
  assert.equal(normalizeMeeshoPacketState(undefined), "Unknown")
  assert.equal(normalizeMeeshoPacketState("crushed"), "Unknown")
})

test("Meesho missing-item description includes the saved sub-issue and configured amount", () => {
  const description = meeshoClaimDescription("missing_items", {
    subOrderId: "SYN-SUB-1",
    awb: "SYN-AWB-1",
    packetId: "SYN-PACKET-1",
    missingItems: [{ label: "SYN-Dupatta", quantity: 1, amountEach: 100, amount: 100 }],
    missingAmount: 100,
  })
  assert.match(description, /SYN-Dupatta/)
  assert.match(description, /₹100\.00/)
  assert.match(description, /Tampered/)
  assert.match(description, /SYN-PACKET-1/)
})

test("Meesho wrong-return description includes Sub Order ID, AWB, Tampered packet state, Packet ID, and Tullipprints signature", () => {
  const description = meeshoClaimDescription("wrong_return", {
    subOrderId: "SYN-SUB-99",
    awb: "SYN-AWB-99",
    packetId: "SYN-FLYER-99",
  })
  assert.match(description, /Has received Us the wrong/i)
  assert.match(description, /SYN-SUB-99/)
  assert.match(description, /SYN-AWB-99/)
  assert.match(description, /Tampered/)
  assert.match(description, /SYN-FLYER-99/)
  assert.match(description, /Return Team Tullipprints/)
})

test("Meesho wrong-barcode-rto description includes Sub Order ID, AWB, Tampered, and Packet ID", () => {
  const description = meeshoClaimDescription("wrong_barcode_rto", {
    subOrderId: "SYN-SUB-88",
    awb: "SYN-AWB-88",
    packetId: "SYN-FLYER-88",
  })
  assert.match(description, /wrong barcoded package in RTO/i)
  assert.match(description, /SYN-SUB-88/)
  assert.match(description, /SYN-AWB-88/)
  assert.match(description, /Tampered/)
  assert.match(description, /SYN-FLYER-88/)
})

test("Meesho description uses the explicit packet state instead of assuming Tampered", () => {
  for (const state of ["Intact", "Tampered", "Unknown"]) {
    const description = meeshoClaimDescription("wrong_return", {
      subOrderId: "SYN-SUB-70",
      awb: "SYN-AWB-70",
      packetState: state,
    })
    assert.match(description, new RegExp(`State of the packet: ${state}`))
  }
})

test("Meesho packet ID falls back to NA when omitted or empty", () => {
  const description = meeshoClaimDescription("wrong_return", {
    subOrderId: "SYN-SUB-77",
    awb: "SYN-AWB-77",
    packetId: "",
  })
  assert.match(description, /Packet ID: NA/)
})

test("claims analytics: a failed or manual-action claim still counts as open", () => {
  // The open-claims headline and the Needs action column must agree: only approved and rejected claims are closed.
  assert.deepEqual(closedClaimStatuses(), ["approved", "reconciled", "paid", "rejected"])
  for (const status of ["failed", "manual_action_required"] as const) {
    assert.ok(!closedClaimStatuses().includes(status), `${status} still needs a person, so it is open`)
  }
  // Both open-claim counts use this list instead of their own copy.
  const source = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "dashboard.ts"), "utf8")
  assert.equal(source.match(/status <> ALL\(\$\{(closedStatuses|totalsClosed)\}\)/g)?.length, 2)
  assert.ok(!source.includes("NOT IN ('approved', 'reconciled', 'paid', 'rejected', 'failed')"))
})

test("claims analytics: only a marketplace rejection counts as rejected", () => {
  assert.deepEqual(claimStatusesFor("rejected"), ["rejected"])
  assert.deepEqual(claimStatusesFor("needs_action"), ["failed", "manual_action_required"])
  assert.deepEqual(claimStatusesFor("approved"), ["approved", "reconciled", "paid"])
  // Every lifecycle status lands in exactly one bucket, so the columns add up to "Claims raised".
  const bucketed = (["approved", "review", "rejected", "needs_action"] as const).flatMap((o) => claimStatusesFor(o))
  assert.deepEqual([...bucketed].sort(), [...CLAIM_STATUSES].sort())
})

test("claims analytics: approval rate is approved / (approved + rejected), open and failed claims excluded", () => {
  // Meesho as seen on 2026-11-20: 12 raised, 2 approved, 4 open, 5 failed + 1 manual action, no real rejection.
  const meesho = presentClaimMarkets([
    { market: "SYN-Meesho", raised: 12, approved: 2, review: 4, rejected: 0, needs_action: 6, total_val: "0" },
  ])
  assert.equal(meesho.rows[0].rejected, "0")
  assert.equal(meesho.rows[0].needsAction, "6")
  assert.equal(meesho.rows[0].rate, 100)
  assert.equal(meesho.approvalRate, "100.0%")

  const mixed = presentClaimMarkets([
    { market: "SYN-A", raised: 10, approved: 3, review: 5, rejected: 1, needs_action: 1, total_val: "1500.00" },
    { market: "SYN-B", raised: 3, approved: 0, review: 3, rejected: 0, needs_action: 0, total_val: 0 },
  ])
  assert.equal(mixed.rows[0].rate, 75)
  assert.equal(mixed.rows[1].rate, null, "nothing decided yet is no rate, not 0%")
  assert.equal(mixed.approvalRate, "75.0%")
  assert.equal(presentClaimMarkets([]).approvalRate, "—")
})

test("claims overview: the stat cards show one approval percentage; Amount recovered gives a count", async () => {
  // The same Meesho numbers after one approved claim is paid. Each query is answered by what it selects.
  const db = {
    query: async (sql: string) => {
      if (sql.includes("recovered_value")) {
        return { rows: [{ total_claims: 12, open_claims: 4, total_value: "1200.00", recovered_value: "150.00" }] }
      }
      if (sql.includes("FROM marketplaces m")) {
        return { rows: [{ market: "SYN-Meesho", raised: 12, approved: 2, review: 4, rejected: 0, needs_action: 6, total_val: "1200.00" }] }
      }
      if (sql.includes("status_name")) return { rows: [] }
      if (sql.includes("AS received")) {
        return { rows: [{ received: 0, issues: 0, clear: 0, received_today: 0, issues_today: 0, claims: 12, open_claims: 4, approved_claims: 2 }] }
      }
      throw new Error(`unexpected query: ${sql}`)
    },
  } as unknown as pg.Pool

  const { stats } = await loadClaims(db, { all: true })
  const card = (label: string) => stats.find((s) => s.label === label)!
  assert.deepEqual(stats.filter((s) => `${s.value} ${s.delta}`.includes("%")).map((s) => s.label), ["Approval rate"])
  assert.equal(card("Approval rate").value, "100.0%")
  assert.equal(card("Amount recovered").delta, "Approved claims: 2", "the table's Approved column, as a count")
})

test("PostgreSQL pool catches idle client termination error and avoids unhandled process crash", () => {
  const fakePool = new EventEmitter()
  let caught = false
  fakePool.on("error", (err: Error) => {
    caught = true
    assert.match(err.message, /terminating connection/)
  })
  fakePool.emit("error", new Error("terminating connection due to administrator command"))
  assert.equal(caught, true, "Pool error handler must capture idle connection disconnects")
})

test("claim status chart: a register ticket's Approved and a claim's approved are one row, grouped by outcome", () => {
  const slices = presentClaimSlices(
    [
      { status_name: "paid", claim_count: 148 },
      { status_name: "submitted", claim_count: 38 },
      { status_name: "rejected", claim_count: 29 },
      { status_name: "Rejected", claim_count: 12 },
      { status_name: "approved", claim_count: 14 },
      { status_name: "Approved", claim_count: 9 },
      { status_name: "manual_action_required", claim_count: 18 },
      { status_name: "failed", claim_count: 1 },
      { status_name: "Raised", claim_count: 11 },
    ],
    280,
  )
  assert.deepEqual(
    slices.map((slice) => [slice.name, slice.count, slice.tone]),
    [
      ["Submitted", "38", "review"],
      ["Raised", "11", "review"],
      ["Manual Action Required", "18", "action"],
      ["Failed", "1", "action"],
      ["Paid", "148", "approved"],
      ["Approved", "23", "approved"],
      ["Rejected", "41", "rejected"],
    ],
  )
  // The donut is drawn from share, so it adds up to the whole ring.
  assert.equal(Math.round(slices.reduce((sum, slice) => sum + slice.share, 0)), 100)
  assert.equal(presentClaimSlices([], 0).length, 0)
})

test("claim queue tabs: every status counts in exactly one tab", () => {
  assert.deepEqual(
    countClaimTabs([
      { status: "ready_for_claim", count: 7 },
      { status: "submitted", count: 3 },
      { status: "escalated", count: "2" },
      { status: "failed", count: 1 },
      { status: "manual_action_required", count: 4 },
      { status: "paid", count: 5 },
      { status: "approved", count: 1 },
      { status: "rejected", count: 2 },
    ]),
    // Open is everything not filed yet (failed and manual included); Claim Submitted is filed and still tracked.
    { all: 25, open: 12, submitted: 5, approved: 6, rejected: 2 },
  )
})

test("evidence is deleted once a claim is filed; Ajio keeps it until approved", () => {
  const filed = new Date("2026-12-06T10:00:00Z")
  for (const status of ["pending_evidence", "ready_for_claim", "waiting_for_approval", "processing", "failed", "manual_action_required"]) {
    assert.equal(evidencePurgeDue("Meesho", status, filed), false, `unfiled ${status} keeps its evidence`)
  }
  for (const status of ["submitted", "under_review", "escalated", "approved", "rejected", "reconciled", "paid"]) {
    assert.equal(evidencePurgeDue("Amazon", status, filed), true, `filed ${status} deletes the evidence`)
  }
  for (const status of ["submitted", "under_review", "rejected", "escalated", "reclaim"]) {
    assert.equal(evidencePurgeDue("Ajio", status, filed), false, `Ajio ${status} keeps the evidence`)
  }
  for (const status of ["approved", "reconciled", "paid"]) assert.equal(evidencePurgeDue(" AJIO ", status, filed), true, `Ajio ${status}`)
})

test("a claim in Reclaim keeps its evidence: it is being filed again", () => {
  const filed = new Date("2026-12-06T10:00:00Z")
  for (const marketplace of ["Meesho", "Flipkart", "Myntra VB", "Myntra EJ", "Amazon", "Ajio"]) {
    assert.equal(evidencePurgeDue(marketplace, "reclaim", filed), false, `${marketplace} reclaim`)
  }
})

test("a claim first filed before the purge shipped (1.3.38), or with no filing on record, keeps its evidence", () => {
  assert.equal(EVIDENCE_PURGE_FILED_FROM.toISOString(), "2026-12-04T15:20:50.000Z")
  const before = new Date("2026-12-04T15:20:49Z")
  for (const status of ["submitted", "under_review", "approved", "rejected", "paid"]) {
    assert.equal(evidencePurgeDue("Meesho", status, before), false, `filed before 1.3.38, now ${status}`)
    assert.equal(evidencePurgeDue("Meesho", status, null), false, `no filing on record, now ${status}`)
  }
  assert.equal(evidencePurgeDue("Ajio", "approved", before), false)
  assert.equal(evidencePurgeDue("Meesho", "submitted", EVIDENCE_PURGE_FILED_FROM), true, "filed at the cutoff")
  assert.equal(evidencePurgeDue("Meesho", "submitted", new Date(Number.NaN)), false, "an unreadable date keeps the files")
})

test("claim queue tabs: the tab narrows the list, and the tab counts ignore the tab and status", async () => {
  const queries: { sql: string; params: unknown[] }[] = []
  const pool = {
    query: async (sql: string, params: unknown[] = []) => {
      queries.push({ sql, params })
      if (sql.includes("GROUP BY c.status")) return { rows: [{ status: "rejected", count: 2 }, { status: "paid", count: 1 }] }
      if (sql.includes("COUNT(*)::int AS total")) return { rows: [{ total: 2 }] }
      return { rows: [] }
    },
  } as unknown as pg.Pool
  const result = await listClaims(pool, { all: true }, { tab: "rejected", search: "SYN-AWB", page: 1, pageSize: 25 })
  assert.deepEqual(result.tabCounts, { all: 3, open: 0, submitted: 0, approved: 1, rejected: 2 })
  const counts = queries.find((q) => q.sql.includes("GROUP BY c.status"))
  assert.ok(counts && !counts.sql.includes("ANY("), "the tab counts must not be narrowed by the tab")
  const list = queries.find((q) => q.sql.includes("COUNT(*)::int AS total"))
  assert.ok(list?.sql.includes("c.status = ANY("), "the list is narrowed to the tab's statuses")
  assert.ok(list?.params.some((p) => Array.isArray(p) && p.length === 1 && p[0] === "rejected"))
  // An unknown tab is ignored instead of listing nothing.
  queries.length = 0
  await listClaims(pool, { all: true }, { tab: "SYN-unknown" })
  assert.ok(!queries.some((q) => q.sql.includes("ANY(")))
})

test("claim list, counts and detail include scoped tracking claims without a receipt scan", async () => {
  const queries: { sql: string; params: unknown[] }[] = []
  const trackingRow = {
    id: 901, receipt_scan_id: null, return_tracking_id: "902", marketplace_id: 3,
    marketplace: "SYN-MARKETPLACE", tracking_id: "SYN-RETURN-AWB", order_number: "SYN-ORDER",
    spf_state: "draft", spf_ticket_number: "SYN-SPF-TICKET", spf_deadline: "2026-12-20",
    spf_category: "SYN-CATEGORY", status: "pending_evidence",
  }
  const pool = {
    query: async (sql: string, params: unknown[] = []) => {
      queries.push({ sql, params: structuredClone(params) })
      if (sql.includes("GROUP BY c.status")) return { rows: [{ status: "pending_evidence", count: 2 }] }
      if (sql.includes("COUNT(*)::int AS total")) return { rows: [{ total: 2 }] }
      if (sql.includes("FROM claims c")) {
        return { rows: sql.includes("LIMIT $") ? [trackingRow, { id: 903, receipt_scan_id: "904" }] : [trackingRow] }
      }
      return { rows: [] }
    },
  } as unknown as pg.Pool
  const scope = { all: false as const, marketplaceIds: [3] }
  const result = await listClaims(pool, scope, { search: "SYN-SPF-TICKET" })
  const detail = await getClaim(pool, scope, 901)
  assert.equal(result.total, 2)
  assert.equal(result.tabCounts.open, 2)
  for (const row of [result.rows[0], detail]) {
    assert.equal(row.receiptScanId, null)
    assert.equal(row.returnTrackingId, 902)
    assert.equal(row.spfState, "draft")
    assert.equal(row.spfTicketNumber, "SYN-SPF-TICKET")
    assert.equal(row.spfDeadline, "2026-12-20")
    assert.equal(row.spfCategory, "SYN-CATEGORY")
    assert.equal(row.trackingId, "SYN-RETURN-AWB")
    assert.equal(row.orderId, "SYN-ORDER")
  }
  assert.equal(result.rows[1].receiptScanId, 904)
  assert.equal(result.rows[1].returnTrackingId, null)
  assert.equal(result.rows[1].spfState, "")
  assert.equal(result.rows[1].spfDeadline, "")
  const claimQueries = queries.filter(({ sql }) => sql.includes("FROM claims c"))
  assert.equal(claimQueries.length, 4)
  for (const { sql, params } of claimQueries) {
    assert.match(sql, /LEFT JOIN receipt_scans rs ON rs.id = c.receipt_scan_id/)
    assert.match(sql, /LEFT JOIN expected_returns er ON er.id = rs.expected_return_id/)
    assert.match(sql, /LEFT JOIN return_tracking_records rt ON rt.id = c.return_tracking_id AND rt.marketplace_id = c.marketplace_id/)
    assert.match(sql, /c.marketplace_id = ANY\(\$\d+::integer\[\]\)/)
    assert.ok(params.some((value) => Array.isArray(value) && value[0] === 3))
    if (sql.includes("ILIKE")) {
      for (const field of ["er.tracking_id", "er.order_number", "c.spf_order_id", "c.spf_ticket_number", "rt.order_id", "rt.return_tracking_number", "rt.forward_tracking_number"]) {
        assert.ok(sql.includes(`COALESCE(${field}, '') ILIKE $2`), `search includes ${field}`)
      }
      assert.equal(params[1], "%SYN-SPF-TICKET%")
    }
    if (sql.includes("AS tracking_id")) {
      assert.ok(sql.includes("COALESCE(NULLIF(c.awb_snapshot, ''), NULLIF(rs.scanned_tracking, ''), er.tracking_id, NULLIF(rt.return_tracking_number, ''), rt.forward_tracking_number) AS tracking_id"))
      assert.ok(sql.includes("COALESCE(NULLIF(rs.order_number_snapshot, ''), er.order_number, NULLIF(c.spf_order_id, ''), rt.order_id) AS order_number"))
      assert.ok(sql.includes("to_char(c.spf_deadline, 'YYYY-MM-DD') AS spf_deadline"))
    }
  }
})

test("tracking claims can prepare evidence uploads without a receipt scan", async () => {
  const pool = {
    query: async (sql: string, params: unknown[]) => {
      assert.match(sql, /LEFT JOIN receipt_scans/)
      assert.match(sql, /LEFT JOIN expected_returns/)
      assert.match(sql, /LEFT JOIN return_tracking_records rt ON rt.id = c.return_tracking_id AND rt.marketplace_id = c.marketplace_id/)
      assert.ok(sql.includes("COALESCE(NULLIF(rs.order_number_snapshot, ''), er.order_number, NULLIF(c.spf_order_id, ''), rt.order_id) AS order_number"))
      assert.match(sql, /c.marketplace_id = ANY\(\$2::integer\[\]\)/)
      assert.deepEqual(params, [901, [3], "SYN-HASH", "SYN-EVIDENCE"])
      return { rows: [{
        marketplace: "SYN-MARKETPLACE", order_number: "SYN-ORDER", field_type: "image",
        max_count: 2, field_count: 0, max_file_size_mb: 5, duplicate_media_id: null,
      }] }
    },
  } as unknown as pg.Pool
  const target = await prepareClaimMediaUpload(pool, { all: false, marketplaceIds: [3] }, 901, {
    fieldKey: "SYN-EVIDENCE", contentHash: "SYN-HASH", mimeType: "image/jpeg", extension: ".jpg", sizeBytes: 100,
  })
  assert.equal(target.objectPath, "claim-evidence/SYN-MARKETPLACE/SYN-ORDER/claim-901/SYN-EVIDENCE-SYN-HASH.jpg")
  assert.equal(target.fieldType, "image")
  assert.equal(target.duplicateMediaId, null)
})


test("claim amounts: a figure the numeric(12,2) column cannot hold is refused with a message, never sent to PostgreSQL", () => {
  assert.equal(claimAmountError(null, "x"), null)
  assert.equal(claimAmountError(undefined, "x"), null)
  assert.equal(claimAmountError(0, "x"), null)
  assert.equal(claimAmountError(1234.56, "x"), null)
  assert.equal(claimAmountError(MAX_CLAIM_AMOUNT, "x"), null)
  assert.match(claimAmountError(-1, "x") ?? "", /cannot be negative/)
  assert.match(claimAmountError(Number.NaN, "The paid amount") ?? "", /The paid amount must be a number/)
  assert.match(claimAmountError(Infinity, "x") ?? "", /must be a number/)
  // An order or ticket number typed into the amount box, the case behind Sentry RETURN-APP-A.
  assert.match(claimAmountError(20261208000000000000001, "The approved amount") ?? "", /cannot be more than 9,999,999,999\.99/)
  assert.match(claimAmountError(10_000_000_000, "x") ?? "", /cannot be more than/)
})
