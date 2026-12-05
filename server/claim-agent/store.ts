import type pg from "pg"
import { accountCondition, type AccountScope } from "../access.js"
import type { AgentAction, ClaimContext, HistoryEntry, PastCase, Procedure } from "./decide.js"

/**
 * PostgreSQL access for the central claim agent. The agent reads what the desktop already reported
 * (claim_automation_follow_ups, claims) and writes only its own decisions and usage rows. It never changes a
 * claim, a follow-up or a procedure's status.
 */

export async function agentTablesReady(db: pg.Pool): Promise<boolean> {
  const res = await db.query(`SELECT to_regclass('claim_agent_decisions') IS NOT NULL AS ok`)
  return Boolean(res.rows[0]?.ok)
}

function evidenceText(summary: unknown): string {
  if (!summary || typeof summary !== "object") return ""
  return Object.entries(summary as Record<string, unknown>)
    .map(([key, value]) => `${key}: ${typeof value === "object" ? JSON.stringify(value) : String(value)}`)
    .join("; ")
    .slice(0, 500)
}

/**
 * Ticket readings to decide: the latest successful reading has no decision, or its decision is waiting for a retry
 * that is due. New readings come before retries, oldest first. System-wide: no user scope.
 */
export async function listUndecidedTickets(db: pg.Pool, limit: number): Promise<ClaimContext[]> {
  const res = await db.query(
    `SELECT f.id AS follow_up_id, f.claim_id, f.check_count, f.marketplace_claim_id, f.history,
            COALESCE(m.name, '') AS marketplace, c.status AS claim_status, c.claim_reason, c.claim_title,
            c.claim_description, c.marketplace_issue_label, c.claim_amount::text AS claim_amount, c.sku_snapshot,
            c.evidence_summary, COALESCE(c.claim_due_date::text, '') AS claim_due_date,
            (SELECT count(*) FROM claim_agent_decisions d WHERE d.follow_up_id = f.id AND d.action = 'appeal')::int AS prior_appeals
     FROM claim_automation_follow_ups f
     JOIN claims c ON c.id = f.claim_id
     LEFT JOIN marketplaces m ON m.id = c.marketplace_id
     LEFT JOIN claim_agent_decisions dec ON dec.follow_up_id = f.id AND dec.check_count = f.check_count
     WHERE f.check_count > 0
       AND f.history->-1->>'outcome' = 'status_read'
       AND (dec.id IS NULL OR dec.retry_at <= now())
     ORDER BY dec.id IS NOT NULL, f.last_checked_at ASC NULLS LAST
     LIMIT $1`,
    [limit],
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
      evidence: evidenceText(row.evidence_summary),
      statusText: String(last.statusText || ""),
      normalizedStatus: String(last.normalizedStatus || "unknown"),
      history,
      priorAppeals: Number(row.prior_appeals) || 0,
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

export type DecisionInsert = {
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
 * One decision per ticket reading. It replaces an earlier decision only when that one was waiting for a retry;
 * otherwise a second writer for the same reading is ignored. Returns false when ignored.
 */
export async function saveDecision(db: pg.Pool, d: DecisionInsert): Promise<boolean> {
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
     RETURNING id`,
    [
      d.followUpId, d.claimId, d.checkCount, d.statusText.slice(0, 1000), d.normalizedStatus.slice(0, 40), d.action,
      d.decidedBy, d.draftText.slice(0, 2000), d.rationale.slice(0, 500), JSON.stringify(d.missing),
      d.similarClaimIds, d.procedureIds, d.provider, d.model, d.costUsd, d.retryAt ?? null,
    ],
  )
  return res.rows.length > 0
}

/** A ticket reached a final state: stamp the outcome on the drafts written for it, for later case retrieval. */
export async function recordDraftOutcome(db: pg.Pool, followUpId: number, outcome: string): Promise<void> {
  await db.query(
    `UPDATE claim_agent_decisions SET outcome = $2, outcome_at = now()
     WHERE follow_up_id = $1 AND outcome = '' AND action IN ('reply', 'appeal')`,
    [followUpId, outcome],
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
     ORDER BY d.id DESC LIMIT 1`,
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
