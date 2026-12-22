import "../../desktop/renderer/test-setup/register-dom.ts"
import { after, afterEach, beforeEach, describe, it } from "node:test"
import assert from "node:assert/strict"
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import type { ReturnTrackingItem, ReturnTrackingPreview, ReturnTrackingSummary } from "../types"
import { ReturnTracking } from "./ReturnTracking"
import { profileOfAccount } from "./tracking/tracking-logic"
import { WorkspaceContext, type WorkspaceValue } from "../workspace"

const realFetch = globalThis.fetch
let calls: { path: string; method: string; query: URLSearchParams; body: RequestInit["body"] }[] = []
let rows: ReturnTrackingItem[] = []
let blocked = false
let notApplied = 0
let failedScans = 0
let role = "Admin"
let total: number | null = null
let scopes: { active: boolean | null; model?: string }[] = []
let refusal = ""
let accounts: { id: number; name: string }[] = []
let hold: Promise<void> | null = null
let otherMonthLines = 0
let uploaded = true
// The live connection is a socket the test can speak through; it must exist before the first page mounts.
class FakeSocket {
  static last: FakeSocket | null = null
  onopen: (() => void) | null = null
  onmessage: ((event: { data: string }) => void) | null = null
  onclose: (() => void) | null = null
  onerror: (() => void) | null = null
  constructor() { FakeSocket.last = this; queueMicrotask(() => this.onopen?.()) }
  close() { this.onclose?.() }
}
;(globalThis as { WebSocket?: unknown }).WebSocket = FakeSocket

function row(extra: Partial<ReturnTrackingItem> = {}): ReturnTrackingItem {
  return {
    id: 1, marketplaceId: 1, marketplaceName: "SYN-Myntra VB", sellerId: "SYN-SELLER",
    orderId: "SYN-123456789012", orderLineId: "SYN-LINE", returnId: "SYN-RETURN",
    sellerOrderId: "SYN-SELLER-ORDER", orderGroupId: "SYN-GROUP", storePacketId: "SYN-PACKET",
    sellerPacketId: "SYN-SELLER-PACKET", returnTrackingNumber: "SYN-AWB", forwardTrackingNumber: "SYN-FORWARD",
    returnType: "Customer Return", returnCreationDate: "2026-11-01", effectiveDateSource: "return_created_date",
    returnCreatedDate: "2026-11-01", orderRtoDate: null, portalStatus: "SYN-In transit",
    portalSubStatus: "", returnMode: "SYN-MODE", portalLastModifiedAt: null, sku: "SYN-SKU",
    myntraSkuCode: "SYN-MYNTRA-SKU", quantity: 1, model: "SYN-MODEL", warehouseId: "SYN-WAREHOUSE",
    firstReceiptAt: null, actualDeliveredAt: null, actualDeliverySource: "", receiptScanId: null,
    spfStatus: "awaiting_receipt", deliveryState: "not_delivered", ageDays: 30, deadline: null, daysRemaining: null,
    expiringSoon: false, deliveryRemark: "SYN-Waiting", operatorNote: "", reviewReasons: [],
    claimId: null, claimState: "", ticketNumber: "", claimsOff: false, benchSeenAt: null,
    portalSnapshotAt: "2026-12-01T06:00:00Z", otherClaimId: null, ...extra,
  }
}

const summary: ReturnTrackingSummary = {
  refDay: "2026-12-01", totalLines: 1, activelyEligible: 0, expiringSoon: 0,
  delayedDelivery: 0, portalDeliveredDiscrepancies: 0, receivedAfter60: 0,
  expired: 0, needsVerification: 0, awaitingReceipt: 1, received: 0,
  claimDrafts: 0, claimsSubmitted: 0, claimDemand: 0, claimDueSoon: 0, claimBlocked: 0, inTransit: 1, deliveredRecords: 0, opensSoon: 0,
  orders: [{ returnType: "Customer Return", orders: 1, lines: 1, units: 1 }],
}
function preview(): ReturnTrackingPreview {
  return {
    filename: "SYN-report.csv", fileHash: "SYN-HASH", marketplaceId: 1, marketplaceName: "SYN-Myntra VB",
    sellerId: "SYN-SELLER", reportFrom: "2026-11-01", reportTo: "2026-11-30", cohortMonths: ["2026-11"],
    reportMonth: "2026-11", monthCounts: { "2026-11": 1, ...(otherMonthLines ? { "2026-12": otherMonthLines } : {}) }, otherMonthRows: otherMonthLines,
    exportAt: "2026-12-01T00:00:00Z", exportPrecision: "supplied", blocked,
    fatal: blocked ? ["SYN-Account mismatch"] : [], headerMap: [{ header: "SYN-order", canonical: "order_id" }],
    unknownColumns: [], counts: { accepted: 1, review: 0, quarantine: 0, outside_range: 0, duplicate: 0, total: 1, customerReturns: 1, courierReturns: 0 },
    rows: [{ lineNo: 2, status: "accepted", reasons: [], returnType: "Customer Return", returnCreationDate: "2026-11-01", dateSource: "return_created_date",
      orderId: "SYN-123456789012", orderLineId: "SYN-LINE", returnId: "SYN-RETURN", returnAwb: "SYN-AWB", forwardAwb: "SYN-FORWARD", quantity: 1 }],
    errorCsv: "SYN-error-list",
  }
}
function json(body: unknown): Response {
  return new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json" } })
}
beforeEach(() => {
  calls = []
  rows = [row()]
  blocked = false
  notApplied = 0
  failedScans = 0
  role = "Admin"
  total = null
  scopes = [{ active: null }]
  refusal = ""
  accounts = [{ id: 1, name: "SYN-Myntra VB" }]
  hold = null
  otherMonthLines = 0
  uploaded = true
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://localhost")
    const method = init?.method || "GET"
    calls.push({ path: url.pathname, method, query: url.searchParams, body: init?.body })
    if (url.pathname === "/api/accounts") return json({ accounts })
    if (url.pathname.endsWith("/delivered-snapshot")) {
      const counts = { events: 4, orders: 3, lines: 5, units: 6, portalDelivered: 4, scanned: 2, matched: 1, portalOnly: 2, scannedOnly: 1, virtual: 1, scanMissing: 2, portalOnlyTracked: 0, review: 0 }
      return json({ asOf: "2026-12-22T06:00:00Z", rows: [{ ...counts, marketplaceId: 2, month: "2026-11", returnType: "Customer Return", model: "NON_FBF" }], byType: [], byAccount: [], total: counts })
    }
    if (url.pathname.endsWith("/imports") && method === "GET") return json({ jobs: [] })
    if (url.pathname.endsWith("/imports")) return json({ job: importJob("ready") })
    if (url.pathname.endsWith("/commit") && url.pathname.includes("/imports/")) return json({ job: importJob("completed") })
    if (url.pathname.endsWith("/order-counts")) return json({ groupBy: url.searchParams.get("groupBy"), rows: [] })
    if (url.pathname.endsWith("/uploads")) return json({ months: ["2026-12", "2026-11"], uploads: uploaded ? [{
      id: 1, marketplaceId: 1, marketplaceName: "SYN-Myntra VB", filename: "SYN-november.csv", month: "2026-11", monthChosen: true, reportFrom: "2026-11-01", reportTo: "2026-11-30",
      exportAt: null, uploadedAt: "2026-12-01T06:00:00Z", uploadedBy: "SYN-Operator", rows: 8238, inserted: 8000, updated: 0, unchanged: 238,
    }] : [] })
    if (url.pathname.endsWith("/marketplace-guides")) return json({ guides: [{
      marketplaceId: 1, marketplaceName: "SYN-Myntra VB", coverage: { claimed: [{ model: "PPMP", warehouseId: "SYN-W", lines: 5, open: 2 }], trackedOnly: 1, undecided: 0 },
      guide: { key: "myntra-spf", marketplace: "Myntra", title: "SYN Seller Protection Fund", report: { what: "SYN-report what", format: "SYN-format", monthRule: "SYN-month rule" },
        window: { opensDay: 60, closesDay: 120, delayedDeliveryDays: 7, note: "SYN-window note" }, portal: { name: "SYN Portal", where: "SYN-where" }, filedBy: "SYN-filed by a person.",
        categories: [{ label: "SYN-category", when: "SYN-when", evidence: ["SYN-evidence"] }], identifiers: [{ label: "Order ID", format: "12 digits" }], steps: ["SYN-step"], checks: ["SYN-check"],
        coverageRule: "SYN-coverage rule", unconfirmed: ["SYN-question for the owner"], claimFile: { columns: ["SYN-col"], policyVersion: "5.1" } },
    }] })
    if (url.pathname.endsWith("/upload/preview")) return json(preview())
    if (url.pathname.endsWith("/upload/commit")) return json({
      batchId: 1, idempotent: true, marketplaceId: 1, marketplaceName: "SYN-Myntra VB",
      counts: { inserted: 0, updated: 0, unchanged: 1, olderSnapshot: 0, snapshotConflict: notApplied, duplicate: 0, review: 0, quarantine: 0, outsideRange: 0, matchedScans: 0, failedScans },
    })
    if (url.pathname.endsWith("/policy-scopes")) {
      if (method === "POST") scopes = [{ active: JSON.parse(String(init?.body)).active }]
      return json({ scopes: scopes.map((scope) => ({ marketplaceId: 1, marketplace: "SYN-Myntra VB", model: "PPMP", warehouseId: "SYN-W", lines: 5, open: 2, ...scope })) })
    }
    if (refusal && url.pathname.endsWith("/claim") && !JSON.parse(String(init?.body)).confirmed) {
      return new Response(JSON.stringify({ error: refusal, confirmable: true }), { status: 409, headers: { "Content-Type": "application/json" } })
    }
    if (method !== "GET") return json({ success: true, ok: true, claimId: 2, created: true, recordIds: [1] })
    if (url.pathname === "/api/returns/tracking") return (hold ?? Promise.resolve()).then(() => json({
      records: rows, total: total ?? rows.length, page: 1, limit: 50, refDay: summary.refDay, summary,
      reports: [{ marketplaceId: 1, marketplaceName: "SYN-Myntra VB", reportAt: "2026-11-20T06:00:00Z" }],
    }))
    throw new Error(`Unexpected request: ${url.pathname}`)
  }) as typeof fetch
})
afterEach(() => cleanup())
after(() => { globalThis.fetch = realFetch })

const importJob = (status: "ready" | "completed") => ({
  id: 9, marketplaceId: 2, profile: "flipkart", filename: "SYN-returns.xlsx", reportMonth: "2026-11", status, rowsDone: 3, error: "", createdAt: "2026-12-22T06:00:00Z",
  preview: { sheet: "Returns", sellerId: "", sellerName: "", sellerConfirmed: false, reportFrom: "2026-11-01", reportTo: "2026-11-30",
    counts: { total: 3, accepted: 3, review: 0, quarantine: 0, outside_range: 0, duplicate: 0 }, monthCounts: {},
    stats: { units: 3, delivered: 1, virtual: 0, noSignal: 2, verification: 0, skippedZero: 0, cancelled: 0, lost: 0, completionUnverified: 2, types: { "Customer Return": 3 }, fulfilment: { FBF: 1, NON_FBF: 2 } },
    errors: [], samples: [{ line: 2, rawSku: "SKU:SYN-A", sku: "SYN-A", returnType: "Customer Return", fulfilment: "FBF", delivered: false }] },
  result: status === "completed" ? { idempotent: false, counts: { inserted: 3, updated: 0 } } : null,
})

function open() {
  const workspace = { user: { id: 1, name: "SYN", role }, claimsBadge: "", headerDate: "", openPage: () => {}, setClaimsBadge: () => {} } as unknown as WorkspaceValue
  render(<WorkspaceContext.Provider value={workspace}><ReturnTracking /></WorkspaceContext.Provider>)
}
async function mount() {
  open()
  await waitFor(() => assert.ok(screen.getByText("SYN-123456789012")))
}

describe("Return tracking", () => {
  it("renders the exact creation date and full synthetic ID, and refuses preparation while awaiting receipt", async () => {
    await mount()
    assert.equal(screen.getByText("2026-11-01").textContent, "2026-11-01")
    assert.equal(screen.getByText("SYN-123456789012").textContent, "SYN-123456789012")
    const prepare = screen.getByRole("button", { name: "Prepare SPF claim" }) as HTMLButtonElement
    assert.equal(prepare.disabled, true)
    assert.match(prepare.title, /Awaiting receipt/)
    fireEvent.click(prepare)
    assert.ok(!calls.some((call) => call.method === "POST"))
  })

  it("uses the same filters for the list and daily/monthly counts, and clears conflicting receipt filters on card selection", async () => {
    await mount()
    fireEvent.change(screen.getByLabelText("Month"), { target: { value: "2026-11" } })
    fireEvent.change(screen.getByLabelText("Return type"), { target: { value: "Courier Return" } })
    fireEvent.change(screen.getByLabelText("Delivery / receipt state"), { target: { value: "received" } })
    fireEvent.change(screen.getByLabelText("Search returns"), { target: { value: "SYN-LINE" } })
    fireEvent.click(screen.getByRole("button", { name: "Search" }))
    await waitFor(() => assert.ok(calls.some((call) => call.path.endsWith("/tracking") && call.query.get("search") === "SYN-LINE")))
    fireEvent.click(await screen.findByRole("button", { name: /Actively eligible 0/ }))
    fireEvent.click(screen.getByText("Return volume by type, day and month (all statuses)"))
    fireEvent.click(screen.getByRole("button", { name: "Monthly" }))
    await waitFor(() => assert.ok(calls.some((call) => call.path.endsWith("/order-counts") && call.query.get("groupBy") === "month" && call.query.get("status") === "eligible")))
    const countCall = calls.filter((call) => call.path.endsWith("/order-counts")).at(-1)!
    assert.equal(countCall.query.get("reportMonth"), "2026-11")
    assert.equal(countCall.query.get("returnType"), "Courier Return")
    assert.equal(countCall.query.get("search"), "SYN-LINE")
    assert.equal(countCall.query.get("receiptState"), null)
  })

  it("confirms an eligible claim as a local draft rather than filing it", async () => {
    rows = [row({ spfStatus: "eligible_rnr", deadline: "2027-03-01", daysRemaining: 20 })]
    await mount()
    fireEvent.click(screen.getByRole("button", { name: "Prepare SPF claim" }))
    assert.ok(screen.getByText(/It does not file or submit a claim to Myntra/))
    assert.ok(screen.getByText(/Forward QC video in Myntra VMS required for RNR/))
    fireEvent.click(screen.getByRole("button", { name: "Save Draft" }))
    await waitFor(() => assert.ok(calls.some((call) => call.path === "/api/returns/tracking/claim" && call.method === "POST")))
    assert.deepEqual(JSON.parse(String(calls.find((call) => call.path === "/api/returns/tracking/claim")?.body)), { trackingRecordId: 1 })
  })

  it("shows the LMDO delivery date and source separately from physical receipt", async () => {
    rows = [row({ actualDeliveredAt: "2026-11-16T12:04:30.000Z", actualDeliverySource: "lmdo_last_modified_on",
      spfStatus: "received", deliveryRemark: "Myntra LMDO delivery · day 15" })]
    await mount()
    assert.ok(screen.getByText("Delivered", { selector: ".trk-chip" }))
    assert.ok(screen.getByText("16 Nov 2026 · Myntra LMDO"))
    assert.ok(!screen.queryByText("Not received"))
    fireEvent.click(screen.getByRole("button", { name: "Details" }))
    assert.ok(screen.getByText("Not received"))
    assert.equal((screen.getByRole("button", { name: "Prepare SPF claim" }) as HTMLButtonElement).disabled, true)
    assert.ok(!screen.getByText("SYN-123456789012").closest("tr")!.classList.contains("row-spf-demand"))
  })

  it("starts with the not delivered returns, preserves the account in delivered records and highlights claim demand only", async () => {
    rows = [row({ spfStatus: "eligible_rnr", ageDays: 60, deadline: "2027-03-01", daysRemaining: 60 }),
      row({ id: 2, orderId: "SYN-PORTAL-ORDER", spfStatus: "portal_delivered_discrepancy" })]
    await mount()
    assert.equal(calls.find((call) => call.path === "/api/returns/tracking")!.query.get("status"), "tracking")
    assert.ok(screen.getByText("SYN-123456789012").closest("tr")!.classList.contains("row-spf-demand"))
    assert.ok(!screen.getByText("SYN-PORTAL-ORDER").closest("tr")!.classList.contains("row-spf-demand"))
    fireEvent.click(screen.getByRole("button", { name: "SYN-Myntra VB" }))
    fireEvent.click(within(screen.getByRole("group", { name: "Record view" })).getByRole("button", { name: /^Delivered/ }))
    await waitFor(() => assert.ok(calls.some((call) => call.path === "/api/returns/tracking" && call.query.get("status") === "delivered" && call.query.get("marketplaceId") === "1")))
    fireEvent.click(screen.getByRole("button", { name: "Reset Filters" }))
    await waitFor(() => assert.equal(calls.filter((call) => call.path === "/api/returns/tracking").at(-1)!.query.get("status"), "tracking"))
  })

  it("shows SPF counts, filters claims due in 7 days and offers the tracking queue when nothing is claimable", async () => {
    rows = []
    Object.assign(summary, { claimDemand: 3, claimDueSoon: 1, inTransit: 1204, deliveredRecords: 7581 })
    try {
      open()
      const tabs = () => within(screen.getByRole("group", { name: "Record view" }))
      await waitFor(() => assert.ok(tabs().getByRole("button", { name: /^Claim now\s*3/ })))
      assert.ok(tabs().getByRole("button", { name: /^Delivered\s*7581/ }))
      assert.ok(screen.getByText("3 returns are not delivered and can be claimed now."))
      fireEvent.click(tabs().getByRole("button", { name: /^Claim now/ }))
      await waitFor(() => assert.ok(screen.getByText("No return needs an SPF claim right now")))
      fireEvent.click(screen.getByRole("button", { name: /^Closing in 7 days\s*1/ }))
      await waitFor(() => assert.ok(calls.some((call) => call.path === "/api/returns/tracking" && call.query.get("status") === "claim_due_soon")))
      await waitFor(() => assert.ok(screen.getByText("No Return Tracking Records Found")))
      fireEvent.click(tabs().getByRole("button", { name: /^Claim now/ }))
      fireEvent.click(await screen.findByRole("button", { name: "Show not delivered" }))
      await waitFor(() => assert.equal(calls.filter((call) => call.path === "/api/returns/tracking").at(-1)!.query.get("status"), "tracking"))
    } finally {
      Object.assign(summary, { claimDemand: undefined, claimDueSoon: undefined, inTransit: undefined, deliveredRecords: undefined })
    }
  })

  it("uses server order-level claim demand and names only accessible accounts", async () => {
    rows = [Object.assign(row({ spfStatus: "eligible_rnr", ageDays: 60 }), { spfClaimDemand: false })]
    await mount()
    assert.ok(!screen.getByText("SYN-123456789012").closest("tr")!.classList.contains("row-spf-demand"))
    assert.ok(!screen.queryByText(/Myntra EJ/))
    assert.match(screen.getByText(/All months · SPF v5\.1/).textContent!, /^SYN-Myntra VB · /)
  })

  it("records a claim already filed on Myntra with its filing day, and blocks an order that has another claim", async () => {
    rows = [row({ spfStatus: "expired_unclaimed", ageDays: 125 }), row({ id: 2, orderId: "SYN-OTHER-ORDER", spfStatus: "eligible_rnr", ageDays: 70, otherClaimId: 77 })]
    await mount()
    const prepare = within(screen.getByText("SYN-OTHER-ORDER").closest("tr")!).getByRole("button", { name: "Prepare SPF claim" }) as HTMLButtonElement
    assert.deepEqual([prepare.disabled, prepare.title], [true, "Myntra pays one claim per order, and this one already has claim #77."])
    assert.ok(screen.getByText("Order already has claim #77"))
    fireEvent.click(screen.getAllByRole("button", { name: "Details" })[0])
    fireEvent.click(screen.getByRole("button", { name: "Record its ticket" }))
    fireEvent.change(screen.getByLabelText(/SPF ticket number/), { target: { value: "12345678" } })
    const save = screen.getByRole("button", { name: "Save SPF ticket" }) as HTMLButtonElement
    fireEvent.change(screen.getByLabelText("Day the claim was filed on Myntra"), { target: { value: "" } })
    assert.deepEqual([save.disabled, save.title], [true, "Enter the day you filed the claim on Myntra."])
    fireEvent.change(screen.getByLabelText("Day the claim was filed on Myntra"), { target: { value: "2026-11-28" } })
    refusal = "SYN-This return was received."
    fireEvent.click(save)
    const confirmed = await screen.findByRole("button", { name: "Myntra gave me this ticket" })
    assert.match(screen.getByRole("alert").textContent!, /SYN-This return was received\. Did Myntra give you this ticket/)
    fireEvent.click(confirmed)
    await waitFor(() => assert.ok(!screen.queryByRole("button", { name: "Save SPF ticket" })))
    const sent = calls.filter((call) => call.path === "/api/returns/tracking/claim").map((call) => JSON.parse(String(call.body)))
    const ticket = { ticketNumber: "12345678", filedOn: "2026-11-28", trackingRecordId: 1 }
    assert.deepEqual(sent, [ticket, { ...ticket, confirmed: true }])
  })

  it("corrects a wrong ticket number on a filed claim without asking for its filing day again", async () => {
    rows = [row({ spfStatus: "claim_submitted", claimState: "submitted", claimId: 9, ticketNumber: "12345678" })]
    await mount()
    fireEvent.click(screen.getByRole("button", { name: "Details" }))
    fireEvent.click(screen.getByRole("button", { name: "Correct it" }))
    assert.ok(screen.getByRole("dialog", { name: "Correct SPF ticket" }))
    assert.ok(!screen.queryByLabelText("Day the claim was filed on Myntra"))
    fireEvent.change(screen.getByLabelText(/SPF ticket number/), { target: { value: "12345679" } })
    fireEvent.click(screen.getByRole("button", { name: "Save SPF ticket" }))
    await waitFor(() => assert.ok(calls.some((call) => call.path === "/api/returns/tracking/claims/9/submit")))
  })

  it("warns that returns wait for a coverage decision, and lets only an administrator decide", async () => {
    Object.assign(summary, { claimBlocked: 2 })
    rows = []
    try {
      open()
      assert.ok(await screen.findByText(/2 returns are in a claim window/))
      const opener = screen.getByRole("button", { name: "Set claim coverage" })
      opener.focus()
      fireEvent.click(opener)
      const dialog = screen.getByRole("dialog", { name: "SPF claim coverage" })
      assert.equal(document.activeElement, dialog, "focus moves into the dialog")
      const choice = within(await screen.findByRole("group", { name: "SPF claims for SYN-Myntra VB PPMP SYN-W" }))
      assert.ok(choice.getByText("Not decided"))
      const loads = () => calls.filter((call) => call.path === "/api/returns/tracking").length
      const before = loads()
      let release = (): void => undefined
      hold = new Promise((resolve) => { release = () => resolve() })
      fireEvent.click(choice.getByRole("button", { name: "Claim" }))
      await waitFor(() => assert.equal(screen.getByRole("button", { name: "Claim" }).getAttribute("aria-pressed"), "true"))
      // The save reloads the page behind the dialog. Its answer is held, as on a slow PC: the page shows it is loading
      // while the dialog is still open (CI, 2026-12-12).
      await waitFor(() => assert.ok(loads() > before))
      assert.deepEqual(JSON.parse(String(calls.find((call) => call.path.endsWith("/policy-scopes") && call.method === "POST")!.body)), { marketplaceId: 1, model: "PPMP", warehouseId: "SYN-W", active: true })
      const done = screen.getByRole("button", { name: "Done" })
      done.focus()
      fireEvent.keyDown(done, { key: "Tab" })
      assert.equal(document.activeElement, choice.getByRole("button", { name: "Claim" }), "Tab stays inside")
      fireEvent.keyDown(dialog, { key: "Escape" })
      assert.ok(!screen.queryByRole("dialog"), "Escape closes it")
      // Compared as a yes/no: a diff of two DOM nodes runs the test process out of memory.
      assert.ok(document.activeElement === opener, `focus returns to the opener, not ${document.activeElement?.tagName}`)
      release()
      cleanup()
      scopes = [{ active: null, model: "" }]
      open()
      fireEvent.click(await screen.findByRole("button", { name: "Set claim coverage" }))
      const unknown = await screen.findByRole("button", { name: "Track only" }) as HTMLButtonElement
      assert.deepEqual([unknown.disabled, /no model or warehouse/.test(unknown.title)], [true, true])
      cleanup()
      role = "Scanner"
      open()
      await screen.findByText(/2 returns are in a claim window.*Ask an administrator\./)
      assert.ok(!screen.queryByRole("button", { name: "Claim coverage" }) && !screen.queryByRole("button", { name: "Set claim coverage" }))
    } finally {
      Object.assign(summary, { claimBlocked: undefined })
    }
  })

  it("sends focus to the page title when deciding the coverage removes the banner", async () => {
    Object.assign(summary, { claimBlocked: 2 })
    rows = []
    try {
      open()
      const opener = await screen.findByRole("button", { name: "Set claim coverage" })
      opener.focus()
      fireEvent.click(opener)
      const dialog = screen.getByRole("dialog", { name: "SPF claim coverage" })
      const choice = within(await screen.findByRole("group", { name: "SPF claims for SYN-Myntra VB PPMP SYN-W" }))
      // The decision releases every waiting return: the reload after the save has no banner.
      Object.assign(summary, { claimBlocked: 0 })
      fireEvent.click(choice.getByRole("button", { name: "Claim" }))
      // Yes/no checks only: a failed check on a DOM node prints the whole node and runs the test out of memory.
      await waitFor(() => assert.ok(!screen.queryByRole("button", { name: "Set claim coverage" }), "the banner is gone"))
      fireEvent.keyDown(dialog, { key: "Escape" })
      assert.ok(!screen.queryByRole("dialog"), "Escape closes it")
      assert.ok(document.activeElement === screen.getByRole("heading", { name: "Return tracking" }), `focus is on the page title, not ${document.activeElement?.tagName}`)
    } finally {
      Object.assign(summary, { claimBlocked: undefined })
    }
  })

  it("shows the age of the Myntra report, and what a switched-off or bench-scanned return is", async () => {
    const confirm = globalThis.confirm
    globalThis.confirm = window.confirm = () => true
    try {
      rows = [row({ spfStatus: "needs_verification", claimsOff: true }), row({ id: 2, orderId: "SYN-BENCH-ORDER", spfStatus: "needs_verification", benchSeenAt: "2026-11-25T06:00:00Z" })]
      await mount()
      assert.ok(screen.getByText(/SYN-Myntra VB: the newest report is from 20 Nov 2026\. Later deliveries are not known here\./))
      assert.ok(screen.getByText("Tracked only"))
      fireEvent.click(screen.getAllByRole("button", { name: "Details" })[1])
      fireEvent.click(screen.getByRole("button", { name: "It is not this return" }))
      await waitFor(() => assert.ok(calls.some((call) => call.path === "/api/returns/tracking/2/not-at-bench" && call.method === "POST")))
    } finally { globalThis.confirm = window.confirm = confirm }
  })

  it("goes back to the page that is now the last one when the last page is empty", async () => {
    total = 51
    await mount()
    rows = []
    total = 50
    fireEvent.click(screen.getByRole("button", { name: "Next" }))
    await waitFor(() => assert.deepEqual(calls.filter((call) => call.path === "/api/returns/tracking").map((call) => call.query.get("page")), ["1", "2", "1"]))
  })

  it("validates the SPF ticket and saves an operator note through the new routes", async () => {
    rows = [row({ spfStatus: "claim_draft", claimState: "draft", claimId: 2 })]
    await mount()
    fireEvent.click(screen.getByRole("button", { name: "Record SPF ticket" }))
    const save = screen.getByRole("button", { name: "Save SPF ticket" }) as HTMLButtonElement
    assert.equal(save.disabled, true)
    fireEvent.change(screen.getByLabelText(/SPF ticket number/), { target: { value: "SYN-INVALID" } })
    assert.equal(save.disabled, true)
    fireEvent.change(screen.getByLabelText(/SPF ticket number/), { target: { value: "12345678" } })
    assert.equal(save.disabled, false)
    fireEvent.click(save)
    await waitFor(() => assert.ok(calls.some((call) => call.path === "/api/returns/tracking/claims/2/submit")))
    assert.deepEqual(JSON.parse(String(calls.find((call) => call.path.endsWith("/2/submit"))?.body)), { ticketNumber: "12345678", filedOn: "2026-12-01" })
    fireEvent.click(await screen.findByRole("button", { name: "Details" }))
    await waitFor(() => assert.ok(screen.getByRole("button", { name: "Edit note" })))
    fireEvent.click(screen.getByRole("button", { name: "Edit note" }))
    fireEvent.change(screen.getByLabelText("Operator note"), { target: { value: "SYN-Checked receipt" } })
    fireEvent.click(screen.getByRole("button", { name: "Save note" }))
    await waitFor(() => assert.ok(calls.some((call) => call.path === "/api/returns/tracking/1/note" && call.method === "PATCH")))
  })

  const chooseFile = () => fireEvent.change(screen.getByLabelText(/Returns report CSV/), { target: { files: [new File(["SYN-report"], "SYN-report.csv", { type: "text/csv" })] } })
  const chooseMonth = (month = "2026-11") => fireEvent.change(screen.getByLabelText(/Month this report is for/), { target: { value: month } })

  it("says when a report changed nothing because it does not look newer, and keeps the file for another try", async () => {
    notApplied = 3
    failedScans = 2
    await mount()
    fireEvent.click(screen.getByRole("button", { name: "Upload Returns Report" }))
    chooseMonth()
    chooseFile()
    fireEvent.click(screen.getByRole("button", { name: "Preview" }))
    const confirm = screen.getByRole("button", { name: /^Import into/ }) as HTMLButtonElement
    await waitFor(() => assert.equal(confirm.disabled, false))
    fireEvent.click(confirm)
    // Also when the server answers "already imported": the same file tried twice with a time that is still not newer.
    await waitFor(() => assert.ok(screen.getByText("3 changed returns were not updated.")))
    assert.ok(screen.getByText("2 saved scans could not be matched to this report."))
    fireEvent.click(screen.getByRole("button", { name: "Enter the export time" }))
    assert.equal((await screen.findByRole("button", { name: "Preview" }) as HTMLButtonElement).disabled, false, "the same file is still chosen")
  })

  it("blocks fatal previews, invalidates changed settings, and commits with the preview hash and the chosen month", async () => {
    await mount()
    fireEvent.click(screen.getByRole("button", { name: "Upload Returns Report" }))
    const confirm = screen.getByRole("button", { name: /^Import into/ }) as HTMLButtonElement
    assert.equal(confirm.disabled, true)
    chooseMonth()
    chooseFile()
    blocked = true
    fireEvent.click(screen.getByRole("button", { name: "Preview" }))
    await waitFor(() => assert.ok(screen.getByText("SYN-Account mismatch")))
    assert.equal(confirm.disabled, true)
    assert.equal(confirm.title, "SYN-Account mismatch")
    fireEvent.change(screen.getByLabelText(/^2\. Account/), { target: { value: "1" } })
    assert.ok(!screen.queryByText("SYN-Account mismatch"))
    assert.equal(confirm.disabled, true)
    blocked = false
    fireEvent.click(screen.getByLabelText("Source profile confirmed as M/D/YYYY"))
    fireEvent.click(screen.getByRole("button", { name: "Preview" }))
    await waitFor(() => assert.equal(confirm.disabled, false))
    const previewRow = screen.getByText("accepted", { selector: "td" }).closest("tr")!
    assert.ok(within(previewRow).getByText("2026-11-01"))
    fireEvent.click(confirm)
    await waitFor(() => assert.ok(screen.getByText("Already imported. This re-upload made no changes.")))
    const body = calls.find((call) => call.path.endsWith("/upload/commit"))?.body as FormData
    assert.equal(body.get("fileHash"), "SYN-HASH")
    assert.equal(body.get("marketplaceId"), "1")
    assert.equal(body.get("reportMonth"), "2026-11")
    assert.equal(body.get("slashFormat"), "mdy")
  })

  it("cannot preview a report before the month it belongs to is chosen, and says why", async () => {
    await mount()
    fireEvent.click(screen.getByRole("button", { name: "Upload Returns Report" }))
    chooseFile()
    const preview = screen.getByRole("button", { name: "Preview" }) as HTMLButtonElement
    assert.deepEqual([preview.disabled, preview.title], [true, "Choose the month this report belongs to first."])
    assert.ok(!calls.some((call) => call.path.endsWith("/upload/preview")))
    chooseMonth()
    assert.equal(preview.disabled, false)
  })

  it("warns that lines of another month are not imported, and that an earlier report of the month exists", async () => {
    otherMonthLines = 4
    await mount()
    fireEvent.click(screen.getByRole("button", { name: "Upload Returns Report" }))
    fireEvent.change(screen.getByLabelText(/^2\. Account/), { target: { value: "1" } })
    chooseMonth()
    assert.match(screen.getByRole("note").textContent!, /already imported on 1 Dec 2026 \(SYN-november\.csv\)/)
    chooseFile()
    fireEvent.click(screen.getByRole("button", { name: "Preview" }))
    await waitFor(() => assert.match(screen.getByRole("alert").textContent!, /4 lines are dated in another month \(December 2026: 4\)\..*not imported into November 2026/))
  })

  it("shows which month has no report for the account and opens the upload for exactly that month", async () => {
    uploaded = false
    await mount()
    const grid = within(await screen.findByRole("region", { name: "Reports by month" }))
    assert.equal(grid.getAllByText("No report").length, 2)
    fireEvent.click(grid.getByRole("button", { name: /Upload the SYN-Myntra VB report for November 2026/ }))
    assert.equal((screen.getByLabelText(/Month this report is for/) as HTMLSelectElement).value, "2026-11")
    assert.equal((screen.getByLabelText(/^2\. Account/) as HTMLSelectElement).value, "1")
  })

  it("tells delivered from not delivered on every row", async () => {
    rows = [row(), row({ id: 2, orderId: "SYN-DELIVERED", deliveryState: "delivered", actualDeliveredAt: "2026-11-16T12:04:30.000Z", actualDeliverySource: "lmdo_last_modified_on" }),
      row({ id: 3, orderId: "SYN-PORTAL", deliveryState: "portal_delivered", spfStatus: "portal_delivered_discrepancy" })]
    await mount()
    const chipOf = (order: string) => within(screen.getByText(order).closest("tr")!).getByText(/^(Not delivered|Delivered|Portal says delivered)$/).textContent
    assert.deepEqual([chipOf("SYN-123456789012"), chipOf("SYN-DELIVERED"), chipOf("SYN-PORTAL")], ["Not delivered", "Delivered", "Portal says delivered"])
  })

  it("lists what needs attention from the counts, and filters to it", async () => {
    Object.assign(summary, { claimDemand: 3, claimDueSoon: 1, opensSoon: 5 })
    try {
      await mount()
      const alerts = within(screen.getByRole("region", { name: "Needs attention" }))
      assert.ok(alerts.getByText("3 returns are not delivered and can be claimed now."))
      assert.ok(alerts.getByText("1 claim closes within 7 days."))
      fireEvent.click(within(alerts.getByText("5 undelivered returns reach day 60 within 7 days.").closest("li")!).getByRole("button", { name: "Show them" }))
      await waitFor(() => assert.ok(calls.some((call) => call.path === "/api/returns/tracking" && call.query.get("status") === "tracking" && call.query.get("marketplaceId") === null)))
    } finally {
      Object.assign(summary, { claimDemand: 0, claimDueSoon: 0, opensSoon: 0 })
    }
  })

  it("announces a new report that left returns undelivered, and reloads the records", async () => {
    await mount()
    const loads = () => calls.filter((call) => call.path === "/api/returns/tracking").length
    const before = loads()
    FakeSocket.last!.onmessage!({ data: JSON.stringify({ type: "change", kind: "tracking.report", cursor: 9, marketplaceId: 1, notDelivered: 1204, claimNow: 3 }) })
    await waitFor(() => assert.match(screen.getByRole("status").textContent!, /SYN-Myntra VB: a new report was imported\. 1,204 returns are not delivered; 3 can be claimed now\./))
    await waitFor(() => assert.ok(loads() > before))
  })

  it("shows the claim guide of each account with its live coverage and what is not confirmed", async () => {
    await mount()
    fireEvent.click(screen.getByRole("button", { name: "Claim guide" }))
    const dialog = within(await screen.findByRole("dialog", { name: "Claim guide" }))
    await dialog.findByText(/SYN Seller Protection Fund\./)
    assert.ok(dialog.getByText("SYN-window note"))
    assert.ok(dialog.getByText("SYN-category"))
    assert.ok(dialog.getByText(/Claimed: PPMP warehouse SYN-W \(2 open\)/))
    assert.ok(dialog.getByText("SYN-question for the owner"))
    fireEvent.click(dialog.getByRole("button", { name: /Download claim file for SYN-Myntra VB/ }))
    await waitFor(() => assert.ok(calls.some((call) => call.path === "/api/returns/tracking/export" && call.query.get("format") === "spf" && call.query.get("marketplaceId") === "1")))
  })

  it("shows delivered returns as counts and lists rows only when asked", async () => {
    accounts = [{ id: 1, name: "SYN-Myntra VB" }, { id: 2, name: "Flipkart SYN" }]
    await mount()
    fireEvent.click(within(screen.getByRole("group", { name: "Record view" })).getByRole("button", { name: /^Delivered/ }))
    await waitFor(() => assert.ok(screen.getByText("Scan missing (claimed scope)")))
    assert.ok(!screen.queryByText("SYN-123456789012"), "no return rows in the summary")
    const lists = calls.filter((call) => call.path === "/api/returns/tracking" && call.query.get("status") === "delivered")
    assert.ok(lists.every((call) => call.query.get("limit") === "1"), "no page of rows is asked for")
    fireEvent.click(screen.getByRole("button", { name: "Flipkart SYN" }))
    assert.ok(!screen.queryByText("Scan missing (claimed scope)"), "counts of the earlier filter are not shown as this one's")
    await waitFor(() => assert.ok(screen.getByText("Scan missing (claimed scope)")))
    assert.deepEqual(["Seller AJIO", "My Flipkart", "Meesho"].map(profileOfAccount), ["ajio", "flipkart", null])
    fireEvent.click(screen.getByRole("button", { name: "Show the delivered returns" }))
    assert.equal(document.activeElement, screen.getByRole("region", { name: "Return list" }), "focus is not lost with the button")
    await waitFor(() => assert.ok(screen.getByText("SYN-123456789012")))
  })

  it("labels a Flipkart return by its order item and takes only an Incident ID", async () => {
    accounts = [{ id: 2, name: "Flipkart SYN" }]
    rows = [row({ profile: "flipkart", marketplaceId: 2, marketplaceName: "Flipkart SYN", orderId: "", orderLineId: "100000000000000001", model: "NON_FBF", spfStatus: "claim_draft", claimState: "draft", claimId: 5, openDay: 60, closeDay: 120 })]
    open()
    await waitFor(() => assert.ok(screen.getByText("Item 100000000000000001")))
    assert.ok(!screen.queryByRole("button", { name: "Prepare SPF claim" }))
    fireEvent.click(screen.getByRole("button", { name: "Record ticket" }))
    const save = screen.getByRole("button", { name: "Save Incident ID" }) as HTMLButtonElement
    const ticket = within(screen.getByRole("dialog", { name: "Record Incident ID" })).getByRole("textbox")
    fireEvent.change(ticket, { target: { value: "SPF123456" } })
    assert.deepEqual([save.disabled, save.title], [true, "Enter the Flipkart Incident ID: IN followed by 20 digits."])
    fireEvent.change(ticket, { target: { value: "IN12345678901234567890" } })
    assert.equal(save.disabled, false)
  })

  it("previews a Flipkart workbook and saves it only on Import", async () => {
    accounts = [{ id: 2, name: "Flipkart SYN" }]
    rows = []
    open()
    fireEvent.click(await screen.findByRole("button", { name: /Upload Returns Report/ }))
    const dialog = within(screen.getByRole("dialog", { name: "Upload returns report" }))
    fireEvent.change(dialog.getByRole("combobox", { name: /Account/ }), { target: { value: "2" } })
    fireEvent.change(dialog.getByRole("combobox", { name: "Month this report is for" }), { target: { value: "2026-11" } })
    const file = new File(["SYN"], "SYN-returns.xlsx")
    fireEvent.change(dialog.getByLabelText("Flipkart returns report (.xlsx)"), { target: { files: [file] } })
    fireEvent.click(dialog.getByRole("button", { name: "Preview" }))
    await waitFor(() => assert.ok(dialog.getByText("SKU:SYN-A")))
    assert.ok(!calls.some((call) => call.path === "/api/returns/tracking/imports/9/commit"), "a preview saves nothing")
    fireEvent.click(dialog.getByRole("button", { name: /^Import into/ }))
    await waitFor(() => assert.ok(dialog.getByText("Import complete for Flipkart SYN")))
  })
})
