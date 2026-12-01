import { test } from "node:test"
import assert from "node:assert/strict"
import { isTicketNumber, trackDisabledReason, trackingStateLabel, TRACKABLE_CLAIM_STATUSES } from "./claim-tracking.js"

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
