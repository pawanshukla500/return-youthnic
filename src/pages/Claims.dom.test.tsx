// DOM tests of the claim queue and its View Details pop-up (src/pages/Claims.tsx) with a stubbed API. SYN- data only.
import "../../desktop/renderer/test-setup/register-dom.ts"
import { after, afterEach, before, describe, it } from "node:test"
import assert from "node:assert/strict"
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import type { AutomationAgent, AutomationJob, AutomationPanelStatus, ClaimDetail, ClaimMediaRow } from "../types"
import { WorkspaceContext, type WorkspaceValue } from "../workspace"
import { Claims } from "./Claims"

const timers = new Set<ReturnType<typeof setTimeout>>()
const realSetInterval = globalThis.setInterval
const realSetTimeout = globalThis.setTimeout
const realFetch = globalThis.fetch
const realConfirm = globalThis.confirm
const realPrompt = globalThis.prompt
let agentsStatus = 200
let agentsList: AutomationAgent[] = []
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
  // A Meesho claim saved without its parcel condition.
  13: { ...claim(13, "manual_action_required", []), marketplaceId: 1, marketplace: "Meesho" },
  // Meesho refused this one under its own policy (job 33).
  16: { ...claim(16, "rejected", []), marketplaceId: 1, marketplace: "Meesho" },
  // A Flipkart claim an older desktop filed with the SPF Claim ID instead of the Incident ID.
  15: {
    ...claim(15, "submitted", []),
    marketplaceId: 2,
    marketplace: "Flipkart",
    followUp: {
      isActive: true, stage: "scheduled", stopReason: "", marketplaceClaimId: "20261208000000000000001",
      lastCheckedAt: null, nextCheckAt: null, statusAtLastCheck: "", lastStatusText: "",
    },
  },
  // An Amazon return of two items in one parcel, held because nobody said which item is which.
  17: {
    ...claim(17, "manual_action_required", []),
    marketplaceIssueCode: "wrong_barcode_rto",
    safetItems: ["A", "B"].map((x) => ({ asin: `SYNASIN${x}`, sku: `SYN-SKU-${x}`, name: `SYN item ${x}`, maxQuantity: 1, issueCode: "", quantity: 1, claimId: "" })),
  },
}

const ago = (ms: number) => new Date(Date.now() - ms).toISOString()

function panel(key: string, name: string, extra: Partial<AutomationPanelStatus> = {}): AutomationPanelStatus {
  return { key, name, automated: true, state: "idle", reloginRequired: false, sessionSavedAt: null, lastResult: null, lastResultAt: null, consecutiveErrors: 0, ...extra }
}

function agent(id: number, extra: Partial<AutomationAgent>): AutomationAgent {
  return {
    id, agentUuid: `SYN-UUID-${id}`, agentName: `SYN-PC-${id}`, hostname: `SYN-HOST-${id}`, platform: "win32", version: "1.3.50",
    status: "online", lastHeartbeatAt: ago(20_000), currentTaskInfo: {}, isAuthorized: true, active: false, ...extra,
  }
}

const AGENTS: AutomationAgent[] = [
  agent(1, {
    active: true,
    currentTaskInfo: {
      status: "busy",
      version: "1.3.54",
      activeJobId: 31,
      marketplace: "Meesho",
      panels: [
        panel("meesho", "Meesho", { sessionSavedAt: ago(3_600_000), sessionCheckedAt: ago(3_600_000), sessionValid: true }),
        panel("flipkart", "Flipkart", { sessionSavedAt: ago(3_600_000), reloginRequired: true }),
        panel("myntra_vb", "Myntra VB", { sessionSavedAt: ago(3_600_000), consecutiveErrors: 2, lastResult: "SYN-Login button not found" }),
        // An older desktop sends a session marker and neither check field: never green.
        panel("amazon", "Amazon", { automated: false, sessionSavedAt: ago(3_600_000) }),
        panel("myntra_ej", "Myntra EJ", { sessionSavedAt: ago(3_600_000), sessionCheckedAt: ago(60_000), sessionValid: false }),
        panel("ajio", "Ajio", { automated: false, sessionSavedAt: ago(3_600_000), sessionCheckedAt: ago(60_000), sessionValid: false }),
        // Signed in at its last check, but that check is 30 h old.
        panel("shopify", "Shopify", { sessionSavedAt: ago(40 * 3_600_000), sessionCheckedAt: ago(30 * 3_600_000), sessionValid: true }),
        // A check stamped 2 h ahead (the PC clock runs fast) is not fresh, so not green.
        panel("syn_future", "SYN Future", { sessionSavedAt: ago(3_600_000), sessionCheckedAt: ago(-2 * 3_600_000), sessionValid: true }),
        panel("syn_panel", "SYN Panel"),
      ],
      lastError: { message: "SYN-Timeout on submit", at: ago(120_000) },
    },
  }),
  agent(2, { currentTaskInfo: { status: "idle" } }),
  agent(3, { status: "offline", lastHeartbeatAt: ago(10 * 86_400_000) }),
]

function job(id: number, claimId: number, stage: string, extra: Partial<AutomationJob> = {}): AutomationJob {
  return {
    id, claimId, marketplace: "Meesho", accountName: "Meesho", orderNumber: `SYN-ORDER-${claimId}`, trackingId: `SYN-AWB-${claimId}`,
    claimReason: "SYN reason", claimTitle: "SYN", stage, checkpoint: "", browserMode: "headful", attempts: 1, maxAttempts: 3,
    nextRetryAt: null, failureReason: "", marketplaceClaimId: "", submissionScreenshotPath: "", manualActionReason: "", logs: [],
    claimStatus: "manual_action_required", leaseExpiresAt: null, agentName: "SYN-PC-1", startedAt: null, completedAt: null,
    createdAt: ago(600_000), updatedAt: ago(300_000), ...extra,
  }
}

const JOBS: AutomationJob[] = [
  job(31, 13, "manual_intervention_required", {
    orderNumber: "SYN-ORDER-P31", // no "13" inside: only a claimId filter finds this job, as on the real server
    trackingId: "SYN-AWB-P31",
    checkpoint: "packet_state",
    manualActionReason: "SYN-Parcel condition not recorded",
    leaseExpiresAt: ago(60_000), // a stopped job: a past lease here is not a lost worker
    logs: [
      { level: "info", message: "SYN-entry from before timestamps" },
      { timestamp: "2026-12-08T10:00:00.000Z", level: "warn", message: "SYN-warned" },
      { timestamp: "2026-12-08T10:01:00.000Z", level: "error", message: "SYN-stopped" },
    ],
  }),
  job(32, 14, "submitting", { checkpoint: "upload_evidence", leaseExpiresAt: ago(60_000), claimStatus: "processing" }),
  // Meesho refused this one under its own policy (Rejected); the next order's refusal still needs a person.
  job(33, 16, "not_eligible", { claimStatus: "rejected", manualActionReason: "SYN-policy refusal" }),
  job(34, 17, "not_eligible"),
]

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
    statement: [
      { month: "2026-12", marketplaceId: 6, name: "Amazon", filed: 7, filedValue: 7000, approved: 2, approvedValue: 1900, rejected: 1, rejectedValue: 300, received: 1, receivedValue: 850 },
      { month: "2026-12", marketplaceId: 2, name: "Flipkart", filed: 3, filedValue: 3000, approved: 0, approvedValue: 0, rejected: 1, rejectedValue: 200, received: 0, receivedValue: 0 },
    ],
    unpaid: { count: 1, value: 950, withoutAmount: 0 },
    rejectionReasons: [
      { reason: "SYN reason one", count: 4, value: 400, named: true, example: "SYN wording one" },
      { reason: "SYN reason two", count: 3, value: 300, named: true, example: "" },
      { reason: "SYN reason three", count: 2, value: 200, named: true, example: "" },
      { reason: "SYN reason four", count: 1, value: 100, named: true, example: "" },
      { reason: "SYN no reason", count: 5, value: 500, named: false, example: "" },
    ],
    rejectedClaims: [
      { day: "2026-12-04", marketplace: "Amazon", claimId: 71, scanId: 701, orderId: "SYN-REJ-1", awb: "SYN-R1-AWB", ticket: "SYN-T1", value: 300, text: "SYN video unclear", reason: "VMS / packing video missing or unclear", department: "Forward Team", resolved: false, note: "" },
      { day: "2026-12-03", marketplace: "Flipkart", claimId: 72, scanId: 702, orderId: "SYN-REJ-2", awb: "SYN-R2-AWB", ticket: "SYN-T2", value: 200, text: "SYN wrong issue", reason: "Wrong claim type or sub issue selected", department: "Return Team", resolved: true, note: "SYN retrained" },
    ],
    departments: [
      { department: "Forward Team", count: 1, value: 300, open: 1, resolved: 0, reasons: [{ reason: "VMS / packing video missing or unclear", count: 1 }] },
      { department: "Return Team", count: 1, value: 200, open: 0, resolved: 1, reasons: [{ reason: "Wrong claim type or sub issue selected", count: 1 }] },
    ],
  }
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } })
}

before(() => {
  agentsList = AGENTS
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
    if (url.pathname === "/api/claims/mistakes") return json(200, { ok: true })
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
    if (url.pathname === "/api/automation/jobs") {
      // Mirrors listAutomationJobs: claimId matches the job's claim, search only the order, AWB, title and ticket.
      const claimId = Number(url.searchParams.get("claimId") || 0)
      const search = (url.searchParams.get("search") || "").toLowerCase()
      const rows = JOBS.filter((j) => (!claimId || j.claimId === claimId)
        && (!search || [j.orderNumber, j.trackingId, j.claimTitle, j.marketplaceClaimId].some((v) => v.toLowerCase().includes(search))))
      return json(200, { rows, total: 140, page: 1, pageSize: 100 })
    }
    if (url.pathname === "/api/automation/agents") return agentsStatus === 403 ? json(403, { error: "Forbidden" }) : json(200, { agents: agentsList })
    if (url.pathname === "/api/automation/follow-ups") return json(200, { rows: [], total: 4, summary: { active: 4, due: 1, dueSoon: 0, resolved: 0, stopped: 0, withErrors: 2 } })
    if (url.pathname === "/api/automation/credentials") return json(200, { credentials: [] })
    if (url.pathname === "/api/tasks") {
      return json(200, { tasks: [{ id: 5, claimId: 13, marketplaceId: 1, marketplace: "Meesho", kind: "expired_session", title: "SYN-Meesho sign-in expired", note: "SYN-captcha", status: "open", owner: "", source: "desktop", createdAt: ago(900_000), updatedAt: ago(900_000), resolvedAt: null }] })
    }
    if (url.pathname === "/api/tasks/5/resolve") return json(200, { task: {} })
    if (/^\/api\/automation\/jobs\/\d+\/retry$/.test(url.pathname)) return json(200, { ok: true })
    const packet = url.pathname.match(/^\/api\/claims\/(\d+)\/packet-state$/)
    if (packet) {
      CLAIMS[Number(packet[1])].packetState = String(body.packetState)
      return json(200, { ok: true, packetState: body.packetState })
    }
    if (/^\/api\/claims\/\d+\/manual-resolve$/.test(url.pathname)) return json(200, { ok: true })
    if (url.pathname === "/api/claims/17/safet-items") return json(200, { ok: true, queued: true })
    if (url.pathname === "/api/claims/11/safet-reason") return json(200, { ok: true, queued: true })
    if (url.pathname === "/api/claims/15/flipkart-incident") {
      CLAIMS[15].followUp!.marketplaceClaimId = String(body.incidentId)
      return json(200, { ok: true, from: "20261208000000000000001", to: body.incidentId, changed: true })
    }
    if (/^\/api\/claims\/\d+\/status$/.test(url.pathname)) return json(400, { error: "SYN amount refused" })
    if (url.pathname === "/api/sync/state") return json(200, { cursor: 1 })
    return json(404, { error: "not stubbed" })
  }) as typeof fetch
})

afterEach(() => {
  cleanup()
  calls = []
  agentsStatus = 200
  agentsList = AGENTS
  CLAIMS[13].packetState = ""
  CLAIMS[15].followUp!.marketplaceClaimId = "20261208000000000000001"
  CLAIMS[13].status = "manual_action_required"
  globalThis.prompt = realPrompt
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
  globalThis.prompt = realPrompt
})

const workspace: WorkspaceValue = {
  user: { id: 7, initials: "SA", name: "SYN Admin", email: "syn@example.test", role: "Admin", sidebarLabel: "", assignedMarketplaces: "", scansToday: "0", status: "", lastActive: "" },
  claimsBadge: "0",
  headerDate: "",
  openPage: () => {},
  setClaimsBadge: () => {},
}

async function mountQueue(value: WorkspaceValue = workspace) {
  render(
    <WorkspaceContext.Provider value={value}>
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

  it("shows a refused status change in the pop-up header, which stays in view above the Update button", async () => {
    await mountQueue()
    await openDetails(0)
    const select = screen.getByRole("option", { name: "Select new status…" }).parentElement as HTMLSelectElement
    fireEvent.change(select, { target: { value: (select.options[1] as HTMLOptionElement).value } })
    fireEvent.click(screen.getByRole("button", { name: "Update Status" }))
    const alert = await screen.findByRole("alert")
    assert.equal(alert.textContent, "SYN amount refused")
    assert.ok(alert.closest(".claim-modal-head"), "the header is sticky, the body scrolls away")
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

  it("shows what was filed and received by month, and only the top three rejection reasons", async () => {
    await mountQueue()
    fireEvent.click(screen.getByRole("button", { name: /Overview & Analytics/ }))
    await waitFor(() => assert.ok(screen.getByText("Top 3 rejection reasons")))
    const table = screen.getByText("Filed, approved, rejected and received").closest("section") as HTMLElement
    const total = [...table.querySelectorAll("tbody tr")].at(-1) as HTMLElement
    assert.match(total.textContent ?? "", /All marketplaces.*₹10,000.*10 claims.*₹1,900.*2 claims.*₹500.*2 claims.*₹850.*1 claim/)
    assert.match(table.textContent ?? "", /1 claim approved in this period \(₹950\) is not marked Paid yet/)
    assert.ok(screen.getByText("SYN reason three"))
    assert.equal(screen.queryByText("SYN reason four"), null)
    assert.ok(screen.getByText(/SYN no reason: 5 claims \(₹500\)\. 1 more reason\./))
    assert.ok(screen.getByText("SYN wording one"))
  })

  it("shows each rejection under its department and saves a resolved mark with its note", async () => {
    await mountQueue()
    const saves = () => calls.filter((c) => c.path === "/api/claims/mistakes")
    fireEvent.click(screen.getByRole("button", { name: /Overview & Analytics/ }))
    await waitFor(() => assert.ok(screen.getByText("Mistakes by department")))
    assert.ok(screen.getByText("SYN-REJ-1"))
    assert.equal(screen.queryByText("SYN-REJ-2"), null, "a resolved one is not in the list to check")
    fireEvent.change(screen.getByLabelText("Note for SYN-REJ-1"), { target: { value: "SYN video added" } })
    const resolve = () => screen.getByRole("button", { name: "Mark resolved for SYN-REJ-1" }) as HTMLButtonElement
    resolve().focus()
    fireEvent.click(resolve())
    await waitFor(() => assert.equal(saves().length, 1))
    assert.equal(saves()[0].method, "PATCH")
    assert.deepEqual(saves()[0].body, { claimId: 71, scanId: 701, department: "Forward Team", resolved: true, note: "SYN video added" })
    await waitFor(() => assert.equal(resolve().disabled, false))
    await waitFor(() => assert.equal(document.activeElement, resolve(), "focus comes back after the save"))
    assert.equal((screen.getByLabelText("Note for SYN-REJ-1") as HTMLInputElement).value, "", "after a save the box shows the server's note, not the old draft")
    fireEvent.click(screen.getByRole("button", { name: "Return Team" }))
    assert.equal(screen.queryByText("SYN-REJ-1"), null, "the department filter applies to the list")
    fireEvent.click(screen.getByRole("button", { name: "All" }))
    assert.ok(screen.getByText("SYN-REJ-2"))
    // A note on its own can be saved, without resolving or reopening anything.
    assert.equal(screen.queryByRole("button", { name: /Save note/ }), null)
    fireEvent.change(screen.getByLabelText("Note for SYN-REJ-2"), { target: { value: "SYN only a note" } })
    fireEvent.click(screen.getByRole("button", { name: "Save note for SYN-REJ-2" }))
    await waitFor(() => assert.equal(saves().length, 2))
    assert.equal((saves()[1].body as { note: string; resolved: boolean }).note, "SYN only a note")
    assert.equal((saves()[1].body as { note: string; resolved: boolean }).resolved, true)
  })

  it("asks for both custom dates before it loads anything", async () => {
    await mountQueue()
    fireEvent.click(screen.getByRole("button", { name: /Overview & Analytics/ }))
    await waitFor(() => assert.ok(screen.getByText("Claims raised")))
    fireEvent.click(screen.getByRole("button", { name: "Custom" }))
    calls = []
    // Custom starts on the current period, which ends today. The end date goes back first, so the range is backwards
    // after each change on any run day: no valid range ever exists for the page to load.
    fireEvent.change(screen.getByLabelText("To date"), { target: { value: "2000-01-01" } })
    fireEvent.change(screen.getByLabelText("From date"), { target: { value: "2000-01-09" } })
    await waitFor(() => assert.ok(screen.getByRole("alert").textContent?.includes("on or before")))
    assert.equal(calls.filter((c) => c.path === "/api/claims/analytics").length, 0, "a backwards range is never sent")
    const download = screen.getByRole("button", { name: /Download report/ }) as HTMLButtonElement
    assert.equal(download.disabled, true)
  })
})

async function openAutomation(waitFor_: () => void) {
  await mountQueue()
  fireEvent.click(screen.getByRole("button", { name: /Desktop EXE Automation/ }))
  await waitFor(waitFor_)
}

describe("desktop automation tab", () => {
  it("warns when two PCs are online, marks the active PC and shows each marketplace sign-in", async () => {
    await openAutomation(() => assert.ok(screen.getByRole("alert")))
    assert.equal(screen.getByRole("alert").textContent, "2 PCs are online. Only one should run the claim bot.")
    assert.equal(screen.getAllByText("Active PC").length, 1)
    // The first "SYN-PC-1" is the card heading; the jobs table names the PC too.
    const card = screen.getAllByText("SYN-PC-1")[0].parentElement?.parentElement as HTMLElement
    assert.ok(card.textContent?.includes("Active PC"), "the active badge is on SYN-PC-1")
    assert.ok(card.textContent?.includes("Busy"), "a PC working a job reads Busy")
    assert.ok(card.textContent?.includes("v1.3.54"), "the heartbeat version wins over the registered one")
    assert.ok(screen.getByText(/SYN-Timeout on submit/))
    // Each marketplace reads in its own row: session badge, cookies saved age, last check.
    const table = screen.getByLabelText("Marketplace sign-ins on SYN-PC-1")
    const rowText = (name: string) =>
      Array.from(table.querySelectorAll("tr")).find((tr) => tr.textContent?.includes(name))?.textContent ?? ""
    const rowBadge = (name: string) =>
      Array.from(table.querySelectorAll("tr")).find((tr) => tr.textContent?.includes(name))
        ?.querySelector(".badge") as HTMLElement
    assert.equal(screen.getByText("Signed in").className, "badge success")
    assert.match(rowText("Meesho"), /Signed in.*1h ago.*Signed in · 1h ago/)
    assert.equal(rowBadge("Flipkart").className, "badge warning")
    assert.match(rowText("Flipkart"), /Needs sign-in/)
    assert.equal(rowBadge("Myntra VB").className, "badge danger")
    assert.match(rowText("Myntra VB"), /SYN-Login button not found.*1h ago.*Never checked/)
    assert.equal(rowBadge("Amazon").className, "badge neutral")
    assert.match(rowText("Amazon"), /Not checked.*1h ago.*Never checked/, "an older desktop's cookie alone never reads signed in")
    assert.equal(rowBadge("Myntra EJ").className, "badge warning")
    assert.match(rowText("Myntra EJ"), /Signed out · bot signs in when it next files.*1h ago.*Signed out · 1m ago/)
    assert.equal(rowBadge("Ajio").className, "badge warning")
    assert.match(rowText("Ajio"), /Signed out · sign in again/)
    assert.equal(rowBadge("Shopify").className, "badge neutral")
    assert.match(rowText("Shopify"), /Not checked.*40h ago.*Signed in · 30h ago/)
    assert.equal(rowBadge("SYN Future").className, "badge neutral")
    assert.match(rowText("SYN Future"), /Not checked.*1h ago.*Signed in · in 2h/)
    assert.equal(rowBadge("SYN Panel").className, "badge neutral")
    assert.match(rowText("SYN Panel"), /Not set up.*Not saved.*Never checked/)
    assert.ok(screen.getByText("SYN-PC-3").closest("details"), "a PC offline for 10 days is folded away")
    assert.ok(screen.getByText("Tracking 4 tickets, 1 due. 2 ticket checks with errors, stopped ones included.", { exact: false }))
  })

  it("keeps only the active PC as the primary agent and folds the other PCs away", async () => {
    await openAutomation(() => assert.ok(screen.getByRole("alert")))
    assert.equal(screen.getAllByText("Primary agent").length, 1)
    const primaryCard = screen.getAllByText("SYN-PC-1")[0].parentElement?.parentElement as HTMLElement
    assert.ok(primaryCard.textContent?.includes("Primary agent"), "the badge is on the active PC")
    assert.ok(!primaryCard.closest("details"), "the primary agent card is not folded away")
    const other = screen.getByText("SYN-PC-2")
    assert.ok(other.closest("details"), "the second online PC is folded away, not an equal card")
    assert.match(other.closest("details")?.querySelector("summary")?.textContent ?? "", /1 other PC/, "the fold names the other PCs")
    assert.match(other.closest("details")?.querySelector("summary")?.textContent ?? "", /only the primary agent files claims/, "one active PC means the fold may say so")
  })

  it("lists the newest 100 jobs with their PC, step and lease, and resolves an operator task", async () => {
    await openAutomation(() => assert.ok(screen.getByText("SYN-AWB-14")))
    assert.ok(calls.some((c) => c.path === "/api/automation/jobs" && c.search === "?pageSize=100"))
    assert.ok(screen.getByText(/Showing 4 of 140 jobs/))
    assert.ok(screen.getByText("refused · rejected"), "a policy refusal does not read as manual work")
    assert.ok(screen.getByText("not eligible · manual"))
    assert.equal(screen.getAllByText("Lease expired, worker offline").length, 1, "only the in-flight job with a past lease")
    assert.ok(screen.getByText("SYN-Parcel condition not recorded"), "the reason sits under the step")
    globalThis.prompt = () => " SYN signed in again "
    fireEvent.click(screen.getByRole("button", { name: "Resolve" }))
    // Boolean asserts: a failed assert.equal(element, null) inspects the whole DOM node and runs out of memory.
    await waitFor(() => assert.ok(!screen.queryByText("SYN-Meesho sign-in expired"), "the resolved task leaves the list"))
    // The stub still lists task 5 open, like a poll that left before the resolve committed.
    const before = calls.filter((c) => c.path === "/api/tasks").length
    fireEvent.click(screen.getByRole("button", { name: /Refresh/ }))
    await waitFor(() => assert.ok(calls.filter((c) => c.path === "/api/tasks").length > before))
    await new Promise((resolve) => setTimeout(resolve, 50))
    assert.ok(!screen.queryByText("SYN-Meesho sign-in expired"), "a stale poll does not bring the resolved task back")
    const resolve = calls.find((c) => c.path === "/api/tasks/5/resolve")
    assert.equal(resolve?.method, "PATCH")
    assert.deepEqual(resolve?.body, { resolution: "SYN signed in again" })
  })

  it("opens a job whose log has an entry with no timestamp, and colours entries by level", async () => {
    await openAutomation(() => assert.ok(screen.getByText("SYN-AWB-P31")))
    fireEvent.click(screen.getAllByRole("button", { name: "Inspect Job" })[0])
    await waitFor(() => assert.ok(screen.getByText(/SYN-entry from before timestamps/)))
    assert.ok(screen.getByText("[--:--:--]"))
    const warn = screen.getByText(/SYN-warned/).closest("[data-level]") as HTMLElement
    const error = screen.getByText(/SYN-stopped/).closest("[data-level]") as HTMLElement
    assert.equal(warn.style.color, "#fbbf24", "warn is amber")
    assert.equal(error.style.color, "#f87171", "error is red")
  })

  it("keeps an open Inspect window up to date when a poll brings the job's next step", async () => {
    await openAutomation(() => assert.ok(screen.getByText("SYN-AWB-P31")))
    fireEvent.click(screen.getAllByRole("button", { name: "Inspect Job" })[0])
    await waitFor(() => assert.ok(screen.getByText(/SYN-stopped/)))
    const saved = JOBS[0]
    JOBS[0] = { ...saved, logs: [...saved.logs, { timestamp: "2026-12-08T10:02:00.000Z", level: "info", message: "SYN-queued again" }] }
    try {
      fireEvent.click(screen.getByRole("button", { name: /Refresh/ }))
      await waitFor(() => assert.ok(screen.getByText(/SYN-queued again/), "the open window shows the newest copy of the job"))
    } finally {
      JOBS[0] = saved
    }
  })

  it("gives no two-PC warning when only one PC is online", async () => {
    agentsList = [AGENTS[1], AGENTS[2]]
    await openAutomation(() => assert.ok(screen.getByText("SYN-PC-2")))
    assert.ok(!screen.queryByRole("alert"), "one online PC and one offline PC is the normal setup")
  })

  it("shows no Active PC badge while every live PC may file", async () => {
    // Before any PC leases a job the server marks each live PC active.
    agentsList = [{ ...AGENTS[0], active: true }, { ...AGENTS[1], active: true }]
    await openAutomation(() => assert.ok(screen.getByRole("alert")))
    assert.ok(!screen.queryByText("Active PC"), "a badge on both would not tell the operator which PC files")
    assert.ok(!screen.queryByText(/only the primary agent files claims/), "no PC is the sole filer yet, so the fold must not claim it")
  })

  it("shows a refused claim-bot list as a supervisor-only note and still renders the jobs", async () => {
    agentsStatus = 403
    await openAutomation(() => assert.ok(screen.getByText("Only a supervisor or administrator can see the claim bots.")))
    assert.ok(screen.getByText("SYN-AWB-P31"), "the job queue still loads")
    assert.ok(screen.getByText("SYN-Meesho sign-in expired"), "operator tasks still load")
  })
})

describe("Meesho parcel condition", () => {
  it("asks for Intact or Tampered on a Meesho claim saved without it, then offers Retry", async () => {
    await mountQueue()
    await openDetails(2)
    assert.ok(screen.getByText("📦 Parcel condition not recorded: will be filed as Tampered"))
    assert.ok(screen.getByText(/files this claim as Tampered unless a supervisor records Intact/), "the default is stated, not a guess")
    fireEvent.click(screen.getByRole("button", { name: "Intact" }))
    await waitFor(() => assert.ok(screen.getByText(/Parcel recorded as Intact/)))
    const status = screen.getByRole("status")
    assert.ok(/Parcel recorded as Intact/.test(status.textContent || ""), "the confirmation is announced")
    await waitFor(() => assert.ok(document.activeElement === status, "focus moves from the removed button to the confirmation"))
    assert.deepEqual(calls.find((c) => c.path === "/api/claims/13/packet-state")?.body, { packetState: "Intact" })
    await waitFor(() => assert.ok(!screen.queryByRole("button", { name: "Tampered" }), "the choice goes once the claim has it"))
    await waitFor(() => assert.ok(screen.getByText(/Use Retry Automation below/), "the modal found the claim's job by claimId"))
    assert.ok(calls.some((c) => c.path === "/api/automation/jobs" && c.search === "?claimId=13"))
    fireEvent.click(screen.getByRole("button", { name: "Retry Automation" }))
    await waitFor(() => assert.ok(calls.some((c) => c.method === "POST" && c.path === "/api/automation/jobs/31/retry")))
  })

  it("says the marketplace refused a Rejected claim, and offers no Retry for it", async () => {
    await mountQueue()
    await openDetails(4)
    await waitFor(() => assert.ok(screen.getByText("Refused by the marketplace, claim Rejected:")))
    assert.ok(!screen.queryByRole("button", { name: "Retry Automation" }))
  })

  it("shows no parcel choice on a Meesho claim that is already filed", async () => {
    for (const status of ["submitted", "approved"]) {
      cleanup()
      CLAIMS[13].status = status
      await mountQueue()
      await openDetails(2)
      assert.ok(!screen.queryByText(/will be filed as Tampered/), `no parcel choice on a ${status} claim`)
      assert.ok(!screen.queryByRole("button", { name: "Intact" }))
    }
  })

  it("shows no parcel choice on a non-Meesho claim", async () => {
    await mountQueue()
    await openDetails(0)
    assert.ok(!screen.queryByText(/Parcel condition not recorded/))
  })
})

describe("Flipkart Incident ID", () => {
  it("says a stored Claim ID is not the ticket and lets a supervisor save the Incident ID", async () => {
    await mountQueue()
    await openDetails(3)
    assert.ok(screen.getByText("⚠️ This is Flipkart's Claim ID; the Incident ID is still being looked up"))
    const save = screen.getByRole("button", { name: "Save Incident ID" }) as HTMLButtonElement
    assert.equal(save.disabled, true)
    assert.equal(save.title, "Enter the Incident ID: IN followed by 20 digits.")
    fireEvent.change(screen.getByLabelText("Flipkart Incident ID"), { target: { value: "20261208000000000000001" } })
    assert.equal(save.disabled, true, "the Claim ID is never accepted as the ticket")
    fireEvent.change(screen.getByLabelText("Flipkart Incident ID"), { target: { value: " in26120800000000000001 " } })
    assert.equal(save.disabled, false)
    fireEvent.click(save)
    await waitFor(() => assert.ok(calls.some((c) => c.path === "/api/claims/15/flipkart-incident")))
    assert.deepEqual(calls.find((c) => c.path === "/api/claims/15/flipkart-incident")?.body, { incidentId: "IN26120800000000000001" })
    await waitFor(() => assert.ok(!screen.queryByText(/This is Flipkart's Claim ID/), "the warning goes once the ticket is the Incident ID"))
  })

  it("finds a Claim ID kept only on the Return Register, as the server does", async () => {
    const saved = CLAIMS[15]
    CLAIMS[15] = { ...saved, followUp: null, registerTicketCode: "20261208000000000000001" }
    try {
      await mountQueue()
      await openDetails(3)
      assert.ok(screen.getByText("⚠️ This is Flipkart's Claim ID; the Incident ID is still being looked up"))
      assert.ok(screen.getByLabelText("Flipkart Incident ID"))
    } finally {
      CLAIMS[15] = saved
    }
  })

  it("is disabled with the reason for an operator", async () => {
    await mountQueue({ ...workspace, user: { ...workspace.user, role: "Operator" } })
    await openDetails(3)
    const input = screen.getByLabelText("Flipkart Incident ID") as HTMLInputElement
    const save = screen.getByRole("button", { name: "Save Incident ID" }) as HTMLButtonElement
    assert.equal(input.disabled, true)
    assert.equal(save.disabled, true)
    assert.equal(save.title, "Only a supervisor or administrator can record the Incident ID.")
  })

  it("shows no Incident ID warning on another marketplace's claim", async () => {
    await mountQueue()
    await openDetails(1)
    assert.equal(screen.queryByLabelText("Flipkart Incident ID"), null)
  })
})

describe("Amazon two-item return", () => {
  it("saves what happened to each item, and only once something is chosen", async () => {
    await mountQueue()
    await openDetails(5)
    const save = screen.getByRole("button", { name: "Save items" }) as HTMLButtonElement
    assert.equal(save.disabled, true)
    assert.equal(save.title, "Choose what happened to at least one item.")
    assert.ok(!screen.queryByRole("option", { name: "Received damaged" }), "the claim is not a damaged one")
    fireEvent.change(screen.getByLabelText("What happened to SYN-SKU-A"), { target: { value: "wrong_return" } })
    fireEvent.change(screen.getByLabelText("What happened to SYN-SKU-B"), { target: { value: "item_not_received" } })
    fireEvent.click(save)
    await waitFor(() => assert.ok(screen.getByText("Saved. The claim is queued for the claim bot.")))
    assert.deepEqual(calls.find((c) => c.path === "/api/claims/17/safet-items")?.body, {
      items: [
        // No claim ID was typed, so none is sent and the server keeps what it has.
        { asin: "SYNASINA", issueCode: "wrong_return", quantity: 1 },
        { asin: "SYNASINB", issueCode: "item_not_received", quantity: 1 },
      ],
    })
  })
})

describe("Amazon reason and sub-reason", () => {
  it("saves a changed sub-reason, and asks for the observed condition of a damaged return", async () => {
    CLAIMS[11].safeTReason = {
      subReason: "NOCOT-a",
      observedCondition: "",
      options: [
        { subReason: "NOCOT-a", reason: "SYN wrong item", text: "SYN different item" },
        { subReason: "ADMGD-a", reason: "SYN damaged", text: "SYN damaged item" },
      ],
    }
    try {
      await mountQueue()
      await openDetails(0)
      const save = screen.getByRole("button", { name: "Save reason" }) as HTMLButtonElement
      assert.equal(save.title, "Change the reason or the observed condition first.")
      fireEvent.change(screen.getByLabelText("Amazon reason and sub-reason"), { target: { value: "ADMGD-a" } })
      assert.equal(save.title, "Describe the observed condition.")
      assert.equal(save.disabled, true)
      fireEvent.change(screen.getByLabelText("Observed condition"), { target: { value: "SYN torn" } })
      fireEvent.click(save)
      await waitFor(() => assert.ok(screen.getByText("Saved. The claim is queued for the claim bot.")))
      assert.deepEqual(calls.find((c) => c.path === "/api/claims/11/safet-reason")?.body, { subReason: "ADMGD-a", observedCondition: "SYN torn" })
    } finally {
      delete CLAIMS[11].safeTReason
    }
  })
})

describe("Amazon two-item return: quantities", () => {
  it("holds Save for a quantity that is not one of what came, and confirms exactly what is sent", async () => {
    const [first] = CLAIMS[17].safetItems!
    const real = window.confirm
    let asked = ""
    first.maxQuantity = 2
    window.confirm = (message?: string) => {
      asked = String(message)
      return true
    }
    try {
      await mountQueue()
      await openDetails(5)
      fireEvent.change(screen.getByLabelText("What happened to SYN-SKU-A"), { target: { value: "wrong_return" } })
      const save = screen.getByRole("button", { name: "Save items" }) as HTMLButtonElement
      const quantity = screen.getByLabelText("Quantity of SYN-SKU-A") as HTMLInputElement
      for (const bad of ["", "3"]) {
        fireEvent.change(quantity, { target: { value: bad } })
        assert.equal(quantity.value, bad, "a cleared field stays cleared")
        assert.equal(save.title, "Enter a quantity from 1 to 2 for SYN-SKU-A.")
      }
      fireEvent.change(quantity, { target: { value: "2" } })
      fireEvent.click(save)
      await waitFor(() => assert.ok(screen.getByText("Saved. The claim is queued for the claim bot.")))
      assert.ok(asked.includes("SYN-SKU-A: Wrong item received × 2"), asked)
    } finally {
      first.maxQuantity = 1
      window.confirm = real
    }
  })
})
