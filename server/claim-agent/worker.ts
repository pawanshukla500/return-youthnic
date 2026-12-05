import type pg from "pg"
import { normalizeErrorSignature } from "../ai-memory.js"
import { recordAgentRun, recordProviderUsage } from "../ai-center-store.js"
import { buildPrompt, decideByRules, validateModelAnswer, type ClaimContext, type ModelAnswer } from "./decide.js"
import { chatJson, LlmError } from "./llm.js"
import { costUsd, priceFor, routeModels, type AgentTask, type ModelOption, ProviderHealth } from "./models.js"
import { approvedProcedures, listUndecidedTickets, recordDraftOutcome, saveDecision, similarCases, spentUsd } from "./store.js"

export type AgentConfig = {
  models: ModelOption[]
  dailyBudgetUsd: number
  monthlyBudgetUsd: number
  batchSize: number
}

export type AgentDeps = {
  db: pg.Pool
  config: AgentConfig
  health: ProviderHealth
  now?: () => Date
  chat?: typeof chatJson
  log?: (message: string) => void
}

/** How long a reading that could not get a model waits before it is decided again. */
export const RETRY_AFTER_MS = 60 * 60_000

type ModelOutcome =
  | { ok: true; answer: ModelAnswer; option: ModelOption; cost: number; fallback: boolean }
  | { ok: false; reason: string }

/**
 * Ask models in routing order until one gives a valid answer. Every call, failed or not, is written to
 * ai_provider_usage with the claim id so per-claim cost and provider health are visible. A provider that
 * rate-limits or fails goes into back-off; an invalid answer moves on to the next model.
 */
async function askModels(deps: AgentDeps, ctx: ClaimContext, task: AgentTask, system: string, user: string): Promise<ModelOutcome> {
  const now = deps.now ?? (() => new Date())
  const chat = deps.chat ?? chatJson
  const candidates = routeModels(task, deps.config.models, now(), deps.health)
  if (candidates.length === 0) return { ok: false, reason: "no AI provider key is set on the server" }
  const reasons: string[] = []
  for (const [index, option] of candidates.entries()) {
    const spent = await spentUsd(deps.db)
    if (spent.day >= deps.config.dailyBudgetUsd || spent.month >= deps.config.monthlyBudgetUsd) {
      return { ok: false, reason: `AI budget reached (today $${spent.day.toFixed(4)}, this month $${spent.month.toFixed(4)})` }
    }
    const price = priceFor(option, now())
    try {
      const result = await chat(option, system, user)
      const cost = costUsd(price, result.usage)
      const checked = validateModelAnswer(result.text, task, user)
      await recordProviderUsage(deps.db, {
        provider: option.provider, model: option.model, task: `claim-agent:${task}`, ok: checked.ok,
        errorCategory: checked.ok ? "" : "invalid_answer", inputTokens: result.usage.inputTokens,
        outputTokens: result.usage.outputTokens, cachedTokens: result.usage.cachedTokens, reasoningTokens: 0,
        latencyMs: result.latencyMs, estimatedUsd: cost, pricingProvenance: "official price page 2026-12-04", claimId: ctx.claimId,
      })
      deps.health.recordSuccess(option.provider, now())
      if (checked.ok) return { ok: true, answer: checked.answer, option, cost, fallback: index > 0 }
      reasons.push(`${option.provider}: ${checked.reason}`)
    } catch (error) {
      const category = error instanceof LlmError ? error.category : "network"
      deps.health.recordFailure(option.provider, category, now())
      await recordProviderUsage(deps.db, {
        provider: option.provider, model: option.model, task: `claim-agent:${task}`, ok: false, errorCategory: category,
        inputTokens: 0, outputTokens: 0, cachedTokens: 0, reasoningTokens: 0, latencyMs: 0, estimatedUsd: 0,
        pricingProvenance: "", claimId: ctx.claimId,
      })
      reasons.push(`${option.provider}: ${category}`)
    }
  }
  return { ok: false, reason: reasons.join("; ") }
}

/** Decide one ticket reading and store the decision. Returns the action taken, or "" if another writer won. */
export async function decideTicket(deps: AgentDeps, ctx: ClaimContext): Promise<string> {
  const rule = decideByRules(ctx)
  const base = {
    followUpId: ctx.followUpId, claimId: ctx.claimId, checkCount: ctx.checkCount,
    statusText: ctx.statusText, normalizedStatus: ctx.normalizedStatus,
  }

  if (rule.action === "close" || rule.action === "wait" || !rule.task) {
    if (["approved", "paid", "reconciled", "rejected"].includes(ctx.normalizedStatus)) {
      await recordDraftOutcome(deps.db, ctx.followUpId, ctx.normalizedStatus)
    }
    const saved = await saveDecision(deps.db, {
      ...base, action: rule.action, decidedBy: "rules", draftText: "", rationale: rule.rationale, missing: [],
      similarClaimIds: [], procedureIds: [], provider: "", model: "", costUsd: 0,
    })
    return saved ? rule.action : ""
  }

  if (ctx.normalizedStatus === "rejected") await recordDraftOutcome(deps.db, ctx.followUpId, "rejected")
  const [procedures, cases] = await Promise.all([
    approvedProcedures(deps.db, ctx.marketplace, normalizeErrorSignature(ctx.statusText)),
    similarCases(deps.db, ctx),
  ])
  const { system, user } = buildPrompt(ctx, rule.task, procedures, cases)
  const outcome = await askModels(deps, ctx, rule.task, system, user)
  const memory = { similarClaimIds: cases.map((c) => c.claimId), procedureIds: procedures.map((p) => p.id) }

  if (!outcome.ok) {
    deps.log?.(`claim ${ctx.claimId}: no draft, ${outcome.reason}`)
    // A key may be added, the budget resets and providers recover, so this reading is decided again later.
    const now = deps.now ?? (() => new Date())
    const saved = await saveDecision(deps.db, {
      ...base, ...memory, action: "operator", decidedBy: "rules", draftText: "",
      rationale: `${rule.rationale} No draft: ${outcome.reason}.`.slice(0, 500), missing: [], provider: "", model: "", costUsd: 0,
      retryAt: new Date(now().getTime() + RETRY_AFTER_MS),
    })
    return saved ? "operator" : ""
  }

  const { answer, option, cost, fallback } = outcome
  deps.log?.(`claim ${ctx.claimId}: ${answer.action} by ${option.model}, $${cost.toFixed(5)}${answer.action === "operator" ? `, ${answer.rationale.slice(0, 160)}` : ""}`)
  const saved = await saveDecision(deps.db, {
    ...base, ...memory, action: answer.action, decidedBy: "model", draftText: answer.draft,
    rationale: answer.rationale || rule.rationale, missing: answer.missing,
    provider: option.provider, model: option.model, costUsd: cost,
  })
  if (saved) {
    await recordAgentRun(deps.db, {
      claimId: ctx.claimId, marketplace: ctx.marketplace, agentFunction: `claim-agent:${rule.task}`,
      provider: option.provider, model: option.model, stage: "server", memoryHit: procedures.length + cases.length > 0,
      result: answer.action, errorCategory: "", fallback, approval: answer.draft ? "pending" : "none-required",
    })
  }
  return saved ? answer.action : ""
}

/** One pass over undecided ticket readings. A failure on one ticket is logged and the rest still run. */
export async function runAgentCycle(deps: AgentDeps): Promise<{ decided: number; failed: number }> {
  const log = deps.log ?? (() => {})
  const tickets = await listUndecidedTickets(deps.db, deps.config.batchSize)
  let decided = 0
  let failed = 0
  for (const ctx of tickets) {
    try {
      const action = await decideTicket(deps, ctx)
      if (action) {
        decided += 1
        log(`claim ${ctx.claimId} reading ${ctx.checkCount}: ${action}`)
      }
    } catch (error) {
      failed += 1
      log(`claim ${ctx.claimId}: decision failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  return { decided, failed }
}
