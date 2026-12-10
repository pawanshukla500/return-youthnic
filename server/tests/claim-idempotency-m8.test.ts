// M8 submission-integrity regression tests: idempotent completion, guarded retry/approve,
// explicit lease allowlist, server-authoritative follow-up normalization, auditable ticket history.
// Fake-pool style, no database. Synthetic SYN- values only.
import assert from "node:assert/strict"
import test from "node:test"
import type pg from "pg"
import type { AccountScope } from "../access.js"
import {
  approveJobForSubmission,
  completeJobSubmission,
  pollNextAutomationJob,
  retryAutomationJob,
  syncClaimTicketToRegister,
} from "../claim-automation-service.js"
import { normalizeFollowUpStatus, recordFollowUpResult } from "../claim-follow-up-service.js"
import { ServiceError } from "../register-service.js"

const scope: AccountScope = { all: false, marketplaceIds: [3] }
const actor = { id: 7, name: "SYN-operator" } as never

type Handler = (sql: string, params: unknown[]) => { rows: Record<string, unknown>[] }

function fakePool(handler: Handler) {
  const queries: Array<{ sql: string; params: unknown[] }> = []
  const client = {
    query: async (sql: string, params: unknown[] = []) => {
      queries.push({ sql, params })
      return handler(sql, params)
    },
    release: () => undefined,
  }
  const pool = { connect: async () => client } as unknown as pg.Pool
  const poolClient = client as unknown as pg.PoolClient
  return { pool, poolClient, queries }
}

function serviceErrorCode(promise: Promise<unknown>): Promise<number> {
  return promise.then(
    () => -1,
    (err) => {
      assert.ok(err instanceof ServiceError, `expected ServiceError, got ${String(err)}`)
      return (err as ServiceError).status
    },
  )
}

// F1: a lost ack retried with the SAME ticket is an idempotent replay, not a second filing.
test("complete: same-ticket replay on a completed job returns the marketplace without rewriting", async () => {
  const { pool, queries } = fakePool((sql) => {
    if (sql.includes("FROM claim_automation_jobs j")) {
      return {
        rows: [
          { claim_id: 5, stage: "completed", marketplace_claim_id: "SYN-T1", marketplace_id: 3, claim_status: "processing" },
        ],
      }
    }
    return { rows: [] }
  })
  const marketplaceId = await completeJobSubmission(pool, 42, { marketplaceClaimId: "SYN-T1" }, scope)
  assert.equal(marketplaceId, 3)
  assert.ok(queries.some((q) => q.sql.includes("FOR UPDATE OF j")), "concurrent completions serialize on the job row")
  assert.ok(!queries.some((q) => q.sql.includes("UPDATE claim_automation_jobs")), "replay must not rewrite the job")
})

// F1: a DIFFERENT ticket for an already-completed job is rejected, never recorded.
test("complete: a different ticket cannot overwrite a completed job", async () => {
  const { pool, queries } = fakePool((sql) => {
    if (sql.includes("FROM claim_automation_jobs j")) {
      return {
        rows: [
          { claim_id: 5, stage: "completed", marketplace_claim_id: "SYN-T1", marketplace_id: 3, claim_status: "processing" },
        ],
      }
    }
    return { rows: [] }
  })
  const code = await serviceErrorCode(completeJobSubmission(pool, 42, { marketplaceClaimId: "SYN-T9" }, scope))
  assert.equal(code, 409)
  assert.ok(!queries.some((q) => q.sql.includes("UPDATE claim_automation_jobs")), "rejected submit must not rewrite the job")
})

// F1: a claim that already has a recorded outcome cannot accept another ticket.
test("complete: a claim with a recorded outcome rejects a new ticket", async () => {
  const { pool } = fakePool((sql) => {
    if (sql.includes("FROM claim_automation_jobs j")) {
      return {
        rows: [{ claim_id: 5, stage: "approved", marketplace_claim_id: "", marketplace_id: 3, claim_status: "submitted" }],
      }
    }
    return { rows: [] }
  })
  const code = await serviceErrorCode(completeJobSubmission(pool, 42, { marketplaceClaimId: "SYN-T2" }, scope))
  assert.equal(code, 409)
})

// F2: retry never re-arms a finished, in-flight, or already-recorded job.
test("retry: a completed job cannot be retried into a second filing", async () => {
  const { pool, queries } = fakePool((sql) => {
    if (sql.includes("FROM claim_automation_jobs j")) {
      return { rows: [{ id: 42, claim_id: 5, stage: "completed", claim_status: "processing", marketplace_id: 3 }] }
    }
    return { rows: [] }
  })
  const code = await serviceErrorCode(retryAutomationJob(pool, actor, scope, 42))
  assert.equal(code, 409)
  assert.ok(!queries.some((q) => q.sql.includes("SET stage = 'queued'")), "rejected retry must not re-queue")
})

test("retry: a job whose claim already has an outcome cannot be retried", async () => {
  const { pool } = fakePool((sql) => {
    if (sql.includes("FROM claim_automation_jobs j")) {
      return { rows: [{ id: 42, claim_id: 5, stage: "queued", claim_status: "approved", marketplace_id: 3 }] }
    }
    return { rows: [] }
  })
  assert.equal(await serviceErrorCode(retryAutomationJob(pool, actor, scope, 42)), 409)
})

test("approve: a worker mid-flight blocks approval until it settles", async () => {
  const { pool } = fakePool((sql) => {
    if (sql.includes("FROM claim_automation_jobs j")) {
      return { rows: [{ id: 42, claim_id: 5, stage: "downloading_media", claim_status: "ready_for_claim", marketplace_id: 3 }] }
    }
    return { rows: [] }
  })
  assert.equal(await serviceErrorCode(approveJobForSubmission(pool, actor, scope, 42)), 409)
})

// F2: approval arms a submission, so finished work and recorded outcomes are out of scope.
test("approve: a completed job cannot be approved for submission", async () => {
  const { pool } = fakePool((sql) => {
    if (sql.includes("FROM claim_automation_jobs j")) {
      return { rows: [{ id: 42, claim_id: 5, stage: "completed", claim_status: "processing", marketplace_id: 3 }] }
    }
    return { rows: [] }
  })
  assert.equal(await serviceErrorCode(approveJobForSubmission(pool, actor, scope, 42)), 409)
})

test("approve: a claim with a recorded outcome cannot be approved", async () => {
  const { pool } = fakePool((sql) => {
    if (sql.includes("FROM claim_automation_jobs j")) {
      return { rows: [{ id: 42, claim_id: 5, stage: "queued", claim_status: "submitted", marketplace_id: 3 }] }
    }
    return { rows: [] }
  })
  assert.equal(await serviceErrorCode(approveJobForSubmission(pool, actor, scope, 42)), 409)
})

// F3: the queue leases only explicitly eligible claim states.
test("lease: only ready/processing/reclaim/escalated claims are leasable", async () => {
  const { pool, queries } = fakePool((sql) => {
    if (sql.includes("FROM claim_automation_agents")) return { rows: [{ id: 9 }] }
    return { rows: [] }
  })
  await pollNextAutomationJob(pool, "SYN-agent", scope)
  const lease = queries.filter((q) => q.sql.includes("FOR UPDATE") && q.sql.includes("claim_automation_jobs"))
  assert.ok(lease.length > 0, "expected a lease select")
  const sql = lease.map((q) => q.sql).join("\n")
  assert.ok(
    sql.includes("IN ('ready_for_claim', 'processing', 'reclaim', 'escalated')"),
    "lease must use the explicit eligibility allowlist",
  )
  assert.ok(!sql.includes("<> 'pending_evidence'"), "lease must not use the old negative gate")
})

// F5: a client hint of "approved" loses to the server reading of a bare "Resolved" row.
test("follow-up: a resolved-portal hint never approves the claim", async () => {
  assert.equal(normalizeFollowUpStatus("Ticket resolved. Thank you."), "unknown")
  const { pool, queries } = fakePool((sql) => {
    if (sql.includes("FROM claim_automation_agents")) return { rows: [{ id: 9 }] }
    if (sql.includes("FROM claim_automation_follow_ups f")) {
      return {
        rows: [
          {
            id: 1,
            claim_id: 5,
            check_count: 0,
            error_streak: 0,
            status_at_last_check: "",
            marketplace_claim_id: "SYN-T1",
            marketplace_id: 3,
            marketplace: "Meesho",
            claim_status: "under_review",
          },
        ],
      }
    }
    return { rows: [] }
  })
  const result = await recordFollowUpResult(pool, "SYN-agent", 1, {
    outcome: "status_read",
    statusText: "Ticket resolved. Thank you.",
    normalizedStatus: "approved",
  })
  assert.equal(result.normalizedStatus, "unknown")
  assert.ok(
    !queries.some((q) => q.sql.includes("UPDATE claims SET")),
    "an unknown reading must not move the claim",
  )
})

// M9: a saved supplier login never authorizes submission. The completion
// endpoint verifies lease ownership, lease liveness and the account's
// submission authorization atomically; only the backend-issued submitting
// lease may record a ticket on an approval-required account.
function leaseRow(overrides: Record<string, unknown> = {}) {
  return {
    claim_id: 5,
    stage: "queued",
    marketplace_claim_id: "",
    agent_id: 9,
    lease_expires_at: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
    approval_required: true,
    marketplace_id: 3,
    claim_status: "processing",
    ...overrides,
  }
}

function leaseFakePool(row: Record<string, unknown>) {
  return fakePool((sql) => {
    if (sql.trimStart().startsWith("SELECT") && sql.includes("FROM claim_automation_jobs j")) {
      return { rows: [row] }
    }
    return { rows: [] }
  })
}

test("complete: approval-required job outside the submitting state cannot record a ticket", async () => {
  const { pool, queries } = leaseFakePool(leaseRow({ stage: "queued" }))
  const code = await serviceErrorCode(completeJobSubmission(pool, 42, { marketplaceClaimId: "SYN-T3" }, scope, { agentId: 9 }))
  assert.equal(code, 409)
  assert.ok(!queries.some((q) => q.sql.includes("UPDATE claim_automation_jobs")), "unauthorized submit must not rewrite the job")
})

test("complete: an expired lease cannot record a ticket even in the submitting state", async () => {
  const { pool, queries } = leaseFakePool(
    leaseRow({ stage: "submitting", lease_expires_at: new Date(Date.now() - 60 * 1000).toISOString() }),
  )
  const code = await serviceErrorCode(completeJobSubmission(pool, 42, { marketplaceClaimId: "SYN-T3" }, scope, { agentId: 9 }))
  assert.equal(code, 409)
  assert.ok(!queries.some((q) => q.sql.includes("UPDATE claim_automation_jobs")), "expired lease must not rewrite the job")
})

test("complete: a worker that does not hold the lease cannot record a ticket", async () => {
  const { pool, queries } = leaseFakePool(leaseRow({ stage: "submitting" }))
  const code = await serviceErrorCode(completeJobSubmission(pool, 42, { marketplaceClaimId: "SYN-T3" }, scope, { agentId: 77 }))
  assert.equal(code, 404)
  assert.ok(!queries.some((q) => q.sql.includes("UPDATE claim_automation_jobs")), "a non-holder must not rewrite the job")
})

test("complete: an auto-submit account records a ticket from a live lease without the submitting state", async () => {
  const { pool, queries } = leaseFakePool(leaseRow({ stage: "downloading_media", approval_required: false }))
  const marketplaceId = await completeJobSubmission(pool, 42, { marketplaceClaimId: "SYN-T3" }, scope, { agentId: 9 })
  assert.equal(marketplaceId, 3)
  const completions = queries.filter((q) => q.sql.includes("UPDATE claim_automation_jobs") && q.sql.includes("SET stage = 'completed'"))
  assert.equal(completions.length, 1, "exactly one completion write")
})

test("complete: the authorized submitting lease records a ticket exactly once", async () => {
  const { pool, queries } = leaseFakePool(leaseRow({ stage: "submitting" }))
  const marketplaceId = await completeJobSubmission(pool, 42, { marketplaceClaimId: "SYN-T3" }, scope, { agentId: 9 })
  assert.equal(marketplaceId, 3)
  const completions = queries.filter((q) => q.sql.includes("UPDATE claim_automation_jobs") && q.sql.includes("SET stage = 'completed'"))
  assert.equal(completions.length, 1, "exactly one completion write")
})

test("complete: operator manual-resolve stays separate and needs no worker lease", async () => {
  const { pool, queries } = leaseFakePool(leaseRow({ stage: "manual_intervention_required", agent_id: null, lease_expires_at: null }))
  const marketplaceId = await completeJobSubmission(pool, 42, { marketplaceClaimId: "SYN-T9" }, scope, { operatorOverride: true })
  assert.equal(marketplaceId, 3)
  const completions = queries.filter((q) => q.sql.includes("UPDATE claim_automation_jobs") && q.sql.includes("SET stage = 'completed'"))
  assert.equal(completions.length, 1, "operator resolution completes the job")
})

// M9: two desktop workers racing for the same job serialize on the lease row.
test("lease: acquisition serializes competing workers on the locked job row", async () => {
  const { pool, queries } = fakePool((sql) => {
    if (sql.includes("FROM claim_automation_agents")) return { rows: [{ id: 9 }] }
    return { rows: [] }
  })
  await pollNextAutomationJob(pool, "SYN-agent", scope)
  const lease = queries.filter((q) => q.sql.includes("FOR UPDATE") && q.sql.includes("claim_automation_jobs"))
  assert.ok(lease.length > 0, "expected a lease select")
  const sql = lease.map((q) => q.sql).join("\n")
  assert.ok(sql.includes("SKIP LOCKED"), "competing workers must skip a row locked by the other worker")
})

// F6: replacing a ticket keeps the replaced code in history.
test("register sync: ticket replacement history keeps the replaced code", async () => {
  const { poolClient, queries } = fakePool((sql) => {
    if (sql.includes("FROM claim_tickets WHERE receipt_scan_id")) {
      return { rows: [{ id: 11, ticket_code: "OLD-1", status: "Raised" }] }
    }
    if (sql.includes("FROM receipt_scan_items WHERE receipt_scan_id")) return { rows: [{ id: 21 }] }
    if (sql.includes("FROM receipt_scan_issues WHERE receipt_scan_item_id")) {
      return { rows: [{ id: 31, claim_ticket_id: 11 }] }
    }
    if (sql.includes("FROM receipt_scan_issues WHERE claim_ticket_id")) return { rows: [{ id: 31 }] }
    return { rows: [] }
  })
  const ticketId = await syncClaimTicketToRegister(poolClient, { receiptScanId: 8, ticketCode: "NEW-2", actorId: 7 })
  assert.equal(ticketId, 11)
  const history = queries.filter((q) => q.sql.includes("INTO claim_ticket_history"))
  assert.equal(history.length, 1)
  assert.match(String(history[0].params[3]), /OLD-1.*NEW-2|NEW-2.*OLD-1/, "history must keep both codes")
})

// A re-sent claim writes its CLM-<id> placeholder: over nothing or over a placeholder, never over a marketplace ticket.
test("register sync: a placeholder never replaces a marketplace ticket, and still updates the issue", async () => {
  for (const [oldCode, replaced] of [["SYN-TICKET-1", false], ["CLM-8", true], ["", true], [null, true]] as const) {
    const { poolClient, queries } = fakePool((sql) => {
      if (sql.includes("FROM claim_tickets WHERE receipt_scan_id")) return { rows: [{ id: 11, ticket_code: oldCode, status: "Rejected" }] }
      if (sql.includes("FROM receipt_scan_items WHERE receipt_scan_id")) return { rows: [{ id: 21 }] }
      if (sql.includes("FROM receipt_scan_issues WHERE receipt_scan_item_id")) return { rows: [{ id: 31, claim_ticket_id: 11 }] }
      return { rows: [] }
    })
    await syncClaimTicketToRegister(poolClient, { receiptScanId: 8, ticketCode: "CLM-8", status: "Draft", issueCategoryCode: "damaged_return" })
    assert.equal(queries.some((q) => q.sql.includes("UPDATE claim_tickets")), replaced, String(oldCode))
    assert.equal(queries.some((q) => q.sql.includes("INTO claim_ticket_history")), replaced, String(oldCode))
    assert.equal(queries.some((q) => q.sql.includes("UPDATE receipt_scan_issues")), true, String(oldCode))
  }
})

// 2.3: a scan with no line keeps just its ticket. No line is invented with a received or verified quantity.
test("register sync: a scan without lines records the ticket and invents no received line", async () => {
  const { poolClient, queries } = fakePool((sql) => {
    if (sql.includes("INSERT INTO claim_tickets")) return { rows: [{ id: 12 }] }
    return { rows: [] }
  })
  const ticketId = await syncClaimTicketToRegister(poolClient, { receiptScanId: 9, ticketCode: "SYN-CLM-9", actorId: 7 })
  assert.equal(ticketId, 12)
  assert.equal(queries.some((q) => q.sql.includes("INSERT INTO receipt_scan_items")), false, "no invented line")
  assert.equal(queries.some((q) => q.sql.includes("INSERT INTO receipt_scan_issues")), false, "no issue without a line")
})

// Flipkart's ticket is the Incident ID. An older desktop completes with the SPF Claim ID: the filing is kept, its
// follow-up is due at once so the next ticket check replaces it, and the job log says so. Notes reach the job log.
test("complete: a Flipkart Claim ID is recorded with its follow-up due now and the Incident ID pending", async () => {
  const claimIdTicket = "20261208000000000000001"
  const { pool, queries } = leaseFakePool(leaseRow({ stage: "submitting", marketplace: "Flipkart" }))
  await completeJobSubmission(pool, 42, { marketplaceClaimId: claimIdTicket, notes: "SYN note from the desktop" }, scope, { agentId: 9 })
  const completion = queries.find((q) => q.sql.includes("SET stage = 'completed'"))
  assert.equal(completion?.params[1], claimIdTicket, "the filing is never lost")
  const log = JSON.parse(String(completion?.params[3])) as Array<{ level: string; message: string }>
  assert.ok(log.some((entry) => entry.message === "SYN note from the desktop"), "notes are added to the job log")
  assert.ok(log.some((entry) => entry.level === "warn" && /Incident ID is pending/.test(entry.message)))
  const due = queries.filter((q) => /UPDATE claim_automation_follow_ups SET next_check_at = now\(\)/.test(q.sql))
  assert.equal(due.length, 1, "the next ticket check runs at once")
  assert.deepEqual(due[0].params, [5])
})

// A person's manual-resolve never saves the Claim ID as a Flipkart ticket; only an older desktop's completion is accepted.
test("complete: an operator manual-resolve refuses a Flipkart Claim ID and writes nothing", async () => {
  const { pool, queries } = leaseFakePool(leaseRow({ stage: "manual_intervention_required", agent_id: null, lease_expires_at: null, marketplace: "Flipkart" }))
  await assert.rejects(
    () => completeJobSubmission(pool, 42, { marketplaceClaimId: "20261208000000000000001" }, scope, { operatorOverride: true }),
    (e: unknown) => e instanceof ServiceError && e.status === 400 && /Enter the Incident ID/.test(e.message),
  )
  assert.ok(!queries.some((q) => q.sql.includes("UPDATE claim_automation_jobs")), "the job is not completed")
  const ok = leaseFakePool(leaseRow({ stage: "manual_intervention_required", agent_id: null, lease_expires_at: null, marketplace: "Flipkart" }))
  assert.equal(await completeJobSubmission(ok.pool, 42, { marketplaceClaimId: "IN26120800000000000001" }, scope, { operatorOverride: true }), 3)
})

test("complete: a Flipkart Incident ID, or a Claim-ID-shaped ticket elsewhere, keeps the normal schedule", async () => {
  for (const [marketplace, ticket] of [["Flipkart", "IN26120800000000000001"], ["Meesho", "20261208000000000000001"]]) {
    const { pool, queries } = leaseFakePool(leaseRow({ stage: "submitting", marketplace }))
    await completeJobSubmission(pool, 42, { marketplaceClaimId: ticket }, scope, { agentId: 9 })
    const completion = queries.find((q) => q.sql.includes("SET stage = 'completed'"))
    const log = JSON.parse(String(completion?.params[3])) as Array<{ message: string }>
    assert.equal(log.length, 1, `${marketplace}: only the submission line`)
    assert.ok(!queries.some((q) => q.sql.includes("SET next_check_at = now()")), `${marketplace}: no early check`)
  }
})
