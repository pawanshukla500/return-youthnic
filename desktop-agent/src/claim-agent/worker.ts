import { buildPrompt, decideByRules, draftAlreadyWritten, validateModelAnswer, type AgentAction, type ClaimContext, type ModelAnswer, type PastCase, type Procedure } from "./decide.js"
import { chatJson, LlmError } from "./llm.js"
import { costUsd, priceFor, routeModels, type AgentTask, type ModelOption, ProviderHealth } from "./models.js"

/**
 * The claim agent's decide step, run by the desktop engine on the warehouse PC. The Return App server only serves
 * data: it hands out ticket readings that have no decision yet (with the claim record, approved procedures and
 * similar settled cases), and stores what comes back. Rules, model calls and answer checks all happen here.
 */

/** A ticket reading to decide, with the memory the server found for it. */
export type PendingTicket = ClaimContext & { procedures: Procedure[]; cases: PastCase[] }

export type PendingBatch = {
  tickets: PendingTicket[]
  /** Spend caps in USD, set on the server (AGENT_DAILY_BUDGET_USD / AGENT_MONTHLY_BUDGET_USD). */
  budget: { dailyUsd: number; monthlyUsd: number }
  /** AI spend so far today and this month (India time), across every writer of ai_provider_usage. */
  spent: { day: number; month: number }
}

/** One model call, written to ai_provider_usage by the server with the claim id. */
export type UsageRow = {
  provider: string
  model: string
  task: AgentTask
  ok: boolean
  errorCategory: string
  inputTokens: number
  outputTokens: number
  cachedTokens: number
  latencyMs: number
  estimatedUsd: number
  pricingProvenance: string
}

/** One decision for one reading, posted to the server. */
export type DecisionPost = {
  followUpId: number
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
  /** No model could be asked (no key, budget reached, providers down): the server hands this reading out again later. */
  retry: boolean
  /** The model task, "" when rules decided alone. */
  task: AgentTask | ""
  /** The answer came from a model after an earlier one failed. */
  fallback: boolean
  usage: UsageRow[]
}

/** The server side of the agent: read pending readings, store one decision. Null / false when the server cannot be reached. */
export type AgentBridge = {
  pending(limit: number): Promise<PendingBatch | null>
  submit(post: DecisionPost): Promise<boolean>
}

export type AgentConfig = {
  models: ModelOption[]
  batchSize: number
  /** Start no new ticket after this long, so a filing cycle never waits long behind the agent. */
  maxCycleMs: number
}

export type AgentDeps = {
  bridge: AgentBridge
  config: AgentConfig
  health: ProviderHealth
  now?: () => Date
  chat?: typeof chatJson
  log?: (message: string) => void
}

const PRICING_PROVENANCE = "official price page 2026-12-04"

type Spend = { day: number; month: number }

type ModelOutcome =
  | { ok: true; answer: ModelAnswer; option: ModelOption; cost: number; fallback: boolean }
  | { ok: false; reason: string }

/**
 * Ask models in routing order until one gives a valid answer. Every call, failed or not, becomes a usage row so
 * per-claim cost and provider health are visible. A provider that rate-limits or fails goes into back-off; an invalid
 * answer moves on to the next model. `spent` is the running total for this cycle: the server's figure at the start
 * plus every call made since, so the budget holds between server reads.
 */
async function askModels(
  deps: AgentDeps, task: AgentTask, system: string, user: string,
  budget: PendingBatch["budget"], spent: Spend, usage: UsageRow[],
): Promise<ModelOutcome> {
  const now = deps.now ?? (() => new Date())
  const chat = deps.chat ?? chatJson
  const candidates = routeModels(task, deps.config.models, now(), deps.health)
  if (candidates.length === 0) return { ok: false, reason: "no AI provider key is saved in the desktop app" }
  const reasons: string[] = []
  for (const [index, option] of candidates.entries()) {
    if (spent.day >= budget.dailyUsd || spent.month >= budget.monthlyUsd) {
      return { ok: false, reason: `AI budget reached (today $${spent.day.toFixed(4)}, this month $${spent.month.toFixed(4)})` }
    }
    const price = priceFor(option, now())
    try {
      const result = await chat(option, system, user)
      const cost = costUsd(price, result.usage)
      spent.day += cost
      spent.month += cost
      const checked = validateModelAnswer(result.text, task, user)
      usage.push({
        provider: option.provider, model: option.model, task, ok: checked.ok, errorCategory: checked.ok ? "" : "invalid_answer",
        inputTokens: result.usage.inputTokens, outputTokens: result.usage.outputTokens, cachedTokens: result.usage.cachedTokens,
        latencyMs: result.latencyMs, estimatedUsd: cost, pricingProvenance: PRICING_PROVENANCE,
      })
      deps.health.recordSuccess(option.provider, now())
      if (checked.ok) return { ok: true, answer: checked.answer, option, cost, fallback: index > 0 }
      reasons.push(`${option.provider}: ${checked.reason}`)
    } catch (error) {
      const category = error instanceof LlmError ? error.category : "network"
      deps.health.recordFailure(option.provider, category, now())
      usage.push({
        provider: option.provider, model: option.model, task, ok: false, errorCategory: category,
        inputTokens: 0, outputTokens: 0, cachedTokens: 0, latencyMs: 0, estimatedUsd: 0, pricingProvenance: "",
      })
      reasons.push(error instanceof LlmError ? error.message : `${option.provider}: ${category}`)
    }
  }
  return { ok: false, reason: reasons.join("; ") }
}

/** Decide one ticket reading. Pure apart from model calls: the caller posts the result. */
export async function decideTicket(
  deps: AgentDeps, ticket: PendingTicket, budget: PendingBatch["budget"], spent: Spend,
): Promise<DecisionPost> {
  const { procedures, cases, ...ctx } = ticket
  const rule = decideByRules(ctx)
  const base = {
    followUpId: ctx.followUpId, checkCount: ctx.checkCount, statusText: ctx.statusText, normalizedStatus: ctx.normalizedStatus,
    draftText: "", missing: [] as string[], provider: "", model: "", costUsd: 0, retry: false, fallback: false,
  }

  if (rule.action === "close" || rule.action === "wait" || !rule.task) {
    return { ...base, action: rule.action, decidedBy: "rules", rationale: rule.rationale, similarClaimIds: [], procedureIds: [], task: "", usage: [] }
  }

  // The same request keeps its earlier draft, if that draft still passes the checks against today's record (a
  // corrected ticket number, for one, makes an old draft quote a number the record no longer has). Wording only a
  // model could read may have been answered with a reply before, so it looks for one too.
  const earlier = draftAlreadyWritten(ticket, rule.action) ?? (rule.task === "classify" ? draftAlreadyWritten(ticket, "reply") : null)
  if (earlier) {
    const task: AgentTask = earlier.action === "appeal" ? "rejection" : "reply"
    const { user } = buildPrompt(ctx, task, procedures, cases)
    if (validateModelAnswer(JSON.stringify({ action: earlier.action, draft: earlier.draftText, rationale: "", missing: [] }), task, user).ok) {
      return {
        ...base, action: earlier.action, decidedBy: "rules", draftText: earlier.draftText,
        rationale: `Same request as the draft of ${earlier.at.slice(0, 10)}; not drafted again.`,
        similarClaimIds: [], procedureIds: [], task: "", usage: [],
      }
    }
  }

  const usage: UsageRow[] = []
  const { system, user } = buildPrompt(ctx, rule.task, procedures, cases)
  const outcome = await askModels(deps, rule.task, system, user, budget, spent, usage)
  const memory = { similarClaimIds: cases.map((c) => c.claimId), procedureIds: procedures.map((p) => p.id), task: rule.task, usage }

  if (!outcome.ok) {
    deps.log?.(`claim ${ctx.claimId}: no draft, ${outcome.reason}`)
    // A key may be added, the budget resets and providers recover, so this reading is decided again later.
    return {
      ...base, ...memory, action: "operator", decidedBy: "rules",
      rationale: `${rule.rationale} No draft: ${outcome.reason}.`.slice(0, 500), retry: true,
    }
  }

  const { answer, option, cost, fallback } = outcome
  deps.log?.(`claim ${ctx.claimId}: ${answer.action} by ${option.model}, $${cost.toFixed(5)}${answer.action === "operator" ? `, ${answer.rationale.slice(0, 160)}` : ""}`)
  return {
    ...base, ...memory, action: answer.action, decidedBy: "model", draftText: answer.draft,
    rationale: answer.rationale || rule.rationale, missing: answer.missing,
    provider: option.provider, model: option.model, costUsd: cost, fallback,
  }
}

/**
 * One pass over undecided ticket readings. A failure on one ticket is logged and the rest still run. A reading
 * whose decision could not be posted stays undecided on the server and is decided again on a later pass.
 */
export async function runAgentCycle(deps: AgentDeps): Promise<{ decided: number; failed: number; pending: number }> {
  const log = deps.log ?? (() => {})
  const now = deps.now ?? (() => new Date())
  const started = now().getTime()
  const batch = await deps.bridge.pending(deps.config.batchSize)
  if (!batch) return { decided: 0, failed: 0, pending: 0 }
  const spent: Spend = { day: batch.spent.day, month: batch.spent.month }
  let decided = 0
  let failed = 0
  for (const ticket of batch.tickets) {
    if (now().getTime() - started >= deps.config.maxCycleMs) break
    try {
      const post = await decideTicket(deps, ticket, batch.budget, spent)
      if (await deps.bridge.submit(post)) {
        decided += 1
        log(`claim ${ticket.claimId} reading ${ticket.checkCount}: ${post.action}`)
      }
    } catch (error) {
      failed += 1
      log(`claim ${ticket.claimId}: decision failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  return { decided, failed, pending: batch.tickets.length }
}
