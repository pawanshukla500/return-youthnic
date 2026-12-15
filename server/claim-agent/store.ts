import type pg from "pg"
import { accountCondition, type AccountScope } from "../access.js"
import { normalizeErrorSignature } from "../ai-memory.js"
import { recordAgentRun, recordProviderUsage } from "../ai-center-store.js"
import { createTask } from "../operator-tasks.js"
import { ServiceError } from "../register-service.js"

/**
 * PostgreSQL side of the claim agent. The agent itself (rules, model calls, answer checks) runs in the desktop
 * engine on the warehouse PC (desktop-agent/src/claim-agent). The server only stores and serves: it hands out ticket
 * readings with no decision yet, inside the agent's account scope, and stores the decisions and usage rows the
 * desktop posts back. Nothing here changes a claim, a follow-up or a procedure's status.
 */

export type AgentAction = "wait" | "reply" | "appeal" | "operator" | "close"
export const AGENT_ACTIONS: readonly AgentAction[] = ["wait", "reply", "appeal", "operator", "close"]
export type AgentTask = "classify" | "reply" | "rejection"
const AGENT_TASKS: readonly AgentTask[] = ["classify", "reply", "rejection"]

export type HistoryEntry = { at?: string; outcome?: string; statusText?: string; normalizedStatus?: string }

export type ClaimContext = {
  claimId: number
  followUpId: number
  checkCount: number
  marketplace: string
  ticketId: string
  claimStatus: string
  claimReason: string
  issueLabel: string
  title: string
  description: string
  claimAmount: number
  sku: string
  dueDate: string
  evidence: string
  statusText: string
  normalizedStatus: string
  history: HistoryEntry[]
  priorAppeals: number
  /** The newest reply or appeal drafted for an earlier reading of this ticket, so the same request is drafted once. */
  lastDraft: { statusText: string; action: string; draftText: string; at: string } | null
}

export type Procedure = { id: number; title: string; steps: string[] }
export type PastCase = { claimId: number; outcome: string; issue: string; reason: string; lastTicketText: string; draft: string }

/** How long a reading that could not get a model waits before it is handed out again. */
export const RETRY_AFTER_MS = 60 * 60_000

/** Spend caps in USD, set on the server. A blank or invalid value uses the default; 0 turns model calls off. */
export function budgetFromEnv(env: NodeJS.ProcessEnv = process.env): { dailyUsd: number; monthlyUsd: number } {
  const read = (name: string, fallback: number) => {
    const raw = String(env[name] ?? "").trim()
    const value = Number(raw)
    return raw !== "" && Number.isFinite(value) && value >= 0 ? value : fallback
  }
  return { dailyUsd: read("AGENT_DAILY_BUDGET_USD", 0.5), monthlyUsd: read("AGENT_MONTHLY_BUDGET_USD", 10) }
}

/**
 * Ticket readings to decide: the latest successful reading has no decision, or its decision is waiting for a retry
 * that is due. New readings come before retries, oldest first. Only claims inside the agent's account scope.
 */
export async function listUndecidedTickets(db: pg.Pool, scope: AccountScope, limit: number): Promise<ClaimContext[]> {
  const params: unknown[] = [limit]
  const scopeCondition = accountCondition(scope, "c.marketplace_id", params)
  const res = await db.query(
    `SELECT f.id AS follow_up_id, f.claim_id, f.check_count, f.marketplace_claim_id, f.history,
            COALESCE(m.name, '') AS marketplace, c.status AS claim_status, c.claim_reason, c.claim_title,
            c.claim_description, c.marketplace_issue_label, c.claim_amount::text AS claim_amount, c.sku_snapshot,
            COALESCE(c.claim_due_date::text, '') AS claim_due_date,
            -- Evidence sent with the claim, by kind ("photo x4, unboxing_video x1"): active files, and files purged
            -- after filing (they went to the marketplace). Files replaced or removed before filing do not count.
            COALESCE((SELECT string_agg(e.field_key || ' x' || e.n, ', ' ORDER BY e.field_key)
                      FROM (SELECT field_key, count(*) AS n FROM claim_media
                            WHERE claim_id = c.id AND (is_active OR purged_at IS NOT NULL)
                            GROUP BY field_key) e), '') AS evidence,
            (SELECT count(*) FROM claim_agent_decisions d WHERE d.follow_up_id = f.id AND d.action = 'appeal')::int AS prior_appeals,
            (SELECT jsonb_build_object('statusText', d.status_text, 'action', d.action, 'draftText', d.draft_text, 'at', d.created_at)
             FROM claim_agent_decisions d
             WHERE d.follow_up_id = f.id AND d.check_count < f.check_count AND d.action IN ('reply', 'appeal') AND d.draft_text <> ''
               -- Only while the request stayed open: a different reading since means the marketplace asked again.
               AND NOT EXISTS (SELECT 1 FROM claim_agent_decisions x
                               WHERE x.follow_up_id = f.id AND x.check_count > d.check_count AND x.check_count < f.check_count
                                 AND lower(btrim(x.status_text)) <> lower(btrim(d.status_text)))
             ORDER BY d.check_count DESC LIMIT 1) AS last_draft
     FROM claim_automation_follow_ups f
     JOIN claims c ON c.id = f.claim_id
     LEFT JOIN marketplaces m ON m.id = c.marketplace_id
     LEFT JOIN claim_agent_decisions dec ON dec.follow_up_id = f.id AND dec.check_count = f.check_count
     WHERE f.check_count > 0
       AND f.history->-1->>'outcome' = 'status_read'
       -- A decision older than the latest reading belongs to a ticket that was since replaced: the count started again.
       AND (dec.id IS NULL OR dec.retry_at <= now() OR dec.created_at < f.last_checked_at)
       AND ${scopeCondition}
     ORDER BY dec.id IS NOT NULL, f.last_checked_at ASC NULLS LAST
     LIMIT $1`,
    params,
  )
  return res.rows.map((row) => {
    const history: HistoryEntry[] = Array.isArray(row.history) ? row.history : []
    const last = history[history.length - 1] ?? {}
    return {
      claimId: Number(row.claim_id),
      followUpId: Number(row.follow_up_id),
      checkCount: Number(row.check_count),
      marketplace: String(row.marketplace),
      ticketId: String(row.marketplace_claim_id || ""),
      claimStatus: String(row.claim_status || ""),
      claimReason: String(row.claim_reason || ""),
      issueLabel: String(row.marketplace_issue_label || ""),
      title: String(row.claim_title || ""),
      description: String(row.claim_description || ""),
      claimAmount: Number(row.claim_amount) || 0,
      sku: String(row.sku_snapshot || ""),
      dueDate: String(row.claim_due_date || ""),
      evidence: String(row.evidence || "").slice(0, 500),
      statusText: String(last.statusText || ""),
      normalizedStatus: String(last.normalizedStatus || "unknown"),
      history,
      priorAppeals: Number(row.prior_appeals) || 0,
      lastDraft: row.last_draft
        ? {
            statusText: String(row.last_draft.statusText || ""),
            action: String(row.last_draft.action || ""),
            draftText: String(row.last_draft.draftText || ""),
            at: String(row.last_draft.at || ""),
          }
        : null,
    }
  })
}

/** Operator-approved procedures for the marketplace, the one matching this ticket's wording first. */
export async function approvedProcedures(db: pg.Pool, marketplace: string, signature: string): Promise<Procedure[]> {
  const res = await db.query(
    `SELECT id, title, steps FROM ai_memory_procedures
     WHERE status = 'approved' AND lower(marketplace) = lower($1)
     ORDER BY (error_signature = $2) DESC, confidence DESC, success_count DESC, id DESC
     LIMIT 3`,
    [marketplace, signature],
  )
  return res.rows.map((row) => ({ id: Number(row.id), title: String(row.title), steps: Array.isArray(row.steps) ? row.steps.map(String) : [] }))
}

/** Settled claims on the same marketplace, same issue first, then by word overlap with this ticket. */
export async function similarCases(db: pg.Pool, ctx: ClaimContext): Promise<PastCase[]> {
  const res = await db.query(
    `SELECT c.id, c.status, c.claim_reason, c.marketplace_issue_label,
            COALESCE(f.history->-1->>'statusText', '') AS last_text,
            COALESCE((SELECT d.draft_text FROM claim_agent_decisions d
                      WHERE d.claim_id = c.id AND d.draft_text <> '' ORDER BY d.id DESC LIMIT 1), '') AS draft
     FROM claims c
     JOIN claim_automation_follow_ups f ON f.claim_id = c.id
     WHERE c.marketplace_id = (SELECT marketplace_id FROM claims WHERE id = $1)
       AND c.id <> $1
       AND c.status IN ('approved', 'rejected', 'paid', 'reconciled')
     ORDER BY ($2 <> '' AND c.marketplace_issue_label = $2) DESC,
              ts_rank(to_tsvector('simple', c.claim_reason || ' ' || c.marketplace_issue_label || ' ' || COALESCE(f.history->-1->>'statusText', '')),
                      replace(plainto_tsquery('simple', $3)::text, '&', '|')::tsquery) DESC,
              c.updated_at DESC
     LIMIT 4`,
    [ctx.claimId, ctx.issueLabel, `${ctx.claimReason} ${ctx.statusText}`.slice(0, 500)],
  )
  return res.rows.map((row) => ({
    claimId: Number(row.id),
    outcome: String(row.status),
    issue: String(row.marketplace_issue_label || ""),
    reason: String(row.claim_reason || ""),
    lastTicketText: String(row.last_text || ""),
    draft: String(row.draft || ""),
  }))
}

type DecisionInsert = {
  followUpId: number
  claimId: number
  checkCount: number
  statusText: string
  normalizedStatus: string
  action: AgentAction
  decidedBy: "rules" | "model"
  draftText: string
  rationale: string
  missing: string[]
  similarClaimIds: number[]
  procedureIds: number[]
  provider: string
  model: string
  costUsd: number
  /** Decide this reading again after this time (no model could be asked). Absent: final. */
  retryAt?: Date
}

/**
 * One decision per ticket reading. It replaces an earlier decision only when that one was waiting for a retry or was
 * made for a reading of a ticket that was since replaced;
 * otherwise a second writer for the same reading is ignored. Returns the row id, or 0 when ignored.
 */
async function saveDecision(db: pg.Pool, d: DecisionInsert): Promise<number> {
  const res = await db.query(
    `INSERT INTO claim_agent_decisions (follow_up_id, claim_id, check_count, status_text, normalized_status, action,
       decided_by, draft_text, rationale, missing, similar_claim_ids, procedure_ids, provider, model, cost_usd, retry_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11::integer[],$12::integer[],$13,$14,$15,$16)
     ON CONFLICT (follow_up_id, check_count) DO UPDATE SET
       status_text = EXCLUDED.status_text, normalized_status = EXCLUDED.normalized_status, action = EXCLUDED.action,
       decided_by = EXCLUDED.decided_by, draft_text = EXCLUDED.draft_text, rationale = EXCLUDED.rationale,
       missing = EXCLUDED.missing, similar_claim_ids = EXCLUDED.similar_claim_ids, procedure_ids = EXCLUDED.procedure_ids,
       provider = EXCLUDED.provider, model = EXCLUDED.model, cost_usd = EXCLUDED.cost_usd, retry_at = EXCLUDED.retry_at,
       created_at = now()
     WHERE claim_agent_decisions.retry_at IS NOT NULL
        OR claim_agent_decisions.created_at < (SELECT last_checked_at FROM claim_automation_follow_ups WHERE id = EXCLUDED.follow_up_id)
     RETURNING id`,
    [
      d.followUpId, d.claimId, d.checkCount, d.statusText.slice(0, 1000), d.normalizedStatus.slice(0, 40), d.action,
      d.decidedBy, d.draftText.slice(0, 2000), d.rationale.slice(0, 500), JSON.stringify(d.missing),
      d.similarClaimIds, d.procedureIds, d.provider, d.model, d.costUsd, d.retryAt ?? null,
    ],
  )
  return Number(res.rows[0]?.id) || 0
}

/**
 * A ticket reached a final state: stamp the outcome on the drafts written earlier for it, for later case retrieval.
 * The decision just saved for this reading is left out: an appeal drafted for a rejection is not itself rejected.
 */
async function recordDraftOutcome(db: pg.Pool, followUpId: number, outcome: string, savedId: number): Promise<void> {
  await db.query(
    `UPDATE claim_agent_decisions SET outcome = $2, outcome_at = now()
     WHERE follow_up_id = $1 AND id <> $3 AND outcome = '' AND action IN ('reply', 'appeal')`,
    [followUpId, outcome, savedId],
  )
}

/** AI spend so far today and this month, India time, across every writer of ai_provider_usage. */
export async function spentUsd(db: pg.Pool): Promise<{ day: number; month: number }> {
  const res = await db.query(
    `SELECT
       COALESCE(SUM(estimated_usd) FILTER (WHERE created_at >= date_trunc('day', now() AT TIME ZONE 'Asia/Kolkata') AT TIME ZONE 'Asia/Kolkata'), 0)::float8 AS day,
       COALESCE(SUM(estimated_usd) FILTER (WHERE created_at >= date_trunc('month', now() AT TIME ZONE 'Asia/Kolkata') AT TIME ZONE 'Asia/Kolkata'), 0)::float8 AS month
     FROM ai_provider_usage
     WHERE created_at >= now() - interval '32 days'`,
  )
  return { day: Number(res.rows[0]?.day) || 0, month: Number(res.rows[0]?.month) || 0 }
}

/** What the desktop needs for one pass: undecided readings with their memory, and the budget with today's spend. */
export async function pendingBatch(db: pg.Pool, scope: AccountScope, limit: number) {
  const tickets = await listUndecidedTickets(db, scope, Math.max(1, Math.min(20, Math.floor(limit) || 5)))
  const withMemory = await Promise.all(tickets.map(async (ctx) => ({
    ...ctx,
    procedures: await approvedProcedures(db, ctx.marketplace, normalizeErrorSignature(ctx.statusText)),
    cases: await similarCases(db, ctx),
  })))
  return { tickets: withMemory, budget: budgetFromEnv(), spent: await spentUsd(db) }
}

const FINAL_STATUSES = new Set(["approved", "paid", "reconciled", "rejected"])
const text = (value: unknown, max: number) => (typeof value === "string" ? value.trim().slice(0, max) : "")
const num = (value: unknown) => (Number.isFinite(Number(value)) ? Math.max(0, Number(value)) : 0)
const posInt = (value: unknown) => (Number.isInteger(Number(value)) && Number(value) > 0 ? Number(value) : 0)
const intList = (value: unknown) => (Array.isArray(value) ? value.map(posInt).filter((n) => n > 0).slice(0, 20) : [])

/**
 * Store one decision the desktop posted, inside the agent's scope. The follow-up must belong to a claim the agent may
 * see, and the reading must exist; the claim id always comes from the database, never from the body. A decision for
 * a reading that a newer one has replaced is ignored, so it never shows as the latest suggestion. The decision is
 * saved first (one per reading; a due retry is replaced). Only when it was saved do the rest follow: a final reading
 * stamps its outcome on earlier drafts, the model calls go to ai_provider_usage with that claim id, and a model
 * decision is logged in ai_agent_runs. So a repeated post adds nothing twice.
 * shortcut: a second desktop that decides the same reading at the same time has its model calls left out of spend;
 * one engine decides per site today. Lease readings in pendingBatch if several engines ever decide at once.
 */
export async function storeDecision(db: pg.Pool, scope: AccountScope, body: Record<string, unknown>): Promise<{ saved: boolean; marketplaceId: number }> {
  const followUpId = posInt(body.followUpId)
  const checkCount = posInt(body.checkCount)
  const action = String(body.action || "") as AgentAction
  const decidedBy = body.decidedBy === "model" ? "model" : body.decidedBy === "rules" ? "rules" : ""
  const task = String(body.task || "") as AgentTask | ""
  if (!followUpId || !checkCount) throw new ServiceError(400, "followUpId and checkCount are required.")
  if (!AGENT_ACTIONS.includes(action)) throw new ServiceError(400, "Unknown action.")
  if (!decidedBy) throw new ServiceError(400, "decidedBy must be rules or model.")
  if (task && !AGENT_TASKS.includes(task)) throw new ServiceError(400, "Unknown task.")

  const params: unknown[] = [followUpId]
  const scopeCondition = accountCondition(scope, "c.marketplace_id", params)
  const found = await db.query(
    `SELECT f.claim_id, f.check_count, c.marketplace_id, COALESCE(m.name, '') AS marketplace
     FROM claim_automation_follow_ups f
     JOIN claims c ON c.id = f.claim_id
     LEFT JOIN marketplaces m ON m.id = c.marketplace_id
     WHERE f.id = $1 AND ${scopeCondition}`,
    params,
  )
  const row = found.rows[0]
  if (!row) throw new ServiceError(404, "Follow-up not found.")
  if (checkCount > Number(row.check_count)) throw new ServiceError(409, "That ticket reading does not exist yet.")
  const marketplaceId = Number(row.marketplace_id)
  if (checkCount < Number(row.check_count)) return { saved: false, marketplaceId }
  const claimId = Number(row.claim_id)

  const normalizedStatus = text(body.normalizedStatus, 40)
  const missing = Array.isArray(body.missing) ? body.missing.map((m) => text(m, 200)).filter(Boolean).slice(0, 10) : []
  const similarClaimIds = intList(body.similarClaimIds)
  const procedureIds = intList(body.procedureIds)
  const draftText = action === "reply" || action === "appeal" ? text(body.draftText, 2000) : ""
  const provider = decidedBy === "model" ? text(body.provider, 40) : ""
  const model = decidedBy === "model" ? text(body.model, 120) : ""
  // A hand-off to a person becomes one open task for the claim (a later hand-off reuses it, with the newer reason), so
  // someone is told to look: unclear wording, no model answer, or a ticket rejected again after two appeal drafts.
  // Filed before the decision is saved: if it fails, nothing is saved and the next pass decides and files again.
  if (action === "operator") {
    const missingNote = missing.length ? ` Missing: ${missing.join("; ")}.` : ""
    await createTask(db, scope, {
      claimId, kind: "operator_action", source: "worker", dedupeOnTitle: true,
      title: `${String(row.marketplace) || "Marketplace"}: ticket for claim #${claimId} needs a person`,
      note: `${text(body.rationale, 400)}${missingNote}`.slice(0, 500),
    })
  }
  const savedId = await saveDecision(db, {
    followUpId, claimId, checkCount, statusText: text(body.statusText, 1000), normalizedStatus, action, decidedBy,
    draftText, rationale: text(body.rationale, 500), missing, similarClaimIds, procedureIds, provider, model,
    costUsd: decidedBy === "model" ? num(body.costUsd) : 0,
    retryAt: body.retry === true ? new Date(Date.now() + RETRY_AFTER_MS) : undefined,
  })
  if (!savedId) return { saved: false, marketplaceId }

  if (FINAL_STATUSES.has(normalizedStatus)) await recordDraftOutcome(db, followUpId, normalizedStatus, savedId)
  const usage = Array.isArray(body.usage) ? body.usage.slice(0, 5) : []
  for (const raw of usage) {
    const u = (raw ?? {}) as Record<string, unknown>
    const usageTask = AGENT_TASKS.includes(u.task as AgentTask) ? String(u.task) : task || "classify"
    await recordProviderUsage(db, {
      provider: text(u.provider, 40), model: text(u.model, 120), task: `claim-agent:${usageTask}`, ok: u.ok === true,
      errorCategory: text(u.errorCategory, 40), inputTokens: num(u.inputTokens), outputTokens: num(u.outputTokens),
      cachedTokens: num(u.cachedTokens), reasoningTokens: 0, latencyMs: num(u.latencyMs), estimatedUsd: num(u.estimatedUsd),
      pricingProvenance: text(u.pricingProvenance, 300), claimId,
    })
  }
  if (decidedBy === "model") {
    await recordAgentRun(db, {
      claimId, marketplace: String(row.marketplace), agentFunction: `claim-agent:${task || "classify"}`, provider, model,
      stage: "desktop", memoryHit: similarClaimIds.length + procedureIds.length > 0, result: action, errorCategory: "",
      fallback: body.fallback === true, approval: draftText ? "pending" : "none-required",
    })
  }
  return { saved: true, marketplaceId }
}

export type AgentDecisionView = {
  action: AgentAction
  decidedBy: string
  rationale: string
  draftText: string
  missing: string[]
  statusText: string
  provider: string
  model: string
  costUsd: number
  outcome: string
  createdAt: string
}

/** The latest decision for one claim, for the console, inside the user's account scope. */
export async function latestAgentDecision(db: pg.Pool, scope: AccountScope, claimId: number): Promise<AgentDecisionView | null> {
  const params: unknown[] = [claimId]
  const scopeCondition = accountCondition(scope, "c.marketplace_id", params)
  const res = await db.query(
    `SELECT d.* FROM claim_agent_decisions d
     JOIN claims c ON c.id = d.claim_id
     WHERE d.claim_id = $1 AND ${scopeCondition}
     ORDER BY d.created_at DESC, d.id DESC LIMIT 1`,
    params,
  )
  const row = res.rows[0]
  if (!row) return null
  return {
    action: row.action,
    decidedBy: String(row.decided_by),
    rationale: String(row.rationale),
    draftText: String(row.draft_text),
    missing: Array.isArray(row.missing) ? row.missing.map(String) : [],
    statusText: String(row.status_text),
    provider: String(row.provider),
    model: String(row.model),
    costUsd: Number(row.cost_usd) || 0,
    outcome: String(row.outcome),
    createdAt: new Date(row.created_at).toISOString(),
  }
}

/** Admin overview: decisions in the last 7 days by action, and when the agent last decided anything. */
export async function agentActivity(db: pg.Pool): Promise<{ last7Days: Record<string, number>; lastDecisionAt: string | null }> {
  const res = await db.query(
    `SELECT action, count(*)::int AS n FROM claim_agent_decisions
     WHERE created_at >= now() - interval '7 days' GROUP BY action`,
  )
  const lastRes = await db.query(`SELECT max(created_at) AS last FROM claim_agent_decisions`)
  const last7Days: Record<string, number> = {}
  for (const row of res.rows) last7Days[row.action] = Number(row.n)
  return { last7Days, lastDecisionAt: lastRes.rows[0]?.last ? new Date(lastRes.rows[0].last).toISOString() : null }
}
