// Database checks for the central claim agent (server/claim-agent). They run only when TEST_DATABASE_URL points to a
// dedicated database whose name contains "test"; otherwise every check is skipped. All values start with SYN.
//
// What these checks cover, against a real PostgreSQL:
//  - A ticket asking for proof gets a model-drafted reply; the decision, the model and the cost are stored, and the
//    model call is written to ai_provider_usage with the claim id.
//  - A second cycle decides nothing new for the same reading (one decision per reading).
//  - An "under review" reading waits without calling a model.
//  - A rejection with no provider key, or with the budget at 0, goes to a person with the reason; nothing is drafted,
//    and once the retry time passes and a key is set, the appeal replaces that hand-off.
//  - When the ticket later reads approved, the agent closes it and stamps "approved" on the earlier reply draft.
//  - The console read is scoped: a user with no account sees no decision.
import { after, before, test } from "node:test"
import assert from "node:assert/strict"
import pg from "pg"
import { applySchema, connectionSettingsFor } from "../db.js"
import { ensureReferenceData } from "../reference-data.js"
import { ProviderHealth, type ModelOption } from "../claim-agent/models.js"
import { latestAgentDecision } from "../claim-agent/store.js"
import { runAgentCycle, type AgentDeps } from "../claim-agent/worker.js"
import type { chatJson } from "../claim-agent/llm.js"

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
let chatCalls = 0

const fakeModel: ModelOption = { provider: "deepseek", model: "deepseek-flash", baseUrl: "https://syn.example.test", apiKey: "SYN-KEY" }

// Answers with the first allowed action and a draft that carries no number, so it always validates.
const fakeChat: typeof chatJson = async (_option, _system, user) => {
  chatCalls += 1
  const action = /Allowed actions: (\w+)/.exec(user)?.[1] ?? "operator"
  return {
    text: JSON.stringify({ action, draft: "SYN draft: the unboxing video and photos are attached for your review.", rationale: "SYN rationale", missing: [] }),
    usage: { inputTokens: 1200, cachedTokens: 0, outputTokens: 80 },
    latencyMs: 5,
  }
}

const deps = (over: Partial<AgentDeps["config"]> = {}): AgentDeps => ({
  db: pool,
  config: { models: [fakeModel], dailyBudgetUsd: 100, monthlyBudgetUsd: 100, batchSize: 500, ...over },
  health: new ProviderHealth(),
  chat: fakeChat,
})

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
     VALUES ($1, $2, $3, $4, now(), $5::jsonb) RETURNING id`,
    [Number(claim.rows[0].id), meeshoId, `SYN-${run}-T-${label}`, readings.length, JSON.stringify(history)],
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

test("proof request: model drafts a reply, cost and usage are stored, a second cycle adds nothing", { skip: skip || false }, async () => {
  const { claimId, followUpId } = await ticket("REPLY", [{ text: "Action Required: please share the unboxing video", normalized: "under_review" }])
  chatCalls = 0
  await runAgentCycle(deps())
  const rows = await decisions(followUpId)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].action, "reply")
  assert.equal(rows[0].decided_by, "model")
  assert.equal(rows[0].model, "deepseek-flash")
  assert.match(rows[0].draft_text, /^SYN draft/)
  assert.ok(Number(rows[0].cost_usd) > 0)
  const usage = await pool.query(`SELECT ok, task, estimated_usd FROM ai_provider_usage WHERE claim_id = $1`, [claimId])
  assert.equal(usage.rows.length, 1)
  assert.equal(usage.rows[0].task, "claim-agent:reply")
  assert.equal(usage.rows[0].ok, true)

  const before = chatCalls
  await runAgentCycle(deps())
  assert.equal((await decisions(followUpId)).length, 1)
  assert.equal(chatCalls, before, "no model call for a reading already decided")

  // The ticket later reads approved: closed by rules, and the reply draft gets the outcome.
  await addReading(followUpId, "Claim approved", "approved")
  await runAgentCycle(deps())
  const after = await decisions(followUpId)
  assert.equal(after.length, 2)
  assert.equal(after[1].action, "close")
  assert.equal(after[1].decided_by, "rules")
  assert.equal(after[0].outcome, "approved")
})

test("under review waits without a model call", { skip: skip || false }, async () => {
  const { followUpId } = await ticket("WAIT", [{ text: "Under review", normalized: "under_review" }])
  chatCalls = 0
  await runAgentCycle(deps())
  const rows = await decisions(followUpId)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].action, "wait")
  assert.equal(rows[0].cost_usd, "0")
})

test("rejection with no provider key, or a zero budget, goes to a person with the reason", { skip: skip || false }, async () => {
  const noKey = await ticket("NOKEY", [{ text: "Rejected | Reason: SYN product not received", normalized: "rejected" }])
  await runAgentCycle(deps({ models: [] }))
  const [a] = await decisions(noKey.followUpId)
  assert.equal(a.action, "operator")
  assert.match(a.rationale, /no AI provider key/)
  assert.equal(a.draft_text, "")
  assert.ok(a.retry_at, "a reading that could not get a model is decided again later")

  // Not due yet: nothing changes. Once due and a key is set, the appeal replaces the hand-off on the same row.
  await runAgentCycle(deps())
  assert.equal((await decisions(noKey.followUpId))[0].action, "operator")
  await pool.query(`UPDATE claim_agent_decisions SET retry_at = now() - interval '1 second' WHERE id = $1`, [a.id])
  await runAgentCycle(deps())
  const retried = await decisions(noKey.followUpId)
  assert.equal(retried.length, 1)
  assert.equal(retried[0].action, "appeal")
  assert.equal(retried[0].decided_by, "model")
  assert.equal(retried[0].retry_at, null)

  const broke = await ticket("BUDGET", [{ text: "Rejected | Reason: SYN product not received", normalized: "rejected" }])
  chatCalls = 0
  await runAgentCycle(deps({ dailyBudgetUsd: 0 }))
  const [b] = await decisions(broke.followUpId)
  assert.equal(b.action, "operator")
  assert.match(b.rationale, /AI budget reached/)
  assert.equal(chatCalls, 0)
})

test("console read is scoped to the user's accounts", { skip: skip || false }, async () => {
  const { claimId } = await ticket("SCOPE", [{ text: "Under review", normalized: "under_review" }])
  await runAgentCycle(deps())
  assert.equal((await latestAgentDecision(pool, { all: true }, claimId))?.action, "wait")
  assert.equal(await latestAgentDecision(pool, { all: false, marketplaceIds: [] }, claimId), null)
  assert.equal((await latestAgentDecision(pool, { all: false, marketplaceIds: [meeshoId] }, claimId))?.action, "wait")
})
