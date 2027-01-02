// Pure checks for the claim follow-up rules: ticket text normalization, the terminal rules, the claim-status
// mapping, and what one check should do next. No database. The database checks for recording a result (a settled
// claim stays settled, a portal "paid" never sets paid) run in claim-authorization-db.test.ts when
// TEST_DATABASE_URL is set.

import assert from "node:assert/strict"
import test from "node:test"
import type pg from "pg"
import type { AccountScope } from "../access.js"
import {
  agreedFollowUpStatus,
  applyFlipkartIncidentId,
  CLAIM_TICKET_PATTERNS,
  claimStatusForFollowUp,
  correctFlipkartTicket,
  createFollowUpForJob,
  decideFollowUpStep,
  enrollUntrackedClaims,
  flipkartIncidentMatchesClaimId,
  flipkartTicketError,
  followUpClaimChange,
  FOLLOW_UP_INTERVAL_HOURS,
  FOLLOW_UP_MAX_CHECKS,
  FOLLOW_UP_MAX_ERROR_STREAK,
  FOLLOW_UP_TERMINAL_STATUSES,
  getClaimFollowUp,
  isFlipkartClaimId,
  isFlipkartIncidentId,
  isLearnablePhrase,
  isTerminalFollowUpStatus,
  isTicketNumber,
  leaseNextDueFollowUp,
  listFollowUps,
  nextCheckAfter,
  nextCheckAtFrom,
  normalizeFollowUpStatus,
  normalizeTicketPhrase,
  PAID_WITHOUT_PAYOUT_NOTE,
  recordFollowUpResult,
  type FollowUpResultInput,
  TEACH_VERDICTS,
  teachClaimStatus,
  trackClaimTicket,
  TRACKABLE_CLAIM_STATUSES,
} from "../claim-follow-up-service.js"
import { updateClaimStatus } from "../claims-service.js"
import { ServiceError, type Actor } from "../register-service.js"

test("the cadence is two days and a stopped follow-up is a documented state", () => {
  assert.equal(FOLLOW_UP_INTERVAL_HOURS, 48)
  assert.ok(FOLLOW_UP_TERMINAL_STATUSES.includes("approved"))
  assert.ok(FOLLOW_UP_TERMINAL_STATUSES.includes("rejected"))
  assert.ok(FOLLOW_UP_TERMINAL_STATUSES.includes("paid"))
  assert.ok(FOLLOW_UP_TERMINAL_STATUSES.includes("reconciled"))
})

test("a read waits its interval to the start of a run; a blocked or failed check is due at the next run", () => {
  const inRun = new Date("2026-12-14T18:10:00.000Z") // 23:40 IST
  assert.equal(nextCheckAfter("status_read", inRun).toISOString(), "2026-12-16T17:30:00.000Z")
  assert.equal(nextCheckAfter("status_read", inRun, 24).toISOString(), "2026-12-15T17:30:00.000Z", "the row's own interval is kept")
  for (const outcome of ["login_required", "error", "not_found"] as const) {
    assert.equal(nextCheckAfter(outcome, inRun).toISOString(), "2026-12-15T17:30:00.000Z", outcome)
  }
  // A long run: due at Monday's 23:00 start, read at Tuesday 07:30 IST (past the window). It keeps its two-night
  // cadence (Wednesday's run) instead of slipping to Thursday's; blocked, it is tried in Tuesday's run.
  const runStart = new Date("2026-12-14T17:30:00.000Z")
  const late = new Date("2026-12-15T02:00:00.000Z")
  assert.equal(nextCheckAfter("status_read", late, 48, runStart).toISOString(), "2026-12-16T17:30:00.000Z")
  assert.equal(nextCheckAfter("status_read", late).toISOString(), "2026-12-17T17:30:00.000Z", "without the run it would skip a night")
  assert.equal(nextCheckAfter("error", late, 48, runStart).toISOString(), "2026-12-15T17:30:00.000Z")
  // A due time days old (the PC was off) or outside any run counts from now.
  assert.equal(nextCheckAfter("status_read", late, 48, new Date("2026-12-10T17:30:00.000Z")).toISOString(), "2026-12-17T17:30:00.000Z")
  assert.equal(nextCheckAfter("error", new Date("2026-12-15T09:30:00.000Z"), 48, new Date("2026-12-14T09:30:00.000Z")).toISOString(), "2026-12-15T17:30:00.000Z")
})

test("the next check is 48 hours after the last one", () => {
  const from = new Date("2026-01-01T00:00:00.000Z")
  assert.equal(nextCheckAtFrom(from).toISOString(), "2026-01-03T00:00:00.000Z")
  assert.equal(nextCheckAtFrom(from, 12).toISOString(), "2026-01-01T12:00:00.000Z")
})

test("portal ticket text maps to one normalized state", () => {
  const cases: Array<[string, string]> = [
    ["Claim Approved", "approved"],
    ["APPROVED - refund credited", "approved"],
    ["Refund settled on 12/01", "approved"],
    ["Claim Rejected", "rejected"],
    ["Return not eligible for claim", "rejected"],
    ["Not rejected, pending approval", "under_review"],
    ["Claim has not been declined yet", "under_review"],
    ["Rejected | Reason: buyer says it was not rejected at pickup", "rejected"],
    ["Payment released", "paid"],
    ["Payment Done", "paid"],
    ["Reconciled against payout", "reconciled"],
    ["Escalated to category team", "escalated"],
    ["Claim under review", "under_review"],
    ["Action Required - customer response pending", "under_review"],
    ["Claim submitted successfully", "submitted"],
    ["Raised", "submitted"],
    ["Ticket open", "submitted"],
    ["Claim reopened by seller", "reclaim"],
    ["Reclaim initiated", "reclaim"],
  ]
  for (const [text, expected] of cases) {
    assert.equal(normalizeFollowUpStatus(text), expected, `"${text}" should normalize to ${expected}`)
  }
})

test("the Flipkart and Myntra SPF status words read as the portal means them", () => {
  const cases: Array<[string, string]> = [
    // Flipkart SPF Claims status cards (desktop-agent/src/marketplaces/flipkart.ts)
    ["Awaiting your Response", "under_review"],
    ["Processing", "under_review"],
    ["Approved", "approved"],
    ["Auto approved", "approved"],
    ["Closed for No Response", "rejected"],
    ["Not Approved | Reason: We Regret To Inform You That Your Claim Has Not Been Approved.", "rejected"],
    // Myntra SPF ticket statuses (desktop-agent/src/marketplaces/myntra.ts)
    ["In Review", "under_review"],
    ["Awaiting Seller Response", "under_review"],
    ["Awaiting Agent Response", "under_review"],
    ["Dispute Opened", "under_review"],
    ["Rejected", "rejected"],
    ["Paid", "paid"],
  ]
  for (const [text, expected] of cases) assert.equal(normalizeFollowUpStatus(text), expected, text)
})

test("a negative reading is never mistaken for approval", () => {
  assert.equal(normalizeFollowUpStatus("Not approved"), "rejected")
  assert.equal(normalizeFollowUpStatus("Closed without approval"), "rejected")
  assert.equal(normalizeFollowUpStatus("Return not eligible"), "rejected")
})

test("pending, awaiting and not-yet wording never reads as approved or as any final state", () => {
  const cases: Array<[string, string]> = [
    ["Pending approval", "under_review"],
    ["Awaiting approval", "under_review"],
    ["Approval pending", "under_review"],
    ["Approval awaited", "under_review"],
    ["Not yet approved", "under_review"],
    ["Not approved yet", "under_review"],
    ["Refund yet to be credited", "under_review"],
    ["Under review for approval", "under_review"],
    ["Approval in progress", "under_review"],
    // Waiting wording beside an approval word wins, so the ticket stays open while the marketplace works on it.
    ["Accepted - on hold", "under_review"],
    ["Claim accepted, verification in progress", "under_review"],
    ["Accepted for review", "under_review"],
    ["Request accepted for review", "under_review"],
    ["Approved | Remarks: action required, share invoice", "under_review"],
    // Money that has not moved is still open: nothing says the claim was refused. The negator may sit a few
    // words before the word, as in a normal sentence.
    ["Refund not credited", "under_review"],
    ["Amount not settled", "under_review"],
    ["Not paid", "under_review"],
    ["Refund has not been credited", "under_review"],
    ["Amount has not been credited to your account", "under_review"],
    ["Payment has not been settled", "under_review"],
    ["Refund hasn't been credited", "under_review"],
    ["Amount never credited", "under_review"],
    // "Approval" on its own is a process, not a decision.
    ["Sent for approval", "unknown"],
  ]
  for (const [text, expected] of cases) {
    const reading = normalizeFollowUpStatus(text)
    assert.equal(reading, expected, `"${text}" should normalize to ${expected}`)
    assert.equal(isTerminalFollowUpStatus(reading), false, `"${text}" must not close the ticket`)
  }
})

test("a negation that means the marketplace said no is a rejection, never an approval", () => {
  for (const text of [
    "Claim not accepted",
    "Your claim has not been approved",
    "Claim could not be approved",
    "Claim isn't approved",
    "Claim wasn’t approved",
    "Claim has not been accepted",
    "Claim cannot be accepted",
    "Claim was never accepted",
    "Return is not currently eligible",
  ]) {
    assert.equal(normalizeFollowUpStatus(text), "rejected", `"${text}" should normalize to rejected`)
  }
  assert.equal(normalizeFollowUpStatus("Claim Accepted"), "approved")
  // A decision word in the next cell is not negated by the cell before it.
  assert.equal(normalizeFollowUpStatus("Not applicable | Approved"), "approved")
})

test("Amazon SAFE-T's claim states read as the right ticket states", () => {
  // The Manage SAFE-T Claims list shows each claim's state as one word or phrase (read live 2026-12-12).
  assert.equal(normalizeFollowUpStatus("Granted"), "approved")
  assert.equal(normalizeFollowUpStatus("Denied"), "rejected")
  assert.equal(normalizeFollowUpStatus("Awaiting Seller Response"), "under_review")
  assert.equal(normalizeFollowUpStatus("Under Investigation"), "under_review")
  assert.equal(normalizeFollowUpStatus("Granted after investigation"), "approved")
  assert.equal(normalizeFollowUpStatus("Not granted"), "rejected", "a negated grant is a refusal")
})

test("a rejection whose reason mentions waiting is still a rejection", () => {
  assert.equal(normalizeFollowUpStatus("Rejected - product not yet received at warehouse"), "rejected")
  assert.equal(normalizeFollowUpStatus("Claim declined: pickup pending"), "rejected")
  // The desktop sends a rejection with its reason as "<status> | Reason: <reason>".
  assert.equal(normalizeFollowUpStatus("Not eligible | Reason: Product not yet received at our warehouse"), "rejected")
  assert.equal(normalizeFollowUpStatus("Not eligible | Reason: Product not yet received"), "rejected")
  assert.equal(normalizeFollowUpStatus("Not Approved | Reason: Pickup pending from customer"), "rejected")
  assert.equal(normalizeFollowUpStatus("Claim not accepted | Reason: Awaiting proof was not shared"), "rejected")
  // Waiting wording in the status itself still wins.
  assert.equal(normalizeFollowUpStatus("Not approved yet | Reason: Pickup pending"), "under_review")
})

test("processing after an approval is the payout, so the approval stands", () => {
  assert.equal(normalizeFollowUpStatus("Approved - payment processing"), "approved")
})

test("a disagreement between the server and the desktop never closes a ticket", () => {
  // The desktop read the page correctly and the server's own reading is final: the open reading is kept.
  assert.equal(agreedFollowUpStatus("approved", "under_review"), "under_review")
  assert.equal(agreedFollowUpStatus("rejected", "under_review"), "under_review")
  assert.equal(agreedFollowUpStatus("paid", "submitted"), "submitted")
  // The server's open reading stands against a final desktop reading.
  assert.equal(agreedFollowUpStatus("under_review", "approved"), "under_review")
  assert.equal(agreedFollowUpStatus("unknown", "approved"), "unknown")
  // Two final readings that contradict each other stay open.
  assert.equal(agreedFollowUpStatus("approved", "rejected"), "unknown")
  assert.equal(agreedFollowUpStatus("rejected", "paid"), "unknown")

  const known = ["approved", "rejected", "paid", "reconciled", "under_review", "escalated", "reclaim", "submitted"]
  for (const server of [...known, "unknown"]) {
    for (const reported of known) {
      if (server === reported) continue
      const granted = ["approved", "paid"]
      if (granted.includes(server) && granted.includes(reported)) continue
      const kept = agreedFollowUpStatus(server, reported)
      assert.equal(isTerminalFollowUpStatus(kept), false, `server ${server} against desktop ${reported} kept ${kept}`)
    }
  }
})

test("approved against paid is not a disagreement about the outcome: the less final approved is kept", () => {
  assert.equal(agreedFollowUpStatus("approved", "paid"), "approved")
  assert.equal(agreedFollowUpStatus("paid", "approved"), "approved")
})

test("an agreeing, missing or unrecognized desktop reading leaves the server's reading as it is", () => {
  assert.equal(agreedFollowUpStatus("approved", "approved"), "approved")
  assert.equal(agreedFollowUpStatus("approved", ""), "approved")
  assert.equal(agreedFollowUpStatus("approved", "resolved"), "approved")
  assert.equal(agreedFollowUpStatus("under_review", "mystery"), "under_review")
})

test("follow-ups move a claim only along the claim transition rules", () => {
  assert.deepEqual(followUpClaimChange("submitted", "approved"), { toStatus: "approved", note: "" })
  assert.deepEqual(followUpClaimChange("submitted", "under_review"), { toStatus: "under_review", note: "" })
  assert.deepEqual(followUpClaimChange("under_review", "rejected"), { toStatus: "rejected", note: "" })
  // Backwards or sideways moves are refused, and the refusal is the note.
  assert.deepEqual(followUpClaimChange("approved", "under_review"), {
    toStatus: null,
    note: "A claim cannot move from approved to under_review.",
  })
  assert.equal(followUpClaimChange("submitted", "reconciled").toStatus, null)
  assert.equal(followUpClaimChange("rejected", "approved").toStatus, null)
  // No change for the same status or a reading that maps to none.
  assert.deepEqual(followUpClaimChange("approved", "approved"), { toStatus: null, note: "" })
  assert.deepEqual(followUpClaimChange("submitted", "unknown"), { toStatus: null, note: "" })
})

test("a portal paid reading is recorded as approved with a note, because it carries no payout details", () => {
  assert.deepEqual(followUpClaimChange("submitted", "paid"), { toStatus: "approved", note: PAID_WITHOUT_PAYOUT_NOTE })
  assert.deepEqual(followUpClaimChange("under_review", "paid"), { toStatus: "approved", note: PAID_WITHOUT_PAYOUT_NOTE })
  assert.deepEqual(followUpClaimChange("approved", "paid"), { toStatus: null, note: "" })
})

test("a claim a person already reconciled or paid stops the follow-up without spending a check", () => {
  for (const claimStatus of ["reconciled", "paid"]) {
    for (const outcome of ["status_read", "error", "login_required"] as const) {
      const step = decideFollowUpStep({ outcome, normalizedStatus: "under_review", checkCount: 1, errorStreak: 0, claimStatus })
      assert.equal(step.stopReason, "claim_settled", `${claimStatus} / ${outcome}`)
      assert.equal(step.countAsCheck, false)
      assert.equal(step.countAsError, false)
    }
  }
  assert.equal(decideFollowUpStep({ outcome: "status_read", normalizedStatus: "under_review", checkCount: 1, errorStreak: 0, claimStatus: "approved" }).stopReason, "")
})

test("an approval that mentions the refund wins over the wording that follows it", () => {
  assert.equal(normalizeFollowUpStatus("Claim approved. Refund will be credited in 3 days."), "approved")
})

test("unreadable or empty ticket text is unknown and never mistaken for a final state", () => {
  assert.equal(normalizeFollowUpStatus(""), "unknown")
  assert.equal(normalizeFollowUpStatus("   "), "unknown")
  assert.equal(normalizeFollowUpStatus("zzzz"), "unknown")
  assert.equal(isTerminalFollowUpStatus("unknown"), false)
})

test("only the final ticket states end the follow-up", () => {
  assert.equal(isTerminalFollowUpStatus("approved"), true)
  assert.equal(isTerminalFollowUpStatus("rejected"), true)
  assert.equal(isTerminalFollowUpStatus("paid"), true)
  assert.equal(isTerminalFollowUpStatus("reconciled"), true)
  assert.equal(isTerminalFollowUpStatus("closed"), true)
  assert.equal(isTerminalFollowUpStatus("resolved"), true)
  assert.equal(isTerminalFollowUpStatus("under_review"), false)
  assert.equal(isTerminalFollowUpStatus("submitted"), false)
  assert.equal(isTerminalFollowUpStatus("escalated"), false)
})

test("a normalized ticket state maps to a real claim lifecycle status", () => {
  assert.equal(claimStatusForFollowUp("approved"), "approved")
  assert.equal(claimStatusForFollowUp("rejected"), "rejected")
  assert.equal(claimStatusForFollowUp("paid"), "paid")
  assert.equal(claimStatusForFollowUp("reconciled"), "reconciled")
  assert.equal(claimStatusForFollowUp("under_review"), "under_review")
  assert.equal(claimStatusForFollowUp("escalated"), "escalated")
  assert.equal(claimStatusForFollowUp("reclaim"), "reclaim")
  // States that do not change the claim status on their own.
  assert.equal(claimStatusForFollowUp("submitted"), null)
  assert.equal(claimStatusForFollowUp("unknown"), null)
  assert.equal(claimStatusForFollowUp(""), null)
})

test("a status read keeps the follow-up active and counts against the budget", () => {
  const step = decideFollowUpStep({ outcome: "status_read", normalizedStatus: "under_review", checkCount: 3, errorStreak: 0 })
  assert.equal(step.stopReason, "")
  assert.equal(step.countAsCheck, true)
  assert.equal(step.countAsError, false)
})

test("a final ticket state stops the follow-up", () => {
  for (const status of ["approved", "rejected", "paid", "reconciled"]) {
    const step = decideFollowUpStep({ outcome: "status_read", normalizedStatus: status, checkCount: 2, errorStreak: 0 })
    assert.equal(step.stopReason, "ticket_resolved", `${status} should stop the follow-up`)
    assert.equal(step.countAsCheck, true)
  }
})

test("a status read also clears an earlier failure streak", () => {
  const step = decideFollowUpStep({ outcome: "status_read", normalizedStatus: "submitted", checkCount: 1, errorStreak: 2 })
  assert.equal(step.countAsError, false)
})

test("a marketplace with no status reader stops instead of opening its portal every two days", () => {
  const step = decideFollowUpStep({ outcome: "not_supported", checkCount: 0, errorStreak: 0 })
  assert.equal(step.stopReason, "check_not_supported")
  assert.equal(step.countAsCheck, false)
  assert.equal(step.countAsError, false)
})

test("an expired sign-in is not an error and not a spent check", () => {
  const step = decideFollowUpStep({ outcome: "login_required", checkCount: 5, errorStreak: 2 })
  assert.equal(step.stopReason, "")
  assert.equal(step.countAsCheck, false)
  assert.equal(step.countAsError, false)
})

test("the check budget is bounded so a stuck ticket cannot be chased forever", () => {
  const last = decideFollowUpStep({
    outcome: "status_read",
    normalizedStatus: "under_review",
    checkCount: FOLLOW_UP_MAX_CHECKS - 1,
    errorStreak: 0,
  })
  assert.equal(last.stopReason, "max_checks_reached")
})

test("repeated failures stop the follow-up so a human looks at it", () => {
  const first = decideFollowUpStep({ outcome: "error", checkCount: 1, errorStreak: 0 })
  assert.equal(first.stopReason, "")
  assert.equal(first.countAsError, true)

  const last = decideFollowUpStep({ outcome: "error", checkCount: 2, errorStreak: FOLLOW_UP_MAX_ERROR_STREAK - 1 })
  assert.equal(last.stopReason, "repeated_errors")
  assert.equal(last.countAsError, true)

  const open = decideFollowUpStep({ outcome: "error", checkCount: 2, errorStreak: FOLLOW_UP_MAX_ERROR_STREAK - 1, claimStatus: "submitted" })
  assert.deepEqual([open.stopReason, open.weekly], ["", true], "a claim still waiting on the marketplace is not dropped")
})

test("a ticket that cannot be found is retried, then stopped like a failure", () => {
  const retry = decideFollowUpStep({ outcome: "not_found", checkCount: 0, errorStreak: 0 })
  assert.equal(retry.stopReason, "")
  assert.equal(retry.countAsCheck, true)

  const stopped = decideFollowUpStep({ outcome: "not_found", checkCount: 0, errorStreak: FOLLOW_UP_MAX_ERROR_STREAK - 1 })
  assert.equal(stopped.stopReason, "repeated_errors")
})

// ---------------------------------------------------------------------------------------------------------------
// SQL wiring. A fake pool records the statements and parameters so a wrong placeholder, a missing scope
// condition, or an inverted is_active is caught here rather than against a live database.
// ---------------------------------------------------------------------------------------------------------------

type Captured = { sql: string; params: unknown[] }

function fakeDb(
  options: {
    agentAuthorized?: boolean
    due?: Record<string, unknown> | null
    lease?: Record<string, unknown> | null
    claim?: Record<string, unknown>
    activeAgentId?: number
  } = {},
) {
  const queries: Captured[] = []
  const client = {
    query: async (sql: string, params: unknown[] = []) => {
      queries.push({ sql, params })
      // The single-worker check (C3): which agent files now; none unless the test says so.
      if (/JOIN claim_automation_jobs j ON j\.agent_id = a\.id/.test(sql)) {
        return { rows: options.activeAgentId ? [{ id: options.activeAgentId }] : [], rowCount: options.activeAgentId ? 1 : 0 }
      }
      // The manual status change's scoped claim read.
      if (options.claim && /FROM claims c WHERE c\.id = \$1/.test(sql)) return { rows: [options.claim], rowCount: 1 }
      if (/FROM claim_automation_agents/.test(sql)) {
        const authorized = options.agentAuthorized !== false
        return { rows: authorized ? [{ id: 11 }] : [], rowCount: authorized ? 1 : 0 }
      }
      // A follow-up read that locks one specific row (and its claim) is the record step's lease lookup.
      if (/f\.agent_id = \$2/.test(sql)) {
        return { rows: options.lease ? [options.lease] : [], rowCount: options.lease ? 1 : 0 }
      }
      // A follow-up read that filters on the due time is the lease step's queue lookup.
      if (/f\.next_check_at <= now\(\)/.test(sql)) {
        return { rows: options.due ? [options.due] : [], rowCount: options.due ? 1 : 0 }
      }
      if (/UPDATE claims/.test(sql)) {
        return { rows: [], rowCount: 1 }
      }
      return { rows: [], rowCount: 0 }
    },
    release: () => undefined,
  }
  return {
    pool: { connect: async () => client } as unknown as pg.Pool,
    client: client as unknown as pg.PoolClient,
    queries,
  }
}

function matching(queries: Captured[], pattern: RegExp): Captured[] {
  return queries.filter((q) => pattern.test(q.sql))
}

const allAccounts: AccountScope = { all: true }
const oneAccount: AccountScope = { all: false, marketplaceIds: [7] }

test("filing completion creates one follow-up per claim and re-arms an existing one", async () => {
  const db = fakeDb()
  await createFollowUpForJob(db.client, 55, "MEESHO-12345")

  const inserts = matching(db.queries, /INSERT INTO claim_automation_follow_ups/)
  assert.equal(inserts.length, 1)
  assert.match(inserts[0].sql, /ON CONFLICT \(claim_id\) DO UPDATE/)
  assert.match(inserts[0].sql, /is_active = true/)
  assert.match(inserts[0].sql, /next_check_at = EXCLUDED\.next_check_at/)
  // Re-filing resets the counters, so the ticket starts its 2-day cycle again.
  assert.match(inserts[0].sql, /check_count = 0/)
  assert.deepEqual(inserts[0].params.slice(0, 3), [55, "MEESHO-12345", FOLLOW_UP_INTERVAL_HOURS])
  // The first check is at the start of a nightly run (23:00 IST = 17:30 UTC), after the 48h interval at the earliest.
  assert.match(String(inserts[0].params[3]), /T17:30:00\.000Z$/)
  assert.ok(Date.parse(String(inserts[0].params[3])) - Date.now() > 40 * 3_600_000)
})

test("filing completion writes nothing when the ticket reference is empty", async () => {
  const db = fakeDb()
  await createFollowUpForJob(db.client, 55, "   ")
  assert.equal(db.queries.length, 0)
})

test("leasing recovers an expired check lease before handing out work", async () => {
  const db = fakeDb({ due: null })
  await leaseNextDueFollowUp(db.pool, "agent-uuid", allAccounts)

  const recovery = matching(db.queries, /SET stage = 'scheduled',/)
  assert.equal(recovery.length, 1, "an expired lease is returned to the queue")
  assert.match(recovery[0].sql, /WHERE stage = 'leased' AND lease_expires_at IS NOT NULL AND lease_expires_at < now\(\)/)
})

test("leasing takes the oldest due ticket, only when it is active and unleased", async () => {
  const db = fakeDb({
    due: { id: 9, claim_id: 4, marketplace_claim_id: "AJIO-77", account_name: "vb-ajio", marketplace: "Ajio", portal_url: "https://supplier.ajio.com/returns", tracking_id: "SYN-AWB-77", sub_order_id: "SYN-SUB-77" },
  })
  const lease = await leaseNextDueFollowUp(db.pool, "agent-uuid", allAccounts)

  const queueRead = matching(db.queries, /f\.next_check_at <= now\(\)/)
  assert.equal(queueRead.length, 1)
  assert.match(queueRead[0].sql, /f\.is_active = true/)
  assert.match(queueRead[0].sql, /f\.stage = 'scheduled'/)
  // One marketplace at a time, account by account, then the oldest due first.
  assert.match(queueRead[0].sql, /ORDER BY lower\(COALESCE\(m\.name, ''\)\), lower\(f\.account_name\), f\.next_check_at ASC/)
  assert.match(queueRead[0].sql, /FOR UPDATE OF f SKIP LOCKED/)
  // The claim's tracking ID rides along: Flipkart reads a ticket recorded as an Incident ID by it.
  assert.match(queueRead[0].sql, /COALESCE\(NULLIF\(c\.awb_snapshot, ''\), rs\.scanned_tracking, ''\) AS tracking_id/)
  // So does its sub-order: the desktop keeps a sibling item's Flipkart claim out of the ticket check.
  assert.match(queueRead[0].sql, /COALESCE\(c\.sub_order_id_snapshot, ''\) AS sub_order_id/)

  const leaseWrite = matching(db.queries, /SET stage = 'leased'/)
  assert.equal(leaseWrite.length, 1)
  assert.deepEqual(leaseWrite[0].params, [9, 11, 15])

  assert.deepEqual(lease, {
    followUpId: 9,
    claimId: 4,
    marketplace: "Ajio",
    accountName: "vb-ajio",
    marketplaceClaimId: "AJIO-77",
    portalUrl: "https://supplier.ajio.com/returns",
    trackingId: "SYN-AWB-77",
    subOrderId: "SYN-SUB-77",
  })
})

test("leasing narrows the queue to the accounts the enrolling user may see", async () => {
  const db = fakeDb({ due: null })
  await leaseNextDueFollowUp(db.pool, "agent-uuid", oneAccount)

  const queueRead = matching(db.queries, /f\.next_check_at <= now\(\)/)
  assert.match(queueRead[0].sql, /c\.marketplace_id = ANY\(\$1::integer\[\]\)/)
  assert.deepEqual(queueRead[0].params, [[7]])
})

test("an unauthorized agent leases nothing", async () => {
  const db = fakeDb({ agentAuthorized: false, due: { id: 9 } })
  assert.equal(await leaseNextDueFollowUp(db.pool, "agent-uuid", allAccounts), null)
  assert.equal(matching(db.queries, /FOR UPDATE OF f SKIP LOCKED/).length, 0)
})

test("only the active filing desktop leases a ticket check (C3)", async () => {
  const due = { id: 9, claim_id: 4, marketplace_claim_id: "SYN-77", account_name: "SYN-acct", marketplace: "Meesho" }
  const other = fakeDb({ due, activeAgentId: 12 })
  assert.equal(await leaseNextDueFollowUp(other.pool, "agent-uuid", allAccounts), null)
  assert.equal(matching(other.queries, /f\.next_check_at <= now\(\)/).length, 0, "the queue is not read for another desktop")
  assert.equal(matching(other.queries, /SET stage = 'scheduled',/).length, 1, "expired leases are still recovered")
  assert.equal(other.queries.at(-1)?.sql, "COMMIT")
  const self = fakeDb({ due, activeAgentId: 11 })
  assert.equal((await leaseNextDueFollowUp(self.pool, "agent-uuid", allAccounts))?.followUpId, 9)
})

test("an idle queue leases nothing and still commits", async () => {
  const db = fakeDb({ due: null })
  assert.equal(await leaseNextDueFollowUp(db.pool, "agent-uuid", allAccounts), null)
  assert.equal(matching(db.queries, /SET stage = 'leased'/).length, 0)
  assert.ok(matching(db.queries, /^COMMIT$/).length >= 1)
})

function leaseRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 9,
    claim_id: 4,
    check_count: 1,
    error_streak: 0,
    status_at_last_check: "submitted",
    marketplace_claim_id: "AJIO-77",
    marketplace_id: 7,
    marketplace: "Ajio",
    claim_status: "submitted",
    ...overrides,
  }
}

test("a status read reschedules the next check two days out and stays active", async () => {
  const db = fakeDb({ lease: leaseRow() })
  const result = await recordFollowUpResult(db.pool, "agent-uuid", 9, {
    outcome: "status_read",
    statusText: "Claim under review",
  })

  const update = matching(db.queries, /UPDATE claim_automation_follow_ups/)
  assert.equal(update.length, 1)
  const params = update[0].params
  assert.equal(params[1], "scheduled")
  assert.equal(params[2], true, "the follow-up stays active")
  assert.equal(params[3], "", "no stop reason")
  assert.equal(params[4], "under_review", "the normalized state is stored")
  assert.equal(params[5], 2, "the check counts against the budget")
  assert.equal(params[6], 0, "a successful read clears the failure streak")
  assert.match(String(params[7]), /T17:30:00\.000Z$/, "the next check is at the start of a nightly run")
  assert.equal(result.nextCheckAt, params[7])
  assert.equal(params[8], "", "no error is recorded")

  // under_review maps to a lifecycle status, so the claim and its history advance.
  assert.equal(matching(db.queries, /INSERT INTO claim_status_history/).length, 1)
  assert.equal(matching(db.queries, /UPDATE claims SET status/).length, 1)
  assert.equal(matching(db.queries, /INSERT INTO register_audit_log/).length, 1)
  assert.equal(result.stopReason, "")
  assert.equal(result.isActive, true)
  assert.equal(result.normalizedStatus, "under_review")
  assert.equal(result.marketplaceId, 7)
})

test("a final ticket state stops the follow-up and releases the lease", async () => {
  const db = fakeDb({ lease: leaseRow() })
  const result = await recordFollowUpResult(db.pool, "agent-uuid", 9, {
    outcome: "status_read",
    statusText: "Claim approved",
  })

  const params = matching(db.queries, /UPDATE claim_automation_follow_ups/)[0].params
  assert.equal(params[1], "stopped")
  assert.equal(params[2], false, "a finished ticket is no longer leased")
  assert.equal(params[3], "ticket_resolved")
  assert.equal(params[7], null, "a stopped follow-up is not rescheduled")
  assert.match(String(params[8]), /final state/)

  const claimUpdate = matching(db.queries, /UPDATE claims SET status/)
  assert.equal(claimUpdate.length, 1)
  assert.deepEqual(claimUpdate[0].params, [4, "approved"])
  assert.equal(result.isActive, false)
})

test("a marketplace with no status reader stops the ticket without spending a check", async () => {
  const db = fakeDb({ lease: leaseRow({ check_count: 4 }) })
  const result = await recordFollowUpResult(db.pool, "agent-uuid", 9, {
    outcome: "not_supported",
    note: "Automated ticket status check is not implemented for Ajio yet.",
  })

  const params = matching(db.queries, /UPDATE claim_automation_follow_ups/)[0].params
  assert.equal(params[2], false)
  assert.equal(params[3], "check_not_supported")
  assert.equal(params[5], 4, "the check budget is untouched")
  assert.equal(matching(db.queries, /INSERT INTO claim_status_history/).length, 0, "the claim status does not move")
  assert.equal(result.isActive, false)
})

test("an expired panel sign-in keeps the ticket active without spending a check", async () => {
  const db = fakeDb({ lease: leaseRow({ check_count: 4, error_streak: 1 }) })
  const result = await recordFollowUpResult(db.pool, "agent-uuid", 9, {
    outcome: "login_required",
    note: "No saved Ajio sign-in on this PC.",
  })

  const params = matching(db.queries, /UPDATE claim_automation_follow_ups/)[0].params
  assert.equal(params[1], "scheduled")
  assert.equal(params[2], true, "the ticket is still tracked")
  assert.equal(params[5], 4, "the check budget is untouched")
  assert.equal(params[6], 0, "a missing sign-in is not a failure")
  assert.equal(result.isActive, true)
  // Blocked: tried again at the next nightly run, not a whole interval later.
  assert.match(String(params[7]), /T17:30:00\.000Z$/)
  assert.ok(Date.parse(String(params[7])) - Date.now() <= 31 * 3_600_000)
})

test("a failed check is recorded and the failure streak grows", async () => {
  const db = fakeDb({ lease: leaseRow({ error_streak: 1 }) })
  const result = await recordFollowUpResult(db.pool, "agent-uuid", 9, {
    outcome: "error",
    note: "Timed out reading the ticket page.",
  })

  const params = matching(db.queries, /UPDATE claim_automation_follow_ups/)[0].params
  assert.equal(params[1], "scheduled")
  assert.equal(params[2], true)
  assert.equal(params[6], 2, "the failure streak grows")
  assert.equal(params[8], "Timed out reading the ticket page.")
  assert.equal(result.isActive, true)
})

test("the third failed check stops the ticket for a human when the claim no longer waits on the marketplace", async () => {
  const db = fakeDb({ lease: leaseRow({ error_streak: FOLLOW_UP_MAX_ERROR_STREAK - 1, claim_status: "failed" }) })
  const result = await recordFollowUpResult(db.pool, "agent-uuid", 9, { outcome: "error", note: "still failing" })
  assert.equal(result.stopReason, "repeated_errors")
  assert.equal(result.isActive, false)
})

test("a result is refused for a ticket this agent does not hold", async () => {
  const db = fakeDb({ lease: null })
  await assert.rejects(
    () => recordFollowUpResult(db.pool, "agent-uuid", 9, { outcome: "status_read", statusText: "Approved" }),
    /Follow-up not found or not leased by this agent/,
  )
  assert.equal(matching(db.queries, /UPDATE claim_automation_follow_ups/).length, 0)
  assert.ok(matching(db.queries, /^ROLLBACK$/).length >= 1, "a refused result rolls back")
})

test("an unknown outcome is refused before any work is done", async () => {
  const db = fakeDb({ lease: leaseRow() })
  await assert.rejects(
    () => recordFollowUpResult(db.pool, "agent-uuid", 9, { outcome: "whatever" as never }),
    /Unknown follow-up outcome/,
  )
  assert.equal(db.queries.length, 0)
})

test("an unauthorized agent cannot record a result", async () => {
  const db = fakeDb({ agentAuthorized: false, lease: leaseRow() })
  await assert.rejects(
    () => recordFollowUpResult(db.pool, "agent-uuid", 9, { outcome: "status_read", statusText: "Approved" }),
    /Agent authentication failed/,
  )
  assert.equal(matching(db.queries, /UPDATE claim_automation_follow_ups/).length, 0)
})

test("a rejected ticket records the rejection reason into claims and history", async () => {
  const db = fakeDb({ lease: leaseRow() })
  const result = await recordFollowUpResult(db.pool, "agent-uuid", 9, {
    outcome: "status_read",
    statusText: "Claim Rejected",
    note: "Rejected: AWB / Reverse waybill barcode is not clear or missing",
  })

  assert.equal(result.normalizedStatus, "rejected")
  assert.equal(result.isActive, false)

  const claimUpdate = matching(db.queries, /UPDATE claims/)
  assert.equal(claimUpdate.length, 1)
  assert.equal(claimUpdate[0].params[0], 4)
  assert.equal(claimUpdate[0].params[1], "rejected")
  assert.equal(claimUpdate[0].params[2], "Rejection reason: AWB / Reverse waybill barcode is not clear or missing")

  const historyInsert = matching(db.queries, /INSERT INTO claim_status_history/)
  assert.equal(historyInsert.length, 1)
  assert.match(String(historyInsert[0].params[3]), /Rejected - Reason: AWB \/ Reverse waybill barcode is not clear or missing/)
})

test("an approved ticket with refund amount records approved_amount into claims", async () => {
  const db = fakeDb({ lease: leaseRow() })
  const result = await recordFollowUpResult(db.pool, "agent-uuid", 9, {
    outcome: "status_read",
    statusText: "Claim Approved",
    note: "Approved: ₹749.50 compensation credited.",
  })

  assert.equal(result.normalizedStatus, "approved")
  assert.equal(result.isActive, false)

  const claimUpdate = matching(db.queries, /UPDATE claims/)
  assert.equal(claimUpdate.length, 1)
  assert.equal(claimUpdate[0].params[0], 4)
  assert.equal(claimUpdate[0].params[1], "approved")
  assert.equal(claimUpdate[0].params[2], 749.5)

  const historyInsert = matching(db.queries, /INSERT INTO claim_status_history/)
  assert.equal(historyInsert.length, 1)
  assert.match(String(historyInsert[0].params[3]), /Amount: ₹749\.5/)
})

test("a rejected ticket preserves existing operator remarks and appends the rejection reason", async () => {
  const db = fakeDb({ lease: leaseRow({ remarks: "Damaged sleeve received from customer" }) })
  const result = await recordFollowUpResult(db.pool, "agent-uuid", 9, {
    outcome: "status_read",
    statusText: "Claim Rejected",
    note: "Rejected: Return package barcode missing or illegible",
  })

  assert.equal(result.normalizedStatus, "rejected")
  const claimUpdate = matching(db.queries, /UPDATE claims/)
  assert.equal(claimUpdate.length, 1)
  assert.equal(claimUpdate[0].params[1], "rejected")
  assert.equal(
    claimUpdate[0].params[2],
    "Damaged sleeve received from customer | Rejection reason: Return package barcode missing or illegible",
  )
})

test("pending wording with a desktop approval keeps the ticket open and never approves the claim", async () => {
  const db = fakeDb({ lease: leaseRow() })
  const result = await recordFollowUpResult(db.pool, "agent-uuid", 9, {
    outcome: "status_read",
    statusText: "Pending approval",
    normalizedStatus: "approved",
  })

  assert.equal(result.normalizedStatus, "under_review")
  assert.equal(result.isActive, true)
  assert.equal(result.stopReason, "")
  const claimUpdate = matching(db.queries, /UPDATE claims/)
  assert.equal(claimUpdate.length, 1)
  assert.deepEqual(claimUpdate[0].params, [4, "under_review"])
})

test("the desktop's open reading wins over a final server reading", async () => {
  const db = fakeDb({ lease: leaseRow() })
  const result = await recordFollowUpResult(db.pool, "agent-uuid", 9, {
    outcome: "status_read",
    statusText: "Claim approved",
    normalizedStatus: "under_review",
  })

  assert.equal(result.normalizedStatus, "under_review")
  assert.equal(result.isActive, true)
  const history = JSON.parse(String(matching(db.queries, /UPDATE claim_automation_follow_ups/)[0].params[9]))
  assert.equal(history[0].reportedStatus, "under_review", "the desktop's reading is kept in the follow-up history")
})

test("the claim row is locked together with its follow-up", async () => {
  const db = fakeDb({ lease: leaseRow() })
  await recordFollowUpResult(db.pool, "agent-uuid", 9, { outcome: "status_read", statusText: "Claim approved" })
  assert.match(matching(db.queries, /f\.agent_id = \$2/)[0].sql, /FOR UPDATE OF f, c/)
})

test("a portal paid reading approves the claim with a note and never sets paid", async () => {
  const db = fakeDb({ lease: leaseRow() })
  const result = await recordFollowUpResult(db.pool, "agent-uuid", 9, {
    outcome: "status_read",
    statusText: "Payment processed",
    normalizedStatus: "paid",
  })

  assert.equal(result.normalizedStatus, "paid")
  assert.equal(result.isActive, false, "a paid ticket has nothing left to chase")
  const claimUpdate = matching(db.queries, /UPDATE claims/)
  assert.equal(claimUpdate.length, 1)
  assert.deepEqual(claimUpdate[0].params, [4, "approved"])
  const history = matching(db.queries, /INSERT INTO claim_status_history/)
  assert.equal(history[0].params[2], "approved")
  assert.match(String(history[0].params[3]), /Record the payout to mark it paid/)
})

test("a claim a person already reconciled is never moved and its follow-up stops", async () => {
  const db = fakeDb({ lease: leaseRow({ claim_status: "reconciled" }) })
  const result = await recordFollowUpResult(db.pool, "agent-uuid", 9, {
    outcome: "status_read",
    statusText: "Escalated to category team",
    normalizedStatus: "escalated",
  })

  assert.equal(result.stopReason, "claim_settled")
  assert.equal(result.isActive, false)
  assert.equal(matching(db.queries, /UPDATE claims/).length, 0)
  assert.equal(matching(db.queries, /INSERT INTO claim_status_history/).length, 0)
  const params = matching(db.queries, /UPDATE claim_automation_follow_ups/)[0].params
  assert.equal(params[3], "claim_settled")
  assert.match(String(params[8]), /already reconciled or paid/)
})

test("a move backwards is refused and the claim keeps its status", async () => {
  const db = fakeDb({ lease: leaseRow({ claim_status: "approved" }) })
  const result = await recordFollowUpResult(db.pool, "agent-uuid", 9, {
    outcome: "status_read",
    statusText: "Claim under review",
  })

  assert.equal(result.isActive, true, "the ticket is still open on the portal")
  assert.equal(matching(db.queries, /UPDATE claims/).length, 0)
  const history = JSON.parse(String(matching(db.queries, /UPDATE claim_automation_follow_ups/)[0].params[9]))
  assert.equal(history[0].claimNote, "A claim cannot move from approved to under_review.")
})

test("a final ticket the rules cannot apply stops the follow-up and says the claim was not changed", async () => {
  const db = fakeDb({ lease: leaseRow({ claim_status: "submitted" }) })
  const result = await recordFollowUpResult(db.pool, "agent-uuid", 9, {
    outcome: "status_read",
    statusText: "Reconciled against payout",
  })

  assert.equal(result.stopReason, "ticket_resolved")
  assert.equal(matching(db.queries, /UPDATE claims/).length, 0)
  const params = matching(db.queries, /UPDATE claim_automation_follow_ups/)[0].params
  assert.match(String(params[8]), /The claim was not changed: A claim cannot move from submitted to reconciled\./)
})

test("a manual status change locks the claim row first, so a stale read cannot overwrite a follow-up's approval", async () => {
  const db = fakeDb({ claim: { id: 4, status: "submitted", marketplace_id: 7 } })
  await updateClaimStatus(db.pool, { id: 1, name: "SYN operator" } as Actor, oneAccount, 4, { status: "under_review" })

  const read = db.queries.findIndex((q) => /FROM claims c WHERE c\.id = \$1/.test(q.sql))
  assert.ok(read > 0, "expected the claim read inside the transaction")
  assert.match(db.queries[read].sql, /FOR UPDATE$/)
  assert.deepEqual(db.queries[read].params, [4, [7]])
  assert.ok(read < db.queries.findIndex((q) => /UPDATE claims/.test(q.sql)), "the lock must come before the update")
})

test("follow-up terminal outcomes sync linked register claim_tickets and backfill missing approved_amount", async () => {
  const queries: Captured[] = []
  let ticketStatus = "Raised"
  const client = {
    query: async (sql: string, params: unknown[] = []) => {
      queries.push({ sql, params })
      if (/FROM claim_automation_agents/.test(sql)) return { rows: [{ id: 11 }], rowCount: 1 }
      if (/f\.agent_id = \$2/.test(sql)) {
        return {
          rows: [{
            id: 9,
            claim_id: 4,
            check_count: 1,
            error_streak: 0,
            status_at_last_check: "under_review",
            marketplace_claim_id: "SYN-TICKET-99",
            marketplace_id: 7,
            marketplace: "Meesho",
            claim_status: "submitted",
            remarks: "",
            receipt_scan_id: 404,
            approved_amount: "0.00",
          }],
          rowCount: 1,
        }
      }
      if (/FROM claim_tickets/.test(sql)) return { rows: [{ id: 77, status: ticketStatus }], rowCount: 1 }
      if (/UPDATE claims/.test(sql) || /UPDATE claim_tickets/.test(sql)) return { rows: [], rowCount: 1 }
      return { rows: [], rowCount: 0 }
    },
    release: () => undefined,
  }
  const pool = { connect: async () => client } as unknown as pg.Pool

  const rej = await recordFollowUpResult(pool, "agent-uuid", 9, {
    outcome: "status_read",
    statusText: "Claim Rejected",
    note: "Rejected: Outer video blurry",
  })
  assert.equal(rej.normalizedStatus, "rejected")
  assert.equal(rej.isActive, false)
  const ticketRejUpdate = matching(queries, /UPDATE claim_tickets/)
  assert.equal(ticketRejUpdate.length, 1)
  assert.deepEqual(ticketRejUpdate[0].params, [77, "Rejected", "Outer video blurry"])
  assert.equal(matching(queries, /INSERT INTO claim_ticket_history/).length, 1)

  // Already-approved claim with 0 approved_amount gets amount backfilled and claim_tickets synced to Approved
  queries.length = 0
  ticketStatus = "Raised"
  const clientAlreadyApproved = {
    query: async (sql: string, params: unknown[] = []) => {
      queries.push({ sql, params })
      if (/FROM claim_automation_agents/.test(sql)) return { rows: [{ id: 11 }], rowCount: 1 }
      if (/f\.agent_id = \$2/.test(sql)) {
        return {
          rows: [{
            id: 9,
            claim_id: 4,
            check_count: 1,
            error_streak: 0,
            status_at_last_check: "",
            marketplace_claim_id: "SYN-TICKET-99",
            marketplace_id: 7,
            marketplace: "Meesho",
            claim_status: "approved",
            remarks: "",
            receipt_scan_id: 404,
            approved_amount: "0.00",
          }],
          rowCount: 1,
        }
      }
      if (/FROM claim_tickets/.test(sql)) return { rows: [{ id: 77, status: ticketStatus }], rowCount: 1 }
      if (/UPDATE claims/.test(sql) || /UPDATE claim_tickets/.test(sql)) return { rows: [], rowCount: 1 }
      return { rows: [], rowCount: 0 }
    },
    release: () => undefined,
  }
  const appRes = await recordFollowUpResult({ connect: async () => clientAlreadyApproved } as unknown as pg.Pool, "agent-uuid", 9, {
    outcome: "status_read",
    statusText: "Claim Approved | Approved Amount: ₹618.24",
    normalizedStatus: "approved",
  })
  assert.equal(appRes.isActive, false)
  const amtBackfill = matching(queries, /SET approved_amount = \$2::numeric/)
  assert.equal(amtBackfill.length, 1)
  assert.deepEqual(amtBackfill[0].params, [4, 618.24])
  const ticketAppUpdate = matching(queries, /UPDATE claim_tickets/)
  assert.equal(ticketAppUpdate.length, 1)
  assert.deepEqual(ticketAppUpdate[0].params, [77, "Approved", ""])
})

function fakeListPool(listRow: Record<string, unknown>) {
  const queries: Captured[] = []
  const pool = {
    query: async (sql: string, params: unknown[] = []) => {
      queries.push({ sql, params })
      if (/COUNT\(\*\) FILTER/.test(sql)) return { rows: [{ active: 1 }], rowCount: 1 }
      return { rows: [{ total_count: 1, ...listRow }], rowCount: 1 }
    },
  } as unknown as pg.Pool
  return { pool, queries }
}

test("the follow-up list carries the last check's own ticket text next to its normalized key", async () => {
  const { pool, queries } = fakeListPool({
    id: 5,
    claim_id: 4,
    marketplace_claim_id: "SYN-TICKET-5",
    is_active: true,
    // recordFollowUpResult stores the normalized key here on every status read...
    status_at_last_check: "under_review",
    // ...and the raw portal text only in the history entry, which the list now reads.
    last_status_text: "Please provide the unboxing video for SYN-ORDER-5",
  })
  const { rows } = await listFollowUps(pool, oneAccount, {})
  assert.equal(rows[0].statusAtLastCheck, "under_review")
  assert.equal(rows[0].lastStatusText, "Please provide the unboxing video for SYN-ORDER-5")
  const list = queries[1]
  assert.match(list.sql, /jsonb_array_elements\(f\.history\)/)
  assert.match(list.sql, /h\.entry ->> 'outcome' = 'status_read'/)
  // Account scope stays bound as a parameter on the list query.
  assert.match(list.sql, /c\.marketplace_id = ANY\(\$1::integer\[\]\)/)
  assert.deepEqual(list.params[0], [7])
})

test("an empty claim snapshot falls back to the order number and the scanned AWB", async () => {
  // sub_order_id_snapshot and awb_snapshot are NOT NULL DEFAULT '' (schema-meesho-claims.sql), so a plain
  // COALESCE never reaches the fallback and non-Meesho rows showed a blank order number.
  const { pool, queries } = fakeListPool({ id: 6, claim_id: 5, order_number: "SYN-ORDER-6" })
  await listFollowUps(pool, allAccounts, {})
  const list = queries[1].sql
  assert.match(list, /COALESCE\(NULLIF\(c\.sub_order_id_snapshot, ''\), er\.order_number, ''\) AS order_number/)
  assert.match(list, /COALESCE\(NULLIF\(c\.awb_snapshot, ''\), rs\.scanned_tracking, ''\) AS awb/)
})

test("the follow-up list ships no history JSON and searches every row on the server, inside account scope", async () => {
  const { pool, queries } = fakeListPool({ id: 7, claim_id: 6, history: [{ statusText: "SYN-old" }] })
  const { rows } = await listFollowUps(pool, oneAccount, { search: "SYN-Account" })
  // Up to 90 history entries per row were parsed and re-sent every minute; nothing in the list reads them.
  assert.equal("history" in rows[0], false)
  const list = queries[1]
  assert.doesNotMatch(list.sql, /f\.history,/)
  // The search box promises Account too, so the server search covers the account name.
  assert.match(list.sql, /f\.account_name ILIKE \$2/)
  // The local filter also matched the claim status and the last portal text; the server search must too.
  assert.match(list.sql, /c\.status ILIKE \$2/)
  assert.match(list.sql, /f\.status_at_last_check ILIKE \$2/)
  // ticket, order, sub-order, AWB, account, claim status, last status, last portal text
  assert.equal(list.sql.match(/ILIKE \$2/g)?.length, 8)
  assert.deepEqual(list.params.slice(0, 2), [[7], "%SYN-Account%"])
})

// ---------------------------------------------------------------------------------------------------------------
// Ticket tracking for claims filed outside the filing path: start-up enrollment, a supervisor's Track, and the
// follow-up shown in the claim detail.
// ---------------------------------------------------------------------------------------------------------------

const syncActor = { id: 3, name: "SYN supervisor" } as Actor

function statusOf(promise: Promise<unknown>): Promise<number> {
  return promise.then(
    () => -1,
    (err) => {
      assert.ok(err instanceof ServiceError, `expected ServiceError, got ${String(err)}`)
      return (err as ServiceError).status
    },
  )
}

test("a marketplace ticket number is 6 to 25 digits and nothing else", () => {
  for (const ok of ["10000001", "123456789", "12345678901234567890", " 2500000000001 ", "20990101000000000000001"]) {
    assert.equal(isTicketNumber(ok), true, ok)
  }
  for (const bad of ["", "12345", "12345678901234567890123456", "SYN-123456789", "12345 6789", "1234567890a"]) {
    assert.equal(isTicketNumber(bad), false, bad)
  }
})

test("only claims whose marketplace ticket is still open are tracked", () => {
  assert.deepEqual([...TRACKABLE_CLAIM_STATUSES], ["submitted", "under_review", "escalated", "reclaim"])
  for (const final of ["approved", "rejected", "paid", "reconciled"]) assert.equal(TRACKABLE_CLAIM_STATUSES.includes(final), false)
})

test("a manual import's ticket number is found in its remarks or its description", () => {
  const remarks = new RegExp(CLAIM_TICKET_PATTERNS.remarks, "i")
  const description = new RegExp(CLAIM_TICKET_PATTERNS.description, "i")
  assert.equal("SYN-note | Marketplace Claim ID: 2500000000123".match(remarks)?.[1], "2500000000123")
  assert.equal("SYN-note marketplace claim id:2500000000123".match(remarks)?.[1], "2500000000123")
  assert.equal("SYN-Imported from manually filed claim ticket 2500000000456".match(description)?.[1], "2500000000456")
  // Too short, too long, or not digits: no ticket, so the claim is skipped rather than chased under a wrong number.
  assert.equal("Marketplace Claim ID: 12345".match(remarks), null)
  assert.equal("Marketplace Claim ID: 12345678901234567890123456".match(remarks), null)
  assert.equal("SYN-note | Marketplace Claim ID: 10000001".match(remarks)?.[1], "10000001")
  assert.equal("Marketplace Claim ID: SYN-TICKET".match(remarks), null)
})

function fakeEnrollPool(enrolled: number[]) {
  const queries: Captured[] = []
  const client = {
    query: async (sql: string, params: unknown[] = []) => {
      queries.push({ sql, params })
      // Only the ticket enrollment; the Incident ID lookup's insert finds nothing here.
      if (/INSERT INTO claim_automation_follow_ups/.test(sql) && /t\.ticket IS NOT NULL/.test(sql)) {
        return { rows: enrolled.map((claimId) => ({ claim_id: claimId })), rowCount: enrolled.length }
      }
      return { rows: [], rowCount: 0 }
    },
    release: () => undefined,
  }
  return { pool: { connect: async () => client } as unknown as pg.Pool, queries }
}

test("start-up re-arms open Flipkart, Myntra and Amazon follow-ups stopped before their ticket readers existed", async () => {
  const { pool, queries } = fakeEnrollPool([])
  await enrollUntrackedClaims(pool)
  const rearm = matching(queries, /UPDATE claim_automation_follow_ups f/)[0]
  assert.ok(rearm, "the re-arm runs at start-up")
  assert.match(rearm.sql, /f\.stop_reason = 'check_not_supported'/)
  assert.match(rearm.sql, /f\.is_active = false/)
  assert.match(rearm.sql, /LOWER\(m\.name\) LIKE ANY\(\$1::text\[\]\)/)
  assert.match(rearm.sql, /c\.status = ANY\(\$2::text\[\]\)/)
  assert.deepEqual(rearm.params, [["flipkart%", "myntra%", "amazon%"], [...TRACKABLE_CLAIM_STATUSES]])
  // Nothing re-armed, nothing audited; the commit still runs after it.
  assert.equal(matching(queries, /claim\.follow_up_rearm/).length, 0)
  assert.equal(queries.at(-1)?.sql, "COMMIT")
})

test("start-up enrollment adds a due follow-up for open claims with a ticket and never re-arms an existing one", async () => {
  const { pool, queries } = fakeEnrollPool([41, 42])
  assert.equal(await enrollUntrackedClaims(pool), 2)
  const insert = matching(queries, /INSERT INTO claim_automation_follow_ups/)[0]
  assert.match(insert.sql, /c\.status = ANY\(\$1::text\[\]\)/)
  assert.match(insert.sql, /NOT EXISTS \(SELECT 1 FROM claim_automation_follow_ups f WHERE f\.claim_id = c\.id\)/)
  assert.match(insert.sql, /ON CONFLICT \(claim_id\) DO NOTHING/)
  assert.doesNotMatch(insert.sql, /DO UPDATE/)
  // Newest non-empty job ticket first, then the SPF ticket, the remarks and the description; no ticket means no row.
  assert.match(insert.sql, /COALESCE\(jt\.marketplace_claim_id,\s+NULLIF\(c\.spf_ticket_number, ''\),\s+\(regexp_match\(c\.remarks, \$3, 'i'\)\)\[1\],\s+\(regexp_match\(c\.claim_description, \$4, 'i'\)\)\[1\]\)/)
  assert.match(insert.sql, /WHERE t\.ticket IS NOT NULL/)
  assert.match(insert.sql, /'scheduled', true, '', now\(\), \$2::int/)
  assert.deepEqual(insert.params, [
    TRACKABLE_CLAIM_STATUSES,
    FOLLOW_UP_INTERVAL_HOURS,
    CLAIM_TICKET_PATTERNS.remarks,
    CLAIM_TICKET_PATTERNS.description,
  ])
  const audit = matching(queries, /INSERT INTO register_audit_log/)
  assert.equal(audit.length, 1)
  assert.match(audit[0].sql, /'claim\.follow_up_enroll'/)
  assert.deepEqual(JSON.parse(String(audit[0].params[0])), { count: 2, claimIds: [41, 42] })
  assert.equal(matching(queries, /^COMMIT$/).length, 1)
})

test("start-up enrollment with nothing to enroll writes no audit row", async () => {
  const { pool, queries } = fakeEnrollPool([])
  assert.equal(await enrollUntrackedClaims(pool), 0)
  assert.equal(matching(queries, /INSERT INTO register_audit_log/).length, 0)
})

test("Track refuses a ticket number that is not 6 to 25 digits before touching the database", async () => {
  const db = fakeDb()
  assert.equal(await statusOf(trackClaimTicket(db.pool, syncActor, allAccounts, 4, "SYN-12345")), 400)
  assert.equal(await statusOf(trackClaimTicket(db.pool, syncActor, allAccounts, 4, "12345")), 400)
  assert.equal(db.queries.length, 0)
})

test("Track reports a claim outside the caller's accounts as not found, with the scope bound as a parameter", async () => {
  const db = fakeDb()
  assert.equal(await statusOf(trackClaimTicket(db.pool, syncActor, oneAccount, 4, "2500000000001")), 404)
  const read = matching(db.queries, /FROM claims c WHERE c\.id = \$1/)[0]
  assert.match(read.sql, /c\.marketplace_id = ANY\(\$2::integer\[\]\)/)
  assert.match(read.sql, /FOR UPDATE/)
  assert.deepEqual(read.params, [4, [7]])
  assert.equal(matching(db.queries, /INSERT INTO claim_automation_follow_ups/).length, 0)
  assert.equal(matching(db.queries, /^ROLLBACK$/).length, 1)
})

test("Track refuses a claim whose outcome is final or that was never filed", async () => {
  for (const status of ["approved", "rejected", "paid", "reconciled", "pending_evidence"]) {
    const db = fakeDb({ claim: { id: 4, status, marketplace_id: 7 } })
    assert.equal(await statusOf(trackClaimTicket(db.pool, syncActor, allAccounts, 4, "2500000000001")), 409, status)
    assert.equal(matching(db.queries, /INSERT INTO claim_automation_follow_ups/).length, 0)
  }
})

test("Track starts the follow-up now, re-arms a stopped one like a completed filing, and audits the actor", async () => {
  const db = fakeDb({ claim: { id: 4, status: "submitted", marketplace_id: 7 } })
  const result = await trackClaimTicket(db.pool, syncActor, allAccounts, 4, " 2500000000001 ")
  assert.deepEqual(result, { claimId: 4, followUpId: 0, marketplaceId: 7, marketplaceClaimId: "2500000000001" })
  const upsert = matching(db.queries, /INSERT INTO claim_automation_follow_ups/)[0]
  assert.deepEqual(upsert.params, [4, "2500000000001", FOLLOW_UP_INTERVAL_HOURS])
  assert.match(upsert.sql, /ON CONFLICT \(claim_id\) DO UPDATE/)
  for (const reset of [
    /stage = 'scheduled'/,
    /is_active = true/,
    /stop_reason = ''/,
    /check_count = 0/,
    /error_streak = 0/,
    /agent_id = NULL/,
    /next_check_at = now\(\)/,
    /marketplace_claim_id = EXCLUDED\.marketplace_claim_id/,
  ]) {
    assert.match(upsert.sql, reset)
  }
  const audit = matching(db.queries, /INSERT INTO register_audit_log/)[0]
  assert.equal(audit.params[0], 3)
  assert.equal(audit.params[1], "claim.track_ticket")
  assert.equal(audit.params[2], "4")
  assert.equal(JSON.parse(String(audit.params[3])).marketplaceClaimId, "2500000000001")
  assert.equal(matching(db.queries, /^COMMIT$/).length, 1)
})

test("the claim detail's follow-up is read inside account scope and is null when the claim is not tracked", async () => {
  const queries: Captured[] = []
  let row: Record<string, unknown> | null = null
  const pool = {
    query: async (sql: string, params: unknown[] = []) => {
      queries.push({ sql, params })
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 }
    },
  } as unknown as pg.Pool
  assert.equal(await getClaimFollowUp(pool, oneAccount, 4), null)
  assert.match(queries[0].sql, /c\.marketplace_id = ANY\(\$2::integer\[\]\)/)
  assert.match(queries[0].sql, /h\.entry ->> 'outcome' = 'status_read'/)
  assert.deepEqual(queries[0].params, [4, [7]])

  row = {
    is_active: false,
    stage: "stopped",
    stop_reason: "repeated_errors",
    marketplace_claim_id: "2500000000001",
    last_checked_at: new Date("2026-11-30T10:00:00.000Z"),
    next_check_at: new Date("2026-12-02T10:00:00.000Z"),
    status_at_last_check: "unknown",
    last_status_text: "SYN-ticket text the bot read",
  }
  assert.deepEqual(await getClaimFollowUp(pool, oneAccount, 4), {
    isActive: false,
    stage: "stopped",
    stopReason: "repeated_errors",
    marketplaceClaimId: "2500000000001",
    lastCheckedAt: "2026-11-30T10:00:00.000Z",
    nextCheckAt: "2026-12-02T10:00:00.000Z",
    statusAtLastCheck: "unknown",
    lastStatusText: "SYN-ticket text the bot read",
  })
})

// ---------------------------------------------------------------------------------------------------------------
// Teach it: a supervisor says what unclear ticket text means; the phrase then decides later checks.
// ---------------------------------------------------------------------------------------------------------------

const UNCLEAR_TEXT = "SYN-AB12 Your compensation ticket for order 4455 has been closed by the seller support team"

test("a taught phrase ignores case, numbers and SYN- ids, and is capped", () => {
  assert.equal(
    normalizeTicketPhrase("  SYN-AB12   Your Ticket for Order 4455\n was CLOSED on 30/11/2026 "),
    "# your ticket for order # was closed on #/#/#",
  )
  assert.equal(normalizeTicketPhrase(UNCLEAR_TEXT), normalizeTicketPhrase(UNCLEAR_TEXT.replace("4455", "998877")))
  assert.equal(normalizeTicketPhrase(`word ${"x".repeat(600)}`).length, 400)
})

test("only text of at least six words can be learned, so a chip like Closed never becomes a rule", () => {
  assert.equal(isLearnablePhrase(normalizeTicketPhrase("Closed")), false)
  assert.equal(isLearnablePhrase(normalizeTicketPhrase("ticket closed by support team")), false)
  assert.equal(isLearnablePhrase(normalizeTicketPhrase("ticket 12 34 56 78 closed")), false, "numbers are not words")
  assert.equal(isLearnablePhrase(normalizeTicketPhrase("your ticket was closed by support")), true)
  assert.deepEqual([...TEACH_VERDICTS], ["approved", "rejected", "under_review"])
})

function fakeTeachDb(options: { found?: Record<string, unknown> | null; claimStatus?: string } = {}) {
  const queries: Captured[] = []
  const answer = (sql: string, params: unknown[]) => {
    queries.push({ sql, params })
    if (/LEFT JOIN claim_automation_follow_ups f ON f\.claim_id = c\.id/.test(sql)) {
      const found = options.found === undefined ? null : options.found
      return { rows: found ? [found] : [], rowCount: found ? 1 : 0 }
    }
    if (/FROM claims c WHERE c\.id = \$1/.test(sql)) {
      return { rows: [{ id: 4, status: options.claimStatus || "submitted", marketplace_id: 7 }], rowCount: 1 }
    }
    if (/INSERT INTO claim_status_phrases/.test(sql)) return { rows: [{ id: 21 }], rowCount: 1 }
    return { rows: [], rowCount: 0 }
  }
  const client = { query: async (sql: string, params: unknown[] = []) => answer(sql, params), release: () => undefined }
  const pool = {
    query: async (sql: string, params: unknown[] = []) => answer(sql, params),
    connect: async () => client,
  } as unknown as pg.Pool
  return { pool, queries }
}

const teachRow = (overrides: Record<string, unknown> = {}) => ({
  status: "submitted",
  marketplace_id: 7,
  follow_up_id: 9,
  last_status_text: UNCLEAR_TEXT,
  ...overrides,
})

test("teaching refuses an unknown verdict before touching the database", async () => {
  const db = fakeTeachDb({ found: teachRow() })
  assert.equal(await statusOf(teachClaimStatus(db.pool, syncActor, allAccounts, 4, "paid")), 400)
  assert.equal(db.queries.length, 0)
})

test("teaching reads the claim inside account scope and reports a hidden claim as not found", async () => {
  const db = fakeTeachDb({ found: null })
  assert.equal(await statusOf(teachClaimStatus(db.pool, syncActor, oneAccount, 4, "rejected")), 404)
  assert.match(db.queries[0].sql, /c\.marketplace_id = ANY\(\$2::integer\[\]\)/)
  assert.deepEqual(db.queries[0].params, [4, [7]])
})

test("teaching needs ticket text the bot read, long enough to learn from", async () => {
  for (const found of [teachRow({ follow_up_id: null, last_status_text: "" }), teachRow({ last_status_text: "" }), teachRow({ last_status_text: "Closed" })]) {
    const db = fakeTeachDb({ found })
    assert.equal(await statusOf(teachClaimStatus(db.pool, syncActor, allAccounts, 4, "rejected")), 409)
    assert.equal(matching(db.queries, /INSERT INTO claim_status_phrases/).length, 0)
    assert.equal(matching(db.queries, /UPDATE claims/).length, 0)
  }
})

test("teaching a rejection moves the claim through the manual status path, learns the phrase and stops the ticket", async () => {
  const db = fakeTeachDb({ found: teachRow() })
  const result = await teachClaimStatus(db.pool, syncActor, allAccounts, 4, "rejected")
  assert.deepEqual(result, {
    claimId: 4,
    marketplaceId: 7,
    verdict: "rejected",
    phrase: normalizeTicketPhrase(UNCLEAR_TEXT),
    statusChanged: true,
  })
  // updateClaimStatus: the locked scoped read, the move, its history row by the actor, its audit row.
  assert.equal(matching(db.queries, /FROM claims c WHERE c\.id = \$1 AND .* FOR UPDATE/).length, 1)
  const history = matching(db.queries, /INSERT INTO claim_status_history/)[0]
  assert.deepEqual(history.params.slice(0, 3), [4, "submitted", "rejected"])
  assert.match(String(history.params[3]), /^Taught from the ticket text the bot read: SYN-AB12/)
  assert.equal(history.params[4], 3)
  const phrase = matching(db.queries, /INSERT INTO claim_status_phrases/)[0]
  assert.deepEqual(phrase.params, [7, normalizeTicketPhrase(UNCLEAR_TEXT), "rejected", 3])
  assert.match(phrase.sql, /ON CONFLICT \(marketplace_id, phrase\) DO UPDATE/)
  assert.match(phrase.sql, /is_active = true/)
  const stop = matching(db.queries, /UPDATE claim_automation_follow_ups/)[0]
  assert.match(stop.sql, /is_active = false, stop_reason = 'ticket_resolved'/)
  assert.deepEqual(stop.params, [9, "rejected"])
  const audits = matching(db.queries, /INSERT INTO register_audit_log/)
  assert.deepEqual(audits.map((a) => a.params[1]), ["claim.status_change", "claim.teach_status"])
})

test("teaching 'still under review' keeps the ticket scheduled, and a verdict equal to the status only learns", async () => {
  const review = fakeTeachDb({ found: teachRow({ status: "under_review" }), claimStatus: "under_review" })
  const result = await teachClaimStatus(review.pool, syncActor, allAccounts, 4, "under_review")
  assert.equal(result.statusChanged, false)
  assert.equal(matching(review.queries, /UPDATE claims/).length, 0, "no status change when the claim is already there")
  assert.equal(matching(review.queries, /UPDATE claim_automation_follow_ups/).length, 0, "the follow-up keeps running")
  assert.equal(matching(review.queries, /INSERT INTO claim_status_phrases/).length, 1)
})

test("teaching a move the transition rules refuse changes nothing and learns nothing", async () => {
  const db = fakeTeachDb({ found: teachRow({ status: "reclaim" }), claimStatus: "reclaim" })
  assert.equal(await statusOf(teachClaimStatus(db.pool, syncActor, allAccounts, 4, "approved")), 409)
  assert.equal(matching(db.queries, /INSERT INTO claim_status_phrases/).length, 0)
  assert.equal(matching(db.queries, /UPDATE claim_automation_follow_ups/).length, 0)
})

function fakeLearnedDb(lease: Record<string, unknown>, learned: string | null) {
  const db = fakeDb({ lease })
  const inner = db.client.query.bind(db.client) as (sql: string, params?: unknown[]) => Promise<unknown>
  ;(db.client as unknown as { query: unknown }).query = async (sql: string, params: unknown[] = []) => {
    if (/FROM claim_status_phrases/.test(sql)) {
      db.queries.push({ sql, params })
      return { rows: learned ? [{ verdict: learned }] : [], rowCount: learned ? 1 : 0 }
    }
    return inner(sql, params)
  }
  return db
}

test("a check that reads unclear text is decided by a taught phrase for that marketplace", async () => {
  const db = fakeLearnedDb(leaseRow(), "rejected")
  const result = await recordFollowUpResult(db.pool, "agent-uuid", 9, { outcome: "status_read", statusText: UNCLEAR_TEXT })
  const lookup = matching(db.queries, /FROM claim_status_phrases/)[0]
  assert.match(lookup.sql, /is_active = true/)
  assert.deepEqual(lookup.params, [7, normalizeTicketPhrase(UNCLEAR_TEXT)])
  assert.equal(result.normalizedStatus, "rejected")
  assert.equal(result.stopReason, "ticket_resolved")
  const history = matching(db.queries, /INSERT INTO claim_status_history/)[0]
  assert.deepEqual(history.params.slice(1, 3), ["submitted", "rejected"])
  assert.match(String(history.params[3]), /Decided by a phrase a supervisor taught\./)
  const entry = JSON.parse(String(matching(db.queries, /UPDATE claim_automation_follow_ups/)[0].params[9]))[0]
  assert.equal(entry.decidedBy, "learned_phrase")
})

test("a taught verdict still follows the forward-only claim rules", async () => {
  const db = fakeLearnedDb(leaseRow({ claim_status: "reclaim" }), "approved")
  const result = await recordFollowUpResult(db.pool, "agent-uuid", 9, { outcome: "status_read", statusText: UNCLEAR_TEXT })
  assert.equal(result.normalizedStatus, "approved")
  assert.equal(matching(db.queries, /UPDATE claims/).length, 0, "reclaim cannot move to approved")
  assert.equal(matching(db.queries, /INSERT INTO claim_status_history/).length, 0)
})

test("clear readings and text too short to learn never consult the taught phrases", async () => {
  for (const statusText of ["Claim approved", "Closed", ""]) {
    const db = fakeLearnedDb(leaseRow(), "rejected")
    await recordFollowUpResult(db.pool, "agent-uuid", 9, { outcome: "status_read", statusText })
    assert.equal(matching(db.queries, /FROM claim_status_phrases/).length, 0, statusText)
  }
  const none = fakeLearnedDb(leaseRow(), null)
  const result = await recordFollowUpResult(none.pool, "agent-uuid", 9, { outcome: "status_read", statusText: UNCLEAR_TEXT })
  assert.equal(result.normalizedStatus, "unknown", "with no taught phrase the reading stays unknown")
  assert.equal(result.isActive, true)
})

// ---------------------------------------------------------------------------------------------------------------
// Flipkart: the ticket is the Incident ID ("IN" + 20 digits), never the SPF Claim ID (20 to 25 digits)
// ---------------------------------------------------------------------------------------------------------------

const FK_CLAIM_ID = "20261208000000000000001"
const FK_INCIDENT = "IN26120800000000000001"

test("a Flipkart Incident ID is IN and 20 digits; a Claim ID is 20 to 25 digits", () => {
  assert.equal(isFlipkartIncidentId(FK_INCIDENT), true)
  assert.equal(isFlipkartIncidentId(` ${FK_INCIDENT.toLowerCase()} `), true, "typed in lower case or with spaces")
  for (const bad of ["IN2612080000000000000", "IN261208000000000000011", FK_CLAIM_ID, "SYN-IN26120800000000000001", "", undefined, 7]) {
    assert.equal(isFlipkartIncidentId(bad), false, String(bad))
  }
  assert.equal(isFlipkartClaimId(FK_CLAIM_ID), true)
  assert.equal(isFlipkartClaimId("12345678901234567890"), true, "20 digits")
  assert.equal(isFlipkartClaimId("1234567890123456789"), false, "19 digits is not a Claim ID")
  assert.equal(isFlipkartClaimId(FK_INCIDENT), false)
})

// A fake whose claim lookup (applyFlipkartIncidentId) answers with the stored ticket, and whose operator-task writes work.
function fakeFlipkartDb(lease: Record<string, unknown>, storedTicket: string) {
  const db = fakeDb({ lease })
  const query = (db.client as unknown as { query: (sql: string, params?: unknown[]) => Promise<unknown> }).query
  ;(db.client as unknown as { query: unknown }).query = async (sql: string, params: unknown[] = []) => {
    if (/AS register_status/.test(sql)) {
      db.queries.push({ sql, params })
      return { rows: [{ marketplace_id: 7, receipt_scan_id: 0, marketplace: String(lease.marketplace), ticket: storedTicket }], rowCount: 1 }
    }
    if (/c\.marketplace_id AS id/.test(sql)) {
      db.queries.push({ sql, params })
      return { rows: [{ id: 7, name: String(lease.marketplace) }], rowCount: 1 }
    }
    if (/INSERT INTO operator_tasks/.test(sql)) {
      db.queries.push({ sql, params })
      return { rows: [{ id: 1, kind: params[3], title: params[4] }], rowCount: 1 }
    }
    return query(sql, params)
  }
  return db
}

const flipkartLease = (ticket: string) => leaseRow({ marketplace: "Flipkart", marketplace_claim_id: ticket })

test("a ticket check's Incident ID replaces a stored Flipkart Claim ID on the job and the follow-up, audited", async () => {
  const db = fakeFlipkartDb(flipkartLease(FK_CLAIM_ID), FK_CLAIM_ID)
  await recordFollowUpResult(db.pool, "agent-uuid", 9, { outcome: "status_read", statusText: "Claim under review", incidentId: FK_INCIDENT }, allAccounts)
  const job = matching(db.queries, /UPDATE claim_automation_jobs SET marketplace_claim_id/)
  assert.equal(job.length, 1)
  assert.deepEqual(job[0].params.slice(0, 3), [4, FK_INCIDENT, FK_CLAIM_ID])
  assert.match(String(job[0].params[3]), /Flipkart Claim ID 20261208000000000000001 kept as information/)
  const followUp = matching(db.queries, /UPDATE claim_automation_follow_ups SET marketplace_claim_id/)
  assert.deepEqual(followUp[0].params, [4, FK_INCIDENT, FK_CLAIM_ID])
  const audit = matching(db.queries, /INSERT INTO register_audit_log/).find((q) => q.params[1] === "claim.ticket_corrected")
  assert.ok(audit, "the correction is audited")
  assert.equal(audit.params[0], null, "no person made it")
  assert.deepEqual(JSON.parse(String(audit.params[3])), { from: FK_CLAIM_ID, to: FK_INCIDENT, source: "follow_up" })
  assert.equal(matching(db.queries, /INSERT INTO operator_tasks/).length, 0, "nothing to review")
})

test("an Incident ID is looked up only inside the desktop's accounts", async () => {
  const db = fakeFlipkartDb(flipkartLease(FK_CLAIM_ID), FK_CLAIM_ID)
  await recordFollowUpResult(db.pool, "agent-uuid", 9, { outcome: "status_read", statusText: "Claim under review", incidentId: FK_INCIDENT }, oneAccount)
  const lookup = matching(db.queries, /AS register_status/)[0]
  assert.match(lookup.sql, /c\.marketplace_id = ANY\(\$2::integer\[\]\)/)
  assert.deepEqual(lookup.params, [4, [7]])
})

test("a different stored Incident ID is never overwritten: the claim is flagged for a person", async () => {
  const stored = "IN26120899999999999999"
  const db = fakeFlipkartDb(flipkartLease(stored), stored)
  await recordFollowUpResult(db.pool, "agent-uuid", 9, { outcome: "status_read", statusText: "Claim under review", incidentId: FK_INCIDENT }, allAccounts)
  assert.equal(matching(db.queries, /UPDATE claim_automation_jobs SET marketplace_claim_id/).length, 0)
  assert.equal(matching(db.queries, /UPDATE claim_automation_follow_ups SET marketplace_claim_id/).length, 0)
  const task = matching(db.queries, /INSERT INTO operator_tasks/)
  assert.equal(task.length, 1)
  assert.equal(task[0].params[3], "operator_action")
  assert.match(String(task[0].params[4]), new RegExp(`stored ${stored}, read ${FK_INCIDENT}`))
  const dedupe = matching(db.queries, /FROM operator_tasks\s+WHERE status = 'open'/)
  assert.match(dedupe[0].sql, /AND title = \$4/, "another open operator_action task for the claim does not hide this flag")
})

test("a status read that found no Incident ID for a stored Claim ID flags the claim and guesses nothing", async () => {
  for (const incidentId of [undefined, "SYN-not-an-incident", FK_CLAIM_ID]) {
    const db = fakeFlipkartDb(flipkartLease(FK_CLAIM_ID), FK_CLAIM_ID)
    await recordFollowUpResult(db.pool, "agent-uuid", 9, { outcome: "status_read", statusText: "Claim under review", incidentId, incidentChecked: true }, allAccounts)
    assert.equal(matching(db.queries, /AS register_status/).length, 0, `${incidentId}: nothing is corrected`)
    const task = matching(db.queries, /INSERT INTO operator_tasks/)
    assert.equal(task.length, 1, String(incidentId))
    assert.equal(task[0].params[3], "tracking_failure")
    assert.equal(task[0].params[4], `Flipkart Incident ID not found for claim #4 (Claim ID ${FK_CLAIM_ID}); record it by hand`)
    const dedupe = matching(db.queries, /FROM operator_tasks\s+WHERE status = 'open'/)
    assert.deepEqual(dedupe[0].params.slice(3), [task[0].params[4]], "deduped on its title")
  }
})

test("a desktop that did not read the claim's panel (an older build) raises no Incident ID flag", async () => {
  const db = fakeFlipkartDb(flipkartLease(FK_CLAIM_ID), FK_CLAIM_ID)
  await recordFollowUpResult(db.pool, "agent-uuid", 9, { outcome: "status_read", statusText: "Claim under review" }, allAccounts)
  assert.equal(matching(db.queries, /INSERT INTO operator_tasks/).length, 0, "no flag until a desktop has looked")
  assert.equal(matching(db.queries, /AS register_status/).length, 0)
})

test("no review flag for a failed check, a stored Incident ID, or another marketplace", async () => {
  const cases: Array<[Record<string, unknown>, FollowUpResultInput]> = [
    [flipkartLease(FK_CLAIM_ID), { outcome: "error", note: "SYN timeout" }],
    [flipkartLease(FK_INCIDENT), { outcome: "status_read", statusText: "Claim under review" }],
    [leaseRow({ marketplace_claim_id: FK_CLAIM_ID }), { outcome: "status_read", statusText: "Claim under review", incidentId: FK_INCIDENT }],
  ]
  for (const [lease, input] of cases) {
    const db = fakeFlipkartDb(lease, String(lease.marketplace_claim_id))
    await recordFollowUpResult(db.pool, "agent-uuid", 9, input, allAccounts)
    assert.equal(matching(db.queries, /INSERT INTO operator_tasks/).length, 0, `${lease.marketplace} ${input.outcome}`)
    assert.equal(matching(db.queries, /AS register_status/).length, 0, `${lease.marketplace} ${input.outcome}`)
  }
})

// The correction itself (S1), on a fake client whose claim lookup answers `claim` and whose register holds `register`.
function fakeIncidentClient(claim: Record<string, unknown> | null, register?: { id: number; ticket_code: string; status: string }) {
  const queries: Captured[] = []
  const client = {
    query: async (sql: string, params: unknown[] = []) => {
      queries.push({ sql, params })
      if (/AS register_status/.test(sql)) return { rows: claim ? [claim] : [], rowCount: claim ? 1 : 0 }
      if (register && /SELECT id, ticket_code, status FROM claim_tickets/.test(sql)) return { rows: [register], rowCount: 1 }
      return { rows: [], rowCount: 0 }
    },
    release: () => undefined,
  }
  return { client: client as unknown as pg.PoolClient, pool: { connect: async () => client } as unknown as pg.Pool, queries }
}

// Writes a correction made (reads, locks and lookups are not writes).
const writes = (queries: Captured[]) => queries.filter((q) => /^\s*(UPDATE|INSERT)/i.test(q.sql)).length

const flipkartClaim = (ticket: string, extra: Record<string, unknown> = {}) =>
  ({ marketplace_id: 7, receipt_scan_id: 0, marketplace: "Flipkart", ticket, register_status: "", ...extra })

test("a correction refuses a bad Incident ID before reading, a claim outside the scope, and another marketplace", async () => {
  for (const bad of [FK_CLAIM_ID, "IN2612080000000000000", "SYN-IN26120800000000000001", ""]) {
    const db = fakeIncidentClient(flipkartClaim(FK_CLAIM_ID))
    await assert.rejects(() => applyFlipkartIncidentId(db.client, 5, allAccounts, 4, bad, "operator"), (e: unknown) => e instanceof ServiceError && e.status === 400, bad)
    assert.equal(db.queries.length, 0, `${bad}: nothing is read`)
  }
  const outside = fakeIncidentClient(null)
  await assert.rejects(() => applyFlipkartIncidentId(outside.client, 5, oneAccount, 4, FK_INCIDENT, "operator"), (e: unknown) => e instanceof ServiceError && e.status === 404)
  assert.match(outside.queries[0].sql, /c\.marketplace_id = ANY\(\$2::integer\[\]\)/, "the scope is bound as a parameter")
  assert.deepEqual(outside.queries[0].params, [4, [7]])
  const meesho = fakeIncidentClient(flipkartClaim(FK_CLAIM_ID, { marketplace: "Meesho" }))
  await assert.rejects(() => applyFlipkartIncidentId(meesho.client, 5, allAccounts, 4, FK_INCIDENT, "operator"), (e: unknown) => e instanceof ServiceError && e.status === 409)
  assert.equal(meesho.queries.length, 1, "nothing is written")
})

test("a correction keeps the same Incident ID and never overwrites another stored ticket", async () => {
  const same = fakeIncidentClient(flipkartClaim(FK_INCIDENT))
  assert.equal((await applyFlipkartIncidentId(same.client, 5, allAccounts, 4, FK_INCIDENT.toLowerCase(), "operator")).result, "unchanged")
  const typedLower = fakeIncidentClient(flipkartClaim(FK_INCIDENT.toLowerCase()))
  assert.equal((await applyFlipkartIncidentId(typedLower.client, 5, allAccounts, 4, FK_INCIDENT, "follow_up")).result, "unchanged", "stored in lower case is the same ID")
  assert.equal(typedLower.queries.length, 1, "and writes nothing")
  for (const stored of ["IN26120899999999999999", "SYN-HAND-TICKET"]) {
    const db = fakeIncidentClient(flipkartClaim(stored, { receipt_scan_id: 5 }))
    const result = await applyFlipkartIncidentId(db.client, 5, allAccounts, 4, FK_INCIDENT, "operator")
    assert.deepEqual([result.result, result.from, result.to], ["mismatch", stored, FK_INCIDENT])
    assert.equal(writes(db.queries), 0, `${stored}: nothing is written`)
  }
  assert.equal(writes(same.queries), 0, "the same Incident ID writes nothing")
})

test("a person cannot record an Incident ID on a claim with no ticket (a CLM- placeholder counts as none)", async () => {
  for (const stored of ["", "CLM-41"]) {
    const db = fakeIncidentClient(flipkartClaim(stored, { receipt_scan_id: 5, register_ticket: stored, register_status: "Review" }), { id: 3, ticket_code: stored, status: "Review" })
    await assert.rejects(
      () => applyFlipkartIncidentId(db.client, 5, allAccounts, 4, FK_INCIDENT, "operator"),
      (e: unknown) => e instanceof ServiceError && e.status === 409 && /no ticket yet; record it with Save ticket/.test(e.message),
      `${stored || "none"}: manual-resolve files and tracks it`,
    )
    assert.equal(writes(db.queries), 0, `${stored || "none"}: nothing is written`)
  }
})

test("a ticket check on a CLM- placeholder gives only the register the Incident ID, its status kept", async () => {
  const db = fakeIncidentClient(flipkartClaim("CLM-41", { receipt_scan_id: 5, register_ticket: "CLM-41", register_status: "Review" }), { id: 3, ticket_code: "CLM-41", status: "Review" })
  const result = await applyFlipkartIncidentId(db.client, null, allAccounts, 4, FK_INCIDENT, "follow_up")
  assert.deepEqual([result.result, result.from], ["changed", ""])
  assert.equal(matching(db.queries, /UPDATE claim_automation_(jobs|follow_ups)/).length, 0, "no job or follow-up holds an empty ticket")
  const register = matching(db.queries, /UPDATE claim_tickets/)
  assert.deepEqual(register[0].params, [3, FK_INCIDENT, "Review"])
  const audit = matching(db.queries, /INSERT INTO register_audit_log/)
  assert.deepEqual(audit.map((q) => [q.params[0], q.params[1], JSON.parse(String(q.params[3]))]), [[null, "claim.ticket_corrected", { from: "", to: FK_INCIDENT, source: "follow_up" }]])
})

test("an Incident ID entered by hand on the register is kept when the follow-up still holds the Claim ID", async () => {
  const handTyped = "in26120800000000000099"
  const db = fakeIncidentClient(flipkartClaim(FK_CLAIM_ID, { receipt_scan_id: 5, register_ticket: handTyped, register_status: "Raised" }), { id: 3, ticket_code: handTyped, status: "Raised" })
  const result = await applyFlipkartIncidentId(db.client, null, allAccounts, 4, FK_INCIDENT, "follow_up")
  assert.deepEqual([result.result, result.from, result.to], ["mismatch", handTyped.toUpperCase(), FK_INCIDENT])
  assert.equal(writes(db.queries), 0, "nothing is written")
  // The same Incident ID on the register lets the job and follow-up catch up.
  const caughtUp = fakeIncidentClient(flipkartClaim(FK_CLAIM_ID, { receipt_scan_id: 5, register_ticket: FK_INCIDENT, register_status: "Raised" }), { id: 3, ticket_code: FK_INCIDENT, status: "Raised" })
  assert.equal((await applyFlipkartIncidentId(caughtUp.client, null, allAccounts, 4, FK_INCIDENT, "follow_up")).result, "changed")
})

test("any other ticket on the Return Register is kept and flagged: another Claim ID, or another Incident ID when the job already has this one", async () => {
  const otherClaimId = "20261208000000000000777"
  const db = fakeIncidentClient(flipkartClaim(FK_CLAIM_ID, { receipt_scan_id: 5, register_ticket: otherClaimId, register_status: "Raised" }), { id: 3, ticket_code: otherClaimId, status: "Raised" })
  const result = await applyFlipkartIncidentId(db.client, null, allAccounts, 4, FK_INCIDENT, "follow_up")
  assert.deepEqual([result.result, result.from], ["mismatch", otherClaimId])
  assert.equal(writes(db.queries), 0, "a different Claim ID on the register is never overwritten")
  const otherIncident = "IN26120800000000000077"
  const caught = fakeIncidentClient(flipkartClaim(FK_INCIDENT, { receipt_scan_id: 5, register_ticket: otherIncident, register_status: "Raised" }), { id: 3, ticket_code: otherIncident, status: "Raised" })
  const same = await applyFlipkartIncidentId(caught.client, null, allAccounts, 4, FK_INCIDENT, "follow_up")
  assert.deepEqual([same.result, same.from], ["mismatch", otherIncident], "the job already holds it, but the register disagrees: flagged, not 'unchanged'")
  assert.equal(writes(caught.queries), 0)
})

test("the register status is read under a lock when the ticket is corrected, so a status changed meanwhile is kept", async () => {
  const db = fakeIncidentClient(flipkartClaim(FK_CLAIM_ID, { receipt_scan_id: 5, register_ticket: FK_CLAIM_ID, register_status: "Raised" }), { id: 3, ticket_code: FK_CLAIM_ID, status: "Approved" })
  assert.equal((await applyFlipkartIncidentId(db.client, null, allAccounts, 4, FK_INCIDENT, "follow_up")).result, "changed")
  const lock = matching(db.queries, /FROM claim_tickets WHERE receipt_scan_id = \$1 ORDER BY id DESC LIMIT 1 FOR UPDATE/)
  assert.equal(lock.length, 1, "the register row is locked")
  assert.deepEqual(matching(db.queries, /UPDATE claim_tickets/)[0].params, [3, FK_INCIDENT, "Approved"], "the locked status, not the earlier read")
})

test("an Incident ID belongs to a Claim ID only when posted in its minute or the next one", async () => {
  const claimId = "20261208125325484788908"
  assert.equal(flipkartIncidentMatchesClaimId("IN26120812532588356078", claimId), true, "the live pair")
  assert.equal(flipkartIncidentMatchesClaimId("in26120812540000000001", claimId), true, "the next minute, any case")
  for (const other of ["IN26120812520000000001", "IN26120812550000000001", "IN26010100000000000001", "IN26120912530000000001"]) {
    assert.equal(flipkartIncidentMatchesClaimId(other, claimId), false, other)
  }
  assert.equal(flipkartIncidentMatchesClaimId("IN27010100000000000001", "20261231235959000000001"), true, "across the year")
  assert.equal(flipkartIncidentMatchesClaimId("IN26120812600000000001", "20261208125959000000001"), false, "minute 60 is not a minute")
  // A stored Claim ID is replaced only by its own Incident ID.
  const db = fakeIncidentClient(flipkartClaim(claimId))
  const result = await applyFlipkartIncidentId(db.client, 5, allAccounts, 4, "IN26010100000000000001", "operator")
  assert.deepEqual([result.result, result.from], ["mismatch", claimId])
  assert.equal(writes(db.queries), 0, "nothing is written")
  const own = fakeIncidentClient(flipkartClaim(claimId))
  assert.equal((await applyFlipkartIncidentId(own.client, 5, allAccounts, 4, "IN26120812532588356078", "operator")).result, "changed")
})

test("a typed Flipkart ticket may not be the Claim ID; other marketplaces and Incident IDs are untouched", () => {
  assert.match(flipkartTicketError("Flipkart", ` ${FK_CLAIM_ID} `), /Enter the Incident ID \(IN \+ 20 digits\)/)
  assert.equal(flipkartTicketError("Flipkart", FK_INCIDENT), "")
  assert.equal(flipkartTicketError("Meesho", FK_CLAIM_ID), "")
})

test("the operator route's correction answers 409 with both ids on a mismatch and rolls back", async () => {
  const stored = "IN26120899999999999999"
  const db = fakeIncidentClient(flipkartClaim(stored))
  await assert.rejects(
    () => correctFlipkartTicket(db.pool, { id: 5, name: "SYN supervisor" } as Actor, allAccounts, 4, FK_INCIDENT),
    (e: unknown) => e instanceof ServiceError && e.status === 409 && e.extra.from === stored && e.extra.to === FK_INCIDENT,
  )
  assert.equal(matching(db.queries, /^ROLLBACK$/).length, 1)
  assert.equal(matching(db.queries, /^COMMIT$/).length, 0)
  const ok = fakeIncidentClient(flipkartClaim(FK_CLAIM_ID))
  assert.deepEqual(
    await correctFlipkartTicket(ok.pool, { id: 5, name: "SYN supervisor" } as Actor, allAccounts, 4, FK_INCIDENT),
    { from: FK_CLAIM_ID, to: FK_INCIDENT, changed: true, marketplaceId: 7 },
  )
  assert.equal(matching(ok.queries, /^COMMIT$/).length, 1)
})

test("an Amazon return with one SAFE-T claim granted and one denied stays open as an unclear reading", () => {
  // The desktop reports "approved" beside this text (desktop-agent/src/marketplaces/amazon.ts), so neither closes it.
  const text = "SAFE-T 900-1: Granted; SAFE-T 900-2: Denied"
  assert.equal(agreedFollowUpStatus(normalizeFollowUpStatus(text), "approved"), "unknown")
  const open = "SAFE-T 900-1: Granted; SAFE-T 900-2: Under Investigation"
  assert.equal(agreedFollowUpStatus(normalizeFollowUpStatus(open), "under_review"), "under_review")
})
