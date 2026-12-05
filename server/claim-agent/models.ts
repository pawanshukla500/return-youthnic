/**
 * Low-cost model catalog and routing for the central claim agent.
 *
 * Only providers whose API key is set in the server environment are used. Prices are USD per 1M tokens, read
 * from each provider's official pricing page on 2026-12-04 (api-docs.deepseek.com, docs.z.ai, dev.meta.ai).
 * A model ID changed through an AGENT_*_MODEL override that is not in PRICES is costed at UNKNOWN_PRICE, a
 * deliberately high estimate, so the budget errs on the safe side.
 */

export type ProviderId = "deepseek" | "zai" | "meta"
export type AgentTask = "classify" | "reply" | "rejection"

export type Price = { input: number; cachedInput: number; output: number }

export type ModelOption = {
  provider: ProviderId
  model: string
  baseUrl: string
  apiKey: string
}

// DeepSeek bills peak hours at double the off-peak rate. The table holds the off-peak rate.
export const PRICES: Record<string, Price> = {
  "deepseek-flash": { input: 0.15, cachedInput: 0.003, output: 0.6 },
  "glm-5.3-flash": { input: 0.15, cachedInput: 0.03, output: 0.5 },
  "muse-spark-1.3-contributor": { input: 0.1, cachedInput: 0.002, output: 0.2 },
}
export const UNKNOWN_PRICE: Price = { input: 2, cachedInput: 2, output: 8 }

/** DeepSeek peak: 01:00-04:00 and 06:00-10:00 UTC, Monday to Friday. */
export function isDeepSeekPeak(now: Date): boolean {
  const day = now.getUTCDay()
  if (day === 0 || day === 6) return false
  const hour = now.getUTCHours()
  return (hour >= 1 && hour < 4) || (hour >= 6 && hour < 10)
}

export function priceFor(option: Pick<ModelOption, "provider" | "model">, now: Date): Price {
  const base = PRICES[option.model] ?? UNKNOWN_PRICE
  if (option.provider !== "deepseek" || !PRICES[option.model] || !isDeepSeekPeak(now)) return base
  return { input: base.input * 2, cachedInput: base.cachedInput * 2, output: base.output * 2 }
}

export function costUsd(price: Price, usage: { inputTokens: number; cachedTokens: number; outputTokens: number }): number {
  const cached = Math.min(usage.cachedTokens, usage.inputTokens)
  return ((usage.inputTokens - cached) * price.input + cached * price.cachedInput + usage.outputTokens * price.output) / 1_000_000
}

/**
 * The models this server can call. Muse Spark's contributor tier lets Meta use the inputs to improve its
 * products, and claim context includes order details, so it is used only with AGENT_ALLOW_CONTRIBUTOR_MODELS=1.
 */
export function configuredModels(env: NodeJS.ProcessEnv = process.env): ModelOption[] {
  const options: ModelOption[] = []
  const key = (name: string) => String(env[name] || "").trim()
  if (key("DEEPSEEK_API_KEY")) {
    options.push({ provider: "deepseek", model: key("AGENT_DEEPSEEK_MODEL") || "deepseek-flash", baseUrl: key("DEEPSEEK_BASE_URL") || "https://api.deepseek.com", apiKey: key("DEEPSEEK_API_KEY") })
  }
  if (key("ZAI_API_KEY")) {
    options.push({ provider: "zai", model: key("AGENT_GLM_MODEL") || "glm-5.3-flash", baseUrl: key("ZAI_BASE_URL") || "https://api.z.ai/api/paas/v4", apiKey: key("ZAI_API_KEY") })
  }
  if (key("META_API_KEY") && key("AGENT_ALLOW_CONTRIBUTOR_MODELS") === "1") {
    options.push({ provider: "meta", model: key("AGENT_META_MODEL") || "muse-spark-1.3-contributor", baseUrl: key("META_BASE_URL") || "https://api.meta.ai/v1", apiKey: key("META_API_KEY") })
  }
  return options
}

/** Spend caps in USD. A blank or invalid value uses the default; 0 turns model calls off. */
export function budgetFromEnv(env: NodeJS.ProcessEnv = process.env): { dailyUsd: number; monthlyUsd: number } {
  const read = (name: string, fallback: number) => {
    const raw = String(env[name] ?? "").trim()
    const value = Number(raw)
    return raw !== "" && Number.isFinite(value) && value >= 0 ? value : fallback
  }
  return { dailyUsd: read("AGENT_DAILY_BUDGET_USD", 0.5), monthlyUsd: read("AGENT_MONTHLY_BUDGET_USD", 10) }
}

// A typical agent call: about 3,000 prompt tokens and 400 output tokens.
const blended = (p: Price) => p.input * 3000 + p.output * 400

/**
 * Order to try models in. Rejection analysis follows the operator's priority (DeepSeek, then GLM, then Muse
 * Spark); every other task goes cheapest first at the current time of day. Providers in back-off go last.
 */
export function routeModels(task: AgentTask, options: ModelOption[], now: Date, health: ProviderHealth): ModelOption[] {
  const rank: Record<ProviderId, number> = { deepseek: 0, zai: 1, meta: 2 }
  const ordered = [...options].sort((a, b) =>
    task === "rejection" ? rank[a.provider] - rank[b.provider] : blended(priceFor(a, now)) - blended(priceFor(b, now)),
  )
  return [...ordered.filter((o) => health.isAvailable(o.provider, now)), ...ordered.filter((o) => !health.isAvailable(o.provider, now))]
}

/** Per-provider back-off after rate limits and outages: 1 minute, doubling to 30 minutes, reset on success. */
export class ProviderHealth {
  private state = new Map<ProviderId, { failures: number; until: number; lastError: string; lastOkAt: string }>()

  isAvailable(provider: ProviderId, now: Date): boolean {
    return (this.state.get(provider)?.until ?? 0) <= now.getTime()
  }

  recordSuccess(provider: ProviderId, now: Date): void {
    this.state.set(provider, { failures: 0, until: 0, lastError: "", lastOkAt: now.toISOString() })
  }

  recordFailure(provider: ProviderId, category: string, now: Date): void {
    const prev = this.state.get(provider)
    const failures = (prev?.failures ?? 0) + 1
    const backoffMs = Math.min(30 * 60_000, 60_000 * 2 ** (failures - 1))
    this.state.set(provider, { failures, until: now.getTime() + backoffMs, lastError: category, lastOkAt: prev?.lastOkAt ?? "" })
  }

  snapshot(now: Date): Array<{ provider: ProviderId; available: boolean; lastError: string; lastOkAt: string }> {
    return [...this.state.entries()].map(([provider, s]) => ({ provider, available: s.until <= now.getTime(), lastError: s.lastError, lastOkAt: s.lastOkAt }))
  }
}
