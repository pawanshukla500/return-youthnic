import { describe, it } from "node:test"
import assert from "node:assert/strict"
import {
  FLIPKART_SPF_ISSUE_LABELS,
  detectFlipkartEarlyBlocker,
  extractFlipkartIncidentId,
  flipkartSubmitClickScript,
  parseFlipkartTicketRow,
  resolveFlipkartIssueLabel,
  buildFlipkartDescription,
  findFlipkartClaimIdInList,
  pickFlipkartEvidence,
  pickFlipkartReturnItem,
  readFlipkartReturnSearch,
  flipkartMissingComponents,
  flipkartClaimQuantity,
  flipkartObdNeedsReview,
  SAFETY_CHECKS_SCRIPT,
  quantityScript,
} from "./src/marketplaces/flipkart.js"

describe("Flipkart issue reason mapping", () => {
  it("maps known claim issue codes to Flipkart SPF categories", () => {
    assert.equal(resolveFlipkartIssueLabel("wrong_return"), "I received a wrong product")
    assert.equal(resolveFlipkartIssueLabel("damaged_return"), "I received a damaged product")
    assert.equal(resolveFlipkartIssueLabel("used_product"), "I received a used product")
  })

  it("maps a missing-items claim by its parts: some parts are a missing component, Complete Product alone a missing product", () => {
    const component = "One of the components was missing from product"
    assert.equal(resolveFlipkartIssueLabel("missing_items", ["Top"]), component)
    assert.equal(resolveFlipkartIssueLabel("missing_items", ["Bottom"]), component)
    assert.equal(resolveFlipkartIssueLabel("missing_items", ["Dupatta"]), component)
    assert.equal(resolveFlipkartIssueLabel("missing_items", ["Top", "Dupatta"]), component)
    assert.equal(resolveFlipkartIssueLabel("missing_items", ["Complete Product"]), "Product was missing from the received return")
    assert.equal(resolveFlipkartIssueLabel("missing_items", []), null, "no parts named: a person chooses")
    assert.equal(resolveFlipkartIssueLabel("missing_items", ["Top", "Complete Product"]), null, "a whole product and parts at once: a person chooses")
    assert.equal(resolveFlipkartIssueLabel("missing_items"), null)
  })

  it("reads the missing parts from the scan's list, else from the app's Flipkart template line", () => {
    assert.deepEqual(flipkartMissingComponents({ missingComponents: [" Top ", "Dupatta", "Top"] }), ["Top", "Dupatta"])
    const template = "Team,\n\nWe have received an incomplete product in the return shipment. The following components are missing: Top, Dupatta.\n\nKindly review"
    assert.deepEqual(flipkartMissingComponents({ missingComponents: [], claimDescription: template }), ["Top", "Dupatta"])
    assert.deepEqual(flipkartMissingComponents({ claimDescription: "SYN ... The following components are missing: Bottom.\n" }), ["Bottom"])
    assert.deepEqual(flipkartMissingComponents({ claimDescription: "SYN ... The following components are missing: components.\n" }), [], "the template's placeholder is no part")
    assert.deepEqual(flipkartMissingComponents({ claimDescription: "SYN damaged item" }), [])
  })

  it("files wrong_barcode_rto as a wrong product: the received-packet form has no wrong-barcode type", () => {
    assert.equal(resolveFlipkartIssueLabel("wrong_barcode_rto"), "I received a wrong product")
  })

  it("returns null for unknown or empty issue codes to pause for manual review", () => {
    assert.equal(resolveFlipkartIssueLabel("unknown_code"), null)
    assert.equal(resolveFlipkartIssueLabel(""), null)
    assert.equal(resolveFlipkartIssueLabel("  "), null)
  })
})

describe("Flipkart early blocker detection", () => {
  it("flags returns that are not eligible for SPF or already claimed", () => {
    assert.ok(detectFlipkartEarlyBlocker("This order is not eligible for SPF claim"))
    assert.ok(detectFlipkartEarlyBlocker("SPF claim already raised for this return"))
    assert.ok(detectFlipkartEarlyBlocker("Return in transit to hub"))
    assert.ok(detectFlipkartEarlyBlocker("Delivered more than 14 days ago"))
  })

  it("returns null for ordinary portal text", () => {
    assert.equal(detectFlipkartEarlyBlocker("Order delivered successfully on 2026-11-20"), null)
    assert.equal(detectFlipkartEarlyBlocker(""), null)
  })
})

describe("Flipkart Incident ID extraction", () => {
  const orderNumber = "OD1234567890123"

  it("extracts explicit IN-prefixed incident numbers", () => {
    const text = "Your SPF claim has been submitted. Incident ID: IN202611221234. We will investigate."
    assert.equal(extractFlipkartIncidentId("https://seller.flipkart.com", text, orderNumber), "IN202611221234")
  })

  it("extracts SPF-prefixed claim numbers", () => {
    const text = "Claim created with SPF_99887766. Status: Under Review."
    assert.equal(extractFlipkartIncidentId("https://seller.flipkart.com", text, orderNumber), "SPF_99887766")
  })

  it("ignores the order number itself when looking for digit runs", () => {
    const text = `Order ${orderNumber} SPF claim created. Ticket: 98765432101.`
    assert.equal(extractFlipkartIncidentId("https://seller.flipkart.com", text, orderNumber), "98765432101")
  })

  it("returns null when no distinct incident reference is present", () => {
    const text = `Order ${orderNumber} return processed. No incident created.`
    assert.equal(extractFlipkartIncidentId("https://seller.flipkart.com", text, orderNumber), null)
  })
})

describe("Flipkart ticket row parsing", () => {
  const rows = [
    ["IN1001", "SPF Claim - Wrong Item", "Approved", "2026-11-20"],
    ["IN1002", "SPF Claim - Damaged", "Rejected: proof insufficient", "2026-11-21"],
    ["IN1003", "SPF Claim - Missing Item", "Under Investigation", "2026-11-22"],
  ]

  it("matches rows and normalizes approved, rejected, and under_review statuses", () => {
    assert.deepEqual(parseFlipkartTicketRow(rows, "IN1001"), {
      statusText: "SPF Claim - Wrong Item | Approved | 2026-11-20",
      normalizedStatus: "approved",
    })
    assert.deepEqual(parseFlipkartTicketRow(rows, "IN1002"), {
      statusText: "SPF Claim - Damaged | Rejected: proof insufficient | 2026-11-21",
      normalizedStatus: "rejected",
    })
    assert.deepEqual(parseFlipkartTicketRow(rows, "IN1003"), {
      statusText: "SPF Claim - Missing Item | Under Investigation | 2026-11-22",
      normalizedStatus: "under_review",
    })
  })

  it("returns null for unknown ticket rows", () => {
    assert.equal(parseFlipkartTicketRow(rows, "IN9999"), null)
    assert.equal(parseFlipkartTicketRow([], "IN1001"), null)
    assert.equal(parseFlipkartTicketRow(rows, ""), null)
  })
})

describe("Flipkart Raise New SPF Claim form helpers (live form, 2026-12-05)", () => {
  it("takes the label from its own slot and up to 5 evidence photos from the other image slots", () => {
    const files = new Map([
      ["product_images", ["SYN-1.jpg", "SYN-2.jpg", "SYN-3.jpg", "SYN-4.jpg", "SYN-5.jpg", "SYN-6.jpg"]],
      ["reverse_waybill", ["SYN-label.jpg"]],
      ["unboxing_video", ["SYN-video.mp4"]],
    ])
    const picked = pickFlipkartEvidence(files)
    assert.equal(picked.label, "SYN-label.jpg")
    assert.deepEqual(picked.photos, ["SYN-1.jpg", "SYN-2.jpg", "SYN-3.jpg", "SYN-4.jpg", "SYN-5.jpg"])
    assert.deepEqual(pickFlipkartEvidence(new Map([["product_images", ["SYN-1.jpg"]]])), { label: null, photos: ["SYN-1.jpg"] })
  })

  it("keeps the app's description verbatim and cuts it to the 1000-character limit", () => {
    const claim = { claimDescription: "SYN text", claimContent: "", orderNumber: "SYN-OD1", trackingId: "SYN-FMPR1" }
    assert.equal(buildFlipkartDescription(claim, "I received a wrong product"), "SYN text")
    assert.equal(buildFlipkartDescription({ ...claim, claimDescription: "x".repeat(1500) }, "I received a wrong product").length, 1000)
    assert.equal(buildFlipkartDescription({ ...claim, claimDescription: "SYN line 1\r\nSYN line 2\r\n" }, "I received a wrong product"), "SYN line 1\nSYN line 2")
    const fallback = buildFlipkartDescription({ ...claim, claimDescription: "" }, "I received a wrong product")
    assert.ok(fallback.includes("SYN-FMPR1") && fallback.includes("I received a wrong product"))
  })

  it("reads the find-return answer of the claim panel", () => {
    assert.equal(readFlipkartReturnSearch("Find Return\n1 Return Packet Found\nTracking ID:\nSYN"), 1)
    assert.equal(readFlipkartReturnSearch("2 Return Packets Found"), 2)
    assert.equal(readFlipkartReturnSearch("No Return Packet Found"), 0)
    assert.equal(readFlipkartReturnSearch("Find Return with Tracking ID / Order ID / Item ID"), null)
  })

  it("picks the claim's product by Order Item ID, or the only card, and reads eligibility", () => {
    const one = [{ text: "SYN Kurta Set\nItem ID: 338582940046707100\n1/1 Eligible", disabled: false }]
    assert.deepEqual(pickFlipkartReturnItem(one, ""), { index: 0, eligible: true, eligibleQty: 1 })
    const two = [
      { text: "SYN A\nItem ID: 111111111111111111\n1/1 Eligible", disabled: false },
      { text: "SYN B\nItem ID: 222222222222222222\n0/1 Eligible", disabled: false },
    ]
    assert.deepEqual(pickFlipkartReturnItem(two, "222222222222222222"), { index: 1, eligible: false, eligibleQty: 0 })
    assert.equal(pickFlipkartReturnItem(two, "999999999"), null, "several products and no match: a person picks")
    assert.deepEqual(pickFlipkartReturnItem([{ ...one[0], disabled: true }], ""), { index: 0, eligible: false, eligibleQty: 1 })
  })

  it("claims the scan's quantity (1 when not recorded) and never more than Flipkart's eligible count", () => {
    assert.equal(flipkartClaimQuantity(undefined, 1), 1)
    assert.equal(flipkartClaimQuantity(0, 1), 1)
    assert.equal(flipkartClaimQuantity(2, 3), 2)
    assert.equal(flipkartClaimQuantity(2, 1), null)
    assert.equal(flipkartClaimQuantity(3, null), 3, "a card without a count does not cap it; the form's stepper does")
  })

  it("routes blank OBD Remarks to review; NoIssues, older servers and uncovered issues pass", () => {
    assert.equal(flipkartObdNeedsReview({ obdCheck: "not_recorded", obdRemarks: "" }), true)
    assert.equal(flipkartObdNeedsReview({ obdCheck: "not_recorded", obdRemarks: "  " }), true)
    assert.equal(flipkartObdNeedsReview({ obdCheck: "not_recorded", obdRemarks: "NoIssues" }), false)
    assert.equal(flipkartObdNeedsReview({ obdCheck: "verified", obdRemarks: "Wrong product" }), false)
    assert.equal(flipkartObdNeedsReview({ obdCheck: "not_applicable", obdRemarks: "" }), false)
    assert.equal(flipkartObdNeedsReview({}), false)
  })

  it("matches an existing claim to the item strictly when recovering it", () => {
    const row = "Claim ID:\n20261204185041460161119\nStatus:\nIn Processing\nItem ID:\n439185906283824101"
    assert.equal(findFlipkartClaimIdInList(row, "439185906283824101", true), "20261204185041460161119")
    assert.equal(findFlipkartClaimIdInList(row, "339999999999999999", true), null)
    assert.equal(findFlipkartClaimIdInList(row, "339999999999999999"), "20261204185041460161119", "non-strict keeps the only-one fallback")
  })

  it("finds the new Claim ID on the SPF list in card and table layouts, never a Return or Incident ID", () => {
    const card = "Product Details:\nSYN Set\nClaim ID:\n20261204185041460161119\nStatus:\nIn Processing\nOrder ID:\nOD439185906283824100\nItem ID:\n439185906283824101"
    assert.equal(findFlipkartClaimIdInList(card, "439185906283824101"), "20261204185041460161119")
    assert.equal(findFlipkartClaimIdInList(card), "20261204185041460161119")
    const table = "Claim ID\tTracking ID\n20261204185041460161119\tSYN-FMPR1\tOD1 111111111111111111\n20261204185013969756029\tSYN-FMPR1\tOD2 222222222222222222"
    assert.equal(findFlipkartClaimIdInList(table, "222222222222222222"), "20261204185013969756029")
    assert.equal(findFlipkartClaimIdInList(table), null, "two claims and no item to match: unknown")
    assert.equal(findFlipkartClaimIdInList("Return ID\n12163033950191260616921088\nIncident ID: IN26120418504201677928"), null)
  })
})

describe("Flipkart Submit click script", () => {
  class MockElement {
    clicked = false
    constructor(
      readonly tagName: string,
      readonly textContent: string,
      readonly value = "",
      readonly disabled = false,
      readonly ariaDisabled: string | null = null,
      readonly offsetParent: object | null = {},
    ) {}
    getAttribute(name: string): string | null {
      return name === "aria-disabled" ? this.ariaDisabled : null
    }
    getBoundingClientRect(): { width: number; height: number } {
      return { width: 100, height: 30 }
    }
    scrollIntoView(): void {}
    click(): void {
      this.clicked = true
    }
  }

  function run(nodes: MockElement[]): MockElement | undefined {
    const document = { querySelectorAll: () => nodes }
    const window = { HTMLInputElement: function HTMLInputElement() {} }
    const fn = new Function("document", "window", "HTMLInputElement", `${flipkartSubmitClickScript()};`)
    fn(document, window, window.HTMLInputElement)
    return nodes.find((n) => n.clicked)
  }

  it("clicks only an enabled Submit or Submit Claim button", () => {
    const enabledSubmit = new MockElement("button", "Submit Claim")
    const disabledSubmit = new MockElement("button", "Submit Claim", "", true)
    const cancelBtn = new MockElement("button", "Cancel")

    assert.equal(run([disabledSubmit, cancelBtn, enabledSubmit]), enabledSubmit)
  })
})

describe("Flipkart in-page scripts (run inside the Seller Hub page)", () => {
  it("parse as JavaScript and keep their regexes intact after the template-literal escaping", () => {
    for (const script of [SAFETY_CHECKS_SCRIPT, quantityScript(0), quantityScript(1), quantityScript(-1)]) {
      assert.doesNotThrow(() => new Function(`return ${script}`))
    }
    assert.ok(SAFETY_CHECKS_SCRIPT.includes("/Reason for Failure:\\s*([^\\n]+)/i"))
    assert.ok(quantityScript(-1).includes("const button = -1 > 0 ? inc : -1 < 0 ? dec : null;"))
  })
})
