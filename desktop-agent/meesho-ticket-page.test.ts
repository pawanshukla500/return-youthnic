// Meesho per-ticket deep-link tracking: classifyMeeshoTicketPageText and
// pickLongestTicketText are pure so fixtures can test them without a browser.
// SYN data only. Vocabulary is aligned with parseMeeshoTicketRow and the server
// normalizeFollowUpStatus keys (no "response_needed" key exists server-side).
import { describe, it } from "node:test"
import assert from "node:assert/strict"
import {
  TICKET_PAGE_TEXT_MAX_CHARS,
  classifyMeeshoTicketPageText,
  pickLongestTicketText,
  extractMeeshoResolution,
} from "./src/marketplaces/meesho.js"

describe("classifyMeeshoTicketPageText", () => {
  it("classifies every status class from its keywords", () => {
    assert.deepEqual(classifyMeeshoTicketPageText("Claim rejected by Meesho"), {
      statusText: "Claim rejected by Meesho",
      normalizedStatus: "rejected",
    })
    assert.deepEqual(classifyMeeshoTicketPageText("Claim approved by Meesho"), {
      statusText: "Claim approved by Meesho",
      normalizedStatus: "approved",
    })
    // Payment-flavoured wording maps to "paid" like the table reader does.
    assert.deepEqual(classifyMeeshoTicketPageText("Refund credited to your settlement"), {
      statusText: "Refund credited to your settlement",
      normalizedStatus: "paid",
    })
    assert.deepEqual(classifyMeeshoTicketPageText("Status: In Progress"), {
      statusText: "Status: In Progress",
      normalizedStatus: "under_review",
    })
    assert.deepEqual(classifyMeeshoTicketPageText("Ticket escalated to senior team"), {
      statusText: "Ticket escalated to senior team",
      normalizedStatus: "escalated",
    })
    assert.deepEqual(classifyMeeshoTicketPageText("Ticket created"), {
      statusText: "Ticket created",
      normalizedStatus: "submitted",
    })
    assert.deepEqual(classifyMeeshoTicketPageText("Status: Open"), {
      statusText: "Status: Open",
      normalizedStatus: "submitted",
    })
  })

  it("maps response/action-needed wording to under_review and keeps the phrase in statusText", () => {
    const result = classifyMeeshoTicketPageText("Action required: please provide images of the packet")
    assert.equal(result.normalizedStatus, "under_review")
    assert.match(result.statusText, /provide/i)
    assert.equal(classifyMeeshoTicketPageText("Waiting for you to share proof").normalizedStatus, "under_review")
    assert.equal(classifyMeeshoTicketPageText("Reply required from supplier").normalizedStatus, "under_review")
  })

  it("rejected beats approved when both appear on the matching line", () => {
    assert.equal(
      classifyMeeshoTicketPageText("Your claim was rejected and is not approved by Meesho").normalizedStatus,
      "rejected",
    )
  })

  it("does not read 'not approved' as an approval", () => {
    const result = classifyMeeshoTicketPageText("Claim not approved")
    assert.equal(result.normalizedStatus, "rejected")
  })

  it("approved beats paid when both appear on the matching line (server priority)", () => {
    assert.equal(
      classifyMeeshoTicketPageText("Claim approved and refund credited").normalizedStatus,
      "approved",
    )
  })

  it("is case-insensitive", () => {
    assert.equal(classifyMeeshoTicketPageText("CLAIM REJECTED").normalizedStatus, "rejected")
    assert.equal(classifyMeeshoTicketPageText("Payment PROCESSED").normalizedStatus, "paid")
    assert.equal(classifyMeeshoTicketPageText("AWAITING UPDATE").normalizedStatus, "under_review")
  })

  it("prefers a short status-chip line over an earlier long body line", () => {
    const text = [
      "We have received your claim and it is pending review by our team while the investigation continues across several sentences.",
      "Status: Rejected",
      "Resolution: invalid claim submitted",
    ].join("\n")
    const result = classifyMeeshoTicketPageText(text)
    assert.equal(result.normalizedStatus, "rejected")
    assert.equal(result.statusText, "Status: Rejected")
  })

  it("still classifies a long body line when no chip-like line matches", () => {
    const body = "This ticket is currently in progress while our team verifies the return details end to end."
    const result = classifyMeeshoTicketPageText(body)
    assert.equal(result.normalizedStatus, "under_review")
    assert.equal(result.statusText, body)
  })

  it("caps statusText at 200 characters", () => {
    const longLine = `Rejected ${"x".repeat(300)}`
    const result = classifyMeeshoTicketPageText(longLine)
    assert.equal(result.normalizedStatus, "rejected")
    assert.equal(result.statusText.length, 200)
  })

  it("returns undefined for unknown text and for empty/whitespace text", () => {
    assert.deepEqual(classifyMeeshoTicketPageText("lorem ipsum dolor sit amet consectetur"), {
      statusText: "",
      normalizedStatus: undefined,
    })
    assert.deepEqual(classifyMeeshoTicketPageText(""), { statusText: "", normalizedStatus: undefined })
    assert.deepEqual(classifyMeeshoTicketPageText("  \n \n"), { statusText: "", normalizedStatus: undefined })
  })

  it("never lets earlier nav headers or In Progress chips mask a later terminal decision", () => {
    const approvedText = [
      "Open Tickets",
      "Ticket created",
      "In Progress",
      "Approved compensation amount of ₹618.24 will be credited within 3 days",
    ].join("\n")
    assert.equal(classifyMeeshoTicketPageText(approvedText).normalizedStatus, "approved")

    const rejectedText = [
      "Status: Open",
      "Status: In Progress",
      "Claim Rejected",
      "Rejection reason: Unboxing video does not show AWB.",
    ].join("\n")
    const rej = classifyMeeshoTicketPageText(rejectedText)
    assert.equal(rej.normalizedStatus, "rejected")
    assert.equal(rej.statusText, "Claim Rejected")
  })

  it("never reads a conditional or future approval/rejection in body text as a verdict", () => {
    // The claim description the server writes for every claim (server/meesho-claims.ts
    // meeshoClaimDescription) is shown on the ticket page under the status chip.
    const ownDescription =
      "Please Note This Sub Order ID SYN-900000000000000001 Has received Us the wrong please check attached all the proof and video and make sure we claim will be approved"
    const bodies = [
      ownDescription,
      "Please upload the unboxing video for SYN-900000000000000001 within 48 hours otherwise your claim will be rejected",
      "The compensation for SYN-900000000000000001 will be credited once the claim is approved by the review team",
      "If approved, the amount will be settled to your account in the next payment cycle for SYN-900000000000000001",
      "The amount for SYN-900000000000000001 will not be credited until the claim is approved by the team",
      "Your claim for SYN-900000000000000001 will be reviewed before it is approved or rejected by the team",
    ]
    for (const body of bodies) {
      const result = classifyMeeshoTicketPageText(`Status: In Progress\n${body}`)
      assert.equal(result.normalizedStatus, "under_review", body)
      assert.equal(result.statusText, "Status: In Progress", body)
    }
  })

  it("still reads a genuine verdict line that also mentions a future payout", () => {
    assert.equal(
      classifyMeeshoTicketPageText("In Progress\nYour claim for SYN-900000000000000001 has been approved and will be credited soon").normalizedStatus,
      "approved",
    )
    assert.equal(
      classifyMeeshoTicketPageText("In Progress\nYour claim for SYN-900000000000000001 was rejected as the video does not show the label").normalizedStatus,
      "rejected",
    )
  })

  it("ignores nav 'Open Tickets' and substring 'opening', keeps negated wait under_review, and never lets bare Resolved hide rejection", () => {
    assert.equal(classifyMeeshoTicketPageText("Open Tickets\nClosed Tickets").normalizedStatus, undefined)
    assert.equal(classifyMeeshoTicketPageText("Please attach full opening video").normalizedStatus, undefined)
    assert.equal(classifyMeeshoTicketPageText("Not approved yet").normalizedStatus, "under_review")
    assert.equal(classifyMeeshoTicketPageText("Refund has not been credited").normalizedStatus, "under_review")
    assert.equal(classifyMeeshoTicketPageText("Status: Resolved").normalizedStatus, undefined)
    assert.equal(
      classifyMeeshoTicketPageText("Resolved\nReason: Your claim was rejected due to invalid video").normalizedStatus,
      "rejected",
    )
  })
})

describe("pickLongestTicketText", () => {
  it("returns the longest non-empty trimmed candidate", () => {
    assert.equal(pickLongestTicketText(["short", "", "  the longest candidate  ", "tiny"]), "the longest candidate")
  })

  it("caps the result at TICKET_PAGE_TEXT_MAX_CHARS", () => {
    const long = "x".repeat(TICKET_PAGE_TEXT_MAX_CHARS + 2000)
    assert.equal(pickLongestTicketText([long]).length, TICKET_PAGE_TEXT_MAX_CHARS)
  })

  it("returns an empty string for empty input", () => {
    assert.equal(pickLongestTicketText([]), "")
    assert.equal(pickLongestTicketText(["", "   "]), "")
  })
})

describe("extractMeeshoResolution", () => {
  it("extracts approved amount from various currency formats", () => {
    assert.deepEqual(
      extractMeeshoResolution("Approved compensation amount of ₹618.24 will be credited"),
      { approvedAmount: 618.24 },
    )
    assert.deepEqual(
      extractMeeshoResolution("Status: Claim Approved. Approved Amount: ₹258.33. Refund processed"),
      { approvedAmount: 258.33 },
    )
    assert.deepEqual(
      extractMeeshoResolution("₹1,250.00 approved for this SPF claim"),
      { approvedAmount: 1250.0 },
    )
    assert.deepEqual(
      extractMeeshoResolution("Settlement amount: ₹618.24"),
      { approvedAmount: 618.24 },
    )
    assert.deepEqual(
      extractMeeshoResolution("Payout amount: Rs. 258.33"),
      { approvedAmount: 258.33 },
    )
  })

  it("extracts rejection reason from portal patterns", () => {
    const text =
      "Status: Rejected\nReason: Outer packaging video does not clearly show the reverse waybill tracking barcode."
    const res = extractMeeshoResolution(text)
    assert.equal(
      res.rejectionReason,
      "Outer packaging video does not clearly show the reverse waybill tracking barcode",
    )
  })

  it("returns empty object for unresolved or empty text", () => {
    assert.deepEqual(extractMeeshoResolution(""), {})
    assert.deepEqual(extractMeeshoResolution("Ticket is currently in progress"), {})
  })

  it("never takes the customer's return reason as the rejection reason", () => {
    const text = [
      "Sub Order ID: SYN-900000000000000001_1",
      "Return reason: Size too small",
      "Status: Rejected",
      "Rejection reason: Unboxing video does not show the SYN label",
    ].join("\n")
    assert.equal(extractMeeshoResolution(text).rejectionReason, "Unboxing video does not show the SYN label")
    assert.equal(extractMeeshoResolution("Return reason: Size too small\nStatus: Rejected").rejectionReason, undefined)
  })

  it("never takes the customer's refund as the approved amount", () => {
    assert.deepEqual(extractMeeshoResolution("Customer refund: ₹799 processed for SYN-ORDER-1"), {})
    assert.deepEqual(extractMeeshoResolution("Refund amount: ₹258.33"), { approvedAmount: 258.33 })
  })
})
