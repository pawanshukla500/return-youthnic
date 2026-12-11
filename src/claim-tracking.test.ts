import { test } from "node:test"
import assert from "node:assert/strict"
import { CLAIM_QUEUE_TAB_STATUSES, CLAIM_STATUSES } from "../server/claims-service.js"
import {
  CLAIM_QUEUE_TABS,
  canEnterManualTicket,
  statusesForQueueTab,
  isLearnableText,
  isTicketNumber,
  isUnclearReading,
  TEACH_CHOICES,
  teachDisabledReason,
  trackDisabledReason,
  trackingStateLabel,
  TRACKABLE_CLAIM_STATUSES,
} from "./claim-tracking.js"

test("the console tracks the same open claim states as the server", () => {
  assert.deepEqual([...TRACKABLE_CLAIM_STATUSES], ["submitted", "under_review", "escalated", "reclaim"])
})

test("a ticket number is 6 to 25 digits (Myntra 7-8, Meesho 9-15, Flipkart claim IDs 23)", () => {
  for (const ok of ["10000001", "123456789", " 12345678901234567890 ", "20990101000000000000001"]) assert.equal(isTicketNumber(ok), true, ok)
  for (const bad of ["", "12345", "12345678901234567890123456", "SYN-123456789", "12345 67890"]) assert.equal(isTicketNumber(bad), false, bad)
})

test("Track is disabled with the reason: the role first, then the number", () => {
  assert.equal(trackDisabledReason(false, "123456789"), "Only a supervisor or administrator can start ticket tracking.")
  assert.equal(trackDisabledReason(true, "SYN-1"), "Enter the marketplace ticket number: 6 to 25 digits.")
  assert.equal(trackDisabledReason(true, "123456789"), "")
})

test("a stopped follow-up says why in words", () => {
  assert.equal(trackingStateLabel(true, ""), "Tracked")
  assert.equal(trackingStateLabel(false, "ticket_resolved"), "Stopped: the ticket reached a final state")
  assert.equal(trackingStateLabel(false, "some_new_reason"), "Stopped: some new reason")
  assert.equal(trackingStateLabel(false, ""), "Stopped")
})

test("teach buttons show only when the last check could not decide", () => {
  assert.equal(isUnclearReading("unknown"), true)
  assert.equal(isUnclearReading("under_review"), true)
  for (const clear of ["approved", "rejected", "submitted", ""]) assert.equal(isUnclearReading(clear), false)
  assert.deepEqual(TEACH_CHOICES.map((c) => c.verdict), ["approved", "rejected", "under_review"])
})

test("teaching needs six real words, the right role and a move the claim rules allow", () => {
  const text = "SYN-AB12 Your compensation ticket for order 4455 has been closed"
  assert.equal(isLearnableText(text), true)
  assert.equal(isLearnableText("Closed"), false)
  assert.equal(isLearnableText("ticket 12 34 56 78 closed"), false)
  assert.equal(teachDisabledReason(false, text, "submitted", "rejected", ["rejected"]), "Only a supervisor or administrator can teach the bot.")
  assert.equal(teachDisabledReason(true, "Closed", "submitted", "rejected", ["rejected"]), "The text the bot read is too short to learn from: it needs at least 6 words.")
  assert.equal(teachDisabledReason(true, text, "reclaim", "approved", ["under_review", "rejected"]), "A reclaim claim cannot move to approved.")
  assert.equal(teachDisabledReason(true, text, "under_review", "under_review", ["approved", "rejected"]), "", "the same status only learns the wording")
  assert.equal(teachDisabledReason(true, text, "submitted", "rejected", ["under_review", "approved", "rejected"]), "")
})

test("the four queue tabs list the server's statuses, and every status sits in exactly one tab", () => {
  assert.deepEqual(CLAIM_QUEUE_TABS.map((tab) => tab.key), ["open", "submitted", "approved", "rejected"])
  for (const tab of CLAIM_QUEUE_TABS) {
    assert.deepEqual(tab.statuses, [...CLAIM_QUEUE_TAB_STATUSES[tab.key]], tab.key)
  }
  const placed = CLAIM_QUEUE_TABS.flatMap((tab) => tab.statuses)
  assert.equal(new Set(placed).size, placed.length, "no status is in two tabs")
  assert.deepEqual([...placed].sort(), [...CLAIM_STATUSES].sort(), "every status has a tab")
  assert.deepEqual(statusesForQueueTab("rejected"), ["rejected"])
  // Claim Submitted is exactly the statuses whose ticket is tracked.
  assert.deepEqual(statusesForQueueTab("submitted"), [...TRACKABLE_CLAIM_STATUSES])
})

test("a ticket ID can be entered by hand only on a claim that is not filed yet", () => {
  for (const status of ["ready_for_claim", "pending_evidence", "failed", "manual_action_required"]) assert.equal(canEnterManualTicket(status), true, status)
  for (const status of ["processing", "submitted", "under_review", "approved", "rejected", "paid"]) assert.equal(canEnterManualTicket(status), false, status)
  // The desktop files a reclaimed bench claim again; a person files an SPF claim again.
  assert.deepEqual([canEnterManualTicket("reclaim"), canEnterManualTicket("reclaim", true), canEnterManualTicket("processing", true)], [false, true, false])
})

