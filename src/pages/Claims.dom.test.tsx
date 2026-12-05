// DOM tests of the claim queue and its View Details pop-up (src/pages/Claims.tsx) with a stubbed API. SYN- data only.
import "../../desktop/renderer/test-setup/register-dom.ts"
import { after, afterEach, before, describe, it } from "node:test"
import assert from "node:assert/strict"
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import type { ClaimDetail, ClaimMediaRow } from "../types"
import { WorkspaceContext, type WorkspaceValue } from "../workspace"
import { Claims } from "./Claims"

const timers = new Set<ReturnType<typeof setTimeout>>()
const realSetInterval = globalThis.setInterval
const realSetTimeout = globalThis.setTimeout
const realFetch = globalThis.fetch
const realConfirm = globalThis.confirm
let calls: { method: string; path: string; search: string; body: Record<string, unknown> }[] = []

function media(id: number, extra: Partial<ClaimMediaRow> = {}): ClaimMediaRow {
  return {
    id,
    fieldKey: "return_contents",
    contentHash: `SYN-HASH-${id}`,
    sizeBytes: 80_000,
    mimeType: "image/jpeg",
    originalFilename: `SYN-${id}.jpg`,
    capturedAt: null,
    uploadedBy: "SYN Operator",
    uploadedAt: "2026-12-04T10:00:00.000Z",
    active: true,
    retentionUntil: "2028-12-04",
    purgedAt: null,
    ...extra,
  }
}

function claim(id: number, status: string, mediaRows: ClaimMediaRow[]): ClaimDetail {
  return {
    id,
    receiptScanId: id,
    marketplaceId: 6,
    marketplace: "Amazon",
    claimTemplateId: 1,
    claimReason: "Wrong / Different Item Returned",
    claimTitle: `SYN claim ${id}`,
    claimDescription: "SYN description",
    remarks: "",
    status,
    createdBy: "SYN Operator",
    createdAt: "2026-12-04T10:00:00.000Z",
    updatedAt: "2026-12-04T10:00:00.000Z",
    trackingId: `SYN-AWB-${id}`,
    orderId: `SYN-ORDER-${id}`,
    mediaCount: mediaRows.filter((m) => m.active).length,
    purgedCount: mediaRows.filter((m) => m.purgedAt).length,
    marketplaceIssueCode: "",
    marketplaceIssueLabel: "",
    subOrderId: "",
    awb: `SYN-AWB-${id}`,
    packetState: "",
    packetId: "NA",
    returnType: "",
    receivedDate: "",
    dueDate: "",
    daysRemaining: null,
    overdue: false,
    missingAmount: 0,
    totalPrice: 0,
    claimAmount: 0,
    approvedAmount: 0,
    paidAmount: 0,
    payoutReference: "",
    payoutDate: "",
    media: mediaRows,
    history: [{ fromStatus: "", toStatus: status, reason: "SYN filed", changedBy: "SYN Operator", changedAt: "2026-12-04T10:00:00.000Z" }],
    evidenceComplete: true,
    missingEvidence: [],
    followUp: null,
  }
}

const CLAIMS: Record<number, ClaimDetail> = {
  11: claim(11, "ready_for_claim", [media(1), media(2)]),
  12: claim(12, "submitted", [media(3, { active: false, purgedAt: "2026-12-04T12:00:00.000Z" })]),
}

function metrics(raised: number, approved: number, rejected: number, submitted: number, open: number, value: number) {
  const decided = approved + rejected
  return { raised, approved, rejected, submitted, open, approvalRate: decided ? Math.round((approved / decided) * 1000) / 10 : null, claimValue: value, approvedValue: 0, recoveredValue: 0 }
}

function analytics(params: URLSearchParams) {
  const months = Number(params.get("months")) === 12 ? 12 : 6
  return {
    range: { from: params.get("from"), to: params.get("to"), previousFrom: "2026-11-01", previousTo: "2026-11-05" },
    marketplaceId: params.get("marketplaceId") ? Number(params.get("marketplaceId")) : null,
    current: metrics(12, 6, 2, 3, 1, 12000),
    previous: metrics(8, 3, 3, 1, 1, 8000),
    months: Array.from({ length: months }, (_, i) => ({ month: `2026-${String(i + 1).padStart(2, "0")}`, ...metrics(i, i ? 1 : 0, 0, 0, i ? i - 1 : 0, 100 * i) })),
    marketplaces: [{ marketplaceId: 6, name: "Amazon", previousRaised: 8, ...metrics(12, 6, 2, 3, 1, 12000) }],
  }
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } })
}

before(() => {
  ;(globalThis as { WebSocket?: unknown }).WebSocket = undefined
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
  globalThis.confirm = () => true
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
    const url = new URL(raw, "http://localhost")
    const method = (init?.method ?? "GET").toUpperCase()
    const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : {}
    calls.push({ method, path: url.pathname, search: url.search, body })
    if (url.pathname === "/api/claims") return json(200, { stats: [], total: "0", slices: [], rows: [] })
    if (url.pathname === "/api/claims/analytics") return json(200, analytics(url.searchParams))
    if (url.pathname === "/api/claims/queue") {
      const rows = Object.values(CLAIMS)
      return json(200, { rows, total: rows.length, page: 1, pageSize: 25, tabCounts: { all: 2, open: 1, submitted: 1, approved: 0, rejected: 0 } })
    }
    if (url.pathname === "/api/accounts") return json(200, { accounts: [{ id: 6, name: "Amazon" }] })
    if (url.pathname === "/api/claims/templates") {
      return json(200, {
        templates: [{
          id: 1, marketplaceId: 6, marketplaceName: "Amazon", name: "SYN", description: "", active: true, sortOrder: 1,
          fields: [{ id: 1, fieldKey: "return_contents", fieldLabel: "Contents of the Return", fieldType: "image", required: true, minCount: 1, maxCount: 2, maxFileSizeMb: 10, sortOrder: 1, active: true }],
        }],
      })
    }
    const detail = url.pathname.match(/^\/api\/claims\/(\d+)$/)
    if (detail) return json(200, { claim: CLAIMS[Number(detail[1])] })
    if (url.pathname === "/api/automation/jobs") return json(200, { rows: [] })
    if (/^\/api\/claims\/\d+\/manual-resolve$/.test(url.pathname)) return json(200, { ok: true })
    if (url.pathname === "/api/sync/state") return json(200, { cursor: 1 })
    return json(404, { error: "not stubbed" })
  }) as typeof fetch
})

afterEach(() => {
  cleanup()
  calls = []
})

after(() => {
  for (const id of timers) {
    clearTimeout(id)
    clearInterval(id)
  }
  globalThis.setInterval = realSetInterval
  globalThis.setTimeout = realSetTimeout
  globalThis.fetch = realFetch
  globalThis.confirm = realConfirm
})

const workspace: WorkspaceValue = {
  user: { id: 7, initials: "SA", name: "SYN Admin", email: "syn@example.test", role: "Admin", sidebarLabel: "", assignedMarketplaces: "", scansToday: "0", status: "", lastActive: "" },
  claimsBadge: "0",
  headerDate: "",
  openPage: () => {},
  setClaimsBadge: () => {},
}

async function mountQueue() {
  render(
    <WorkspaceContext.Provider value={workspace}>
      <Claims />
    </WorkspaceContext.Provider>,
  )
  await waitFor(() => assert.ok(screen.getByText("SYN-AWB-11")))
}

async function openDetails(index: number) {
  fireEvent.click(screen.getAllByRole("button", { name: "View Details" })[index])
  await waitFor(() => assert.ok(screen.getByText(/Evidence \(/)))
}

describe("claim queue", () => {
  it("has exactly four tabs: Open, Claim Submitted, Approved, Rejected", async () => {
    await mountQueue()
    const tabs = screen.getAllByRole("tab").map((tab) => tab.textContent?.replace(/[\d,…]+$/, "").trim())
    assert.deepEqual(tabs, ["Open", "Claim Submitted", "Approved", "Rejected"])
    assert.ok(calls.some((c) => c.path === "/api/claims/queue" && c.search.includes("tab=open")), "Open is the first tab loaded")
    fireEvent.click(screen.getByRole("tab", { name: /Claim Submitted/ }))
    await waitFor(() => assert.ok(calls.some((c) => c.path === "/api/claims/queue" && c.search.includes("tab=submitted"))))
    assert.ok(screen.getByText("🗑 Deleted after filing"), "a purged claim says so in the Evidence column")
  })

  it("lets a supervisor save a manual ticket ID on an unfiled claim, and offers its evidence as one ZIP", async () => {
    await mountQueue()
    await openDetails(0)
    const zip = screen.getByRole("link", { name: /Download all \(ZIP\)/ })
    assert.equal(zip.getAttribute("href"), "/api/claims/11/media/zip")
    const save = screen.getByRole("button", { name: "Save ticket ID" }) as HTMLButtonElement
    assert.equal(save.disabled, true, "nothing to save until a ticket ID is typed")
    fireEvent.change(screen.getByLabelText("Marketplace ticket ID"), { target: { value: " SYN-TICKET-1 " } })
    assert.equal(save.disabled, false)
    fireEvent.click(save)
    await waitFor(() => assert.ok(calls.some((c) => c.path === "/api/claims/11/manual-resolve")))
    assert.deepEqual(calls.find((c) => c.path === "/api/claims/11/manual-resolve")?.body, { marketplaceClaimId: "SYN-TICKET-1" })
  })

  it("shows a filed claim's deleted evidence as a note, with no ticket entry and no ZIP", async () => {
    await mountQueue()
    await openDetails(1)
    assert.ok(screen.getByText("🗑 Evidence deleted after filing"))
    assert.equal(screen.queryByLabelText("Marketplace ticket ID"), null, "a filed claim already has its ticket")
    const zip = screen.getByRole("button", { name: /Download all \(ZIP\)/ }) as HTMLButtonElement
    assert.equal(zip.disabled, true)
  })
})

describe("claims overview", () => {
  it("compares the period with the previous one and follows the period and marketplace filters", async () => {
    await mountQueue()
    fireEvent.click(screen.getByRole("button", { name: /Overview & Analytics/ }))
    await waitFor(() => assert.ok(screen.getByText("Claims overview")))
    await waitFor(() => assert.ok(screen.getByText("Claims raised")))
    const first = calls.find((c) => c.path === "/api/claims/analytics")
    assert.ok(first?.search.includes("months=6"), "six months by default")
    assert.match(first?.search ?? "", /from=\d{4}-\d{2}-01&to=\d{4}-\d{2}-\d{2}/, "this month by default")
    // Approved went 3 -> 6, rejected 3 -> 2: both read as good news.
    assert.ok(screen.getAllByText("+3 (+100%)").some((el) => el.closest(".ov-change.good")))
    assert.ok(screen.getAllByText("−1 (−33%)").some((el) => el.closest(".ov-change.good")))
    assert.ok(screen.getAllByText("75.0%").some((el) => el.classList.contains("ov-tile-value")), "approval rate tile: 6 of 8 decided")

    calls = []
    fireEvent.click(screen.getByRole("button", { name: "Last 6 months" }))
    await waitFor(() => assert.ok(calls.some((c) => c.path === "/api/claims/analytics")))
    assert.match(calls.at(-1)?.search ?? "", /from=\d{4}-\d{2}-01&to=\d{4}-\d{2}-(28|29|30|31)/, "whole months")

    calls = []
    fireEvent.change(screen.getByLabelText("Marketplace"), { target: { value: "6" } })
    await waitFor(() => assert.ok(calls.some((c) => c.path === "/api/claims/analytics" && c.search.includes("marketplaceId=6"))))

    calls = []
    fireEvent.click(screen.getByRole("button", { name: "12 months" }))
    await waitFor(() => assert.ok(calls.some((c) => c.path === "/api/claims/analytics" && c.search.includes("months=12"))))
    await waitFor(() => assert.ok(screen.getByText("Total, 12 months")))
    // Each month is reachable on its own; the chart is a labelled group, not one image that hides them.
    assert.equal(screen.getByRole("group", { name: "Claims raised per month" }).querySelectorAll("[role=img][tabindex='0']").length, 12)
  })

  it("asks for both custom dates before it loads anything", async () => {
    await mountQueue()
    fireEvent.click(screen.getByRole("button", { name: /Overview & Analytics/ }))
    await waitFor(() => assert.ok(screen.getByText("Claims raised")))
    fireEvent.click(screen.getByRole("button", { name: "Custom" }))
    calls = []
    fireEvent.change(screen.getByLabelText("From date"), { target: { value: "2026-12-09" } })
    fireEvent.change(screen.getByLabelText("To date"), { target: { value: "2026-12-01" } })
    await waitFor(() => assert.ok(screen.getByRole("alert").textContent?.includes("on or before")))
    assert.equal(calls.filter((c) => c.path === "/api/claims/analytics").length, 0, "a backwards range is never sent")
    const download = screen.getByRole("button", { name: /Download summary/ }) as HTMLButtonElement
    assert.equal(download.disabled, true)
  })
})

