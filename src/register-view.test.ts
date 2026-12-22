import { describe, it } from "node:test"
import assert from "node:assert/strict"
import {
  appliedFilterChips,
  buildQuery,
  cellsToTsv,
  datePresets,
  dateRangeProblem,
  inRange,
  moveCell,
  normalizeRange,
  DEFAULT_SORT,
  EMPTY_FILTERS,
  flyerLabel,
  issueText,
  matchedText,
  parseRegisterTab,
  subIssueText,
  ticketStatusTone,
  tickets,
  unique,
  VIEW_TABS,
} from "./register-view.js"
import type { RegisterIssue, RegisterRow, RegisterTicket } from "./types.js"

function issue(label: string, sub = "", ticket: RegisterTicket | null = null): RegisterIssue {
  return { categoryCode: "SYN", categoryLabel: label, subIssueLabel: sub, qty: 1, notes: "", ticket }
}

function ticket(id: number): RegisterTicket {
  return { id, code: `SYN-T-${id}`, status: "Raised", rejectionReason: "" }
}

function baseRow(issues: RegisterIssue[]): RegisterRow {
  return {
    key: "SYN-row-1",
    source: "item",
    scanId: 1,
    scannedAt: "2026-10-20T07:00:00.000Z",
    scanDay: "20/10/2026",
    scanTime: "12:30 PM",
    scanStatus: "verified",
    scannedBy: "SYN-Scanner",
    marketplaceId: 1,
    marketplace: "Amazon",
    trackingId: "SYN-AWB-1",
    originalTrackingId: "",
    urlTrackingId: "",
    trackingSource: "tracking_id",
    forwardTrackingId: "",
    returnEventId: "",
    scannedTracking: "SYN-AWB-1",
    orderId: "SYN-ORDER-1",
    orderItemId: "SYN-ITEM-1",
    displayIdentifierKind: "order_line",
    marketplaceSku: "SYN-MSKU-1",
    productSku: "SYN-PSKU-1",
    productSkuSource: "",
    marketplaceSkuIdentifier: "",
    productName: "",
    logisticPartner: "",
    partnerMethod: "none",
    trackingValidation: "not_applicable",
    matchedTrackingField: "",
    matchedLeg: "",
    returnType: "",
    returnTypeRaw: "",
    returnReason: "",
    expectedQty: 1,
    receivedQty: 1,
    sourceFile: "",
    sourceBatchId: null,
    amount: null,
    claimAmount: null,
    issues,
  }
}

// Characterization pins: these lock the register page's current data
// behavior so the rebuild cannot silently change filters, labels, or tabs.

describe("register-view query", () => {
  it("skips empty filters and trims values", () => {
    const query = buildQuery({ ...EMPTY_FILTERS, tracking: "  SYN-AWB-9  " }, DEFAULT_SORT)
    assert.equal(query, "tracking=SYN-AWB-9&sort=scanned_at&direction=desc")
  })

  it("adds pagination only when a page is given", () => {
    assert.ok(buildQuery(EMPTY_FILTERS, DEFAULT_SORT, 3).includes("page=3&pageSize=50"))
    assert.ok(!buildQuery(EMPTY_FILTERS, DEFAULT_SORT).includes("page="))
  })

  it("sorts Amount through the server amount column", () => {
    assert.equal(buildQuery(EMPTY_FILTERS, { key: "amount", direction: "asc" }), "sort=amount&direction=asc")
  })

  it("omits sort params for unknown sort keys", () => {
    assert.equal(buildQuery(EMPTY_FILTERS, { key: "claimAmount", direction: "asc" }), "")
  })
})

describe("register-view labels", () => {
  it("unique drops blanks and duplicates", () => {
    assert.deepEqual(unique(["a", "", "b", "a"]), ["a", "b"])
  })

  it("issueText says No issue when there are none", () => {
    assert.equal(issueText(baseRow([])), "No issue")
    assert.equal(issueText(baseRow([issue("SYN-Missing"), issue("SYN-Missing")])), "SYN-Missing")
  })

  it("subIssueText joins distinct sub-issues", () => {
    assert.equal(subIssueText(baseRow([issue("SYN-Missing", "SYN-Short"), issue("SYN-Missing")])), "SYN-Short")
  })

  it("tickets dedupes by id and skips ticketless issues", () => {
    const found = tickets(baseRow([issue("a", "", ticket(7)), issue("b", "", ticket(7)), issue("c")]))
    assert.equal(found.length, 1)
    assert.equal(found[0].code, "SYN-T-7")
  })

  it("ticketStatusTone maps lifecycle states", () => {
    assert.equal(ticketStatusTone("Approved"), "success")
    assert.equal(ticketStatusTone("Rejected"), "danger")
    assert.equal(ticketStatusTone("Review"), "warning")
    assert.equal(ticketStatusTone("Raised"), "warning")
    assert.equal(ticketStatusTone("AnythingElse"), "neutral")
  })

  it("flyerLabel prefers the captured ID, then the bench outcome", () => {
    assert.equal(flyerLabel("SYN-FLY-1", "scanned"), "SYN-FLY-1")
    assert.equal(flyerLabel("", "unavailable"), "Unavailable at bench")
    assert.equal(flyerLabel("", "scanned"), "—")
    assert.equal(flyerLabel(undefined, undefined), "Not required")
  })

  it("matchedText covers field and leg variants", () => {
    const base = baseRow([])
    assert.equal(matchedText(base), "Not recorded")
    assert.equal(
      matchedText({ ...base, matchedTrackingField: "alt_tracking_id", matchedLeg: "forward" }),
      "Forward (alternate) AWB, forward leg",
    )
    assert.equal(
      matchedText({ ...base, matchedTrackingField: "tracking_id", matchedLeg: "return" }),
      "Primary AWB, return leg",
    )
    assert.equal(
      matchedText({ ...base, matchedTrackingField: "order_number", matchedLeg: "" }),
      "Order ID, leg not known",
    )
    assert.equal(
      matchedText({ ...base, matchedTrackingField: "unknown_field", matchedLeg: "return" }),
      "Not recorded, return leg",
    )
  })
})

describe("register-view tabs", () => {
  it("defines four tabs in order with stable keys", () => {
    assert.deepEqual(
      VIEW_TABS.map((tab) => tab.key),
      ["register", "analytics", "shopify", "omsguru"],
    )
  })

  it("parses the tab query param, unknown tabs fall back to register", () => {
    assert.equal(parseRegisterTab("analytics"), "analytics")
    assert.equal(parseRegisterTab("omsguru"), "omsguru")
    assert.equal(parseRegisterTab("shopify"), "shopify")
    assert.equal(parseRegisterTab(null), "register")
    assert.equal(parseRegisterTab("reasons"), "register")
    assert.equal(parseRegisterTab("sizing"), "register")
    assert.equal(parseRegisterTab("nope"), "register")
  })
})

describe("register filters", () => {
  const lookups = {
    marketplaces: [{ id: 2, name: "SYN-Market" }],
    scanners: [{ id: 7, name: "SYN-Scanner" }],
    issueCategories: [{ code: "damaged", label: "Damaged" }],
  }

  it("shows one chip per filter that is on, with names for ids and DD/MM/YYYY dates", () => {
    const chips = appliedFilterChips(
      { ...EMPTY_FILTERS, marketplaceId: "2", scannerId: "7", issue: "damaged", dateFrom: "2026-12-01", tracking: "  SYN-T1 " },
      lookups,
    )
    assert.deepEqual(
      chips.map((chip) => `${chip.label}=${chip.value}`),
      ["Account=SYN-Market", "Tracking=SYN-T1", "Issue=Damaged", "Scanner=SYN-Scanner", "From=01/12/2026"],
    )
    assert.deepEqual(appliedFilterChips(EMPTY_FILTERS, lookups), [])
  })

  it("keeps an unknown id as typed and ignores blank filters", () => {
    const chips = appliedFilterChips({ ...EMPTY_FILTERS, marketplaceId: "99", sku: "   " }, lookups)
    assert.deepEqual(chips, [{ key: "marketplaceId", label: "Account", value: "99" }])
  })

  it("sends the chosen page size and defaults to 50", () => {
    assert.match(buildQuery(EMPTY_FILTERS, DEFAULT_SORT, 3, 100), /page=3&pageSize=100/)
    assert.match(buildQuery(EMPTY_FILTERS, DEFAULT_SORT, 1), /pageSize=50/)
  })

  it("names a From date after the To date, and accepts every other range", () => {
    assert.match(dateRangeProblem("2026-12-10", "2026-12-01"), /From date is after the To date/)
    assert.equal(dateRangeProblem("2026-12-01", "2026-12-10"), "")
    assert.equal(dateRangeProblem("2026-12-01", ""), "")
    assert.equal(dateRangeProblem("", ""), "")
  })

  it("builds the quick ranges from the server's today, across a month and year edge", () => {
    const presets = datePresets("2026-01-03")
    assert.deepEqual(
      presets.map((p) => [p.label, p.from, p.to]),
      [
        ["Today", "2026-01-03", "2026-01-03"],
        ["Yesterday", "2026-01-02", "2026-01-02"],
        ["Last 7 days", "2025-12-28", "2026-01-03"],
        ["This month", "2026-01-01", "2026-01-03"],
      ],
    )
    assert.deepEqual(datePresets("not a date"), [])
  })
})

describe("register grid helpers", () => {
  it("normalizes a range dragged backwards and tests cells against it", () => {
    const range = normalizeRange({ r1: 3, c1: 4, r2: 1, c2: 2 })
    assert.deepEqual(range, { r1: 1, c1: 2, r2: 3, c2: 4 })
    assert.equal(inRange({ r1: 3, c1: 4, r2: 1, c2: 2 }, 2, 3), true)
    assert.equal(inRange({ r1: 3, c1: 4, r2: 1, c2: 2 }, 0, 3), false)
    assert.equal(inRange(null, 0, 0), false)
  })

  it("copies cells as tab and line separated text, flattening breaks inside a cell", () => {
    assert.equal(cellsToTsv([["a", "b\tc"], ["d\ne", " f "]]), "a\tb c\nd e\tf")
    assert.equal(cellsToTsv([]), "")
  })

  it("moves the active cell by arrow keys and stops at the edges", () => {
    assert.deepEqual(moveCell({ row: 0, col: 0 }, "ArrowUp", 5, 4), { row: 0, col: 0 })
    assert.deepEqual(moveCell({ row: 4, col: 3 }, "ArrowDown", 5, 4), { row: 4, col: 3 })
    assert.deepEqual(moveCell({ row: 2, col: 1 }, "ArrowRight", 5, 4), { row: 2, col: 2 })
    assert.deepEqual(moveCell({ row: 2, col: 1 }, "End", 5, 4), { row: 2, col: 3 })
    assert.deepEqual(moveCell({ row: 2, col: 1 }, "x", 5, 4), { row: 2, col: 1 })
    // A cell left over from a longer page is pulled back inside the shorter one.
    assert.deepEqual(moveCell({ row: 40, col: 30 }, "ArrowUp", 3, 4), { row: 1, col: 3 })
    assert.deepEqual(moveCell({ row: 40, col: 1 }, "End", 3, 4), { row: 2, col: 3 })
    assert.deepEqual(moveCell({ row: 0, col: 0 }, "ArrowDown", 0, 0), { row: 0, col: 0 })
  })
})
