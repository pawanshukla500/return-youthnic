import { describe, it } from "node:test"
import assert from "node:assert/strict"
import {
  AMAZON_SAFE_T_ISSUE_LABELS,
  AMAZON_SAFE_T_LIMITS,
  AMAZON_DESCRIPTION_SELECTORS,
  amazonAcceptedFilesScript,
  amazonDescriptionValueScript,
  amazonFileInputsScript,
  amazonFormTextScript,
  amazonIssueSelectScript,
  amazonOrderBoundTriggerScript,
  amazonRequiredFieldsScript,
  amazonSubmitClickScript,
  detectAmazonEarlyBlocker,
  extractAmazonClaimId,
  isAmazonDescriptionVerified,
  isAmazonOrderVerified,
  isFreshAmazonClaimId,
  resolveAmazonIssueLabel,
  resolveAmazonUploadField,
} from "./src/marketplaces/amazon.js"

describe("Amazon SAFE-T issue reason mapping", () => {
  it("maps known claim issue codes to SAFE-T categories", () => {
    assert.equal(resolveAmazonIssueLabel("wrong_return"), "Wrong / Different Item Returned")
    assert.equal(resolveAmazonIssueLabel("missing_items"), "Missing Item / Empty Package")
    assert.equal(resolveAmazonIssueLabel("damaged_return"), "Damaged / Defective Return")
    assert.equal(resolveAmazonIssueLabel("used_product"), "Used / Unsellable Item Returned")
    assert.equal(resolveAmazonIssueLabel("wrong_barcode_rto"), "Wrong Barcode / LPN Mismatch")
  })

  it("returns null for unknown or empty issue codes to pause for manual review", () => {
    assert.equal(resolveAmazonIssueLabel("unknown_code"), null)
    assert.equal(resolveAmazonIssueLabel(""), null)
    assert.equal(resolveAmazonIssueLabel("  "), null)
  })

  it("covers exactly the five app-mapped codes", () => {
    assert.deepEqual(Object.keys(AMAZON_SAFE_T_ISSUE_LABELS).sort(), [
      "damaged_return",
      "missing_items",
      "used_product",
      "wrong_barcode_rto",
      "wrong_return",
    ])
  })
})

describe("Amazon SAFE-T upload field mapping", () => {
  it("respects the 2/2/1 portal limits", () => {
    assert.deepEqual(AMAZON_SAFE_T_LIMITS, {
      return_contents: 2,
      return_package_with_shipping_label: 2,
      item_serial_number: 1,
    })
  })

  it("maps portal field names to the three categories", () => {
    assert.equal(resolveAmazonUploadField("photograph of the contents of the return"), "return_contents")
    assert.equal(
      resolveAmazonUploadField("photograph of the returned package with the shipping label affixed"),
      "return_package_with_shipping_label",
    )
    assert.equal(resolveAmazonUploadField("serial number of the item"), "item_serial_number")
  })

  it("prefers the package category over contents when both words appear", () => {
    assert.equal(
      resolveAmazonUploadField("return package with shipping label + contents note"),
      "return_package_with_shipping_label",
    )
    assert.equal(resolveAmazonUploadField("item serial"), "item_serial_number")
  })

  it("returns null for ambiguous label/package wording without shipping context", () => {
    assert.equal(resolveAmazonUploadField("product-label-upload"), null)
    assert.equal(resolveAmazonUploadField("label-upload"), null)
    assert.equal(resolveAmazonUploadField("package-photo"), null)
    assert.equal(resolveAmazonUploadField("waybill-image"), null)
  })

  it("returns null for unrecognized inputs so wrong evidence is never filed", () => {
    assert.equal(resolveAmazonUploadField(""), null)
    assert.equal(resolveAmazonUploadField("invoice-pdf-upload"), null)
    assert.equal(resolveAmazonUploadField("gst-invoice"), null)
    assert.equal(resolveAmazonUploadField("evidence-upload-2"), null, "generic evidence terms must not guess contents")
    assert.equal(resolveAmazonUploadField("product-photo-1"), null, "generic photo terms must not guess contents")
  })
})

describe("Amazon SAFE-T early blocker detection", () => {
  it("flags returns that are not eligible or already claimed", () => {
    assert.ok(detectAmazonEarlyBlocker("This return is not eligible for SAFE-T reimbursement"))
    assert.ok(detectAmazonEarlyBlocker("A SAFE-T claim was already raised for this order"))
    assert.ok(detectAmazonEarlyBlocker("Return not delivered yet"))
  })

  it("returns null for ordinary portal text", () => {
    assert.equal(detectAmazonEarlyBlocker("Order 402-1234567-8901234 delivered on 2026-11-20"), null)
    assert.equal(detectAmazonEarlyBlocker(""), null)
  })
})

describe("Amazon SAFE-T Claim ID extraction", () => {
  const orderNumber = "4021234567890"

  it("extracts labelled claim and case IDs", () => {
    assert.equal(
      extractAmazonClaimId("https://sellercentral.amazon.in", "Your SAFE-T claim has been submitted. Claim ID: AMZN-44556677. We will investigate.", orderNumber),
      "AMZN-44556677",
    )
    assert.equal(
      extractAmazonClaimId("https://sellercentral.amazon.in", "Case ID: 88221100 created for order 4021234567890.", orderNumber),
      "88221100",
    )
  })

  it("ignores the order number itself when looking for digit runs", () => {
    const text = `Order ${orderNumber} SAFE-T claim submitted. Claim ID: 77001122.`
    assert.equal(extractAmazonClaimId("https://sellercentral.amazon.in", text, orderNumber), "77001122")
  })

  it("extracts a labelled ID from the confirmation URL", () => {
    assert.equal(
      extractAmazonClaimId("https://sellercentral.amazon.in/case/claim-id:AMZN-99881122/confirmation", "Claim submitted.", orderNumber),
      "AMZN-99881122",
    )
    assert.equal(extractAmazonClaimId("https://sellercentral.amazon.in/cases/12345", "Submitted.", orderNumber), null)
  })

  it("returns null when no labelled ID is present", () => {
    assert.equal(extractAmazonClaimId("https://sellercentral.amazon.in", "Claim submitted successfully.", orderNumber), null)
    assert.equal(extractAmazonClaimId("https://sellercentral.amazon.in", "", orderNumber), null)
  })
})

describe("Amazon SAFE-T Claim ID freshness", () => {
  it("accepts an ID present in neither pre-submit text nor URL", () => {
    assert.equal(isFreshAmazonClaimId("AMZN-44556677", "SAFE-T form", "https://sellercentral.amazon.in/form"), true)
  })

  it("rejects an ID already in the pre-submit page text (stale case ID)", () => {
    assert.equal(isFreshAmazonClaimId("AMZN-44556677", "Existing case AMZN-44556677", "https://sellercentral.amazon.in/form"), false)
  })

  it("rejects an ID already in the pre-submit URL even when absent from page text", () => {
    assert.equal(isFreshAmazonClaimId("AMZN-44556677", "SAFE-T form", "https://sellercentral.amazon.in/case/AMZN-44556677"), false)
  })

  it("returns false for a missing candidate", () => {
    assert.equal(isFreshAmazonClaimId(null, "SAFE-T form", "https://sellercentral.amazon.in/form"), false)
  })
})

describe("Amazon SAFE-T order verification", () => {
  it("verifies a page naming the job order", () => {
    assert.equal(isAmazonOrderVerified("Order 403-7281901-3315502 Shipped", "403-7281901-3315502"), true)
  })

  it("fails for a different order, empty page, or empty order number", () => {
    assert.equal(isAmazonOrderVerified("Order 403-9999999-1111111 Shipped", "403-7281901-3315502"), false)
    assert.equal(isAmazonOrderVerified("", "403-7281901-3315502"), false)
    assert.equal(isAmazonOrderVerified("Order 403-7281901-3315502", ""), false)
    assert.equal(isAmazonOrderVerified("Order 403-7281901-3315502", "   "), false)
  })

  it("binds the SAFE-T trigger to its closest row naming the order", () => {
    const script = amazonOrderBoundTriggerScript("403-7281901-3315502")
    assert.ok(script.includes("403-7281901-3315502"))
    assert.ok(script.includes("safe-t"))
    assert.ok(script.includes("closest"))
    assert.ok(!script.includes("parentElement"), "no generic ancestor walk that tbody/table could satisfy")
  })

  it("scopes the form order check to the opened form/dialog", () => {
    const script = amazonFormTextScript()
    assert.ok(script.includes('[role="dialog"]'))
    assert.ok(script.includes("form"))
  })

  it("keeps the generic textarea as the last description candidate", () => {
    assert.equal(AMAZON_DESCRIPTION_SELECTORS[AMAZON_DESCRIPTION_SELECTORS.length - 1], "textarea")
    assert.ok(AMAZON_DESCRIPTION_SELECTORS[0].includes("description"))
  })

  it("probes visible fields inside the form for the description", () => {
    const script = amazonDescriptionValueScript("textarea")
    assert.ok(script.includes('[role="dialog"]'))
    assert.ok(script.includes("return null"))
  })

  it("scopes the submit click to the order-verified form", () => {
    const script = amazonSubmitClickScript("403-7281901-3315502")
    assert.ok(script.includes("403-7281901-3315502"))
    assert.ok(script.includes("scope.querySelectorAll"))
  })

  it("lists empty required controls including radios and checkboxes before submit", () => {
    const script = amazonRequiredFieldsScript()
    assert.ok(script.includes("aria-required"))
    assert.ok(script.includes("radio"))
    assert.ok(script.includes("checkbox"))
    assert.ok(script.includes("file"))
  })

  it("re-verifies the order when the submit scope falls back to the document", () => {
    const script = amazonSubmitClickScript("403-7281901-3315502")
    assert.ok(script.includes("document.body"))
  })

  it("enumerates upload inputs only inside the verified form with stable slots", () => {
    const script = amazonFileInputsScript()
    assert.ok(script.includes('[role="dialog"]'))
    assert.ok(script.includes("scope.querySelectorAll"))
    assert.ok(script.includes("data-amazon-slot"))
  })

  it("selects the issue inside the verified form only", () => {
    const script = amazonIssueSelectScript("Wrong / Different Item Returned")
    assert.ok(script.includes('[role="dialog"]'))
    assert.ok(script.includes("scope.querySelectorAll"))
    assert.ok(script.includes("sel.value === matches[0].value"))
  })

  it("checks how many files an upload input actually holds", () => {
    const script = amazonAcceptedFilesScript("input[type=file]")
    assert.ok(script.includes("files"))
  })
})

describe("Amazon SAFE-T description verification", () => {
  it("accepts a field holding the intended text", () => {
    assert.equal(isAmazonDescriptionVerified("Team, Order ID: 403-7281901-3315502", "Team, Order ID: 403-7281901-3315502"), true)
    assert.equal(isAmazonDescriptionVerified(" prefix Team, Order ID: 403-7281901-3315502 suffix", "Team, Order ID: 403-7281901-3315502"), true)
  })

  it("fails for blank fields or mismatched text (unrelated textarea)", () => {
    assert.equal(isAmazonDescriptionVerified("", "Team, Order ID: 1"), false)
    assert.equal(isAmazonDescriptionVerified("   ", "Team, Order ID: 1"), false)
    assert.equal(isAmazonDescriptionVerified("Type a search term", "Team, Order ID: 1"), false)
    assert.equal(isAmazonDescriptionVerified("Team, Order ID: 1", ""), false)
  })
})
