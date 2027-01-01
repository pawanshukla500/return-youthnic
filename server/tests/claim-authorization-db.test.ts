// Database checks for M9 submission authorization. They run only when TEST_DATABASE_URL is set to a dedicated test
// database whose name contains "test". Otherwise every check is skipped. Nothing here uses real data: every value
// starts with SYN and every run uses its own suffix, so a rerun does not collide with an earlier one.
//
// What these checks cover, against a real PostgreSQL (not fakes):
//  - A queued job leased by a worker with a saved supplier login (stage downloading_media) cannot record a
//    ticket on an approval-required account: the completion endpoint rejects it with 409 and writes nothing.
//  - The authorized path works end to end: approve -> lease as submitting -> complete records the ticket once,
//    starts ticket follow-up, moves the claim to submitted; a same-ticket replay is idempotent, a different
//    ticket is rejected.
//  - Two desktop workers racing for one approved job: the first leases it, the second gets nothing (SKIP LOCKED).
//  - An expired lease cannot record a ticket; the next poll parks the job as manual_intervention_required.
//  - An auto-submit account (require_approval_before_submit = false) completes from a live lease.
//  - Retry cannot re-arm a submitting job.
//  - Ticket follow-up results (checklist 5.1, 5.2): "Pending approval" never approves a claim, a reconciled claim
//    stays reconciled after an "under review" reading and its follow-up stops, and "Payment processed" without
//    payout data records the claim as approved, never paid.
//  - A held desktop panel (skipMarketplaces) leaves its queued job unleased with its attempts intact (checklist 3.1).
//  - Ticket tracking for claims filed outside the filing path: start-up enrollment finds the ticket number on the
//    newest job, then in a manual import's remarks or description, and skips final claims, claims with no ticket and
//    claims whose follow-up was stopped; a supervisor's Track starts or re-arms one open claim inside scope.
//  - Teach it: a supervisor's verdict on unclear ticket text moves the claim through the manual status path, stops the
//    ticket, and the learned phrase decides the next check that reads the same wording with other numbers.
//  - One desktop files at a time (C3): a second online agent gets no job while the first is live; it takes over when the
//    first holds no live lease and its heartbeat is older than 90 s or it says it is offline. A live lease keeps an
//    offline desktop active. The file's agents are unauthorized at the end, so their live leases steer no later poll.
//  - A claim Meesho refuses under its own policy is Rejected with its register ticket; its evidence stays until a person's
//    Reclaim has filed it.
//  - Approve and a claim edit reset a spent job's attempts, so an exhausted prepared job can still be filed.
//  - Flipkart: a ticket check's Incident ID replaces the stored SPF Claim ID on the job, follow-up and register (audited);
//    a check with no Incident ID while a Claim ID is stored raises a tracking_failure task and changes nothing.
import { after, before, test } from "node:test"
import assert from "node:assert/strict"
import pg from "pg"
import { applySchema, connectionSettingsFor } from "../db.js"
import { ensureReferenceData } from "../reference-data.js"
import {
  approveJobForSubmission,
  AWAITING_REFUND_DEBIT_CHECKPOINT,
  completeJobSubmission,
  createOrQueueAutomationJob,
  POLICY_REJECTION_REASON,
  pollNextAutomationJob,
  rejectRefusedByPolicy,
  retryAutomationJob,
  updateExistingClaimForSubmission,
  updateJobProgress,
} from "../claim-automation-service.js"
import {
  enrollUntrackedClaims,
  getClaimFollowUp,
  recordFollowUpResult,
  teachClaimStatus,
  trackClaimTicket,
} from "../claim-follow-up-service.js"
import { getClaim, purgeFiledClaimEvidence, updateClaimStatus } from "../claims-service.js"
import { ServiceError, type Actor } from "../register-service.js"
import type { AccountScope } from "../access.js"

const rawUrl = process.env.TEST_DATABASE_URL?.trim() || ""

function skipReason(): string {
  if (!rawUrl) return "Set TEST_DATABASE_URL to a dedicated test database to run these checks."
  try {
    const name = decodeURIComponent(new URL(rawUrl).pathname.replace(/^\//, ""))
    if (!/test/i.test(name)) return "TEST_DATABASE_URL must point to a database whose name contains 'test'."
  } catch {
    return "TEST_DATABASE_URL is not a valid postgresql:// URL."
  }
  return ""
}

const skip = skipReason()
const run = Date.now().toString(36).toUpperCase()
const scope: AccountScope = { all: true }

let pool: pg.Pool
let supervisor: Actor
let meeshoId = 0
let agent1 = 0
let agent2 = 0
let agentUuid1 = ""
let agentUuid2 = ""

function errCode(promise: Promise<unknown>): Promise<number> {
  return promise.then(
    () => -1,
    (err) => {
      assert.ok(err instanceof ServiceError, `expected ServiceError, got ${String(err)}`)
      return (err as ServiceError).status
    },
  )
}

async function makeClaim(label: string, marketplaceId = meeshoId): Promise<number> {
  const courier = await pool.query(`INSERT INTO couriers (name) VALUES ($1) RETURNING id`, [`SYN-${run}-${label}-C`])
  const er = await pool.query(
    `INSERT INTO expected_returns (tracking_id, marketplace_id, order_number, courier_id, return_type, matched_from)
     VALUES ($1, $2, $3, $4, 'Customer Return', 'SYN') RETURNING id`,
    [`SYN-${run}-${label}-AWB`, marketplaceId, `SYN-${run}-${label}-ORD`, Number(courier.rows[0].id)],
  )
  const scan = await pool.query(
    `INSERT INTO receipt_scans (expected_return_id, scanned_by, scanned_time_label, outcome, issue_label, status)
     VALUES ($1, $2, 'SYN', 'clear', '', 'Clear') RETURNING id`,
    [Number(er.rows[0].id), supervisor.id],
  )
  const claim = await pool.query(
    `INSERT INTO claims (receipt_scan_id, marketplace_id, claim_reason, created_by, status)
     VALUES ($1, $2, 'SYN damaged return', $3, 'ready_for_claim') RETURNING id`,
    [Number(scan.rows[0].id), marketplaceId, supervisor.id],
  )
  return Number(claim.rows[0].id)
}

async function makeCredential(label: string, requireApproval: boolean, marketplaceId = meeshoId): Promise<number> {
  const cred = await pool.query(
    `INSERT INTO marketplace_credentials (marketplace_id, account_name, require_approval_before_submit)
     VALUES ($1, $2, $3) RETURNING id`,
    [marketplaceId, `SYN-${run}-${label}`, requireApproval],
  )
  return Number(cred.rows[0].id)
}

async function makeJob(claimId: number, credentialId: number, stage: string): Promise<number> {
  const job = await pool.query(
    `INSERT INTO claim_automation_jobs (claim_id, marketplace_credential_id, stage) VALUES ($1, $2, $3) RETURNING id`,
    [claimId, credentialId, stage],
  )
  return Number(job.rows[0].id)
}

async function jobRow(jobId: number): Promise<Record<string, unknown>> {
  const res = await pool.query(`SELECT stage, checkpoint, marketplace_claim_id, agent_id FROM claim_automation_jobs WHERE id = $1`, [jobId])
  return res.rows[0]
}

// A ticket follow-up already leased by agent 1, for a claim in the given status (as a person or an earlier check left it).
async function leasedFollowUp(label: string, claimStatus: string): Promise<{ claimId: number; followUpId: number }> {
  const claimId = await makeClaim(label)
  await pool.query(`UPDATE claims SET status = $2 WHERE id = $1`, [claimId, claimStatus])
  const followUp = await pool.query(
    `INSERT INTO claim_automation_follow_ups
       (claim_id, marketplace_id, marketplace_claim_id, account_name, stage, is_active, agent_id, lease_expires_at, next_check_at)
     VALUES ($1, $2, $3, $4, 'leased', true, $5, now() + INTERVAL '15 minutes', now() + INTERVAL '48 hours')
     RETURNING id`,
    [claimId, meeshoId, `SYN-${run}-T-${label}`, `SYN-${run}-${label}`, agent1],
  )
  return { claimId, followUpId: Number(followUp.rows[0].id) }
}

async function claimRow(claimId: number): Promise<Record<string, unknown>> {
  const res = await pool.query(`SELECT status, paid_amount, payout_reference FROM claims WHERE id = $1`, [claimId])
  return res.rows[0]
}

async function followUpRow(followUpId: number): Promise<Record<string, unknown>> {
  const res = await pool.query(`SELECT is_active, stage, stop_reason FROM claim_automation_follow_ups WHERE id = $1`, [followUpId])
  return res.rows[0]
}

async function statusHistory(claimId: number): Promise<Array<Record<string, unknown>>> {
  const res = await pool.query(
    `SELECT from_status, to_status, reason FROM claim_status_history WHERE claim_id = $1 ORDER BY id`,
    [claimId],
  )
  return res.rows
}

before(async () => {
  if (skip) return
  const settings = connectionSettingsFor(rawUrl)
  pool = new pg.Pool({ connectionString: settings.connectionString, ssl: settings.ssl, connectionTimeoutMillis: 8000 })
  await applySchema(pool)
  await ensureReferenceData(pool)
  meeshoId = Number((await pool.query(`SELECT id FROM marketplaces WHERE name = 'Meesho'`)).rows[0].id)
  const user = await pool.query(
    `INSERT INTO users (initials, name, email, password_hash, role, sidebar_label, has_all_marketplaces)
     VALUES ('SS', $1, $2, 'SYN-HASH', 'Supervisor', 'Supervisor', true) RETURNING id`,
    [`SYN supervisor ${run}`, `syn-supervisor-${run}@example.test`],
  )
  supervisor = { id: Number(user.rows[0].id), name: `SYN supervisor ${run}` } as Actor
  agentUuid1 = `SYN-${run}-AGENT-1`
  agentUuid2 = `SYN-${run}-AGENT-2`
  for (const [uuid, name] of [[agentUuid1, "SYN agent 1"], [agentUuid2, "SYN agent 2"]]) {
    const agent = await pool.query(
      `INSERT INTO claim_automation_agents (agent_uuid, agent_name, api_key_hash, is_authorized)
       VALUES ($1, $2, 'SYN-HASH', true) RETURNING id`,
      [uuid, `${name} ${run}`],
    )
    if (uuid === agentUuid1) agent1 = Number(agent.rows[0].id)
    else agent2 = Number(agent.rows[0].id)
  }
})

after(async () => {
  // A live lease keeps its agent active (C3) for 15 minutes, which would refuse the next test files' agents.
  if (pool && agent1) await pool.query(`UPDATE claim_automation_agents SET is_authorized = false WHERE id = ANY($1::int[])`, [[agent1, agent2]])
  if (pool) await pool.end()
})

test("db: a saved-login (non-submitting) lease cannot record a ticket on an approval account", { skip: skip || false }, async () => {
  const claimId = await makeClaim("BYPASS")
  const credId = await makeCredential("BYPASS-APPR", true)
  const jobId = await makeJob(claimId, credId, "queued")
  const leased = await pollNextAutomationJob(pool, agentUuid1, scope)
  assert.ok(leased, "worker must lease the queued job for preparation")
  assert.equal(leased.jobId, jobId)
  assert.equal(leased.stage, "downloading_media")
  // This is the state a desktop with a saved supplier login holds. It must never authorize a ticket.
  const code = await errCode(completeJobSubmission(pool, jobId, { marketplaceClaimId: `SYN-${run}-T-BYPASS` }, scope, { agentId: agent1 }))
  assert.equal(code, 409)
  const row = await jobRow(jobId)
  assert.equal(row.stage, "downloading_media", "rejected submit must not move the job")
  assert.equal(String(row.marketplace_claim_id || ""), "", "rejected submit must not record a ticket")
})

test("db: the authorized path approves, leases, completes once and replays idempotently", { skip: skip || false }, async () => {
  const claimId = await makeClaim("HAPPY")
  const credId = await makeCredential("HAPPY-APPR", true)
  const jobId = await makeJob(claimId, credId, "queued")
  await approveJobForSubmission(pool, supervisor, scope, jobId)
  const leased = await pollNextAutomationJob(pool, agentUuid1, scope)
  assert.ok(leased, "approved job must lease")
  assert.equal(leased.jobId, jobId)
  assert.equal(leased.stage, "submitting", "an approved lease is the backend-issued submission authorization")
  const ticket = `SYN-${run}-T-HAPPY`
  const marketplaceId = await completeJobSubmission(pool, jobId, { marketplaceClaimId: ticket }, scope, { agentId: agent1 })
  assert.equal(marketplaceId, meeshoId)
  const row = await jobRow(jobId)
  assert.equal(row.stage, "completed")
  assert.equal(String(row.marketplace_claim_id), ticket)
  const claimStatus = await pool.query(`SELECT status FROM claims WHERE id = $1`, [claimId])
  assert.equal(claimStatus.rows[0].status, "submitted")
  const followUps = await pool.query(`SELECT COUNT(*)::int AS n FROM claim_automation_follow_ups WHERE claim_id = $1`, [claimId])
  assert.equal(followUps.rows[0].n, 1, "completion starts exactly one ticket follow-up")
  const replayed = await completeJobSubmission(pool, jobId, { marketplaceClaimId: ticket }, scope, { agentId: agent1 })
  assert.equal(replayed, meeshoId, "same-ticket replay is idempotent")
  const afterReplay = await pool.query(`SELECT COUNT(*)::int AS n FROM claim_automation_follow_ups WHERE claim_id = $1`, [claimId])
  assert.equal(afterReplay.rows[0].n, 1, "replay must not start a second follow-up")
  const clash = await errCode(completeJobSubmission(pool, jobId, { marketplaceClaimId: `SYN-${run}-T-OTHER` }, scope, { agentId: agent1 }))
  assert.equal(clash, 409, "a different ticket cannot overwrite a completed job")
})

test("db: two workers racing for one job — the second gets nothing", { skip: skip || false }, async () => {
  const claimId = await makeClaim("RACE")
  const credId = await makeCredential("RACE-APPR", true)
  const jobId = await makeJob(claimId, credId, "queued")
  await approveJobForSubmission(pool, supervisor, scope, jobId)
  const first = await pollNextAutomationJob(pool, agentUuid1, scope)
  assert.ok(first, "first worker must lease the approved job")
  assert.equal(first.jobId, jobId)
  const second = await pollNextAutomationJob(pool, agentUuid2, scope)
  assert.equal(second, null, "second worker must not lease a job already held")
  const row = await jobRow(jobId)
  assert.equal(Number(row.agent_id), agent1, "the lease stays with the first worker")
})

test("db: a bench claim is not leased once its order was claimed as undelivered under SPF", { skip: skip || false }, async () => {
  const claimId = await makeClaim("SPFDUP")
  const jobId = await makeJob(claimId, await makeCredential("SPFDUP", true), "queued")
  await pool.query(
    `INSERT INTO claims (marketplace_id, claim_reason, created_by, status, spf_state, spf_order_id, spf_ticket_number)
     VALUES ($1, 'SYN undelivered', $2, 'submitted', 'submitted', $3, '12345678')`,
    [meeshoId, supervisor.id, `SYN-${run}-SPFDUP-ORD`],
  )
  assert.notEqual((await pollNextAutomationJob(pool, agentUuid1, scope))?.jobId, jobId)
  const job = (await pool.query("SELECT stage, failure_reason FROM claim_automation_jobs WHERE id = $1", [jobId])).rows[0]
  assert.equal(job.stage, "manual_intervention_required")
  assert.match(job.failure_reason, /already filed with Ticket ID 12345678/)
})

test("db: an expired lease cannot complete; the next poll parks the job", { skip: skip || false }, async () => {
  const claimId = await makeClaim("EXPIRE")
  const credId = await makeCredential("EXPIRE-APPR", true)
  const jobId = await makeJob(claimId, credId, "queued")
  await approveJobForSubmission(pool, supervisor, scope, jobId)
  const leased = await pollNextAutomationJob(pool, agentUuid1, scope)
  assert.ok(leased)
  assert.equal(leased.stage, "submitting")
  await pool.query(`UPDATE claim_automation_jobs SET lease_expires_at = now() - INTERVAL '1 minute' WHERE id = $1`, [jobId])
  const code = await errCode(completeJobSubmission(pool, jobId, { marketplaceClaimId: `SYN-${run}-T-EXP` }, scope, { agentId: agent1 }))
  assert.equal(code, 409, "an expired lease must not record a ticket")
  const afterPoll = await pollNextAutomationJob(pool, agentUuid2, scope)
  assert.equal(afterPoll, null, "nothing is leasable while the uncertain job is parked")
  const row = await jobRow(jobId)
  assert.equal(row.stage, "manual_intervention_required", "expired submission lease parks the job instead of re-filing")
})

test("db: a job whose Submit was pressed is parked when its lease expires, never re-queued", { skip: skip || false }, async () => {
  const claimId = await makeClaim("CLICKED")
  const credId = await makeCredential("CLICKED-ACCT", false)
  const jobId = await makeJob(claimId, credId, "queued")
  const leased = await pollNextAutomationJob(pool, agentUuid1, scope)
  assert.ok(leased)
  assert.equal(leased.jobId, jobId)
  await updateJobProgress(pool, jobId, { stage: "filling_form", checkpoint: "submitting_clicked", logMessage: "SYN-clicked" }, agent1)
  await updateJobProgress(pool, jobId, { stage: "filling_form", checkpoint: "SYN-reading-ticket", logMessage: "SYN-later" }, agent1)
  assert.equal((await jobRow(jobId)).checkpoint, "submitting_clicked", "a later checkpoint never replaces the Submit marker")
  await pool.query(`UPDATE claim_automation_jobs SET lease_expires_at = now() - INTERVAL '1 minute' WHERE id = $1`, [jobId])
  const afterPoll = await pollNextAutomationJob(pool, agentUuid2, scope)
  assert.equal(afterPoll, null, "the clicked job must not lease again")
  const row = await jobRow(jobId)
  assert.equal(row.stage, "manual_intervention_required")
  assert.equal(row.checkpoint, "submitting_clicked")
})

test("db: on an approved lease the Submit marker is stored and survives a later manual report", { skip: skip || false }, async () => {
  const claimId = await makeClaim("APPRMARK")
  const credId = await makeCredential("APPRMARK-APPR", true)
  const jobId = await makeJob(claimId, credId, "queued")
  await approveJobForSubmission(pool, supervisor, scope, jobId)
  const leased = await pollNextAutomationJob(pool, agentUuid1, scope)
  assert.ok(leased)
  assert.equal(leased.stage, "submitting")
  await updateJobProgress(pool, jobId, { stage: "submitting", checkpoint: "submitting_clicked", logMessage: "SYN-pressing" }, agent1)
  assert.equal((await jobRow(jobId)).stage, "submitting", "a lease holder's report keeps the submitting stage")
  await updateJobProgress(pool, jobId, { stage: "manual_intervention_required", checkpoint: "ticket_id_missing", logMessage: "SYN-no-ticket", manualActionReason: "SYN-no-ticket" }, agent1)
  const row = await jobRow(jobId)
  assert.equal(row.stage, "manual_intervention_required")
  assert.equal(row.checkpoint, "submitting_clicked", "the marker outlives the later report, so an edit cannot re-queue it")
})

test("db: a policy refusal rejects the claim and its register ticket, keeps the evidence, and only a person's Reclaim files it again", { skip: skip || false }, async () => {
  const claimId = await makeClaim("REFUSED")
  const credId = await makeCredential("REFUSED-ACCT", false)
  const jobId = await makeJob(claimId, credId, "queued")
  const scanId = Number((await pool.query(`SELECT receipt_scan_id FROM claims WHERE id = $1`, [claimId])).rows[0].receipt_scan_id)
  await pool.query(`INSERT INTO claim_tickets (receipt_scan_id, ticket_code, status, rejection_reason, created_by) VALUES ($1, $2, 'Draft', '', $3)`, [scanId, `CLM-${claimId}`, supervisor.id])
  await pool.query(`INSERT INTO claim_media (claim_id, field_key, storage_object_path, uploaded_by) VALUES ($1, 'SYN-photo', $2, $3)`, [claimId, `SYN/${run}/refused.jpg`, supervisor.id])
  assert.ok(await pollNextAutomationJob(pool, agentUuid1, scope))
  await updateJobProgress(pool, jobId, { stage: "filling_form", checkpoint: "submitting_clicked", logMessage: "SYN-pressing" }, agent1)
  const reason = "SYN-refused: RTO claims can only be raised for barcoded packages"
  await updateJobProgress(pool, jobId, { stage: "not_eligible", checkpoint: "refused_by_policy", logMessage: reason, manualActionReason: reason }, agent1)

  assert.equal((await claimRow(claimId)).status, "rejected")
  assert.deepEqual((await statusHistory(claimId)).at(-1), { from_status: "ready_for_claim", to_status: "rejected", reason: `${POLICY_REJECTION_REASON}. Ticket ID: NULL. Meesho: ${reason}` })
  // No ticket: the register shows "NULL" with the owner's reason (stored NULL-<scan>, as ticket codes are unique).
  const ticket = (await pool.query(`SELECT ticket_code, status, rejection_reason FROM claim_tickets WHERE receipt_scan_id = $1`, [scanId])).rows[0]
  assert.deepEqual(ticket, { ticket_code: `NULL-${scanId}`, status: "Rejected", rejection_reason: POLICY_REJECTION_REASON })
  assert.equal((await getClaim(pool, scope, claimId)).registerTicketCode, "NULL")
  assert.equal((await pool.query(`SELECT is_active FROM claim_media WHERE claim_id = $1`, [claimId])).rows[0].is_active, true)
  assert.equal((await jobRow(jobId)).stage, "not_eligible")
  assert.equal(await pollNextAutomationJob(pool, agentUuid1, scope), null, "a refused claim is never filed again by itself")

  assert.equal(await createOrQueueAutomationJob(pool, claimId, { requeueReopened: true }), jobId, "nor by a re-sent claim")

  // Escalated counts as filed for other claims; this one never was, so its files stay for the Reclaim.
  await updateClaimStatus(pool, supervisor, scope, claimId, { status: "escalated" })
  assert.equal(await purgeFiledClaimEvidence(pool, claimId, supervisor.id, async () => true), 0)
  await updateClaimStatus(pool, supervisor, scope, claimId, { status: "reclaim" })
  const again = await createOrQueueAutomationJob(pool, claimId, { requeueReopened: true })
  assert.notEqual(again, jobId)
  await pool.query(`UPDATE claim_automation_jobs SET marketplace_credential_id = $2 WHERE id = $1`, [again, credId]) // this test's own login
  const leased = await pollNextAutomationJob(pool, agentUuid1, scope)
  assert.equal(leased?.jobId, again, "the reopened claim is filed again")
  await completeJobSubmission(pool, Number(again), { marketplaceClaimId: `SYN-${run}-T-REFUSED` }, scope, { agentId: agent1 })
  assert.equal(await purgeFiledClaimEvidence(pool, claimId, supervisor.id, async () => true), 1, "once filed, its evidence goes as usual")
  const filed = (await pool.query(`SELECT status, rejection_reason FROM claim_tickets WHERE receipt_scan_id = $1`, [scanId])).rows[0]
  assert.deepEqual(filed, { status: "Raised", rejection_reason: "" }, "the register no longer shows the refusal")
})

const PACKAGING = "As Per Meesho's Packaging policy, orders returned by users, not scanned and shipped in barcoded packaging sold by Meesho recommended vendors, are not eligible for Wrong/Damaged/Missing/Used Claims."
const formOpen = (sub: string) => `Meesho kept the claim form open after Submit and raised no ticket, so My Tickets was not searched. Check the open browser and My Tickets for sub order ${sub} before retrying. Meesho showed after Submit: "${PACKAGING}"`

async function refusedClaim(label: string): Promise<{ claimId: number; jobId: number; scanId: number }> {
  const claimId = await makeClaim(label)
  const jobId = await makeJob(claimId, await makeCredential(`${label}-ACCT`, false), "queued")
  const scanId = Number((await pool.query(`SELECT receipt_scan_id FROM claims WHERE id = $1`, [claimId])).rows[0].receipt_scan_id)
  await pool.query(`INSERT INTO claim_tickets (receipt_scan_id, ticket_code, status, rejection_reason, created_by) VALUES ($1, $2, 'Draft', '', $3)`, [scanId, `CLM-${claimId}`, supervisor.id])
  return { claimId, jobId, scanId }
}

// What the desktop reports for one stop, through the live sequence: lease, the Submit marker, then the stop.
async function report(jobId: number, stage: string, checkpoint: string, reason: string): Promise<void> {
  assert.ok(await pollNextAutomationJob(pool, agentUuid1, scope))
  await updateJobProgress(pool, jobId, { stage: "filling_form", checkpoint: "submitting_clicked", logMessage: "SYN-pressing" }, agent1)
  await updateJobProgress(pool, jobId, { stage, checkpoint, logMessage: "SYN", manualActionReason: reason }, agent1)
}

const ticketOf = async (scanId: number) => (await pool.query(`SELECT ticket_code, status, rejection_reason FROM claim_tickets WHERE receipt_scan_id = $1`, [scanId])).rows[0]
const nullTicket = (scanId: number) => ({ ticket_code: `NULL-${scanId}`, status: "Rejected", rejection_reason: POLICY_REJECTION_REASON })

test("db: Meesho's packaging refusal with the form kept open is Rejected with ticket NULL; anything that may hold a ticket waits", { skip: skip || false }, async () => {
  const refused = await refusedClaim("PKG-STOP")
  await pool.query(`INSERT INTO operator_tasks (claim_id, marketplace_id, marketplace, kind, title) VALUES ($1, $2, 'Meesho', 'operator_action', 'SYN manual filing needed')`, [refused.claimId, meeshoId])
  await report(refused.jobId, "manual_intervention_required", "ticket_id_missing", formOpen("SYN-1"))
  assert.equal((await pool.query("SELECT status FROM operator_tasks WHERE claim_id = $1", [refused.claimId])).rows[0].status, "resolved", "nothing is left to do")
  assert.equal((await claimRow(refused.claimId)).status, "rejected")
  assert.equal((await jobRow(refused.jobId)).stage, "not_eligible")
  assert.match(String((await statusHistory(refused.claimId)).at(-1)!.reason), new RegExp(`^${POLICY_REJECTION_REASON}\\. Ticket ID: NULL\\. Meesho: `))
  assert.deepEqual(await ticketOf(refused.scanId), nullTicket(refused.scanId))
  assert.equal((await getClaim(pool, scope, refused.claimId)).registerTicketCode, "NULL")
  assert.match(String((await pool.query("SELECT manual_action_reason FROM claim_automation_jobs WHERE id = $1", [refused.jobId])).rows[0].manual_action_reason), /^Package And Label Not Linked - Forward Team Mistake\. Ticket ID: NULL\./)

  // Before Submit too: Meesho's "not eligible" line under the AWB.
  const early = await refusedClaim("PKG-EARLY")
  assert.ok(await pollNextAutomationJob(pool, agentUuid1, scope))
  await updateJobProgress(pool, early.jobId, { stage: "not_eligible", checkpoint: "not_eligible", logMessage: "SYN", manualActionReason: `Not eligible on Meesho: ${PACKAGING}` }, agent1)
  assert.equal((await claimRow(early.claimId)).status, "rejected")

  // Meesho closed the form (it may have taken the claim), or My Tickets lists a ticket: a person checks.
  for (const [label, words] of [
    ["PKG-CLOSED", `Meesho did not raise the ticket: Please wait, upload failed Meesho showed after Submit: "${PACKAGING}"`],
    ["PKG-CLOSED-2", `Meesho form closed but My Tickets showed no new ticket for sub order SYN-3. Check the open browser or My Tickets before retrying. Meesho showed after Submit: "${PACKAGING}"`],
    ["PKG-LISTED", `Meesho refused this claim, but My Tickets lists ticket 796798529641 (issue Wrong return, Open) for sub order SYN-2; check it. Meesho showed after Submit: "${PACKAGING}"`],
  ] as const) {
    const waiting = await refusedClaim(label)
    await report(waiting.jobId, "manual_intervention_required", "ticket_id_missing", words)
    assert.equal((await claimRow(waiting.claimId)).status, "manual_action_required", label)
    assert.equal((await ticketOf(waiting.scanId)).ticket_code, `CLM-${waiting.claimId}`, label)
  }

  // A Reclaim of a claim Meesho already gave a ticket: never rejected by itself, and the ticket stays.
  const filed = await refusedClaim("PKG-RECLAIM")
  await pool.query("UPDATE claim_automation_jobs SET stage = 'completed', marketplace_claim_id = '796700000001', completed_at = now() WHERE id = $1", [filed.jobId])
  await pool.query("UPDATE claims SET status = 'reclaim' WHERE id = $1", [filed.claimId])
  const again = await makeJob(filed.claimId, await makeCredential("PKG-RECLAIM-2", false), "queued")
  await report(again, "not_eligible", "refused_by_policy", `Meesho refused this claim: "${PACKAGING}" My Tickets shows no ticket for sub order SYN-4.`)
  assert.equal((await claimRow(filed.claimId)).status, "manual_action_required")
  assert.match(String((await pool.query("SELECT manual_action_reason FROM claim_automation_jobs WHERE id = $1", [again])).rows[0].manual_action_reason), /holds a ticket from an earlier filing/)
})

test("db: Amazon's 'refund not yet charged' re-checks the claim 12 h later without using its attempts, and a person decides after 30 days", { skip: skip || false }, async () => {
  // Read live 2026-12-12: SAFE-T refuses a claim until Amazon has charged the buyer's refund to the seller.
  const before = process.env.CLAIM_AUTOMATION_MARKETPLACES
  process.env.CLAIM_AUTOMATION_MARKETPLACES = "amazon"
  try {
    const amazonId = Number((await pool.query(`SELECT id FROM marketplaces WHERE name = 'Amazon'`)).rows[0].id)
    const claimId = await makeClaim("AWAIT-DEBIT", amazonId)
    const jobId = await makeJob(claimId, await makeCredential("AWAIT-DEBIT-ACCT", false, amazonId), "queued")
    const reason = "SYN-Amazon says: Seller needs to be debited to be eligible to file SAFE-T claim"
    const report = { stage: "not_eligible", checkpoint: AWAITING_REFUND_DEBIT_CHECKPOINT, logMessage: reason, manualActionReason: reason }
    const job = async () =>
      (await pool.query(
        `SELECT stage, attempts, agent_id, next_retry_at > now() + INTERVAL '11 hours' AND next_retry_at < now() + INTERVAL '13 hours' AS in_12h,
                COALESCE(manual_action_reason, '') AS manual, failure_reason
         FROM claim_automation_jobs WHERE id = $1`,
        [jobId],
      )).rows[0]

    for (let round = 1; round <= 4; round++) {
      assert.equal((await pollNextAutomationJob(pool, agentUuid1, scope))?.jobId, jobId, `round ${round} leases the claim`)
      await updateJobProgress(pool, jobId, report, agent1)
      assert.deepEqual(await job(), { stage: "queued", attempts: 0, agent_id: null, in_12h: true, manual: "", failure_reason: reason }, `round ${round}`)
      assert.equal((await claimRow(claimId)).status, "ready_for_claim", "the claim keeps waiting to be filed")
      assert.equal(await pollNextAutomationJob(pool, agentUuid1, scope), null, "and is not leased again before then")
      await pool.query(`UPDATE claim_automation_jobs SET next_retry_at = now() - INTERVAL '1 minute' WHERE id = $1`, [jobId])
    }
    assert.equal((await statusHistory(claimId)).length, 0, "waiting writes no status change")

    // Raised 31 days ago and still not charged: a person decides.
    await pool.query(`UPDATE claims SET created_at = now() - INTERVAL '31 days' WHERE id = $1`, [claimId])
    assert.equal((await pollNextAutomationJob(pool, agentUuid1, scope))?.jobId, jobId)
    await updateJobProgress(pool, jobId, report, agent1)
    assert.equal((await job()).stage, "not_eligible")
    assert.equal((await claimRow(claimId)).status, "manual_action_required")
    assert.match(String((await job()).manual), /still not charged this refund after 30 days/)
    assert.match(String((await job()).failure_reason), /still not charged this refund after 30 days/, "the job list shows why, not the earlier wait")
  } finally {
    if (before === undefined) delete process.env.CLAIM_AUTOMATION_MARKETPLACES
    else process.env.CLAIM_AUTOMATION_MARKETPLACES = before
  }
})

test("db: the refund-wait checkpoint is Amazon's only: another marketplace reporting it is an ordinary refusal", { skip: skip || false }, async () => {
  const claimId = await makeClaim("AWAIT-DEBIT-MEESHO")
  const jobId = await makeJob(claimId, await makeCredential("AWAIT-DEBIT-MEESHO-ACCT", false), "queued")
  assert.equal((await pollNextAutomationJob(pool, agentUuid1, scope))?.jobId, jobId)
  const reason = "SYN-not eligible"
  await updateJobProgress(pool, jobId, { stage: "not_eligible", checkpoint: AWAITING_REFUND_DEBIT_CHECKPOINT, logMessage: reason, manualActionReason: reason }, agent1)
  assert.equal((await jobRow(jobId)).stage, "not_eligible")
  assert.equal((await claimRow(claimId)).status, "manual_action_required")
})

test("db: start-up finishes the packaging refusals made before this rule, once, and leaves a person's decision alone", { skip: skip || false }, async () => {
  // Left waiting by a desktop before 1.3.74.
  const waiting = await refusedClaim("PKG-OLD")
  await pool.query(`UPDATE claim_automation_jobs SET stage = 'manual_intervention_required', checkpoint = 'submitting_clicked', manual_action_reason = $2 WHERE id = $1`, [waiting.jobId, formOpen("SYN-5")])
  await pool.query(`UPDATE claims SET status = 'manual_action_required' WHERE id = $1`, [waiting.claimId])
  // Rejected by a 1.3.73 server: Meesho's words, the Submit marker kept as the checkpoint, the CLM- ticket Rejected.
  const meesho = `Meesho refused this claim: "${PACKAGING}" My Tickets shows no ticket for sub order SYN-6.`
  const earlier = await refusedClaim("PKG-EARLIER")
  await pool.query(`UPDATE claim_automation_jobs SET stage = 'not_eligible', checkpoint = 'submitting_clicked', manual_action_reason = $2 WHERE id = $1`, [earlier.jobId, meesho])
  await pool.query(`UPDATE claims SET status = 'rejected' WHERE id = $1`, [earlier.claimId])
  await pool.query(`INSERT INTO claim_status_history (claim_id, from_status, to_status, reason, changed_by) VALUES ($1, 'ready_for_claim', 'rejected', $2, NULL)`, [earlier.claimId, meesho])
  await pool.query(`UPDATE claim_tickets SET status = 'Rejected', rejection_reason = $2 WHERE receipt_scan_id = $1`, [earlier.scanId, meesho])
  // The same, but a person rejected it: their decision stays.
  const person = await refusedClaim("PKG-PERSON")
  await pool.query(`UPDATE claim_automation_jobs SET stage = 'not_eligible', manual_action_reason = $2 WHERE id = $1`, [person.jobId, meesho])
  await pool.query(`UPDATE claims SET status = 'rejected' WHERE id = $1`, [person.claimId])
  await pool.query(`INSERT INTO claim_status_history (claim_id, from_status, to_status, reason, changed_by) VALUES ($1, 'manual_action_required', 'rejected', 'SYN-person', $2)`, [person.claimId, supervisor.id])
  // Another stop.
  const other = await refusedClaim("PKG-OTHER")
  await pool.query(`UPDATE claim_automation_jobs SET stage = 'manual_intervention_required', manual_action_reason = 'SYN Meesho login needs an OTP' WHERE id = $1`, [other.jobId])
  await pool.query(`UPDATE claims SET status = 'manual_action_required' WHERE id = $1`, [other.claimId])

  const mine = [waiting, earlier, person, other].map((c) => c.claimId)
  // Two server starts at once change each claim once.
  const passes = await Promise.all([rejectRefusedByPolicy(pool), rejectRefusedByPolicy(pool)])
  assert.deepEqual(passes.flat().filter((id) => mine.includes(id)).sort(), [waiting.claimId, earlier.claimId].sort())
  for (const claimId of [waiting.claimId, earlier.claimId]) {
    const notes = (await statusHistory(claimId)).filter((h) => String(h.reason).startsWith(POLICY_REJECTION_REASON))
    assert.equal(notes.length, 1, `one rejection for claim ${claimId}`)
  }
  for (const { claimId, scanId } of [waiting, earlier]) {
    assert.equal((await claimRow(claimId)).status, "rejected")
    assert.deepEqual(await ticketOf(scanId), nullTicket(scanId))
    assert.match(String((await statusHistory(claimId)).at(-1)!.reason), new RegExp(`^${POLICY_REJECTION_REASON}\\. Ticket ID: NULL`))
  }
  // Meesho's own words follow the reason, without the desktop's "Meesho refused this claim:" lead-in.
  assert.equal((await statusHistory(earlier.claimId)).at(-1)!.reason, `${POLICY_REJECTION_REASON}. Ticket ID: NULL. Meesho: "${PACKAGING}" My Tickets shows no ticket for sub order SYN-6.`)
  assert.equal((await ticketOf(person.scanId)).ticket_code, `CLM-${person.claimId}`)
  assert.equal((await claimRow(other.claimId)).status, "manual_action_required")
  assert.deepEqual((await rejectRefusedByPolicy(pool)).filter((id) => mine.includes(id)), [], "a second start changes nothing")
})

test("db: an auto-submit account completes from a live prepare lease", { skip: skip || false }, async () => {
  const claimId = await makeClaim("AUTO")
  const credId = await makeCredential("AUTO-ACCT", false)
  const jobId = await makeJob(claimId, credId, "queued")
  const leased = await pollNextAutomationJob(pool, agentUuid1, scope)
  assert.ok(leased, "worker must lease the queued job")
  assert.equal(leased.jobId, jobId)
  assert.equal(leased.stage, "downloading_media")
  const ticket = `SYN-${run}-T-AUTO`
  const marketplaceId = await completeJobSubmission(pool, jobId, { marketplaceClaimId: ticket }, scope, { agentId: agent1 })
  assert.equal(marketplaceId, meeshoId)
  const row = await jobRow(jobId)
  assert.equal(row.stage, "completed")
  assert.equal(String(row.marketplace_claim_id), ticket)
})

test("db: retrying a prepared claim prepares it again instead of leaving it behind its own approval", { skip: skip || false }, async () => {
  const claimId = await makeClaim("REPREPARE")
  const credId = await makeCredential("REPREPARE-APPR", true)
  const jobId = await makeJob(claimId, credId, "queued")
  assert.equal((await pollNextAutomationJob(pool, agentUuid1, scope))?.jobId, jobId)
  await updateJobProgress(pool, jobId, { stage: "prepared", checkpoint: "prepared_for_approval", logMessage: "SYN-prepared" }, agent1)
  assert.equal((await claimRow(claimId)).status, "waiting_for_approval")

  await retryAutomationJob(pool, supervisor, scope, jobId)
  assert.deepEqual((await statusHistory(claimId)).at(-1), { from_status: "waiting_for_approval", to_status: "ready_for_claim", reason: "Job retried by operator" })
  const leased = await pollNextAutomationJob(pool, agentUuid1, scope)
  assert.equal(leased?.jobId, jobId)
  assert.equal(leased?.stage, "downloading_media", "prepared again, never submitted: the approval is still a person's")

  // A claim reopened with a new job: retrying the old one would take the claim from under the new job's approval.
  await updateJobProgress(pool, jobId, { stage: "prepared", logMessage: "SYN-prepared" }, agent1)
  const newer = await makeJob(claimId, credId, "prepared")
  assert.equal(await errCode(retryAutomationJob(pool, supervisor, scope, jobId)), 409)
  assert.equal((await claimRow(claimId)).status, "waiting_for_approval", "the refused retry changes nothing")
  assert.notEqual(newer, jobId)
})

test("db: retry cannot re-arm a submitting job", { skip: skip || false }, async () => {
  const claimId = await makeClaim("RETRY")
  const credId = await makeCredential("RETRY-APPR", true)
  const jobId = await makeJob(claimId, credId, "queued")
  await approveJobForSubmission(pool, supervisor, scope, jobId)
  const leased = await pollNextAutomationJob(pool, agentUuid1, scope)
  assert.ok(leased)
  assert.equal(leased.stage, "submitting")
  const code = await errCode(retryAutomationJob(pool, supervisor, scope, jobId))
  assert.equal(code, 409, "a mid-flight submission must never be re-armed by retry")
})

test("db: 'Pending approval' keeps the ticket open and never approves the claim", { skip: skip || false }, async () => {
  const { claimId, followUpId } = await leasedFollowUp("PENDING", "submitted")
  // The desktop's reading says approved; the server reads waiting wording, and the less final reading is kept.
  const result = await recordFollowUpResult(pool, agentUuid1, followUpId, {
    outcome: "status_read",
    statusText: "Pending approval",
    normalizedStatus: "approved",
  })
  assert.equal(result.normalizedStatus, "under_review")
  assert.equal(result.isActive, true)
  assert.equal((await claimRow(claimId)).status, "under_review")
  assert.deepEqual(await followUpRow(followUpId), { is_active: true, stage: "scheduled", stop_reason: "" })
})

test("db: a reconciled claim stays reconciled after an 'under review' reading and its follow-up stops", { skip: skip || false }, async () => {
  const { claimId, followUpId } = await leasedFollowUp("RECONCILED", "reconciled")
  const result = await recordFollowUpResult(pool, agentUuid1, followUpId, {
    outcome: "status_read",
    statusText: "Claim under review",
    normalizedStatus: "under_review",
  })
  assert.equal(result.stopReason, "claim_settled")
  assert.equal((await claimRow(claimId)).status, "reconciled", "a follow-up never moves a claim out of reconciled")
  assert.equal((await statusHistory(claimId)).length, 0, "no status change is recorded")
  assert.deepEqual(await followUpRow(followUpId), { is_active: false, stage: "stopped", stop_reason: "claim_settled" })
})

test("db: 'Payment processed' without payout data records the claim as approved, never paid", { skip: skip || false }, async () => {
  const { claimId, followUpId } = await leasedFollowUp("PAID", "submitted")
  const result = await recordFollowUpResult(pool, agentUuid1, followUpId, {
    outcome: "status_read",
    statusText: "Payment processed",
    normalizedStatus: "paid",
  })
  assert.equal(result.isActive, false, "a paid ticket has nothing left to chase")
  const claim = await claimRow(claimId)
  assert.equal(claim.status, "approved", "paid needs a paid amount and a payout reference")
  assert.equal(Number(claim.paid_amount), 0)
  assert.equal(claim.payout_reference, "")
  const history = await statusHistory(claimId)
  assert.equal(history.length, 1)
  assert.equal(history[0].from_status, "submitted")
  assert.equal(history[0].to_status, "approved")
  assert.match(String(history[0].reason), /Record the payout to mark it paid/)
})

test("db: a held panel's queued job is not leased and keeps its attempts; its approved job still leases (3.1)", { skip: skip || false }, async () => {
  const queuedJob = await makeJob(await makeClaim("HELD-Q"), await makeCredential("HELD-Q-APPR", true), "queued")
  const approvedJob = await makeJob(await makeClaim("HELD-A"), await makeCredential("HELD-A-APPR", true), "queued")
  await approveJobForSubmission(pool, supervisor, scope, approvedJob)

  // The desktop holds the Meesho panel (a prepared claim waiting for approval) and says so with every poll.
  const submitting = await pollNextAutomationJob(pool, agentUuid1, scope, ["Meesho"])
  assert.ok(submitting, "the approved job that files the prepared claim must still lease")
  assert.equal(submitting.jobId, approvedJob)
  assert.equal(submitting.stage, "submitting")
  for (let i = 0; i < 3; i++) {
    assert.equal(await pollNextAutomationJob(pool, agentUuid1, scope, ["Meesho"]), null, "a held panel's queued job must not lease")
  }
  const held = await pool.query(`SELECT stage, attempts, agent_id FROM claim_automation_jobs WHERE id = $1`, [queuedJob])
  assert.equal(held.rows[0].stage, "queued")
  assert.equal(Number(held.rows[0].attempts), 0, "skipped polls must not spend an attempt")
  assert.equal(held.rows[0].agent_id, null)

  // Rejoin rotation: the next poll without the hold leases it (and leaves no queued job behind for later runs).
  const released = await pollNextAutomationJob(pool, agentUuid1, scope)
  assert.ok(released)
  assert.equal(released.jobId, queuedJob)
  assert.equal(released.stage, "downloading_media")
})

// Ticket numbers are digits by definition (9 to 20), so they cannot carry the SYN- prefix; each run derives its own
// from the clock so a rerun never collides. Every text field around them starts with SYN-.
const ticketBase = String(Date.now()).padStart(13, "0")

async function openClaim(label: string, status: string, text: { remarks?: string; description?: string } = {}): Promise<number> {
  const claimId = await makeClaim(label)
  await pool.query(
    `UPDATE claims SET status = $2, remarks = $3, claim_description = $4 WHERE id = $1`,
    [claimId, status, text.remarks ?? `SYN-${run}-${label} remarks`, text.description ?? `SYN-${run}-${label} description`],
  )
  return claimId
}

async function followUpOf(claimId: number): Promise<Record<string, unknown> | undefined> {
  const res = await pool.query(
    `SELECT is_active, stage, stop_reason, marketplace_claim_id, check_count, job_id, next_check_at <= now() AS due
     FROM claim_automation_follow_ups WHERE claim_id = $1`,
    [claimId],
  )
  return res.rows[0]
}

test("db: start-up enrollment tracks open claims filed outside the filing path, and only those", { skip: skip || false }, async () => {
  const fromJob = await openClaim("ENR-JOB", "submitted")
  const credId = await makeCredential("ENR-JOB-CRED", false)
  const ticketJob = await makeJob(fromJob, credId, "completed")
  await pool.query(`UPDATE claim_automation_jobs SET marketplace_claim_id = $2 WHERE id = $1`, [ticketJob, `${ticketBase}1`])
  // A newer job without a ticket: its id is linked, but the ticket still comes from the older job.
  const newerJob = await makeJob(fromJob, credId, "failed")
  const fromRemarks = await openClaim("ENR-REM", "under_review", { remarks: `SYN-${run} import | Marketplace Claim ID: ${ticketBase}2` })
  const fromDescription = await openClaim("ENR-DESC", "escalated", {
    description: `SYN-${run} Imported from manually filed claim ticket ${ticketBase}3`,
  })
  const finalClaim = await openClaim("ENR-FINAL", "rejected", { remarks: `SYN-${run} Marketplace Claim ID: ${ticketBase}4` })
  const noTicket = await openClaim("ENR-NONE", "submitted", { remarks: `SYN-${run} Marketplace Claim ID: 1234` })
  const stopped = await openClaim("ENR-STOP", "submitted", { remarks: `SYN-${run} Marketplace Claim ID: ${ticketBase}5` })
  await pool.query(
    `INSERT INTO claim_automation_follow_ups (claim_id, marketplace_id, marketplace_claim_id, stage, is_active, stop_reason)
     VALUES ($1, $2, $3, 'stopped', false, 'max_checks_reached')`,
    [stopped, meeshoId, `${ticketBase}5`],
  )

  const count = await enrollUntrackedClaims(pool)
  assert.ok(count >= 3, `expected at least the three open claims to enroll, got ${count}`)

  const job = await followUpOf(fromJob)
  assert.equal(job?.marketplace_claim_id, `${ticketBase}1`)
  assert.equal(Number(job?.job_id), newerJob, "the claim's newest job is linked")
  assert.equal(job?.is_active, true)
  assert.equal(job?.stage, "scheduled")
  assert.equal(job?.due, true, "a newly tracked ticket is checked at the next poll")
  assert.equal((await followUpOf(fromRemarks))?.marketplace_claim_id, `${ticketBase}2`)
  assert.equal((await followUpOf(fromDescription))?.marketplace_claim_id, `${ticketBase}3`)
  assert.equal(await followUpOf(finalClaim), undefined, "a final claim is never tracked")
  assert.equal(await followUpOf(noTicket), undefined, "a claim with no ticket number is skipped")
  const stoppedRow = await followUpOf(stopped)
  assert.equal(stoppedRow?.is_active, false, "a stopped follow-up is never re-armed by enrollment")
  assert.equal(stoppedRow?.stop_reason, "max_checks_reached")

  const audit = await pool.query(
    `SELECT details FROM register_audit_log WHERE action = 'claim.follow_up_enroll' ORDER BY id DESC LIMIT 1`,
  )
  assert.ok((audit.rows[0].details.claimIds as number[]).includes(fromRemarks), "the run is audited with its claim ids")
  await enrollUntrackedClaims(pool)
  assert.equal((await followUpOf(fromRemarks))?.marketplace_claim_id, `${ticketBase}2`, "a second run changes nothing")
})

test("db: start-up re-arms an open Flipkart or Amazon follow-up stopped as not supported, and nothing else", { skip: skip || false }, async () => {
  const flipkartId = Number((await pool.query(`SELECT id FROM marketplaces WHERE name = 'Flipkart'`)).rows[0]?.id || 0)
  const amazonId = Number((await pool.query(`SELECT id FROM marketplaces WHERE name = 'Amazon'`)).rows[0]?.id || 0)
  assert.ok(flipkartId && amazonId, "reference data has Flipkart and Amazon")
  const openFlipkart = await openClaim("REARM-FK", "submitted")
  const finalFlipkart = await openClaim("REARM-FIN", "rejected")
  const openMeesho = await openClaim("REARM-ME", "submitted")
  const openAmazon = await openClaim("REARM-AMZ", "submitted")
  await pool.query(`UPDATE claims SET marketplace_id = $2 WHERE id = ANY($1::int[])`, [[openFlipkart, finalFlipkart], flipkartId])
  await pool.query(`UPDATE claims SET marketplace_id = $2 WHERE id = $1`, [openAmazon, amazonId])
  const rows: Array<[number, number, string]> = [
    [openFlipkart, flipkartId, `${ticketBase}8`],
    [finalFlipkart, flipkartId, `${ticketBase}9`],
    [openMeesho, meeshoId, `${ticketBase}10`],
    [openAmazon, amazonId, `${ticketBase}11`],
  ]
  for (const [claimId, marketplaceId, ticket] of rows) {
    await pool.query(
      `INSERT INTO claim_automation_follow_ups (claim_id, marketplace_id, marketplace_claim_id, stage, is_active, stop_reason)
       VALUES ($1, $2, $3, 'stopped', false, 'check_not_supported')`,
      [claimId, marketplaceId, ticket],
    )
  }
  await enrollUntrackedClaims(pool)
  const rearmed = await followUpOf(openFlipkart)
  assert.equal(rearmed?.is_active, true, "an open Flipkart claim is tracked again")
  assert.equal(rearmed?.stop_reason, "")
  assert.equal(rearmed?.due, true)
  assert.equal((await followUpOf(finalFlipkart))?.is_active, false, "a final claim is never re-armed")
  assert.equal((await followUpOf(openMeesho))?.is_active, false, "Meesho always had a reader, so its stop stands")
  const amazon = await followUpOf(openAmazon)
  assert.equal(amazon?.is_active, true, "Amazon's SAFE-T reader (desktop 1.3.84) tracks its open claims again")
  assert.equal(amazon?.stop_reason, "")
  const audit = await pool.query(`SELECT details FROM register_audit_log WHERE action = 'claim.follow_up_rearm' ORDER BY id DESC LIMIT 1`)
  assert.ok((audit.rows[0]?.details.claimIds as number[]).includes(openFlipkart), "the re-arm is audited")
})

test("db: Track starts or re-arms one open claim's ticket inside scope and refuses final or hidden claims", { skip: skip || false }, async () => {
  const claimId = await openClaim("TRACK", "submitted")
  const first = await trackClaimTicket(pool, supervisor, scope, claimId, `${ticketBase}6`)
  assert.equal(first.marketplaceClaimId, `${ticketBase}6`)
  assert.equal((await followUpOf(claimId))?.is_active, true)

  // A stopped follow-up is re-armed with the new number and fresh counters.
  await pool.query(
    `UPDATE claim_automation_follow_ups SET is_active = false, stage = 'stopped', stop_reason = 'repeated_errors', check_count = 5 WHERE claim_id = $1`,
    [claimId],
  )
  const again = await trackClaimTicket(pool, supervisor, scope, claimId, `${ticketBase}7`)
  assert.equal(again.followUpId, first.followUpId, "one follow-up per claim")
  const rearmed = await followUpOf(claimId)
  assert.equal(rearmed?.is_active, true)
  assert.equal(rearmed?.stop_reason, "")
  assert.equal(Number(rearmed?.check_count), 0)
  assert.equal(rearmed?.marketplace_claim_id, `${ticketBase}7`)

  const detail = await getClaimFollowUp(pool, scope, claimId)
  assert.equal(detail?.marketplaceClaimId, `${ticketBase}7`)
  assert.equal(detail?.lastStatusText, "")

  const audit = await pool.query(
    `SELECT actor_user_id, details FROM register_audit_log WHERE action = 'claim.track_ticket' AND entity_id = $1 ORDER BY id`,
    [String(claimId)],
  )
  assert.equal(audit.rows.length, 2)
  assert.equal(Number(audit.rows[1].actor_user_id), supervisor.id)
  assert.equal(audit.rows[1].details.marketplaceClaimId, `${ticketBase}7`)

  const approved = await openClaim("TRACK-FINAL", "approved")
  assert.equal(await errCode(trackClaimTicket(pool, supervisor, scope, approved, `${ticketBase}8`)), 409)
  const hidden: AccountScope = { all: false, marketplaceIds: [-1] }
  assert.equal(await errCode(trackClaimTicket(pool, supervisor, hidden, claimId, `${ticketBase}9`)), 404)
  assert.equal(await getClaimFollowUp(pool, hidden, claimId), null, "the detail read is scoped too")
})

test("db: a taught phrase moves the claim, stops its ticket, and decides the next unclear check on its own", { skip: skip || false }, async () => {
  // Unclear to the wording rules, so the bot cannot decide it alone.
  const text = (order: string) => `SYN-${run} Your compensation ticket for order ${order} has been closed by the seller support team`
  const taughtClaim = await openClaim("TEACH", "submitted")
  await pool.query(
    `INSERT INTO claim_automation_follow_ups (claim_id, marketplace_id, marketplace_claim_id, status_at_last_check, history)
     VALUES ($1, $2, $3, 'unknown', $4::jsonb)`,
    [taughtClaim, meeshoId, `${ticketBase}10`, JSON.stringify([{ outcome: "status_read", statusText: text("4455") }])],
  )
  assert.equal((await getClaimFollowUp(pool, scope, taughtClaim))?.lastStatusText, text("4455"))

  const taught = await teachClaimStatus(pool, supervisor, scope, taughtClaim, "rejected")
  assert.equal(taught.statusChanged, true)
  assert.equal((await claimRow(taughtClaim)).status, "rejected")
  const history = await statusHistory(taughtClaim)
  assert.equal(history.at(-1)?.to_status, "rejected")
  assert.match(String(history.at(-1)?.reason), /^Taught from the ticket text the bot read/)
  const stoppedRow = await followUpOf(taughtClaim)
  assert.equal(stoppedRow?.is_active, false)
  assert.equal(stoppedRow?.stop_reason, "ticket_resolved")
  const phrase = await pool.query(
    `SELECT verdict, created_by, is_active FROM claim_status_phrases WHERE marketplace_id = $1 AND phrase = $2`,
    [meeshoId, taught.phrase],
  )
  assert.deepEqual(phrase.rows[0], { verdict: "rejected", created_by: supervisor.id, is_active: true })

  // The same wording on another ticket, with another order number: the phrase decides it.
  const { claimId, followUpId } = await leasedFollowUp("TAUGHT-NEXT", "submitted")
  const result = await recordFollowUpResult(pool, agentUuid1, followUpId, { outcome: "status_read", statusText: text("998877") })
  assert.equal(result.normalizedStatus, "rejected")
  assert.equal((await claimRow(claimId)).status, "rejected")
  assert.match(String((await statusHistory(claimId)).at(-1)?.reason), /Decided by a phrase a supervisor taught\./)

  // Text too short to learn from is refused, and nothing changes.
  const shortClaim = await openClaim("TEACH-SHORT", "submitted")
  await pool.query(
    `INSERT INTO claim_automation_follow_ups (claim_id, marketplace_id, marketplace_claim_id, history)
     VALUES ($1, $2, $3, $4::jsonb)`,
    [shortClaim, meeshoId, `${ticketBase}11`, JSON.stringify([{ outcome: "status_read", statusText: "Closed" }])],
  )
  assert.equal(await errCode(teachClaimStatus(pool, supervisor, scope, shortClaim, "rejected")), 409)
  assert.equal((await claimRow(shortClaim)).status, "submitted")
})

test("db: one desktop files at a time; another takes over when the first goes quiet or offline (C3)", { skip: skip || false }, async () => {
  const live = async (label: string) => Number((await pool.query(
    `INSERT INTO claim_automation_agents (agent_uuid, agent_name, api_key_hash, is_authorized, status, last_heartbeat_at)
     VALUES ($1, $2, 'SYN-HASH', true, 'online', now()) RETURNING id`,
    [`SYN-${run}-${label}`, `SYN ${label} ${run}`],
  )).rows[0].id)
  const first = await live("LIVE-A")
  const second = await live("LIVE-B")
  const claims: number[] = []
  const queuedJob = async (label: string) => {
    const claimId = await makeClaim(label)
    claims.push(claimId)
    return makeJob(claimId, await makeCredential(`${label}-ACCT`, false), "queued")
  }
  try {
    // Earlier tests left agent 1 holding live leases, which would make it the active agent here.
    await pool.query(`UPDATE claim_automation_agents SET is_authorized = false WHERE id = ANY($1::int[])`, [[agent1, agent2]])
    const jobA = await queuedJob("SOLO-1")
    const jobB = await queuedJob("SOLO-2")
    assert.equal((await pollNextAutomationJob(pool, `SYN-${run}-LIVE-A`, scope))?.jobId, jobA, "with no active agent the first to poll files")
    assert.equal(await pollNextAutomationJob(pool, `SYN-${run}-LIVE-B`, scope), null, "a second online agent gets no job")
    assert.equal((await jobRow(jobB)).stage, "queued", "the refused poll leaves the job queued")

    // The first desktop stops sending heartbeats while still holding its lease: it stays the active one.
    await pool.query(`UPDATE claim_automation_agents SET last_heartbeat_at = now() - INTERVAL '91 seconds' WHERE id = $1`, [first])
    assert.equal(await pollNextAutomationJob(pool, `SYN-${run}-LIVE-B`, scope), null, "a live lease outlasts a stale heartbeat")

    // Its job done and its heartbeat older than 90 s, the second takes over.
    await pool.query(`UPDATE claim_automation_jobs SET stage = 'completed', lease_expires_at = NULL WHERE id = $1`, [jobA])
    assert.equal((await pollNextAutomationJob(pool, `SYN-${run}-LIVE-B`, scope))?.jobId, jobB, "the second agent takes over")

    // Back again, the first is no longer the agent that leased last, so it waits.
    await pool.query(`UPDATE claim_automation_agents SET last_heartbeat_at = now() WHERE id = $1`, [first])
    const jobC = await queuedJob("SOLO-3")
    assert.equal(await pollNextAutomationJob(pool, `SYN-${run}-LIVE-A`, scope), null, "the agent that leased last stays active")

    // The active desktop says it is offline (paused) while its job runs on: the other one still waits.
    await pool.query(`UPDATE claim_automation_agents SET status = 'offline' WHERE id = $1`, [second])
    assert.equal(await pollNextAutomationJob(pool, `SYN-${run}-LIVE-A`, scope), null, "an offline desktop with a live lease stays active")

    // Once that job is done, the other one files.
    await pool.query(`UPDATE claim_automation_jobs SET stage = 'completed', lease_expires_at = NULL WHERE id = $1`, [jobB])
    assert.equal((await pollNextAutomationJob(pool, `SYN-${run}-LIVE-A`, scope))?.jobId, jobC)

    // The second comes back while the first still holds its lease on a job first leased long ago (a re-queued job keeps
    // its first started_at), and both finished their earlier jobs: the desktop mid-job keeps filing.
    await pool.query(`UPDATE claim_automation_jobs SET started_at = now() - INTERVAL '1 day' WHERE id = $1`, [jobC])
    await pool.query(`UPDATE claim_automation_agents SET status = 'online', last_heartbeat_at = now() WHERE id = $1`, [second])
    const jobD = await queuedJob("SOLO-4")
    assert.equal(await pollNextAutomationJob(pool, `SYN-${run}-LIVE-B`, scope), null, "a live lease outranks a later started_at")
    assert.equal((await jobRow(jobD)).stage, "queued")
  } finally {
    // Live agents, live leases and leasable claims would steer the later polls.
    await pool.query(`UPDATE claim_automation_agents SET status = 'offline', is_authorized = false WHERE id = ANY($1::int[])`, [[first, second]])
    await pool.query(`UPDATE claim_automation_agents SET is_authorized = true WHERE id = ANY($1::int[])`, [[agent1, agent2]])
    await pool.query(`UPDATE claims SET status = 'rejected' WHERE id = ANY($1::int[])`, [claims])
  }
})

test("db: approving an exhausted prepared job resets its attempts so it leases for submission", { skip: skip || false }, async () => {
  const claimId = await makeClaim("APPR-RESET")
  await pool.query(`UPDATE claims SET status = 'waiting_for_approval' WHERE id = $1`, [claimId])
  const jobId = await makeJob(claimId, await makeCredential("APPR-RESET-APPR", true), "prepared")
  await pool.query(`UPDATE claim_automation_jobs SET attempts = 3, next_retry_at = now() + INTERVAL '1 hour' WHERE id = $1`, [jobId])
  await approveJobForSubmission(pool, supervisor, scope, jobId)
  const row = await pool.query(`SELECT stage, attempts, next_retry_at FROM claim_automation_jobs WHERE id = $1`, [jobId])
  assert.deepEqual(row.rows[0], { stage: "approved", attempts: 0, next_retry_at: null })
  const leased = await pollNextAutomationJob(pool, agentUuid1, scope)
  assert.equal(leased?.jobId, jobId)
  assert.equal(leased?.stage, "submitting")
})

test("db: editing a claim whose job is prepared re-queues it with fresh attempts", { skip: skip || false }, async () => {
  const claimId = await makeClaim("EDIT-RESET")
  await pool.query(`UPDATE claims SET status = 'waiting_for_approval', claim_title = $2 WHERE id = $1`, [claimId, `SYN-${run} edit title`])
  const jobId = await makeJob(claimId, await makeCredential("EDIT-RESET-APPR", true), "prepared")
  await pool.query(`UPDATE claim_automation_jobs SET attempts = 3 WHERE id = $1`, [jobId])
  const result = await updateExistingClaimForSubmission(pool, supervisor, scope, claimId, {})
  assert.equal(result.requeued, true)
  const row = await pool.query(`SELECT stage, attempts FROM claim_automation_jobs WHERE id = $1`, [jobId])
  assert.deepEqual(row.rows[0], { stage: "queued", attempts: 0 })
  // Not left behind as a leasable job for the next test files.
  await pool.query(`UPDATE claims SET status = 'rejected' WHERE id = $1`, [claimId])
})

test("db: a Flipkart ticket check's Incident ID replaces the stored Claim ID; a check without one flags the claim", { skip: skip || false }, async () => {
  const flipkartId = Number((await pool.query(`SELECT id FROM marketplaces WHERE name = 'Flipkart'`)).rows[0].id)
  // Real-shaped ids, unique per run: the register's ticket_code is unique across runs on the same database. The Incident
  // ID is posted in its Claim ID's minute (2026-12-08 12:53), as on Flipkart.
  const digits = String(Date.now()).padStart(13, "0")
  const fixedClaimId = `202612081253${digits.slice(-11)}`
  const flaggedClaimId = `202612081254${digits.slice(-11)}`
  const legacyClaimId = `202612081255${digits.slice(-11)}`
  const incident = `IN2612081253${digits.slice(-10)}`
  const flipkartFollowUp = async (label: string, ticket: string) => {
    const leased = await leasedFollowUp(label, "submitted")
    await pool.query(`UPDATE claims SET marketplace_id = $2 WHERE id = $1`, [leased.claimId, flipkartId])
    await pool.query(`UPDATE claim_automation_follow_ups SET marketplace_id = $2, marketplace_claim_id = $3 WHERE id = $1`, [leased.followUpId, flipkartId, ticket])
    await pool.query(
      `INSERT INTO claim_automation_jobs (claim_id, stage, marketplace_claim_id, completed_at) VALUES ($1, 'completed', $2, now())`,
      [leased.claimId, ticket],
    )
    return leased
  }
  const fixed = await flipkartFollowUp("FK-INCIDENT", fixedClaimId)
  const flagged = await flipkartFollowUp("FK-NO-INCIDENT", flaggedClaimId)
  // Each follow-up takes one check: a recorded check releases its lease.
  const legacy = await flipkartFollowUp("FK-LEGACY", legacyClaimId)
  try {
    await recordFollowUpResult(pool, agentUuid1, fixed.followUpId, { outcome: "status_read", statusText: "SYN under review", incidentId: incident }, scope)
    const tickets = async (claimId: number) => ({
      job: String((await pool.query(`SELECT marketplace_claim_id FROM claim_automation_jobs WHERE claim_id = $1`, [claimId])).rows[0].marketplace_claim_id),
      followUp: String((await pool.query(`SELECT marketplace_claim_id FROM claim_automation_follow_ups WHERE claim_id = $1`, [claimId])).rows[0].marketplace_claim_id),
      register: String((await pool.query(
        `SELECT t.ticket_code FROM claim_tickets t JOIN claims c ON c.receipt_scan_id = t.receipt_scan_id WHERE c.id = $1`,
        [claimId],
      )).rows[0]?.ticket_code || ""),
    })
    assert.deepEqual(await tickets(fixed.claimId), { job: incident, followUp: incident, register: incident })
    const audit = await pool.query(
      `SELECT actor_user_id, details FROM register_audit_log WHERE action = 'claim.ticket_corrected' AND entity_id = $1`,
      [String(fixed.claimId)],
    )
    assert.deepEqual(audit.rows, [{ actor_user_id: null, details: { from: fixedClaimId, to: incident, source: "follow_up" } }])

    // A desktop that did not read the claim's panel (builds before 1.3.58) is never flagged.
    await recordFollowUpResult(pool, agentUuid1, legacy.followUpId, { outcome: "status_read", statusText: "SYN under review" }, scope)
    assert.equal((await pool.query(`SELECT 1 FROM operator_tasks WHERE claim_id = $1`, [legacy.claimId])).rowCount, 0, "no flag without incidentChecked")
    assert.equal((await tickets(legacy.claimId)).followUp, legacyClaimId, "nothing is guessed either")
    await recordFollowUpResult(pool, agentUuid1, flagged.followUpId, { outcome: "status_read", statusText: "SYN under review", incidentChecked: true }, scope)
    assert.equal((await tickets(flagged.claimId)).followUp, flaggedClaimId, "nothing is guessed")
    const tasks = await pool.query(`SELECT kind, status, title FROM operator_tasks WHERE claim_id = $1`, [flagged.claimId])
    assert.deepEqual(tasks.rows.map((row) => [row.kind, row.status]), [["tracking_failure", "open"]])
    assert.match(String(tasks.rows[0].title), /Flipkart Incident ID not found/)
  } finally {
    // Not left behind as open work or a ticket a later file's desktop could lease.
    await pool.query(`UPDATE operator_tasks SET status = 'resolved', resolved_at = now() WHERE claim_id = ANY($1::int[])`, [[fixed.claimId, flagged.claimId, legacy.claimId]])
    await pool.query(
      `UPDATE claim_automation_follow_ups SET is_active = false, stage = 'stopped', stop_reason = 'SYN-test' WHERE id = ANY($1::int[])`,
      [[fixed.followUpId, flagged.followUpId, legacy.followUpId]],
    )
  }
})
