// Database checks for the server side of the claim agent (server/claim-agent/store.ts): the bridge the desktop engine
// reads undecided ticket readings from and posts decisions to. They run only when TEST_DATABASE_URL points to a
// dedicated database whose name contains "test"; otherwise every check is skipped. All values start with SYN.
//
// What these checks cover, against a real PostgreSQL:
//  - An undecided reading is handed out with its claim record, approved procedures, similar settled cases, the
//    budget and today's spend; an agent whose scope lacks the account sees none of it. Its evidence is counted from
//    claim_media by kind: active files and files purged after filing count, files replaced before filing do not.
//  - A posted model reply stores the decision, the model and the cost; its usage row carries the claim id taken from
//    the database (not the body) and the agent run is logged as a desktop run. A second post for the same reading is
//    ignored, adds no usage row, and the reading is no longer handed out.
//  - A later "approved" reading closes the ticket and stamps "approved" on the earlier reply draft.
//  - A hand-off asking for a retry is handed out again once due, and the appeal then replaces it on the same row. The
//    appeal is not stamped "rejected" by its own post or by a repeated one.
//  - A post for a follow-up outside the agent's scope is refused (404); a reading that does not exist yet, 409; a
//    reading a newer one replaced is ignored and stores nothing.
//  - The console read is scoped: a user with no account sees no decision.
//  - The one-time re-queue in schema-claim-agent.sql hands the server agent's blind "operator" decisions out again,
//    leaves a desktop decision alone, and does not fire again once the desktop has decided.
// The decide step itself runs in the desktop engine and is tested in desktop-agent/claim-agent.test.ts.
import { after, before, test } from "node:test"
import assert from "node:assert/strict"
import pg from "pg"
import { applySchema, connectionSettingsFor } from "../db.js"
import { ensureReferenceData } from "../reference-data.js"
import { latestAgentDecision, listUndecidedTickets, pendingBatch, storeDecision } from "../claim-agent/store.js"
import { ServiceError } from "../register-service.js"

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

let pool: pg.Pool
let meeshoId = 0
let userId = 0
const ALL = { all: true } as const

// What the desktop posts for a reading; the usage row is one model call.
const post = (followUpId: number, checkCount: number, over: Record<string, unknown> = {}) => ({
  followUpId, checkCount, statusText: "SYN text", normalizedStatus: "under_review", action: "wait", decidedBy: "rules",
  draftText: "", rationale: "SYN rationale", missing: [], similarClaimIds: [], procedureIds: [], provider: "", model: "",
  costUsd: 0, retry: false, task: "", fallback: false, usage: [], ...over,
})
const modelReply = {
  action: "reply", decidedBy: "model", task: "reply", draftText: "SYN draft: the unboxing video and photos are attached for your review.",
  provider: "deepseek", model: "deepseek-flash", costUsd: 0.000228, procedureIds: [], similarClaimIds: [],
  usage: [{ provider: "deepseek", model: "deepseek-flash", task: "reply", ok: true, errorCategory: "", inputTokens: 1200, outputTokens: 80, cachedTokens: 0, latencyMs: 5, estimatedUsd: 0.000228, pricingProvenance: "SYN" }],
}

const undecided = async (followUpId: number) => (await listUndecidedTickets(pool, ALL, 1000)).some((t) => t.followUpId === followUpId)

let ticketSeq = 0

async function ticket(label: string, readings: Array<{ text: string; normalized: string }>): Promise<{ claimId: number; followUpId: number }> {
  const courier = await pool.query(`INSERT INTO couriers (name) VALUES ($1) RETURNING id`, [`SYN-${run}-${label}-C`])
  const er = await pool.query(
    `INSERT INTO expected_returns (tracking_id, marketplace_id, order_number, courier_id, return_type, matched_from)
     VALUES ($1, $2, $3, $4, 'Customer Return', 'SYN') RETURNING id`,
    [`SYN-${run}-${label}-AWB`, meeshoId, `SYN-${run}-${label}-ORD`, Number(courier.rows[0].id)],
  )
  const scan = await pool.query(
    `INSERT INTO receipt_scans (expected_return_id, scanned_by, scanned_time_label, outcome, issue_label, status)
     VALUES ($1, $2, 'SYN', 'clear', '', 'Clear') RETURNING id`,
    [Number(er.rows[0].id), userId],
  )
  const claim = await pool.query(
    `INSERT INTO claims (receipt_scan_id, marketplace_id, claim_reason, created_by, status)
     VALUES ($1, $2, 'SYN damaged return', $3, 'submitted') RETURNING id`,
    [Number(scan.rows[0].id), meeshoId, userId],
  )
  const history = readings.map((r, i) => ({ at: new Date(Date.now() - (readings.length - i) * 1000).toISOString(), outcome: "status_read", statusText: r.text, normalizedStatus: r.normalized }))
  const followUp = await pool.query(
    `INSERT INTO claim_automation_follow_ups (claim_id, marketplace_id, marketplace_claim_id, check_count, last_checked_at, history)
     VALUES ($1, $2, $3, $4, '2000-01-01T00:00:00Z'::timestamptz + make_interval(secs => $6), $5::jsonb) RETURNING id`,
    [Number(claim.rows[0].id), meeshoId, `SYN-${run}-T-${label}`, readings.length, JSON.stringify(history), ++ticketSeq],
  )
  return { claimId: Number(claim.rows[0].id), followUpId: Number(followUp.rows[0].id) }
}

async function decisions(followUpId: number): Promise<Array<Record<string, any>>> {
  return (await pool.query(`SELECT * FROM claim_agent_decisions WHERE follow_up_id = $1 ORDER BY id`, [followUpId])).rows
}

async function addReading(followUpId: number, text: string, normalized: string): Promise<void> {
  await pool.query(
    `UPDATE claim_automation_follow_ups SET check_count = check_count + 1, last_checked_at = now(),
       history = history || $2::jsonb WHERE id = $1`,
    [followUpId, JSON.stringify([{ at: new Date().toISOString(), outcome: "status_read", statusText: text, normalizedStatus: normalized }])],
  )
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
     VALUES ('SA', $1, $2, 'SYN-HASH', 'Supervisor', 'Supervisor', true) RETURNING id`,
    [`SYN agent user ${run}`, `syn-agent-${run}@example.test`],
  )
  userId = Number(user.rows[0].id)
})

after(async () => {
  if (pool) await pool.end()
})

test("an undecided reading is handed out with its memory, budget and spend, inside the agent's scope only", { skip: skip || false }, async () => {
  const { claimId, followUpId } = await ticket("PEND", [{ text: "Action Required: please share the unboxing video", normalized: "under_review" }])
  const media = (fieldKey: string, isActive: boolean, purged: boolean) => pool.query(
    `INSERT INTO claim_media (claim_id, field_key, storage_object_path, uploaded_by, is_active, purged_at)
     VALUES ($1, $2, $3, $4, $5, CASE WHEN $6 THEN now() END)`,
    [claimId, fieldKey, `SYN/${run}/${fieldKey}/${Math.random()}`, userId, isActive, purged],
  )
  await media("photo", true, false)
  await media("photo", true, false)
  await media("unboxing_video", false, true)
  await media("invoice", false, false)
  const batch = await pendingBatch(pool, ALL, 20)
  const mine = batch.tickets.find((t) => t.followUpId === followUpId)
  assert.ok(mine, "the reading is handed out")
  assert.equal(mine.claimId, claimId)
  assert.equal(mine.marketplace, "Meesho")
  assert.equal(mine.statusText, "Action Required: please share the unboxing video")
  assert.equal(mine.evidence, "photo x2, unboxing_video x1", "active and purged files count; a replaced file does not")
  assert.ok(Array.isArray(mine.procedures) && Array.isArray(mine.cases))
  assert.equal(typeof batch.budget.dailyUsd, "number")
  assert.equal(typeof batch.spent.day, "number")
  assert.equal((await pendingBatch(pool, { all: false, marketplaceIds: [] }, 20)).tickets.length, 0)
  await storeDecision(pool, ALL, post(followUpId, 1))
})

test("a model reply is stored with its cost, usage carries the database claim id, a second post is ignored", { skip: skip || false }, async () => {
  const { claimId, followUpId } = await ticket("REPLY", [{ text: "Action Required: please share the unboxing video", normalized: "under_review" }])
  const first = await storeDecision(pool, ALL, post(followUpId, 1, { ...modelReply, claimId: 999999 }))
  assert.equal(first.saved, true)
  assert.equal(first.marketplaceId, meeshoId)
  const rows = await decisions(followUpId)
  assert.equal(rows.length, 1)
  assert.deepEqual([rows[0].action, rows[0].decided_by, rows[0].model, rows[0].claim_id], ["reply", "model", "deepseek-flash", claimId])
  assert.match(rows[0].draft_text, /^SYN draft/)
  assert.ok(Number(rows[0].cost_usd) > 0)
  const usage = await pool.query(`SELECT ok, task, estimated_usd FROM ai_provider_usage WHERE claim_id = $1`, [claimId])
  assert.equal(usage.rows.length, 1)
  assert.deepEqual([usage.rows[0].task, usage.rows[0].ok], ["claim-agent:reply", true])
  const runs = await pool.query(`SELECT stage, agent_function, approval FROM ai_agent_runs WHERE claim_id = $1`, [claimId])
  assert.deepEqual(runs.rows.map((r) => [r.stage, r.agent_function, r.approval]), [["desktop", "claim-agent:reply", "pending"]])

  assert.equal((await storeDecision(pool, ALL, post(followUpId, 1, modelReply))).saved, false, "one decision per reading")
  assert.equal((await decisions(followUpId))[0].action, "reply")
  const usageAfterRepeat = await pool.query(`SELECT count(*)::int AS n FROM ai_provider_usage WHERE claim_id = $1`, [claimId])
  assert.equal(usageAfterRepeat.rows[0].n, 1, "a repeated post counts its model calls once")
  assert.equal(await undecided(followUpId), false)

  // The ticket later reads approved: the close is stored and the reply draft gets the outcome.
  await addReading(followUpId, "Claim approved", "approved")
  assert.equal(await undecided(followUpId), true)
  await storeDecision(pool, ALL, post(followUpId, 2, { action: "close", normalizedStatus: "approved", statusText: "Claim approved" }))
  const after = await decisions(followUpId)
  assert.deepEqual(after.map((r) => r.action), ["reply", "close"])
  assert.equal(after[0].outcome, "approved")
  assert.equal(after[1].outcome, "", "the close itself carries no draft outcome")
})

test("a reply drafted for an earlier reading rides along with the next reading, so the same request is drafted once", { skip: skip || false }, async () => {
  const asked = "Action Required: please share the unboxing video"
  const { followUpId } = await ticket("REPEAT", [{ text: asked, normalized: "under_review" }])
  const first = (await listUndecidedTickets(pool, ALL, 1000)).find((t) => t.followUpId === followUpId)
  assert.equal(first?.lastDraft, null, "no earlier draft on the first reading")
  await storeDecision(pool, ALL, post(followUpId, 1, { ...modelReply, statusText: asked, usage: [] }))
  await addReading(followUpId, asked, "under_review")
  const second = (await listUndecidedTickets(pool, ALL, 1000)).find((t) => t.followUpId === followUpId)
  assert.equal(second?.lastDraft?.statusText, asked)
  assert.equal(second?.lastDraft?.action, "reply")
  assert.equal(second?.lastDraft?.draftText, modelReply.draftText)
  assert.ok(second?.lastDraft?.at)
  // The ticket read something else in between, then asked again: the earlier draft is not handed back.
  await storeDecision(pool, ALL, post(followUpId, 2, { ...modelReply, statusText: asked, usage: [] }))
  await addReading(followUpId, "Under review", "under_review")
  await storeDecision(pool, ALL, post(followUpId, 3, { statusText: "Under review" }))
  await addReading(followUpId, asked, "under_review")
  const reasked = (await listUndecidedTickets(pool, ALL, 1000)).find((t) => t.followUpId === followUpId)
  assert.equal(reasked?.lastDraft, null, "a request asked again after a different reading is drafted anew")
})

test("a hand-off to a person opens one task for the claim; other decisions open none", { skip: skip || false }, async () => {
  const { claimId, followUpId } = await ticket("HANDOFF", [{ text: "SYN wording no rule knows", normalized: "unknown" }])
  const openTasks = async () => (await pool.query(`SELECT id, title, note, kind FROM operator_tasks WHERE claim_id = $1 AND status = 'open' AND title LIKE '%needs a person'`, [claimId])).rows
  // Another open task of the same kind for this claim must keep its own title.
  const other = await pool.query(
    `INSERT INTO operator_tasks (claim_id, marketplace_id, kind, title, note, status, source, history)
     VALUES ($1, $2, 'operator_action', 'SYN-Meesho: claim is filed; record its ticket', '', 'open', 'worker', '[]'::jsonb) RETURNING id`,
    [claimId, meeshoId],
  )
  await storeDecision(pool, ALL, post(followUpId, 1, { action: "operator", task: "classify", retry: true, rationale: "SYN no draft: meta: no answer within 90 s.", missing: ["SYN invoice copy"] }))
  const first = await openTasks()
  assert.equal(first.length, 1)
  assert.equal(first[0].kind, "operator_action")
  assert.equal(first[0].title, `Meesho: ticket for claim #${claimId} needs a person`)
  assert.match(first[0].note, /no answer within 90 s.*Missing: SYN invoice copy/)
  // The hourly retry hands it to a person again: still one task.
  await pool.query(`UPDATE claim_agent_decisions SET retry_at = now() - interval '1 second' WHERE follow_up_id = $1`, [followUpId])
  await storeDecision(pool, ALL, post(followUpId, 1, { action: "operator", task: "classify", retry: true, rationale: "SYN still no draft" }))
  assert.equal((await openTasks()).length, 1)
  assert.equal((await openTasks())[0].note, "SYN still no draft", "the latest reason replaces the earlier one")
  const kept = await pool.query(`SELECT title, status FROM operator_tasks WHERE id = $1`, [Number(other.rows[0].id)])
  assert.deepEqual(kept.rows[0], { title: "SYN-Meesho: claim is filed; record its ticket", status: "open" }, "the other task is not renamed")
  // A wait or a close opens nothing.
  const quiet = await ticket("QUIET", [{ text: "Under review", normalized: "under_review" }])
  await storeDecision(pool, ALL, post(quiet.followUpId, 1, { action: "wait" }))
  await addReading(quiet.followUpId, "Claim approved", "approved")
  await storeDecision(pool, ALL, post(quiet.followUpId, 2, { action: "close", normalizedStatus: "approved", statusText: "Claim approved" }))
  assert.equal((await pool.query(`SELECT count(*)::int AS n FROM operator_tasks WHERE claim_id = $1`, [quiet.claimId])).rows[0].n, 0)
})

test("a hand-off asking for a retry is handed out again once due, then replaced by the appeal", { skip: skip || false }, async () => {
  const { followUpId } = await ticket("RETRY", [{ text: "Rejected | Reason: SYN product not received", normalized: "rejected" }])
  await storeDecision(pool, ALL, post(followUpId, 1, { action: "operator", normalizedStatus: "rejected", task: "rejection", retry: true, rationale: "SYN no key" }))
  const [a] = await decisions(followUpId)
  assert.equal(a.action, "operator")
  assert.ok(a.retry_at, "decided again later")
  assert.equal(await undecided(followUpId), false, "not due yet")

  await pool.query(`UPDATE claim_agent_decisions SET retry_at = now() - interval '1 second' WHERE id = $1`, [a.id])
  assert.equal(await undecided(followUpId), true)
  const appeal = { ...modelReply, action: "appeal", task: "rejection", normalizedStatus: "rejected", usage: [] }
  assert.equal((await storeDecision(pool, ALL, post(followUpId, 1, appeal))).saved, true)
  assert.equal((await storeDecision(pool, ALL, post(followUpId, 1, appeal))).saved, false)
  const retried = await decisions(followUpId)
  assert.equal(retried.length, 1)
  assert.deepEqual([retried[0].action, retried[0].decided_by, retried[0].retry_at], ["appeal", "model", null])
  assert.equal(retried[0].outcome, "", "the appeal answers the rejection; it is not stamped by it")
})

test("after the ticket is corrected its first reading is decided anew, and the old ticket's drafts no longer show", { skip: skip || false }, async () => {
  const { claimId, followUpId } = await ticket("CORRECTED", [{ text: "SYN wrong ticket, reading 1", normalized: "open" }])
  for (const n of [1, 2]) {
    if (n === 2) await addReading(followUpId, "SYN wrong ticket, reading 2", "open")
    await storeDecision(pool, ALL, post(followUpId, n, { ...modelReply, draftText: `SYN draft for the wrong ticket ${n}`, usage: [] }))
  }
  assert.equal(await undecided(followUpId), false)
  // What startFollowUp does for the corrected number; then the right ticket is read for the first time.
  await pool.query("UPDATE claim_automation_follow_ups SET check_count = 0 WHERE id = $1", [followUpId])
  await addReading(followUpId, "Rejected | Reason: SYN video missing", "rejected")
  assert.equal(await undecided(followUpId), true)
  const appeal = { ...modelReply, action: "appeal", task: "rejection", normalizedStatus: "rejected", draftText: "SYN appeal for the right ticket", usage: [] }
  assert.equal((await storeDecision(pool, ALL, post(followUpId, 1, appeal))).saved, true)
  assert.equal((await storeDecision(pool, ALL, post(followUpId, 1, appeal))).saved, false, "once per reading")
  assert.equal((await latestAgentDecision(pool, ALL, claimId))!.draftText, "SYN appeal for the right ticket")
  assert.equal(await undecided(followUpId), false)
})

test("posts outside the agent's scope or for a reading that does not exist are refused", { skip: skip || false }, async () => {
  const { followUpId } = await ticket("REFUSE", [{ text: "Under review", normalized: "under_review" }])
  await assert.rejects(storeDecision(pool, { all: false, marketplaceIds: [] }, post(followUpId, 1)), (err: unknown) => err instanceof ServiceError && err.status === 404)
  await assert.rejects(storeDecision(pool, ALL, post(followUpId, 2)), (err: unknown) => err instanceof ServiceError && err.status === 409)
  await addReading(followUpId, "Claim approved", "approved")
  assert.equal((await storeDecision(pool, ALL, post(followUpId, 1))).saved, false, "a replaced reading is ignored")
  assert.equal((await decisions(followUpId)).length, 0)
  await storeDecision(pool, ALL, post(followUpId, 2, { action: "close", normalizedStatus: "approved" }))
})

test("console read is scoped to the user's accounts", { skip: skip || false }, async () => {
  const { claimId, followUpId } = await ticket("SCOPE", [{ text: "Under review", normalized: "under_review" }])
  await storeDecision(pool, ALL, post(followUpId, 1))
  assert.equal((await latestAgentDecision(pool, { all: true }, claimId))?.action, "wait")
  assert.equal(await latestAgentDecision(pool, { all: false, marketplaceIds: [] }, claimId), null)
  assert.equal((await latestAgentDecision(pool, { all: false, marketplaceIds: [meeshoId] }, claimId))?.action, "wait")
})

test("the schema re-queues the server agent's blind operator decisions once, and only those", { skip: skip || false }, async () => {
  const blind = await ticket("BLIND", [{ text: "Rejected | Reason: SYN no proof", normalized: "rejected" }])
  const desktop = await ticket("DESK", [{ text: "Rejected | Reason: SYN no proof", normalized: "rejected" }])
  for (const [t, stage] of [[blind, "server"], [desktop, "desktop"]] as const) {
    await pool.query(
      `INSERT INTO claim_agent_decisions (follow_up_id, claim_id, check_count, normalized_status, action, decided_by, provider, model, created_at)
       VALUES ($1, $2, 1, 'rejected', 'operator', 'model', 'deepseek', 'deepseek-flash', now() - interval '1 hour')`,
      [t.followUpId, t.claimId],
    )
    await pool.query(
      `INSERT INTO ai_agent_runs (claim_id, marketplace, agent_function, provider, model, stage, result, created_at)
       VALUES ($1, 'Meesho', 'claim-agent:rejection', 'deepseek', 'deepseek-flash', $2, 'operator', now() - interval '1 hour')`,
      [t.claimId, stage],
    )
  }
  await applySchema(pool)
  assert.ok((await decisions(blind.followUpId))[0].retry_at, "the server's blind decision is queued again")
  assert.equal((await decisions(desktop.followUpId))[0].retry_at, null, "a desktop decision is left alone")
  assert.equal(await undecided(blind.followUpId), true)

  // The desktop decides it again; the next start-up must not queue the new decision.
  assert.equal((await storeDecision(pool, ALL, post(blind.followUpId, 1, { ...modelReply, action: "operator", task: "rejection", normalizedStatus: "rejected", usage: [] }))).saved, true)
  await applySchema(pool)
  assert.equal((await decisions(blind.followUpId))[0].retry_at, null)
})
