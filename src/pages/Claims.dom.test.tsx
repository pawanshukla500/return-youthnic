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
