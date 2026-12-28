// DOM tests of the scan bench (src/pages/ScanReturns.tsx) with a stubbed API. Synthetic SYN- data only.
import "../../../desktop/renderer/test-setup/register-dom.ts"
import { after, afterEach, before, describe, it } from "node:test"
import assert from "node:assert/strict"
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import type { IssueCategory, LookupItem, LookupShipment, ObdInfo, ScanReceipt } from "../../types"
import { WorkspaceContext, type WorkspaceValue } from "../../workspace"
import { RecallBench, type Receipt } from "../recall/RecallBench"
import { ScanReturns } from "../ScanReturns"
import { OBD_MESSAGE, OBD_TITLE } from "./steps"

// Live sync opens a socket and polls on timers that never stop; track every timer so the file can end cleanly.
const timers = new Set<ReturnType<typeof setTimeout>>()
const realSetInterval = globalThis.setInterval
const realSetTimeout = globalThis.setTimeout
const realFetch = globalThis.fetch

const CATEGORIES: IssueCategory[] = [
  { code: "no_issue", label: "No Issue", isClear: true, isMissing: false, requiresTicket: false, allowsSubIssue: false, requiresSubIssue: false },
  { code: "iron_send", label: "Iron Send", isClear: false, isMissing: false, requiresTicket: false, allowsSubIssue: false, requiresSubIssue: false, isOperational: true },
  { code: "damaged_product", label: "Damaged Product", isClear: false, isMissing: false, requiresTicket: false, allowsSubIssue: false, requiresSubIssue: false },
  { code: "wrong_product", label: "Wrong Product", isClear: false, isMissing: false, requiresTicket: false, allowsSubIssue: false, requiresSubIssue: false },
  { code: "missing_component", label: "Missing Item", isClear: false, isMissing: true, requiresTicket: false, allowsSubIssue: true, requiresSubIssue: true },
]

function item(itemId: number, expectedQty: number): LookupItem {
  return {
    itemId,
    orderItemId: `SYN-OI-${itemId}`,
    displayIdentifierKind: "order_line",
    marketplaceSku: `SYN-SKU-${itemId}-XL`,
    productSku: `SYN-MASTER-${itemId}-XL`,
    productSkuSource: "product_master",
    marketplaceSkuIdentifier: "",
    marketplaceSkuIdentifierKind: "",
    productName: `SYN product ${itemId}`,
    expectedQty,
    imageUrl: "",
    colorName: "",
    keyDetail: "",
    brandLabel: "",
    setContents: "",
  }
}

function shipment(shipmentId: number, trackingId: string, marketplace: string, items: LookupItem[], obd?: ObdInfo): LookupShipment {
  return {
    shipmentId,
    trackingId,
    csvTrackingId: trackingId,
    urlTrackingId: "",
    altTrackingId: "",
    forwardTrackingId: "",
    returnEventId: "",
    trackingSource: "tracking_id",
    trackingValidation: "not_applicable",
    scannedTracking: trackingId,
    matchedTrackingField: "tracking_id",
    matchedLeg: "return",
    marketplace,
    marketplaceId: 2,
    orderId: `SYN-ORDER-${shipmentId}`,
    courier: "SYN Courier",
    logisticPartner: "SYN Logistics",
    partnerMethod: "",
    returnType: "Customer Return",
    returnTypeRaw: "customer_return",
    returnReason: "",
    matchedFrom: "tracking_id",
    sourceFile: "SYN.csv",
    sourceBatchId: 1,
    productTitle: "",
    itemSummary: "",
    isMulti: items.length > 1,
    items,
    obd,
  }
}

const OBD_NO_ISSUE: ObdInfo = {
  applicable: true,
  remarks: "NoIssues",
  state: "no_issue",
  covers: { wrong_product: false, sku_change: false, size_change: false, missing_component: false, damaged_product: false },
}

const SHIPMENTS: Record<string, LookupShipment> = {
  "SYN-ONE": shipment(11, "SYN-ONE", "Myntra VB", [item(101, 1)]),
  "SYN-MULTI": shipment(12, "SYN-MULTI", "Myntra VB", [item(201, 1), item(202, 2)]),
  "SYN-FK": shipment(13, "SYN-FK", "Flipkart", [item(301, 1)], OBD_NO_ISSUE),
  "SYN-FLAKY": shipment(14, "SYN-FLAKY", "Ajio", [item(401, 1)]),
  "SYN-NEXT": shipment(15, "SYN-NEXT", "Myntra VB", [item(501, 1)]),
  "SYN-MEE": shipment(16, "SYN-MEE", "Meesho", [item(601, 1)]),
}

// SYN-RUN-<n> codes are returns made on demand for the long back-to-back scanner run; every fourth is multi-item.
function runShipment(tracking: string): LookupShipment | undefined {
  const n = Number(/^SYN-RUN-(\d+)$/.exec(tracking)?.[1])
  if (!n) return undefined
  const items = n % 4 === 1 ? [item(100000 + n, 1), item(200000 + n, 2)] : [item(100000 + n, 1)]
  return (SHIPMENTS[tracking] = shipment(1000 + n, tracking, "Myntra VB", items))
}
// Parcels in the long run. SCAN_RUN_PARCELS=2000 repeats a full warehouse day locally (a few minutes).
const RUN_PARCELS = Number(process.env.SCAN_RUN_PARCELS) || 40

type Call = { method: string; path: string; body: Record<string, unknown> }
let calls: Call[] = []
let failNext: Record<string, number> = {}
let nextScanId = 9000

function receipt(body: Record<string, unknown>): ScanReceipt {
  const ship = Object.values(SHIPMENTS).find((entry) => entry.shipmentId === body.shipmentId)!
  const items = body.items as { issues: { categoryCode: string }[] }[]
  const issueCount = items.flatMap((entry) => entry.issues).filter((issue) => issue.categoryCode !== "iron_send").length
  return {
    replayed: false,
    scan: {
      id: nextScanId++,
      scannedAt: new Date().toISOString(),
      timeLabel: "10:00 am",
      status: issueCount ? "Draft" : "Clear",
      marketplace: ship.marketplace,
      trackingId: ship.trackingId,
      originalTrackingId: ship.trackingId,
      urlTrackingId: "",
      orderId: ship.orderId,
      scannedTracking: String(body.scannedTracking ?? ""),
      matchedTrackingField: "tracking_id",
      matchedLeg: "return",
      logisticPartner: ship.logisticPartner,
      sourceFile: ship.sourceFile,
      sourceBatchId: 1,
    },
    itemCount: ship.items.length,
    issueCount,
    ironSendQty: 0,
    shift: { scanned: "1", correct: "1", issues: "0", ironSend: "0", accuracy: "100%", progress: 1, targetLabel: "1 of 400" },
    claimsBadge: "0",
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
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
    const url = new URL(raw, "http://localhost")
    const method = (init?.method ?? "GET").toUpperCase()
    const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : {}
    calls.push({ method, path: url.pathname, body })
    if (failNext[url.pathname]) {
      failNext[url.pathname] -= 1
      return json(503, { error: "SYN database busy" })
    }
    if (url.pathname === "/api/scan/session") {
      return json(200, {
        shift: { scanned: "0", correct: "0", issues: "0", ironSend: "0", accuracy: "—", progress: 0, targetLabel: "0 of 400" },
        accounts: [],
        issueCategories: CATEGORIES,
        subIssues: [{ id: 7, label: "SYN whole item", categoryCode: "missing_component" }],
      })
    }
    if (url.pathname === "/api/accounts") return json(200, { accounts: [{ id: 2, name: "Flipkart" }] })
    if (url.pathname === "/api/sync/state") return json(200, { cursor: 1 })
    if (url.pathname === "/api/scan/lookup") {
      const tracking = String(body.tracking).toUpperCase()
      const found = SHIPMENTS[tracking] ?? runShipment(tracking)
      return json(200, found ? { status: "found", trackingId: tracking, shipment: found } : { status: "not_found", trackingId: tracking })
    }
    if (url.pathname === "/api/scan/complete" || url.pathname === "/api/scan/correct") return json(200, receipt(body))
    if (url.pathname === "/api/recall/receive") return json(200, recallReceipt([]))
    if (url.pathname === "/api/recall/5/boxes") return json(200, { result: { kind: "box", boxId: 71 }, view: recallReceipt([]) })
    if (url.pathname === "/api/recall/5/scan") {
      const code = String(body.code)
      if (code !== "SYN-WSN-1" && body.unlisted !== true) return json(200, { result: { kind: "unknown" }, view: recallReceipt([]) })
      return json(200, { result: { kind: "counted", unitId: 61 }, view: recallReceipt([recallUnit(code)]) })
    }
    if (url.pathname === "/api/recall/5/units/61/issue") {
      return json(200, recallReceipt([recallUnit("SYN-WSN-1", String(body.categoryCode) || null)]))
    }
    return json(404, { error: "not stubbed" })
  }) as typeof fetch
})

afterEach(() => {
  cleanup()
  calls = []
  failNext = {}
})

after(() => {
  for (const id of timers) {
    clearTimeout(id)
    clearInterval(id)
  }
  globalThis.setInterval = realSetInterval
  globalThis.setTimeout = realSetTimeout
  globalThis.fetch = realFetch
})

const workspace: WorkspaceValue = {
  user: { id: 7, initials: "SA", name: "SYN Admin", email: "syn@example.test", role: "Admin", sidebarLabel: "", assignedMarketplaces: "", scansToday: "0", status: "", lastActive: "" },
  claimsBadge: "0",
  headerDate: "",
  openPage: () => {},
  setClaimsBadge: () => {},
}

async function mountBench() {
  render(
    <WorkspaceContext.Provider value={workspace}>
      <ScanReturns />
    </WorkspaceContext.Provider>,
  )
  await waitFor(() => assert.ok(screen.getAllByRole("button", { name: /Damaged/ }).length > 0))
}

async function scanInBox(code: string) {
  const input = screen.getByLabelText("Tracking ID, AWB or Order ID")
  fireEvent.change(input, { target: { value: code } })
  fireEvent.submit(input.closest("form")!)
}

// A hardware scanner while focus is not in a text field: characters in a burst, then Enter, on the focused element.
function scannerBurst(code: string) {
  atScannerSpeed(() => {
    const target = (document.activeElement as HTMLElement | null) ?? document.body
    for (const key of code) fireEvent.keyDown(target, { key })
    fireEvent.keyDown(target, { key: "Enter" })
  })
}

// The bench tells a scanner from a person by the time between keys (performance.now). The clock is held still while a
// test types, so a busy machine can never make a simulated scan look like slow human typing. Nested calls share it.
let frozenDepth = 0
function atScannerSpeed(run: () => void) {
  const real = performance.now
  if (frozenDepth === 0) {
    const at = real.call(performance)
    performance.now = () => at
  }
  frozenDepth += 1
  try {
    run()
  } finally {
    frozenDepth -= 1
    if (frozenDepth === 0) performance.now = real
  }
}

const posts = (path: string) => calls.filter((call) => call.method === "POST" && call.path === path)

// A scan the way the bench gets it: typed into the scan box when it has focus, otherwise a burst on the focused element.
async function scan(code: string) {
  if (document.activeElement === screen.getByLabelText("Tracking ID, AWB or Order ID")) await scanInBox(code)
  else scannerBurst(code)
}

// A person's click: the button takes focus first, as in a browser, so the next scanner burst lands on it.
function press(button: HTMLElement) {
  button.focus()
  fireEvent.click(button)
}

// A dialog takes focus in an effect just after it appears. A burst fired before that would land in the scan box,
// where a simulated keydown neither types nor submits, so wait until the dialog holds focus.
async function untilDialogHasFocus() {
  await waitFor(() => assert.ok(screen.getByRole("dialog").contains(document.activeElement), "the dialog has focus"))
}

describe("scan bench", () => {
  it("auto-saves a single SKU with quantity 1 as a normal return, with no dialog", async () => {
    await mountBench()
    await scanInBox("syn-one")
    await waitFor(() => assert.equal(posts("/api/scan/complete").length, 1))
    const [save] = posts("/api/scan/complete")
    assert.equal(save.body.shipmentId, 11)
    assert.equal(save.body.scannedTracking, "SYN-ONE")
    assert.deepEqual(save.body.items, [{ itemId: 101, receivedQty: 1, verified: true, issues: [] }])
    assert.equal(document.querySelector("[data-scan-dialog]"), null)
    await waitFor(() => assert.ok(screen.getByText(/Saved · #9/)))
    assert.equal(screen.getByTestId("marketplace-sku").textContent, "SYN-SKU-101-XL")
    assert.equal(screen.getByTestId("master-sku").textContent, "SYN-MASTER-101-XL")
  })

  it("saves a multi-item parcel on its scan as a normal return, and the next scan goes straight on", async () => {
    await mountBench()
    await scanInBox("SYN-MULTI")
    await waitFor(() => assert.equal(posts("/api/scan/complete").length, 1))
    const [multi] = posts("/api/scan/complete")
    assert.equal(multi.body.shipmentId, 12)
    assert.deepEqual(multi.body.items, [
      { itemId: 201, receivedQty: 1, verified: true, issues: [] },
      { itemId: 202, receivedQty: 2, verified: true, issues: [] },
    ])
    assert.equal(document.querySelector("[data-scan-dialog]"), null, "no Confirm & save step")
    await waitFor(() => assert.ok(screen.getByText(/Saved · #9/)))
    await scan("SYN-NEXT")
    await waitFor(() => assert.deepEqual(posts("/api/scan/complete").map((call) => call.body.shipmentId), [12, 15]))
    assert.equal(posts("/api/scan/correct").length, 0)
  })

  it("resends the same scan key once after a server error, so a lost answer never makes two scans", async () => {
    await mountBench()
    failNext["/api/scan/complete"] = 1
    await scanInBox("SYN-FLAKY")
    await waitFor(() => assert.equal(posts("/api/scan/complete").length, 2), { timeout: 3000 })
    const [first, second] = posts("/api/scan/complete")
    assert.equal(first.body.clientScanKey, second.body.clientScanKey)
    await waitFor(() => assert.ok(screen.getByText(/Saved · #9/)))
  })

  it("shows the Flipkart OBD warning before recording an issue the remarks do not cover, then records it for review", async () => {
    await mountBench()
    await scanInBox("SYN-FK")
    await waitFor(() => assert.equal(posts("/api/scan/complete").length, 1))
    await waitFor(() => assert.ok(screen.getByText(/Saved · #9/)))
    assert.equal(screen.getByTestId("obd-remarks").querySelector("strong")?.textContent, "NoIssues")
    fireEvent.click(screen.getByRole("button", { name: "Damaged" }))
    await waitFor(() => assert.ok(screen.getByRole("dialog")))
    assert.ok(screen.getByText(OBD_TITLE))
    assert.ok(screen.getByText(OBD_MESSAGE))
    assert.equal(posts("/api/scan/correct").length, 0, "nothing is saved before the warning is answered")
    fireEvent.click(screen.getByRole("button", { name: "Record for review" }))
    await waitFor(() => assert.equal(posts("/api/scan/correct").length, 1))
    const [correction] = posts("/api/scan/correct")
    assert.equal(correction.body.clientScanKey, posts("/api/scan/complete")[0].body.clientScanKey, "the issue is recorded against the same saved scan")
    assert.deepEqual((correction.body.items as { issues: { categoryCode: string; qty: number }[] }[])[0].issues.map((issue) => [issue.categoryCode, issue.qty]), [
      ["damaged_product", 1],
    ])
  })

  it("a scan while the OBD warning is open records the issue for review and runs the next parcel", async () => {
    await mountBench()
    await scanInBox("SYN-FK")
    await waitFor(() => assert.ok(screen.getByText(/Saved · #9/)))
    press(screen.getByRole("button", { name: "Damaged" }))
    await waitFor(() => assert.ok(screen.getByText(OBD_TITLE)))
    await untilDialogHasFocus()
    await scan("SYN-NEXT")
    await waitFor(() => assert.deepEqual(posts("/api/scan/complete").map((call) => call.body.shipmentId), [13, 15]))
    const [correction] = posts("/api/scan/correct")
    assert.equal(correction.body.clientScanKey, posts("/api/scan/complete")[0].body.clientScanKey)
    assert.deepEqual((correction.body.items as { issues: { categoryCode: string }[] }[])[0].issues.map((issue) => issue.categoryCode), ["damaged_product"])
  })

  it("keeps a scan's first characters when focus reaches the scan box mid-scan", async () => {
    await mountBench()
    const input = screen.getByLabelText("Tracking ID, AWB or Order ID") as HTMLInputElement
    input.blur()
    atScannerSpeed(() => {
      fireEvent.keyDown(document.body, { key: "S" })
      fireEvent.keyDown(document.body, { key: "Y" })
      input.focus()
      fireEvent.keyDown(input, { key: "N" })
    })
    assert.equal(input.value, "SY", "the characters typed before focus arrived are put in the box")
    fireEvent.change(input, { target: { value: "SYN-ONE" } })
    fireEvent.submit(input.closest("form")!)
    await waitFor(() => assert.equal(posts("/api/scan/lookup").length, 1))
    assert.equal(posts("/api/scan/lookup")[0].body.tracking, "SYN-ONE")
  })

  it("carries a scan on when focus leaves the scan box mid-scan", async () => {
    await mountBench()
    const input = screen.getByLabelText("Tracking ID, AWB or Order ID") as HTMLInputElement
    input.focus()
    atScannerSpeed(() => {
      for (const key of "SYN-") fireEvent.keyDown(input, { key })
      fireEvent.change(input, { target: { value: "SYN-" } })
      input.blur()
      scannerBurst("ONE")
    })
    await waitFor(() => assert.equal(posts("/api/scan/lookup").length, 1))
    assert.equal(posts("/api/scan/lookup")[0].body.tracking, "SYN-ONE")
    assert.equal(input.value, "")
  })

  it("looks up a scan whole when focus reaches the scan box just before its Enter", async () => {
    await mountBench()
    const input = screen.getByLabelText("Tracking ID, AWB or Order ID") as HTMLInputElement
    input.blur()
    atScannerSpeed(() => {
      for (const key of "SYN-ONE") fireEvent.keyDown(document.body, { key })
      input.focus()
      fireEvent.keyDown(input, { key: "Enter" })
    })
    assert.equal(input.value, "SYN-ONE", "the buffered characters are in the box when the form submits")
    fireEvent.submit(input.closest("form")!)
    await waitFor(() => assert.deepEqual(posts("/api/scan/lookup").map((call) => call.body.tracking), ["SYN-ONE"]))
  })

  it("looks up a scan whole when focus leaves the scan box just before its Enter", async () => {
    await mountBench()
    const input = screen.getByLabelText("Tracking ID, AWB or Order ID") as HTMLInputElement
    input.focus()
    atScannerSpeed(() => {
      for (const key of "SYN-ONE") fireEvent.keyDown(input, { key })
      fireEvent.change(input, { target: { value: "SYN-ONE" } })
      input.blur()
      fireEvent.keyDown(document.body, { key: "Enter" })
    })
    await waitFor(() => assert.deepEqual(posts("/api/scan/lookup").map((call) => call.body.tracking), ["SYN-ONE"]))
    assert.equal(input.value, "")
  })

  it("keeps a scan waiting while Issue details still needs what is missing, and runs it after Cancel", async () => {
    await mountBench()
    await scanInBox("SYN-ONE")
    await waitFor(() => assert.ok(screen.getByText(/Saved · #9/)))
    fireEvent.click(screen.getByRole("button", { name: "Missing Item" }))
    await waitFor(() => assert.ok(screen.getByRole("dialog")))
    await untilDialogHasFocus()
    scannerBurst("SYN-NEXT")
    await act(async () => {})
    assert.deepEqual(posts("/api/scan/lookup").map((call) => call.body.tracking), ["SYN-ONE"], "the open dialog keeps the next scan waiting")
    assert.ok(screen.getByText(/1 buffered/))
    assert.ok(screen.getByText(/SYN-NEXT is waiting\. Finish this issue/))
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }))
    await waitFor(() => assert.deepEqual(posts("/api/scan/lookup").map((call) => call.body.tracking), ["SYN-ONE", "SYN-NEXT"]))
    assert.equal(posts("/api/scan/correct").length, 0)
  })

  it("a scan while Issue details shows an unchanged saved issue saves nothing again and goes on", async () => {
    await mountBench()
    await scanInBox("SYN-ONE")
    await waitFor(() => assert.ok(screen.getByText(/Saved · #9/)))
    press(screen.getByRole("button", { name: "Missing Item" }))
    await untilDialogHasFocus()
    press(screen.getByRole("button", { name: "SYN whole item" }))
    fireEvent.click(screen.getByRole("button", { name: "Save issue" }))
    await waitFor(() => assert.equal(posts("/api/scan/correct").length, 1))
    await waitFor(() => assert.equal(document.querySelector("[data-scan-dialog]"), null))
    press(screen.getByRole("button", { name: "Issue details" }))
    await untilDialogHasFocus()
    await scan("SYN-NEXT")
    await waitFor(() => assert.deepEqual(posts("/api/scan/complete").map((call) => call.body.shipmentId), [11, 15]))
    assert.equal(posts("/api/scan/correct").length, 1, "an unchanged issue is not saved twice (that would rebuild its claim ticket)")
  })

  it("saves an issue marked in Update issues when the next parcel is scanned, on the same saved return", async () => {
    await mountBench()
    await scanInBox("SYN-MULTI")
    await waitFor(() => assert.ok(screen.getByText(/Saved · #9/)))
    fireEvent.click(screen.getByRole("button", { name: /Update issues/ }))
    await untilDialogHasFocus()
    fireEvent.click(screen.getByRole("button", { name: "One more Damaged" }))
    await scan("SYN-NEXT")
    await waitFor(() => assert.equal(posts("/api/scan/correct").length, 1))
    const [correction] = posts("/api/scan/correct")
    assert.equal(correction.body.clientScanKey, posts("/api/scan/complete")[0].body.clientScanKey)
    assert.deepEqual(
      (correction.body.items as { itemId: number; issues: { categoryCode: string; qty: number }[] }[]).map((entry) => [
        entry.itemId,
        entry.issues.map((issue) => `${issue.categoryCode}:${issue.qty}`),
      ]),
      [
        [201, ["damaged_product:1"]],
        [202, []],
      ],
    )
    await waitFor(() => assert.deepEqual(posts("/api/scan/complete").map((call) => call.body.shipmentId), [12, 15]))
    assert.ok(calls.findIndex((call) => call.path === "/api/scan/correct") < calls.findIndex((call) => call.body.tracking === "SYN-NEXT"))
  })

  it("keeps the next parcel waiting while a marked issue lacks a detail, then scanning it again saves and goes on", async () => {
    await mountBench()
    await scanInBox("SYN-MULTI")
    await waitFor(() => assert.ok(screen.getByText(/Saved · #9/)))
    fireEvent.click(screen.getByRole("button", { name: /Update issues/ }))
    await untilDialogHasFocus()
    fireEvent.click(screen.getByRole("button", { name: "One more Missing Item" }))
    await scan("SYN-NEXT")
    await waitFor(() => assert.ok(screen.getByText(/SYN-NEXT is waiting\. Item 1: choose what is missing\./)))
    assert.equal(posts("/api/scan/correct").length, 0, "an incomplete issue is never saved")
    fireEvent.change(screen.getByLabelText("Missing Item: what exactly"), { target: { value: "7" } })
    await untilDialogHasFocus()
    await scan("SYN-NEXT")
    await waitFor(() => assert.deepEqual(posts("/api/scan/complete").map((call) => call.body.shipmentId), [12, 15]))
    const [correction] = posts("/api/scan/correct")
    assert.deepEqual((correction.body.items as { issues: { categoryCode: string; subIssueId: unknown }[] }[])[0].issues.map((issue) => [issue.categoryCode, String(issue.subIssueId)]), [
      ["missing_component", "7"],
    ])
    assert.deepEqual(posts("/api/scan/lookup").map((call) => call.body.tracking), ["SYN-MULTI", "SYN-NEXT"], "the code scanned twice ran once")
  })

  it("after a failed Meesho flyer save, the next scan is buffered, never saved as the flyer", async () => {
    await mountBench()
    await scanInBox("SYN-MEE")
    await waitFor(() => assert.ok(screen.getByText(/Saved · #9/)))
    fireEvent.click(screen.getByRole("button", { name: "Damaged" }))
    const flyer = await waitFor(() => screen.getByLabelText("Meesho flyer ID"))
    failNext["/api/scan/correct"] = 2
    fireEvent.change(flyer, { target: { value: "SYN-FLYER1" } })
    fireEvent.keyDown(flyer, { key: "Enter" })
    await waitFor(() => assert.ok(screen.getByText(/Issue change not saved/)), { timeout: 3000 })
    scannerBurst("SYN-NEXT")
    await act(async () => {})
    assert.ok(screen.getByText(/1 buffered/))
    assert.deepEqual(posts("/api/scan/correct").map((call) => call.body.flyerId), ["SYN-FLYER1", "SYN-FLYER1"])
    fireEvent.click(screen.getByRole("button", { name: "Keep as saved" }))
    await waitFor(() => assert.deepEqual(posts("/api/scan/lookup").map((call) => call.body.tracking), ["SYN-MEE", "SYN-NEXT"]))
    assert.deepEqual(posts("/api/scan/correct").map((call) => call.body.flyerId), ["SYN-FLYER1", "SYN-FLYER1"])
  })

  it("keeps Tab and Shift+Tab inside an open dialog", async () => {
    await mountBench()
    await scanInBox("SYN-ONE")
    await waitFor(() => assert.ok(screen.getByText(/Saved · #9/)))
    fireEvent.click(screen.getByRole("button", { name: "Missing Item" }))
    const dialog = await waitFor(() => screen.getByRole("dialog"))
    const close = screen.getByRole("button", { name: "Close" })
    const cancel = screen.getByRole("button", { name: "Cancel" })
    cancel.focus()
    fireEvent.keyDown(cancel, { key: "Tab" })
    assert.equal(document.activeElement, close, "Tab from the last control wraps to the first")
    fireEvent.keyDown(close, { key: "Tab", shiftKey: true })
    assert.equal(document.activeElement, cancel, "Shift+Tab from the first control wraps to the last")
    const input = screen.getByLabelText("Tracking ID, AWB or Order ID")
    input.focus()
    fireEvent.keyDown(input, { key: "Tab" })
    assert.ok(dialog.contains(document.activeElement), "focus outside the dialog is brought back in")
  })

  it("going back from the OBD warning saves nothing and keeps the return as saved", async () => {
    await mountBench()
    await scanInBox("SYN-FK")
    await waitFor(() => assert.ok(screen.getByText(/Saved · #9/)))
    fireEvent.click(screen.getByRole("button", { name: "Wrong Product" }))
    await waitFor(() => assert.ok(screen.getByRole("dialog")))
    fireEvent.click(screen.getByRole("button", { name: "Go back" }))
    await waitFor(() => assert.equal(document.querySelector("[data-scan-dialog]"), null))
    assert.equal(posts("/api/scan/correct").length, 0)
    assert.ok(screen.getByText("Healthy"))
  })

  it("never pauses on a saved parcel: the next scan goes straight on, even with the old Continuous-off setting stored", async () => {
    localStorage.setItem("scanner_continuous_mode", "false")
    try {
      await mountBench()
      await scanInBox("SYN-ONE")
      await waitFor(() => assert.ok(screen.getByText(/Saved · #9/)))
      await scan("SYN-NEXT")
      await waitFor(() => assert.deepEqual(posts("/api/scan/complete").map((call) => call.body.shipmentId), [11, 15]))
      await waitFor(() => assert.equal(screen.getByTestId("marketplace-sku").textContent, "SYN-SKU-501-XL"))
      assert.ok(!screen.queryByRole("button", { name: /Next parcel/ }), "there is no Next button to press")
      assert.ok(!screen.queryByRole("switch"), "there is no Continuous switch to turn off")
    } finally {
      localStorage.removeItem("scanner_continuous_mode")
    }
  })

  it(`scans ${RUN_PARCELS} parcels back to back with no Next or Save click, and records every tapped issue on its own scan`, async () => {
    await mountBench()
    const codes = Array.from({ length: RUN_PARCELS }, (_, index) => `SYN-RUN-${index + 1}`)
    const tapped = new Map<number, string>()
    const oneTap = ["damaged_product", "wrong_product", "iron_send"]
    const label: Record<string, string> = { damaged_product: "Damaged", wrong_product: "Wrong Product", iron_send: "Iron Send" }
    for (let index = 0; index < codes.length; index++) {
      const code = codes[index]
      const parcel = runShipment(code)!
      await scan(code)
      // Every fourth parcel (multi-item): the next barcode comes while this one is still being looked up and saved.
      if (index % 4 === 0 || index === codes.length - 1) continue
      await waitFor(() => {
        assert.equal(screen.getByTestId("marketplace-sku").textContent, parcel.items[0].marketplaceSku)
        assert.ok(screen.getByText(/Saved · #/))
        assert.equal((screen.getByRole("button", { name: "Damaged" }) as HTMLButtonElement).disabled, false)
      })
      if (index % 4 === 2) {
        // A one-tap issue, then the next barcode at once, while the correction is still saving.
        const category = oneTap[index % 3]
        tapped.set(parcel.shipmentId, category)
        press(screen.getByRole("button", { name: label[category] }))
      } else if (index % 4 === 3) {
        // An issue that needs a detail: chosen in the dialog, then the next barcode saves it and goes on. No Save click.
        tapped.set(parcel.shipmentId, "missing_component")
        press(screen.getByRole("button", { name: "Missing Item" }))
        await untilDialogHasFocus()
        press(screen.getByRole("button", { name: "SYN whole item" }))
        await scan(codes[index + 1])
        index += 1
      }
    }
    await waitFor(() => assert.equal(posts("/api/scan/complete").length, RUN_PARCELS), { timeout: 5000 })
    await waitFor(() => assert.equal(posts("/api/scan/correct").length, tapped.size))
    // Each barcode looked up once, in the order scanned, and saved once as its own return.
    assert.deepEqual(posts("/api/scan/lookup").map((call) => call.body.tracking), codes)
    const saves = posts("/api/scan/complete")
    assert.deepEqual(saves.map((call) => call.body.scannedTracking), codes)
    // Multi-item parcels were saved on their scan as normal returns, every unit of every item.
    for (const save of saves.filter((call) => (call.body.items as unknown[]).length > 1)) {
      assert.deepEqual(
        (save.body.items as { receivedQty: number; verified: boolean; issues: unknown[] }[]).map((entry) => [entry.receivedQty, entry.verified, entry.issues.length]),
        [
          [1, true, 0],
          [2, true, 0],
        ],
      )
    }
    // Each tapped issue went to the scan of the parcel it was tapped on, with that parcel's scan key.
    for (const correction of posts("/api/scan/correct")) {
      const shipmentId = correction.body.shipmentId as number
      const first = saves.find((call) => call.body.shipmentId === shipmentId)!
      assert.equal(correction.body.clientScanKey, first.body.clientScanKey)
      const issues = (correction.body.items as { issues: { categoryCode: string }[] }[])[0].issues
      assert.deepEqual(issues.map((issue) => issue.categoryCode), [tapped.get(shipmentId)])
    }
    assert.deepEqual(new Set(posts("/api/scan/correct").map((call) => call.body.shipmentId)), new Set(tapped.keys()))
    // A correction always reaches the server before the next parcel's lookup.
    for (const shipmentId of tapped.keys()) {
      const at = calls.findIndex((call) => call.path === "/api/scan/correct" && call.body.shipmentId === shipmentId)
      const nextCode = codes[shipmentId - 1000]
      if (nextCode) assert.ok(at < calls.findIndex((call) => call.path === "/api/scan/lookup" && call.body.tracking === nextCode))
    }
    assert.ok(!screen.queryByText(/NOT taken/), "no scan was refused")
    assert.ok(!screen.queryByRole("button", { name: /Next parcel/ }), "there is no Next button to press")
    assert.ok(!screen.queryByRole("button", { name: /Confirm & save/ }), "there is no Confirm & save to press")
  })
})

function recallUnit(code: string, categoryCode: string | null = null): Receipt["units"][number] {
  return { id: 61, code, lineId: 41, scannedLineId: 41, extra: false, categoryCode, subIssueId: null, subIssueLabel: "", notes: "", receivedByName: "SYN Admin", boxId: null }
}

function recallReceipt(units: Receipt["units"]): Receipt {
  return {
    recall: { id: 5, recallId: "SP_123456", account: "Flipkart", status: "COMPLETED", warehouseId: "SYN-WH", itemsAt: "2026-12-25T00:00:00Z", itemsError: "", closedAt: null, closedBy: null },
    lines: [{ id: 41, skuId: "SYN-RECALL-SKU_M", masterSku: "SYN-MASTER_M", imageUrl: "", fsn: "SYN-FSN", wsn: "SYN-WSN-1", orderId: "", productName: "SYN Kurta", size: "M", color: "", expected: 1 }],
    units,
    boxes: [{ id: 71, code: "SYN-BOX-1", createdByName: "SYN Admin", media: [] }],
    products: [{ key: "SYN-FSN", fsn: "SYN-FSN", skuId: "SYN-RECALL-SKU_M", productName: "SYN Kurta", lineIds: [41], expected: 1, scanned: units.length, remaining: 1 - units.length }],
    totals: { expected: 1, received: units.length, pending: 1 - units.length, missing: 0, extra: 0, issues: 0, ironSend: 0 },
  }
}

async function scanRecall(code: string) {
  const input = document.querySelector<HTMLInputElement>(".bench-input input")!
  fireEvent.change(input, { target: { value: code } })
  fireEvent.submit(input.closest("form")!)
}

async function mountRecall(withoutBox = true) {
  render(
    <WorkspaceContext.Provider value={workspace}>
      <RecallBench tabs={null} />
    </WorkspaceContext.Provider>,
  )
  await waitFor(() => assert.ok(calls.some((call) => call.path === "/api/scan/session")))
  await scanRecall("sp_123456")
  await waitFor(() => assert.ok(screen.getByText("SP_123456")))
  // Loose items: these tests are about item scans, which otherwise wait for a box label.
  if (withoutBox) press(screen.getByRole("button", { name: "Without a box" }))
}

describe("recall receiving on the scan bench", () => {
  it("takes the first scan as the box label, then counts items into that box", async () => {
    await mountRecall(false)
    await scanRecall("syn-box-1")
    await waitFor(() => assert.ok(screen.getByText("Box SYN-BOX-1")))
    assert.deepEqual(posts("/api/recall/5/boxes")[0].body, { code: "SYN-BOX-1" })
    assert.equal(posts("/api/recall/5/scan").length, 0)
    await scanRecall("syn-wsn-1")
    await waitFor(() => assert.equal(posts("/api/recall/5/scan").length, 1))
    assert.equal(posts("/api/recall/5/scan")[0].body.boxId, 71)
    // Next box: the following scan is a label again.
    await waitFor(() => assert.equal((screen.getByRole("button", { name: "Next box" }) as HTMLButtonElement).disabled, false))
    press(screen.getByRole("button", { name: "Next box" }))
    await scanRecall("SYN-BOX-2")
    await waitFor(() => assert.equal(posts("/api/recall/5/boxes").length, 2))
    assert.equal(posts("/api/recall/5/scan").length, 1)
  })

  it("counts an item scan and records a tapped issue on that unit", async () => {
    await mountRecall()
    assert.deepEqual(posts("/api/recall/receive")[0].body, { code: "SP_123456" })
    await scanRecall("syn-wsn-1")
    await waitFor(() => assert.ok(screen.getByText(/Saved · SYN Admin/)))
    assert.equal(posts("/api/recall/5/scan")[0].body.code, "SYN-WSN-1")
    await waitFor(() => assert.equal((screen.getByRole("button", { name: /Damaged/ }) as HTMLButtonElement).disabled, false))
    press(screen.getByRole("button", { name: /Damaged/ }))
    await waitFor(() => assert.equal(posts("/api/recall/5/units/61/issue").length, 1))
    assert.equal(posts("/api/recall/5/units/61/issue")[0].body.categoryCode, "damaged_product")
  })

  it("refuses the next scan while what is missing has not been chosen", async () => {
    await mountRecall()
    await scanRecall("SYN-WSN-1")
    await waitFor(() => assert.equal((screen.getByRole("button", { name: /Missing/ }) as HTMLButtonElement).disabled, false))
    press(screen.getByRole("button", { name: /Missing/ }))
    await untilDialogHasFocus()
    scannerBurst("SYN-WSN-1")
    await waitFor(() => assert.ok(screen.getByText(/SYN-WSN-1 was NOT taken/)))
    assert.equal(posts("/api/recall/5/scan").length, 1)
  })

  it("counts nothing for an unknown code until it is recorded as a wrong item", async () => {
    await mountRecall()
    await scanRecall("SYN-STRANGER")
    await waitFor(() => assert.ok(screen.getByText("This code is not in the expected items")))
    assert.equal(posts("/api/recall/5/scan")[0].body.unlisted, false)
    press(screen.getByRole("button", { name: "Record as wrong item" }))
    await waitFor(() => assert.equal(posts("/api/recall/5/scan").length, 2))
    assert.deepEqual([posts("/api/recall/5/scan")[1].body.code, posts("/api/recall/5/scan")[1].body.unlisted], ["SYN-STRANGER", true])
  })

  it("resends a scan once with the same key, and lists a scan that still did not save", async () => {
    await mountRecall()
    failNext["/api/recall/5/scan"] = 2
    await scanRecall("SYN-WSN-1")
    await waitFor(() => assert.ok(screen.getByText(/NOT saved, scan again: SYN-WSN-1/)), { timeout: 3000 })
    const sent = posts("/api/recall/5/scan")
    assert.deepEqual([sent.length, sent[0].body.clientScanKey === sent[1].body.clientScanKey], [2, true])
  })
})
