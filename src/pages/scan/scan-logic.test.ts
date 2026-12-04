import { describe, it } from "node:test"
import assert from "node:assert/strict"
import {
  categoryQty,
  duplicateTickets,
  healthyQty,
  issueReady,
  linePlan,
  needsVerification,
  normalLines,
  patchIssue,
  setCategoryQty,
  shipmentTotals,
  sizeFromSku,
  submissionItems,
  uncheckedLines,
  type LineForm,
} from "./scan-logic.js"
import type { IssueCategory, LookupItem, LookupShipment } from "../../types.js"

function category(code: string, extra: Partial<IssueCategory> = {}): IssueCategory {
  return {
    code,
    label: code,
    isClear: false,
    isMissing: false,
    requiresTicket: false,
    allowsSubIssue: false,
    requiresSubIssue: false,
    ...extra,
  }
}

const CATEGORIES: IssueCategory[] = [
  category("no_issue", { isClear: true }),
  category("iron_send", { isOperational: true }),
  category("damaged_product", { allowsSubIssue: true }),
  category("wrong_product"),
  category("missing_component", { isMissing: true, allowsSubIssue: true, requiresSubIssue: true }),
]
const byCode = (code: string) => CATEGORIES.find((entry) => entry.code === code)!

function item(itemId: number, expectedQty: number, sku = `SYN-SKU-${itemId}`): LookupItem {
  return {
    itemId,
    orderItemId: `SYN-OI-${itemId}`,
    displayIdentifierKind: "",
    marketplaceSku: sku,
    productSku: `SYN-MASTER-${itemId}`,
    productSkuSource: "",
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

function shipment(items: LookupItem[]): LookupShipment {
  return {
    shipmentId: 1,
    trackingId: "SYN-AWB-1",
    csvTrackingId: "",
    urlTrackingId: "",
    altTrackingId: "",
    forwardTrackingId: "",
    returnEventId: "",
    trackingSource: "tracking_id",
    trackingValidation: "",
    scannedTracking: "SYN-AWB-1",
    matchedTrackingField: "tracking_id",
    matchedLeg: "return",
    marketplace: "SYN Flipkart",
    marketplaceId: 1,
    orderId: "SYN-ORDER-1",
    courier: "",
    logisticPartner: "",
    partnerMethod: "",
    returnType: "",
    returnTypeRaw: "",
    returnReason: "",
    matchedFrom: "",
    sourceFile: "",
    sourceBatchId: null,
    productTitle: "",
    itemSummary: "",
    isMulti: items.length > 1,
    items,
  }
}

describe("scan logic", () => {
  it("reads the garment size from the SKU", () => {
    assert.equal(sizeFromSku("SYN-TEE-BLK-XL"), "XL")
    assert.equal(sizeFromSku("SYN_KURTA_2XL"), "XXL")
    assert.equal(sizeFromSku("SYN-SCARF-FREESIZE"), "Free Size")
    assert.equal(sizeFromSku("SYN-PLAIN", "SYN-OTHER-M"), "M")
    assert.equal(sizeFromSku("SYNXLNOSEP"), "")
    assert.equal(sizeFromSku("SYN-PLAIN", "", "SYN Kurta Set (Size: XXL)"), "XXL")
  })

  it("auto-saves only a single SKU with quantity 1", () => {
    assert.equal(needsVerification(shipment([item(1, 1)])), false)
    assert.equal(needsVerification(shipment([item(1, 2)])), true)
    assert.equal(needsVerification(shipment([item(1, 1), item(2, 1)])), true)
  })

  it("splits one SKU into mixed issue quantities that always add up", () => {
    const it3 = item(1, 3)
    let line: LineForm = { verified: false, received: "3", issues: [] }
    line = setCategoryQty(it3, line, byCode("damaged_product"), 1, CATEGORIES)
    line = setCategoryQty(it3, line, byCode("missing_component"), 1, CATEGORIES)
    assert.equal(line.verified, true)
    assert.equal(line.received, "2")
    assert.equal(categoryQty(line, "damaged_product"), 1)
    assert.equal(categoryQty(line, "missing_component"), 1)
    assert.equal(healthyQty(it3, line, CATEGORIES), 1)
    // Asking for more than the healthy units allow is clamped.
    line = setCategoryQty(it3, line, byCode("iron_send"), 5, CATEGORIES)
    assert.equal(categoryQty(line, "iron_send"), 1)
    assert.equal(healthyQty(it3, line, CATEGORIES), 0)
    line = setCategoryQty(it3, line, byCode("missing_component"), 3, CATEGORIES)
    assert.equal(categoryQty(line, "missing_component"), 1, "missing cannot take units that already carry an issue")
    // Back to zero removes the entry.
    line = setCategoryQty(it3, line, byCode("iron_send"), 0, CATEGORIES)
    assert.equal(line.issues.some((issue) => issue.categoryCode === "iron_send"), false)
    assert.equal(healthyQty(it3, line, CATEGORIES), 1)
  })

  it("keeps each issue in place and gives a new issue the item's note", () => {
    const it3 = item(1, 3)
    let line = setCategoryQty(it3, { verified: false, received: "3", issues: [] }, byCode("damaged_product"), 1, CATEGORIES)
    line = patchIssue(line, "damaged_product", { notes: "seam torn" })
    line = setCategoryQty(it3, line, byCode("wrong_product"), 1, CATEGORIES)
    line = setCategoryQty(it3, line, byCode("damaged_product"), 2, CATEGORIES)
    assert.deepEqual(line.issues.map((issue) => [issue.categoryCode, issue.qty, issue.notes]), [
      ["damaged_product", "2", "seam torn"],
      ["wrong_product", "1", "seam torn"],
    ])
  })

  it("reports a ticket ID used twice anywhere in the save, as the server does", () => {
    const one = { verified: true, received: "1", issues: [{ uid: "a", categoryCode: "wrong_product", subIssueId: "", qty: "1", ticketCode: "SYN-T1", notes: "" }] }
    const two = { verified: true, received: "1", issues: [{ uid: "b", categoryCode: "wrong_product", subIssueId: "", qty: "1", ticketCode: " SYN-T1 ", notes: "" }] }
    assert.deepEqual(duplicateTickets({ 1: one, 2: two }), ["The ticket SYN-T1 is used more than once."])
    assert.deepEqual(duplicateTickets({ 1: one }), [])
  })

  it("agrees with the server rules once sub-issues are filled", () => {
    const it2 = item(1, 2)
    let line = setCategoryQty(it2, { verified: false, received: "2", issues: [] }, byCode("missing_component"), 2, CATEGORIES)
    assert.match(linePlan(it2, line, CATEGORIES).problems.join(" "), /choose what is missing/)
    assert.equal(issueReady({ 1: line }, CATEGORIES), false)
    line = patchIssue(line, "missing_component", { subIssueId: "7" })
    assert.deepEqual(linePlan(it2, line, CATEGORIES).problems, [])
    assert.equal(issueReady({ 1: line }, CATEGORIES), true)
  })

  it("counts only checked items as healthy", () => {
    const ship = shipment([item(1, 2), item(2, 1)])
    const lines = uncheckedLines(ship)
    assert.equal(shipmentTotals(ship, lines, CATEGORIES).healthy, 0)
    const checked = { ...lines, 1: normalLines(ship)[1] }
    assert.equal(shipmentTotals(ship, checked, CATEGORIES).healthy, 2)
  })

  it("requires every dialog line to be checked", () => {
    const ship = shipment([item(1, 1), item(2, 2)])
    const lines = uncheckedLines(ship)
    const problems = ship.items.flatMap((entry) => linePlan(entry, lines[entry.itemId], CATEGORIES).problems)
    assert.equal(problems.length, 2)
    const healthy = normalLines(ship)
    assert.deepEqual(ship.items.flatMap((entry) => linePlan(entry, healthy[entry.itemId], CATEGORIES).problems), [])
  })

  it("totals expected, received, missing, healthy, issue and Iron Send units", () => {
    const ship = shipment([item(1, 3), item(2, 2)])
    let lines = uncheckedLines(ship)
    lines = { ...lines, 1: setCategoryQty(ship.items[0], lines[1], byCode("missing_component"), 1, CATEGORIES) }
    lines = { ...lines, 1: setCategoryQty(ship.items[0], lines[1], byCode("damaged_product"), 1, CATEGORIES) }
    lines = { ...lines, 2: setCategoryQty(ship.items[1], lines[2], byCode("iron_send"), 1, CATEGORIES) }
    const totals = shipmentTotals(ship, lines, CATEGORIES)
    assert.deepEqual(totals, { expected: 5, received: 4, missing: 1, healthy: 2, issues: 1, ironSend: 1, checked: 2, items: 2 })
  })

  it("builds the save items with numbers and trimmed text", () => {
    const ship = shipment([item(1, 2)])
    let line = setCategoryQty(ship.items[0], { verified: false, received: "2", issues: [] }, byCode("damaged_product"), 2, CATEGORIES)
    line = patchIssue(line, "damaged_product", { notes: "  torn seam  " })
    const [saved] = submissionItems(ship, { 1: line })
    assert.deepEqual(saved, {
      itemId: 1,
      receivedQty: 2,
      verified: true,
      issues: [{ categoryCode: "damaged_product", subIssueId: null, qty: 2, ticketCode: "", notes: "torn seam" }],
    })
  })
})
