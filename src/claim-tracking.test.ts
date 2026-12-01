import { test } from "node:test"
import assert from "node:assert/strict"
import { claimStatusesFor } from "../server/dashboard.js"
import {
  CLAIM_QUEUE_TABS,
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

test("a ticket number is 9 to 20 digits", () => {
  assert.equal(isTicketNumber("123456789"), true)
  assert.equal(isTicketNumber(" 12345678901234567890 "), true)
  for (const bad of ["", "12345678", "123456789012345678901", "SYN-123456789", "12345 67890"]) assert.equal(isTicketNumber(bad), false, bad)
})

test("Track is disabled with the reason: the role first, then the number", () => {
  assert.equal(trackDisabledReason(false, "123456789"), "Only a supervisor or administrator can start ticket tracking.")
  assert.equal(trackDisabledReason(true, "SYN-1"), "Enter the marketplace ticket number: 9 to 20 digits.")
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

test("the queue tabs list the same statuses as the server's outcomes, and each status sits in one tab", () => {
  const server = { open: "review", needs_action: "needs_action", approved: "approved", rejected: "rejected" } as const
  for (const tab of CLAIM_QUEUE_TABS.filter((candidate) => candidate.key !== "all")) {
    assert.deepEqual([...tab.statuses].sort(), [...claimStatusesFor(server[tab.key as keyof typeof server])].sort(), tab.key)
  }
  const placed = CLAIM_QUEUE_TABS.flatMap((tab) => tab.statuses)
  assert.equal(new Set(placed).size, placed.length, "no status is in two tabs")
  assert.deepEqual(statusesForQueueTab("rejected", ["a", "b"]), ["rejected"])
  assert.deepEqual(statusesForQueueTab("all", ["a", "b"]), ["a", "b"])
})

