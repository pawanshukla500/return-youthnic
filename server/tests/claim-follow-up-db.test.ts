// Database checks for the nightly ticket-tracking run (server/claim-follow-up-service.ts with server/nightly-window.ts).
// They run only when TEST_DATABASE_URL points to a dedicated database whose name contains "test"; otherwise every
// check is skipped. All values start with SYN.
//
// What these checks cover, against a real PostgreSQL:
//  - Due checks are handed out one marketplace at a time (then account by account), not interleaved.
//  - A ticket read is due again at the start of the run its 48h interval lands in (23:00 IST); a blocked or failed
//    check is due at the start of the next run, not two days later.
//  - At start-up, scheduled checks not yet due move to the start of their run, checks already due stay due, and
//    running it again changes nothing.
//  - Meesho tickets whose errors came from desktop 1.3.87's page timeouts are resumed once (stopped ones re-armed,
//    active ones' error count cleared).
//  - An open claim's ticket is never dropped for failed reads: it is checked weekly, and one already dropped is resumed.
//  - A Flipkart claim submitted with no Incident ID is looked up by the ticket check, and recorded only when the
//    Incident ID is read; the desktop's open tasks for the claim close then.
//  - The tracking backup's list of still-tracked tickets keeps to the agent's account scope and skips stopped ones.
import { after, before, test } from "node:test"
import assert from "node:assert/strict"
import pg from "pg"
import { applySchema, connectionSettingsFor } from "../db.js"
import { ensureReferenceData } from "../reference-data.js"
import { updateJobProgress } from "../claim-automation-service.js"
import { enrollUntrackedClaims, leaseNextDueFollowUp, listFollowUps, recordFollowUpResult } from "../claim-follow-up-service.js"
import { deleteTrackingEntry, readTrackingBackup, trackingKey, writeTrackingEntry } from "../tracking-backup.js"

const rawUrl = process.env.TEST_DATABASE_URL?.trim() || ""
function skipReason(): string {
  if (!rawUrl) return "Set TEST_DATABASE_URL to a dedicated test database to run these checks."
  try {
    if (!/test/i.test(decodeURIComponent(new URL(rawUrl).pathname.replace(/^\//, "")))) return "TEST_DATABASE_URL must point to a database whose name contains 'test'."
  } catch {
    return "TEST_DATABASE_URL is not a valid postgresql:// URL."
  }
  return ""
}
const skip = skipReason()
const run = Date.now().toString(36).toUpperCase()
const ALL = { all: true } as const
const AGENT = `SYN-agent-${run}`

let pool: pg.Pool
let userId = 0
let agentId = 0
const marketplaceIds: Record<string, number> = {}
let seq = 0

/** 23:00 IST is 17:30 UTC: every scheduled time the run rules produce lands on it. */
const isRunStart = (value: unknown) => /T17:30:00\.000Z$/.test(new Date(String(value)).toISOString())

async function followUp(marketplace: string, over: { account?: string; nextCheckAt?: string; isActive?: boolean; stopReason?: string; errorStreak?: number; lastNote?: string; lastCheckedAt?: string; claimStatus?: string } = {}): Promise<{ claimId: number; followUpId: number }> {
  const label = `${marketplace.replace(/\W/g, "")}-${++seq}`
  const marketplaceId = marketplaceIds[marketplace]
  const courier = await pool.query(`INSERT INTO couriers (name) VALUES ($1) RETURNING id`, [`SYN-${run}-${label}-C`])
  const er = await pool.query(
    `INSERT INTO expected_returns (tracking_id, marketplace_id, order_number, courier_id, return_type, matched_from)
     VALUES ($1, $2, $3, $4, 'Customer Return', 'SYN') RETURNING id`,
    [`SYN-${run}-${label}-AWB`, marketplaceId, `SYN-${run}-${label}-ORD`, Number(courier.rows[0].id)],
  )
  const scan = await pool.query(
    `INSERT INTO receipt_scans (expected_return_id, scanned_by, scanned_time_label, outcome, issue_label, status)
     VALUES ($1, $2, 'SYN', 'clear', '', 'Clear') RETURNING id`,
    [Number(er.rows[0].id), userId],
  )
  const claim = await pool.query(
    `INSERT INTO claims (receipt_scan_id, marketplace_id, claim_reason, created_by, status)
     VALUES ($1, $2, 'SYN damaged return', $3, $4) RETURNING id`,
    [Number(scan.rows[0].id), marketplaceId, userId, over.claimStatus ?? "submitted"],
  )
  const history = over.lastNote ? [{ at: over.lastCheckedAt, outcome: "error", statusText: "", note: over.lastNote }] : []
  const row = await pool.query(
    `INSERT INTO claim_automation_follow_ups (claim_id, marketplace_id, marketplace_claim_id, account_name, is_active, stage,
       stop_reason, error_streak, next_check_at, last_checked_at, history)
     VALUES ($1, $2, $3, $4, $5, CASE WHEN $5 THEN 'scheduled' ELSE 'stopped' END, $6, $7, $8::timestamptz, $9::timestamptz, $10::jsonb)
     RETURNING id`,
    [
      Number(claim.rows[0].id), marketplaceId, `SYN-${run}-T-${label}`, over.account ?? `SYN ${marketplace} account`,
      over.isActive ?? true, over.stopReason ?? "", over.errorStreak ?? 0, over.nextCheckAt ?? "2030-01-01T00:00:00Z",
      over.lastCheckedAt ?? null, JSON.stringify(history),
    ],
  )
  return { claimId: Number(claim.rows[0].id), followUpId: Number(row.rows[0].id) }
}

const row = async (followUpId: number) => (await pool.query(`SELECT * FROM claim_automation_follow_ups WHERE id = $1`, [followUpId])).rows[0]

before(async () => {
  if (skip) return
  const settings = connectionSettingsFor(rawUrl)
  pool = new pg.Pool({ connectionString: settings.connectionString, ssl: settings.ssl, connectionTimeoutMillis: 8000 })
  await applySchema(pool)
  await ensureReferenceData(pool)
  for (const name of ["Meesho", "Flipkart"]) {
    marketplaceIds[name] = Number((await pool.query(`SELECT id FROM marketplaces WHERE name = $1`, [name])).rows[0].id)
  }
  const user = await pool.query(
    `INSERT INTO users (initials, name, email, password_hash, role, sidebar_label, has_all_marketplaces)
     VALUES ('SF', $1, $2, 'SYN-HASH', 'Supervisor', 'Supervisor', true) RETURNING id`,
    [`SYN follow-up user ${run}`, `syn-follow-up-${run}@example.test`],
  )
  userId = Number(user.rows[0].id)
  const agent = await pool.query(
    `INSERT INTO claim_automation_agents (agent_uuid, agent_name, api_key_hash, is_authorized) VALUES ($1, 'SYN agent', 'SYN-HASH', true) RETURNING id`,
    [AGENT],
  )
  agentId = Number(agent.rows[0].id)
  // Nothing else in this database may be due while the run order is checked.
  await pool.query(`UPDATE claim_automation_follow_ups SET next_check_at = '2030-01-01T00:00:00Z' WHERE is_active`)
})

after(async () => {
  if (pool) await pool.end()
})

test("a nightly run hands out due checks one marketplace at a time and reschedules each by its outcome", { skip: skip || false }, async () => {
  const due = new Date(Date.now() - 86_400_000).toISOString()
  const ids = [
    (await followUp("Meesho", { nextCheckAt: due })).followUpId,
    (await followUp("Flipkart", { nextCheckAt: due })).followUpId,
    (await followUp("Meesho", { nextCheckAt: due })).followUpId,
    (await followUp("Flipkart", { nextCheckAt: due })).followUpId,
  ]
  // Only the active desktop gets ticket checks. Other test files leave their own desktops in this database, so this
  // one holds the newest live filing lease for the length of the test, and gives it up after.
  const holder = await followUp("Meesho", { isActive: false, stopReason: "ticket_resolved" })
  const job = await pool.query(
    `INSERT INTO claim_automation_jobs (claim_id, agent_id, stage, started_at, lease_expires_at)
     VALUES ($1, $2, 'processing', now() + interval '1 minute', now() + interval '1 hour') RETURNING id`,
    [holder.claimId, agentId],
  )
  const order: string[] = []
  const outcomes = ["status_read", "login_required", "error", "status_read"] as const
  try {
  for (const outcome of outcomes) {
    const lease = await leaseNextDueFollowUp(pool, AGENT, ALL)
    assert.ok(lease, "a due check is handed out")
    order.push(lease.marketplace)
    const result = await recordFollowUpResult(pool, AGENT, lease.followUpId, { outcome, statusText: outcome === "status_read" ? "SYN In Progress" : "", note: `SYN ${outcome}` }, ALL)
    assert.equal(result.isActive, true)
    assert.ok(isRunStart(result.nextCheckAt), `${outcome} is due at the start of a run`)
    const hours = (Date.parse(String(result.nextCheckAt)) - Date.now()) / 3_600_000
    if (outcome === "status_read") assert.ok(hours > 24 && hours <= 72, `a read waits its 48h interval (${hours.toFixed(1)}h)`)
    else assert.ok(hours > 0 && hours <= 31, `a blocked or failed check is due at the next run (${hours.toFixed(1)}h)`)
    assert.equal(new Date((await row(lease.followUpId)).next_check_at).toISOString(), result.nextCheckAt)
  }
  assert.deepEqual(order, ["Flipkart", "Flipkart", "Meesho", "Meesho"])
  assert.equal(await leaseNextDueFollowUp(pool, AGENT, ALL), null, "every check of the run is done; nothing repeats")
  assert.equal(ids.length, 4)
  } finally {
    await pool.query(`UPDATE claim_automation_jobs SET stage = 'completed', lease_expires_at = NULL WHERE id = $1`, [Number(job.rows[0].id)])
  }
})

test("the list puts tracked tickets first, then the finished ones newest first", { skip: skip || false }, async () => {
  const account = `SYN list order ${run}`
  // A stopped row keeps its old due time, so ordering by next_check_at put the ticket that just finished last.
  const old = await followUp("Meesho", { account, isActive: false, stopReason: "ticket_resolved", nextCheckAt: "2020-01-01T00:00:00Z", lastCheckedAt: "2020-01-02T00:00:00Z" })
  const fresh = await followUp("Meesho", { account, isActive: false, stopReason: "ticket_resolved", nextCheckAt: "2021-01-01T00:00:00Z", lastCheckedAt: "2021-01-02T00:00:00Z" })
  const later = await followUp("Meesho", { account, nextCheckAt: "2031-01-01T00:00:00Z" })
  const sooner = await followUp("Meesho", { account, nextCheckAt: "2030-01-01T00:00:00Z" })
  const { rows } = await listFollowUps(pool, ALL, { search: account })
  assert.deepEqual(rows.map((r) => r.id), [sooner, later, fresh, old].map((f) => f.followUpId))
  // A settled claim sits on the Resolved tab, so the tab's count must include it.
  await followUp("Meesho", { account, isActive: false, stopReason: "claim_settled" })
  const { summary } = await listFollowUps(pool, ALL, { search: account })
  assert.equal(summary.resolved, 3)
  assert.equal(summary.stopped, 0)
})

test("start-up moves scheduled checks to the start of their run and resumes Meesho tickets the 1.3.87 timeouts stopped, once", { skip: skip || false }, async () => {
  const timeout = "Ticket read failed: Page evaluate timed out after 20s."
  const future = new Date(Date.now() + 5 * 86_400_000)
  const oldSlot = new Date(Date.UTC(future.getUTCFullYear(), future.getUTCMonth(), future.getUTCDate(), 19, 30)) // 01:00 IST
  const scheduled = await followUp("Flipkart", { nextCheckAt: oldSlot.toISOString() })
  const overdue = await followUp("Flipkart", { nextCheckAt: "2026-12-01T05:00:00Z" })
  const stopped = await followUp("Meesho", { isActive: false, stopReason: "repeated_errors", errorStreak: 3, lastNote: timeout, lastCheckedAt: "2026-12-13T20:00:00Z" })
  const streak = await followUp("Meesho", { nextCheckAt: oldSlot.toISOString(), errorStreak: 2, lastNote: timeout, lastCheckedAt: "2026-12-13T20:05:00Z" })
  const afterFix = await followUp("Meesho", { isActive: false, stopReason: "repeated_errors", errorStreak: 3, lastNote: timeout, lastCheckedAt: "2026-12-15T20:00:00Z" })
  const otherMarketplace = await followUp("Flipkart", { isActive: false, stopReason: "repeated_errors", errorStreak: 3, lastNote: timeout, lastCheckedAt: "2026-12-13T20:00:00Z" })
  const settled = await followUp("Meesho", { isActive: false, stopReason: "repeated_errors", errorStreak: 3, lastNote: timeout, lastCheckedAt: "2026-12-13T20:00:00Z", claimStatus: "approved" })

  await enrollUntrackedClaims(pool)

  const moved = await row(scheduled.followUpId)
  assert.equal(new Date(moved.next_check_at).toISOString(), new Date(oldSlot.getTime() - 2 * 3_600_000).toISOString(), "01:00 IST moves to 23:00 IST the evening before")
  assert.equal(new Date((await row(overdue.followUpId)).next_check_at).toISOString(), "2026-12-01T05:00:00.000Z", "an overdue check stays due")

  const resumed = await row(stopped.followUpId)
  assert.equal(resumed.is_active, true)
  assert.equal(resumed.stage, "scheduled")
  assert.equal(resumed.stop_reason, "")
  assert.equal(resumed.error_streak, 0)
  assert.ok(isRunStart(resumed.next_check_at), "a resumed ticket is due at the next run")
  const cleared = await row(streak.followUpId)
  assert.equal(cleared.error_streak, 0)
  assert.equal(cleared.is_active, true)
  for (const open of [afterFix, otherMarketplace]) {
    const r = await row(open.followUpId)
    assert.equal(r.is_active, true, "an open claim's ticket is not left dropped")
    assert.equal(r.error_streak, 3, "its next failed read makes it weekly, not nightly")
  }
  const closed = await row(settled.followUpId)
  assert.equal(closed.is_active, false, "a closed claim stays stopped")
  const audit = await pool.query(
    `SELECT action, details FROM register_audit_log WHERE action IN ('claim.follow_up_rearm', 'claim.follow_up_realign') AND entity_id = 'startup' ORDER BY id`,
  )
  const rearm = audit.rows.find((r) => String(r.details?.reason || "").includes("1.3.87"))
  assert.deepEqual([...rearm?.details.claimIds].sort(), [stopped.claimId, streak.claimId].sort())
  assert.ok(audit.rows.some((r) => r.action === "claim.follow_up_realign"))

  // Running it again changes nothing.
  const before = audit.rows.length
  await enrollUntrackedClaims(pool)
  const again = await pool.query(
    `SELECT count(*)::int AS n FROM register_audit_log WHERE action IN ('claim.follow_up_rearm', 'claim.follow_up_realign') AND entity_id = 'startup'`,
  )
  assert.equal(again.rows[0].n, before)
  assert.equal(new Date((await row(scheduled.followUpId)).next_check_at).toISOString(), new Date(moved.next_check_at).toISOString())
})

/** Hands the follow-up to this test's desktop, as leaseNextDueFollowUp would. */
const leaseTo = (followUpId: number) => pool.query(
  `UPDATE claim_automation_follow_ups SET stage = 'leased', agent_id = $2, lease_expires_at = now() + interval '10 minutes' WHERE id = $1`,
  [followUpId, agentId],
)

test("a third failed read of an open claim's ticket keeps it tracked, checked weekly", { skip: skip || false }, async () => {
  const open = await followUp("Meesho", { errorStreak: 2 })
  await leaseTo(open.followUpId)
  const result = await recordFollowUpResult(pool, AGENT, open.followUpId, { outcome: "not_found", note: "SYN not listed" }, ALL)
  assert.equal(result.isActive, true)
  assert.equal(result.stopReason, "")
  assert.ok((Date.parse(String(result.nextCheckAt)) - Date.now()) / 86_400_000 > 6, "due in about a week")
})

test("a Flipkart claim filed without its Incident ID is looked up and recorded when it is read", { skip: skip || false }, async () => {
  // A job at Submit, with no follow-up yet; the desktop then reports it could not read the ticket.
  const filed = await followUp("Flipkart", { claimStatus: "processing" })
  await pool.query(`DELETE FROM claim_automation_follow_ups WHERE id = $1`, [filed.followUpId])
  const jobId = Number((await pool.query(
    `INSERT INTO claim_automation_jobs (claim_id, stage, checkpoint) VALUES ($1, 'submitting', 'submitting_clicked') RETURNING id`,
    [filed.claimId],
  )).rows[0].id)
  const task = Number((await pool.query(
    `INSERT INTO operator_tasks (marketplace_id, claim_id, kind, title, source)
     VALUES ($1, $2, 'operator_action', 'SYN record the Incident ID', 'worker') RETURNING id`,
    [marketplaceIds.Flipkart, filed.claimId],
  )).rows[0].id)
  const followUpRow = async () => (await pool.query(`SELECT * FROM claim_automation_follow_ups WHERE claim_id = $1`, [filed.claimId])).rows[0]
  const claimStatus = async () => (await pool.query(`SELECT status FROM claims WHERE id = $1`, [filed.claimId])).rows[0].status

  await updateJobProgress(pool, jobId, { stage: "manual_intervention_required", checkpoint: "ticket_id_missing", manualActionReason: "SYN no ticket" })
  let tracked = await followUpRow()
  assert.equal(tracked.marketplace_claim_id, `CLM-${filed.claimId}`)
  assert.ok(Date.parse(tracked.next_check_at) - Date.now() > 25 * 60_000, "first looked up half an hour later")
  // Claims already in this state when the server starts are enrolled the same way.
  await pool.query(`DELETE FROM claim_automation_follow_ups WHERE claim_id = $1`, [filed.claimId])
  await enrollUntrackedClaims(pool)
  tracked = await followUpRow()
  assert.equal(tracked.marketplace_claim_id, `CLM-${filed.claimId}`)
  assert.equal(tracked.is_active, true)
  assert.ok(Date.parse(tracked.next_check_at) <= Date.now(), "due at once, not moved to the nightly run")
  // A lookup that gave up stays stopped over a restart, and comes back when the desktop reports a fresh stop.
  await pool.query(`UPDATE claim_automation_follow_ups SET is_active = false, stop_reason = 'max_checks_reached' WHERE claim_id = $1`, [filed.claimId])
  await enrollUntrackedClaims(pool)
  assert.equal((await followUpRow()).is_active, false)
  await updateJobProgress(pool, jobId, { stage: "manual_intervention_required", checkpoint: "ticket_id_missing", manualActionReason: "SYN no ticket again" })
  tracked = await followUpRow()
  assert.deepEqual([tracked.is_active, tracked.stop_reason, tracked.check_count], [true, "", 0])

  // Found on the SPF Claims page but no Incident ID yet: a miss, and the claim is not moved.
  await leaseTo(Number(tracked.id))
  await recordFollowUpResult(pool, AGENT, Number(tracked.id), { outcome: "status_read", statusText: "SYN Approved" }, ALL)
  tracked = await followUpRow()
  assert.equal(tracked.is_active, true)
  assert.equal(tracked.error_streak, 1)
  assert.equal(await claimStatus(), "manual_action_required")

  const incidentId = `IN${String(Date.now()).padStart(20, "0")}`
  await leaseTo(Number(tracked.id))
  await recordFollowUpResult(pool, AGENT, Number(tracked.id), { outcome: "status_read", statusText: "SYN In Progress", incidentId }, ALL)
  assert.equal(await claimStatus(), "submitted")
  tracked = await followUpRow()
  assert.equal(tracked.marketplace_claim_id, incidentId)
  assert.equal(tracked.is_active, true)
  assert.equal(tracked.error_streak, 0)
  assert.ok(Date.parse(tracked.next_check_at) <= Date.now(), "read again at once, for a ticket already decided")
  const job = (await pool.query(`SELECT stage, marketplace_claim_id FROM claim_automation_jobs WHERE id = $1`, [jobId])).rows[0]
  assert.deepEqual([job.stage, job.marketplace_claim_id], ["completed", incidentId])
  assert.equal((await pool.query(`SELECT status FROM operator_tasks WHERE id = $1`, [task])).rows[0].status, "resolved")
})

test("a reclaimed claim's lookup replaces the old ticket's follow-up, never takes the old ticket, and survives a failed save", { skip: skip || false }, async () => {
  const oldTicket = `IN${String(Date.now() - 1).padStart(20, "0")}`
  const filed = await followUp("Flipkart", { claimStatus: "manual_action_required", isActive: false, stopReason: "ticket_resolved" })
  await pool.query(`UPDATE claim_automation_follow_ups SET marketplace_claim_id = $2 WHERE id = $1`, [filed.followUpId, oldTicket])
  await pool.query(`UPDATE claims SET remarks = $2 WHERE id = $1`, [filed.claimId, `Marketplace Claim ID: ${oldTicket}`])
  await pool.query(
    `INSERT INTO claim_automation_jobs (claim_id, stage, checkpoint) VALUES ($1, 'manual_intervention_required', 'submitting_clicked')`,
    [filed.claimId],
  )

  await enrollUntrackedClaims(pool)
  let tracked = await row(filed.followUpId)
  assert.equal(tracked.marketplace_claim_id, `CLM-${filed.claimId}`)
  assert.equal(tracked.is_active, true)

  await leaseTo(filed.followUpId)
  await recordFollowUpResult(pool, AGENT, filed.followUpId, { outcome: "status_read", statusText: "SYN Rejected", incidentId: oldTicket }, ALL)
  tracked = await row(filed.followUpId)
  assert.equal(tracked.error_streak, 1, "the earlier filing's ticket is a miss")

  // Saving fails (another job already holds a different ticket): the lookup must stay to be tried again.
  await pool.query(
    `INSERT INTO claim_automation_jobs (claim_id, stage, marketplace_claim_id) VALUES ($1, 'completed', 'SYN-OTHER')`,
    [filed.claimId],
  )
  await pool.query(`UPDATE claim_automation_follow_ups SET job_id = (SELECT min(id) FROM claim_automation_jobs WHERE claim_id = $2) WHERE id = $1`, [filed.followUpId, filed.claimId])
  await leaseTo(filed.followUpId)
  const incidentId = `IN${String(Date.now()).padStart(20, "0")}`
  await assert.rejects(recordFollowUpResult(pool, AGENT, filed.followUpId, { outcome: "status_read", statusText: "Approved", incidentId }, ALL), /different ticket/)
  tracked = await row(filed.followUpId)
  assert.deepEqual([tracked.is_active, tracked.stop_reason], [true, ""])
})

test("old needs-review tasks close once the ticket is read or the claim is decided, and hand-actions stay", { skip: skip || false }, async () => {
  const task = async (claimId: number, title: string) => Number((await pool.query(
    `INSERT INTO operator_tasks (marketplace_id, claim_id, kind, title, source, updated_at)
     VALUES ($1, $2, 'tracking_failure', $3, 'worker', now() - interval '1 day') RETURNING id`,
    [marketplaceIds.Meesho, claimId, title],
  )).rows[0].id)
  const status = async (id: number) => (await pool.query(`SELECT status FROM operator_tasks WHERE id = $1`, [id])).rows[0].status

  const open = await followUp("Meesho")
  const decided = await followUp("Meesho", { claimStatus: "approved", isActive: false, stopReason: "ticket_resolved" })
  const waiting = await task(open.claimId, "SYN Meesho: not_found needs review")
  const byHand = await task(open.claimId, "SYN record this by hand")
  const moot = await task(decided.claimId, "SYN Meesho: error needs review")
  await enrollUntrackedClaims(pool)
  assert.deepEqual([await status(waiting), await status(moot)], ["open", "resolved"])

  await leaseTo(open.followUpId)
  await recordFollowUpResult(pool, AGENT, open.followUpId, { outcome: "status_read", statusText: "SYN In Progress" }, ALL)
  assert.deepEqual([await status(waiting), await status(byHand)], ["resolved", "open"])
})

/** A fake Realtime Database: the tree, and every call the server made to it. */
function fakeFirebase(tree: Record<string, any> = {}) {
  const calls: Array<{ method: string; url: string; auth: string }> = []
  const deps = {
    access: async () => ({ databaseUrl: "https://syn-db.example", accessToken: "SYN-server-token" }),
    fetchFn: (async (url: string, init: RequestInit = {}) => {
      const method = String(init.method || "GET")
      calls.push({ method, url, auth: String((init.headers as Record<string, string>)?.authorization || "") })
      const parts = url.replace("https://syn-db.example/claim-tracking", "").replace(/\.json$/, "").split("/").filter(Boolean)
      if (method === "GET") return new Response(JSON.stringify(tree), { status: 200 })
      let node: any = tree
      for (const p of parts.slice(0, -1)) node = node[p] ??= {}
      if (method === "PUT") node[parts[parts.length - 1]] = JSON.parse(String(init.body))
      else delete node[parts[parts.length - 1]]
      return new Response("null", { status: 200 })
    }) as unknown as typeof fetch,
  }
  return { tree, calls, deps }
}

test("the tracking backup is written and read at the server's own path, inside the agent's account scope only", { skip: skip || false }, async () => {
  const meesho = await followUp("Meesho", { account: "SYN Meesho.Acct" })
  const flipkart = await followUp("Flipkart")
  const stopped = await followUp("Flipkart", { isActive: false, stopReason: "ticket_resolved" })
  const flipkartOnly = { all: false, marketplaceIds: [marketplaceIds.Flipkart] }
  const firebase = fakeFirebase()
  const entry = { status: "under_review", statusText: "SYN In Progress", replies: [] }

  assert.equal(await writeTrackingEntry(pool, ALL, meesho.followUpId, entry, firebase.deps), true)
  const path = trackingKey("Meesho", "SYN Meesho.Acct", meesho.claimId)
  assert.equal(path, `meesho/syn-meesho-acct/${meesho.claimId}`)
  assert.equal(firebase.calls[0].url, `https://syn-db.example/claim-tracking/${path}.json`, "the path comes from the follow-up row, not the desktop")
  assert.equal(firebase.calls[0].auth, "Bearer SYN-server-token")
  assert.equal(firebase.tree.meesho["syn-meesho-acct"][String(meesho.claimId)].followUpId, meesho.followUpId)
  assert.equal(await writeTrackingEntry(pool, ALL, flipkart.followUpId, entry, firebase.deps), true)
  assert.equal(await writeTrackingEntry(pool, ALL, stopped.followUpId, entry, firebase.deps), false, "a ticket no longer tracked is not written")
  await assert.rejects(() => writeTrackingEntry(pool, flipkartOnly, meesho.followUpId, entry, firebase.deps), /not found/i, "another account's ticket cannot be written")
  await assert.rejects(() => deleteTrackingEntry(pool, flipkartOnly, meesho.followUpId, firebase.deps), /not found/i, "or deleted")
  await assert.rejects(() => writeTrackingEntry(pool, ALL, meesho.followUpId, [1, 2], firebase.deps), /object/)

  // A copy left at the Meesho ticket's old path (its account name changed) is deleted on read, not shown.
  firebase.tree.meesho.default = { [String(meesho.claimId)]: { status: "SYN-old path" } }
  // A stale copy of a stopped ticket, and a copy at a path no follow-up has.
  firebase.tree.flipkart[trackingKey("Flipkart", "SYN Flipkart account", stopped.claimId).split("/")[1]][String(stopped.claimId)] = { status: "approved" }
  firebase.tree.amazon = { "syn-other": { "1": { status: "under_review" } } }
  const all = await readTrackingBackup(pool, ALL, firebase.deps)
  assert.ok(all.activeFollowUpIds.includes(meesho.followUpId) && all.activeFollowUpIds.includes(flipkart.followUpId))
  assert.ok(!all.activeFollowUpIds.includes(stopped.followUpId))
  assert.ok(all.entries?.[String(meesho.followUpId)] && all.entries?.[String(flipkart.followUpId)])
  assert.ok(all.entries?.[String(stopped.followUpId)], "a stopped ticket's copy is shown so the desktop deletes it")
  assert.equal(Object.values(all.entries ?? {}).some((e: any) => e.status === "under_review" && !e.followUpId), false, "a copy at no follow-up's path is never shown")
  assert.equal((all.entries?.[String(meesho.followUpId)] as any).status, "under_review", "the current path's copy counts")
  assert.equal(firebase.tree.meesho.default[String(meesho.claimId)], undefined, "the old path's copy is gone")

  const scoped = await readTrackingBackup(pool, flipkartOnly, firebase.deps)
  assert.equal(scoped.entries?.[String(meesho.followUpId)], undefined, "another account's copy is never shown")
  assert.ok(!scoped.activeFollowUpIds.includes(meesho.followUpId))
  assert.deepEqual(await readTrackingBackup(pool, { all: false, marketplaceIds: [] }, firebase.deps).then((r) => [r.activeFollowUpIds, r.entries]), [[], {}])

  await deleteTrackingEntry(pool, flipkartOnly, stopped.followUpId, firebase.deps)
  assert.equal(firebase.tree.flipkart["syn-flipkart-account"][String(stopped.claimId)], undefined)
})

test("an unreadable backup still gives the tracked list, and no Firebase means a clear error", { skip: skip || false }, async () => {
  const tracked = await followUp("Meesho")
  const broken = { ...fakeFirebase().deps, fetchFn: (async () => new Response("{not json", { status: 200 })) as unknown as typeof fetch }
  const read = await readTrackingBackup(pool, ALL, broken)
  assert.equal(read.entries, null, "a body that does not parse is a failed read, never an empty backup")
  assert.match(read.error, /not JSON/)
  assert.ok(read.activeFollowUpIds.includes(tracked.followUpId))
  const failing = { access: async () => { throw new Error("SYN-google down") } }
  assert.match((await readTrackingBackup(pool, ALL, failing)).error, /token could not be obtained/)
  const none = { access: async () => null }
  assert.match((await readTrackingBackup(pool, ALL, none)).error, /not configured/)
  await assert.rejects(() => writeTrackingEntry(pool, ALL, tracked.followUpId, { status: "x" }, none), /not configured/)
})
