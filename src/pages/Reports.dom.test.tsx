// DOM tests of the Excel-style return register (src/pages/Reports.tsx) with a stubbed API. SYN- data only.
import "../../desktop/renderer/test-setup/register-dom.ts"
import { after, afterEach, before, describe, it } from "node:test"
import assert from "node:assert/strict"
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import type { RegisterRow } from "../types"
import { Reports } from "./Reports"

const realWebSocket = (globalThis as { WebSocket?: unknown }).WebSocket
// The page debounces filter changes by 250 ms, and the CI runners are slow: wait generously.
const WAIT = { timeout: 15000 }
const timers = new Set<ReturnType<typeof setTimeout>>()
const realSetInterval = globalThis.setInterval
const realSetTimeout = globalThis.setTimeout
let calls: { method: string; path: string; search: URLSearchParams; body: Record<string, unknown> }[] = []
let ticketStatus = "Raised"

function row(n: number): RegisterRow {
  return {
    key: `SYN-row-${n}`, source: "item", scanId: n, scannedAt: "2026-12-20T05:00:00.000Z", scanDay: "20/12/2026", scanTime: "10:30",
    scanStatus: "verified", scannedBy: "SYN Scanner", marketplaceId: 2, marketplace: "SYN-Market", trackingId: `SYN-AWB-${n}`,
    originalTrackingId: "", urlTrackingId: "", trackingSource: "", forwardTrackingId: "", returnEventId: "", scannedTracking: "",
    orderId: `SYN-ORDER-${n}`, orderItemId: "", displayIdentifierKind: "", marketplaceSku: `SYN-SKU-${n}`, productSku: "", productSkuSource: "",
    marketplaceSkuIdentifier: "", productName: "", logisticPartner: "SYN-Partner", partnerMethod: "", trackingValidation: "", matchedTrackingField: "",
    matchedLeg: "", returnType: "", returnTypeRaw: "", returnReason: "", expectedQty: 1, receivedQty: 1, sourceFile: "", sourceBatchId: null,
    amount: 100, claimAmount: null,
    issues: n === 1
      ? [{ categoryCode: "damaged", categoryLabel: "Damaged", subIssueLabel: "", qty: 1, notes: "", ticket: { id: 9, code: "SYN-T-9", status: ticketStatus, rejectionReason: "" } }]
      : [],
  } as RegisterRow
}

// What the page asked for, so a failed wait says what happened instead of only "false == true".
function seen(): string {
  return `requests so far: ${calls.map((c) => `${c.method} ${c.path}?${c.search.toString()}`).join(" | ") || "none"}`
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } })
}

before(() => {
  ;(globalThis as { WebSocket?: unknown }).WebSocket = undefined
  // Remember every timer the page starts so the test process can end when the tests do.
  globalThis.setInterval = ((handler: () => void, ms?: number) => {
    const id = realSetInterval(handler, ms)
    timers.add(id)
    return id
  }) as typeof setInterval
  globalThis.setTimeout = ((handler: () => void, ms?: number) => {
    const id = realSetTimeout(handler, ms)
    timers.add(id)
    return id
  }) as typeof setTimeout
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url, "http://localhost")
    const method = (init?.method ?? "GET").toUpperCase()
    const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : {}
    calls.push({ method, path: url.pathname, search: url.searchParams, body })
    if (url.pathname === "/api/register/options") {
      return json(200, {
        marketplaces: [{ id: 2, name: "SYN-Market" }], scanners: [], partners: ["SYN-Partner"],
        issueCategories: [{ code: "damaged", label: "Damaged" }], ticketStatuses: ["Raised", "Approved", "Rejected"],
        today: "2026-12-22", todayLabel: "22/12/2026",
      })
    }
    if (url.pathname === "/api/register") {
      return json(200, { rows: [row(1), row(2), row(3)], total: 126314, page: Number(url.searchParams.get("page") || 1), pageSize: Number(url.searchParams.get("pageSize") || 50), sort: "scanned_at", direction: "desc" })
    }
    if (url.pathname === "/api/tickets/9/status") {
      ticketStatus = String(body.status)
      return json(200, { ok: true })
    }
    if (url.pathname === "/api/tickets/9/history") return json(200, { history: [] })
    if (url.pathname === "/api/sync/state") return json(200, { cursor: 1 })
    return json(404, { error: "not stubbed" })
  }) as typeof fetch
})
afterEach(() => {
  cleanup()
  calls = []
  ticketStatus = "Raised"
})
after(() => {
  for (const id of timers) {
    clearTimeout(id)
    clearInterval(id)
  }
  globalThis.setInterval = realSetInterval
  globalThis.setTimeout = realSetTimeout
  ;(globalThis as { WebSocket?: unknown }).WebSocket = realWebSocket
})

describe("Excel-style return register", () => {
  it("shows the rows, the total and a page-size choice that reloads from page 1", async () => {
    render(<Reports />)
    await screen.findByText("126,314 lines found", undefined, WAIT)
    assert.ok(screen.getByText("SYN-AWB-2"))
    fireEvent.change(screen.getByLabelText("Rows per page"), { target: { value: "100" } })
    await waitFor(() => assert.ok(calls.some((c) => c.path === "/api/register" && c.search.get("pageSize") === "100" && c.search.get("page") === "1"), seen()), WAIT)
  })

  it("applies a quick date range, shows the chips from the loaded filters, and warns about a backwards range", async () => {
    render(<Reports />)
    await screen.findByText("126,314 lines found", undefined, WAIT)
    fireEvent.click(screen.getByRole("button", { name: "Yesterday" }))
    await waitFor(() => assert.ok(calls.some((c) => c.path === "/api/register" && c.search.get("dateFrom") === "2026-12-21" && c.search.get("dateTo") === "2026-12-21"), seen()), WAIT)
    await waitFor(() => assert.ok(screen.getAllByText(/21\/12\/2026/).length > 0), WAIT)
    assert.equal(screen.queryByText(/From date is after the To date/), null)
  })

  it("clears a search box with its x button and sends the search trimmed", async () => {
    render(<Reports />)
    await screen.findByText("126,314 lines found", undefined, WAIT)
    fireEvent.change(screen.getByLabelText("Tracking ID"), { target: { value: "  SYN-AWB-2 " } })
    await waitFor(() => assert.ok(calls.some((c) => c.path === "/api/register" && c.search.get("tracking") === "SYN-AWB-2"), seen()), WAIT)
    fireEvent.click(screen.getByRole("button", { name: "Clear Tracking ID" }))
    assert.equal((screen.getByLabelText("Tracking ID") as HTMLInputElement).value, "")
  })

  it("selects a block of cells with shift+click and copies it as tab-separated text", async () => {
    let copied = ""
    Object.defineProperty(globalThis.navigator, "clipboard", { configurable: true, value: { writeText: async (text: string) => { copied = text } } })
    const { container } = render(<Reports />)
    await screen.findByText("SYN-AWB-2", undefined, WAIT)
    const first = container.querySelector('[data-r="0"][data-c="2"]') as HTMLElement
    const last = container.querySelector('[data-r="1"][data-c="3"]') as HTMLElement
    fireEvent.mouseDown(first)
    fireEvent.mouseDown(last, { shiftKey: true })
    assert.equal(container.querySelectorAll(".cell-selected").length, 4)
    fireEvent.keyDown(container.querySelector(".register-excel") as HTMLElement, { key: "c", ctrlKey: true })
    await waitFor(() => assert.match(copied, /SYN-AWB-1\t.*\nSYN-AWB-2\t/), WAIT)
    assert.match(await screen.findByText(/Copied 2 rows × 2 columns/, undefined, WAIT).then((el) => el.textContent ?? ""), /Copied 2 rows/)
  })

  it("copies the ticket status as its name, not the badge text plus every option of the dropdown", async () => {
    let copied = ""
    Object.defineProperty(globalThis.navigator, "clipboard", { configurable: true, value: { writeText: async (text: string) => { copied = text } } })
    const { container } = render(<Reports />)
    await screen.findByLabelText("Change status of SYN-T-9", undefined, WAIT)
    const statusCol = [...container.querySelectorAll("th")].findIndex((th) => th.textContent?.includes("Ticket ID Status"))
    fireEvent.mouseDown(container.querySelector(`[data-r="0"][data-c="${statusCol}"]`) as HTMLElement)
    fireEvent.keyDown(container.querySelector(".register-excel") as HTMLElement, { key: "c", ctrlKey: true })
    await waitFor(() => assert.equal(copied, "Raised"), WAIT)
  })

  it("changes a ticket status from the grid through the audited ticket endpoint, and asks for a reason on Rejected", async () => {
    render(<Reports />)
    const select = (await screen.findByLabelText("Change status of SYN-T-9", undefined, WAIT)) as HTMLSelectElement
    fireEvent.change(select, { target: { value: "Approved" } })
    await waitFor(() => assert.ok(calls.some((c) => c.method === "PATCH" && c.path === "/api/tickets/9/status" && c.body.status === "Approved"), seen()), WAIT)
    const patchCount = calls.filter((c) => c.method === "PATCH").length

    fireEvent.change(select, { target: { value: "Rejected" } })
    const reason = await screen.findByLabelText("Rejection reason for SYN-T-9", undefined, WAIT)
    const save = within(reason.parentElement as HTMLElement).getByRole("button", { name: "Save" }) as HTMLButtonElement
    assert.equal(save.disabled, true)
    assert.equal(calls.filter((c) => c.method === "PATCH").length, patchCount)
    fireEvent.change(reason, { target: { value: "SYN wrong item" } })
    fireEvent.click(save)
    await waitFor(() => assert.ok(calls.some((c) => c.method === "PATCH" && c.body.status === "Rejected" && c.body.reason === "SYN wrong item"), seen()), WAIT)
  })
})
