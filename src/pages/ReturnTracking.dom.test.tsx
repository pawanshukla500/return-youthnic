import "../../desktop/renderer/test-setup/register-dom.ts"
import { after, afterEach, beforeEach, describe, it } from "node:test"
import assert from "node:assert/strict"
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import type { ReturnTrackingItem, ReturnTrackingPreview, ReturnTrackingSummary } from "../types"
import { ReturnTracking } from "./ReturnTracking"

const realFetch = globalThis.fetch
let calls: { path: string; method: string; query: URLSearchParams; body: RequestInit["body"] }[] = []
let rows: ReturnTrackingItem[] = []
let blocked = false
let notApplied = 0
let failedScans = 0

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
    spfStatus: "awaiting_receipt", ageDays: 30, deadline: null, daysRemaining: null,
    expiringSoon: false, deliveryRemark: "SYN-Waiting", operatorNote: "", reviewReasons: [],
    claimId: null, claimState: "", ticketNumber: "", ...extra,
  }
}

const summary: ReturnTrackingSummary = {
  refDay: "2026-12-01", totalLines: 1, activelyEligible: 0, expiringSoon: 0,
  delayedDelivery: 0, portalDeliveredDiscrepancies: 0, receivedAfter60: 0,
  expired: 0, needsVerification: 0, awaitingReceipt: 1, received: 0,
  claimDrafts: 0, claimsSubmitted: 0,
  orders: [{ returnType: "Customer Return", orders: 1, lines: 1, units: 1 }],
}
function preview(): ReturnTrackingPreview {
  return {
    filename: "SYN-report.csv", fileHash: "SYN-HASH", marketplaceId: 1, marketplaceName: "SYN-Myntra VB",
    sellerId: "SYN-SELLER", reportFrom: "2026-11-01", reportTo: "2026-11-30", cohortMonths: ["2026-11"],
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
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://localhost")
    const method = init?.method || "GET"
    calls.push({ path: url.pathname, method, query: url.searchParams, body: init?.body })
    if (url.pathname === "/api/accounts") return json({ accounts: [{ id: 1, name: "SYN-Myntra VB" }] })
    if (url.pathname.endsWith("/order-counts")) return json({ groupBy: url.searchParams.get("groupBy"), rows: [] })
    if (url.pathname.endsWith("/upload/preview")) return json(preview())
    if (url.pathname.endsWith("/upload/commit")) return json({
      batchId: 1, idempotent: true, marketplaceId: 1, marketplaceName: "SYN-Myntra VB",
      counts: { inserted: 0, updated: 0, unchanged: 1, olderSnapshot: 0, snapshotConflict: notApplied, duplicate: 0, review: 0, quarantine: 0, outsideRange: 0, matchedScans: 0, failedScans },
    })
    if (method !== "GET") return json({ success: true, ok: true, claimId: 2, created: true, recordIds: [1] })
    if (url.pathname === "/api/returns/tracking") return json({ records: rows, total: rows.length, page: 1, limit: 50, refDay: summary.refDay, summary })
    throw new Error(`Unexpected request: ${url.pathname}`)
  }) as typeof fetch
})
afterEach(() => cleanup())
after(() => { globalThis.fetch = realFetch })

async function mount() {
  render(<ReturnTracking />)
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
    fireEvent.change(screen.getByLabelText("Report month"), { target: { value: "2026-11" } })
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
    assert.ok(screen.getByText("16 Nov 2026"))
    assert.ok(screen.getByText("Myntra LMDO"))
    assert.ok(!screen.queryByText("Not received"))
    fireEvent.click(screen.getByRole("button", { name: "Details" }))
    assert.ok(screen.getByText("Not received"))
    assert.equal((screen.getByRole("button", { name: "Prepare SPF claim" }) as HTMLButtonElement).disabled, true)
    assert.ok(!screen.getByText("SYN-123456789012").closest("tr")!.classList.contains("row-spf-demand"))
  })

  it("starts with claim demand, preserves the account in delivered records and highlights claim demand only", async () => {
    rows = [row({ spfStatus: "eligible_rnr", ageDays: 60, deadline: "2027-03-01", daysRemaining: 60 }),
      row({ id: 2, orderId: "SYN-PORTAL-ORDER", spfStatus: "portal_delivered_discrepancy" })]
    await mount()
    assert.equal(calls.find((call) => call.path === "/api/returns/tracking")!.query.get("status"), "claimable")
    assert.ok(screen.getByText("SYN-123456789012").closest("tr")!.classList.contains("row-spf-demand"))
    assert.ok(!screen.getByText("SYN-PORTAL-ORDER").closest("tr")!.classList.contains("row-spf-demand"))
    fireEvent.click(screen.getByRole("button", { name: "SYN-Myntra VB" }))
    fireEvent.click(screen.getByRole("button", { name: /^Delivered records/ }))
    await waitFor(() => assert.ok(calls.some((call) => call.path === "/api/returns/tracking" && call.query.get("status") === "delivered" && call.query.get("marketplaceId") === "1")))
    fireEvent.click(screen.getByRole("button", { name: "Reset Filters" }))
    await waitFor(() => assert.equal(calls.filter((call) => call.path === "/api/returns/tracking").at(-1)!.query.get("status"), "claimable"))
  })

  it("shows SPF counts, filters claims due in 7 days and offers the tracking queue when nothing is claimable", async () => {
    rows = []
    Object.assign(summary, { claimDemand: 3, claimDueSoon: 1, inTransit: 1204, deliveredRecords: 7581 })
    try {
      render(<ReturnTracking />)
      await waitFor(() => assert.ok(screen.getByText("No return needs an SPF claim right now")))
      assert.ok(screen.getByRole("button", { name: /^Claim now 3/ }))
      assert.ok(screen.getByRole("button", { name: /^Delivered records\s*7581/ }))
      fireEvent.click(screen.getByRole("button", { name: /^Due in 7 days 1/ }))
      await waitFor(() => assert.ok(calls.some((call) => call.path === "/api/returns/tracking" && call.query.get("status") === "claim_due_soon")))
      await waitFor(() => assert.ok(screen.getByText("No Return Tracking Records Found")))
      fireEvent.click(screen.getByRole("button", { name: /^Claim demand/ }))
      fireEvent.click(await screen.findByRole("button", { name: "Open tracking queue" }))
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
    assert.match(screen.getByText(/delivered returns stay in Delivered records/).textContent!, /^SYN-Myntra VB:/)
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
    assert.deepEqual(JSON.parse(String(calls.find((call) => call.path.endsWith("/2/submit"))?.body)), { ticketNumber: "12345678" })
    fireEvent.click(await screen.findByRole("button", { name: "Details" }))
    await waitFor(() => assert.ok(screen.getByRole("button", { name: "Edit note" })))
    fireEvent.click(screen.getByRole("button", { name: "Edit note" }))
    fireEvent.change(screen.getByLabelText("Operator note"), { target: { value: "SYN-Checked receipt" } })
    fireEvent.click(screen.getByRole("button", { name: "Save note" }))
    await waitFor(() => assert.ok(calls.some((call) => call.path === "/api/returns/tracking/1/note" && call.method === "PATCH")))
  })

  it("says when a report changed nothing because it does not look newer, and keeps the file for another try", async () => {
    notApplied = 3
    failedScans = 2
    await mount()
    fireEvent.click(screen.getByRole("button", { name: "Upload Returns Report" }))
    fireEvent.change(screen.getByLabelText("Returns report CSV"), { target: { files: [new File(["SYN-report"], "SYN-report.csv", { type: "text/csv" })] } })
    fireEvent.click(screen.getByRole("button", { name: "Preview" }))
    const confirm = screen.getByRole("button", { name: "Confirm import" }) as HTMLButtonElement
    await waitFor(() => assert.equal(confirm.disabled, false))
    fireEvent.click(confirm)
    // Also when the server answers "already imported": the same file tried twice with a time that is still not newer.
    await waitFor(() => assert.ok(screen.getByText("3 changed returns were not updated.")))
    assert.ok(screen.getByText("2 saved scans could not be matched to this report."))
    fireEvent.click(screen.getByRole("button", { name: "Enter the export time" }))
    assert.equal((await screen.findByRole("button", { name: "Preview" }) as HTMLButtonElement).disabled, false, "the same file is still chosen")
  })

  it("blocks fatal previews, invalidates changed settings, and commits with the preview hash", async () => {
    await mount()
    fireEvent.click(screen.getByRole("button", { name: "Upload Returns Report" }))
    const confirm = screen.getByRole("button", { name: "Confirm import" }) as HTMLButtonElement
    assert.equal(confirm.disabled, true)
    fireEvent.change(screen.getByLabelText("Returns report CSV"), { target: { files: [new File(["SYN-report"], "SYN-report.csv", { type: "text/csv" })] } })
    blocked = true
    fireEvent.click(screen.getByRole("button", { name: "Preview" }))
    await waitFor(() => assert.ok(screen.getByText("SYN-Account mismatch")))
    assert.equal(confirm.disabled, true)
    assert.equal(confirm.title, "SYN-Account mismatch")
    fireEvent.change(screen.getByLabelText("Account", { exact: true }), { target: { value: "1" } })
    assert.ok(!screen.queryByText("SYN-Account mismatch"))
    assert.equal(confirm.disabled, true)
    blocked = false
    fireEvent.click(screen.getByLabelText("Source profile confirmed as M/D/YYYY"))
    fireEvent.click(screen.getByRole("button", { name: "Preview" }))
    await waitFor(() => assert.equal(confirm.disabled, false))
    const previewRow = screen.getByText("accepted", { selector: "td" }).closest("tr")!
    assert.ok(within(previewRow).getByText("2026-11-01"))
    fireEvent.click(confirm)
    await waitFor(() => assert.ok(screen.getByText("Already imported — this re-upload made no changes.")))
    const body = calls.find((call) => call.path.endsWith("/upload/commit"))?.body as FormData
    assert.equal(body.get("fileHash"), "SYN-HASH")
    assert.equal(body.get("marketplaceId"), "1")
    assert.equal(body.get("slashFormat"), "mdy")
  })
})
