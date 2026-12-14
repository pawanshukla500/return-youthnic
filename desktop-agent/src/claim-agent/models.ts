/**
 * Low-cost model catalog and routing for the claim agent (desktop engine).
 *
 * Only providers whose API key is saved on this PC (AI Center > Providers, DPAPI-encrypted) are used. Prices are
 * USD per 1M tokens, read from each provider's official pricing page on 2026-12-04 (api-docs.deepseek.com,
 * docs.z.ai) and 2026-12-14 (dev.meta.ai: Muse Ember 1.1, free until 15 Dec 2026, then the rate below).
 * Muse Ember 1.1 is the primary model (owner, 2026-12-14): it runs in Meta's Standard mode, where inputs are not used
 * to train Meta models.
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
  "muse-ember-1.1": { input: 0.07, cachedInput: 0.002, output: 0.35 },
}

/** The primary model for the claim agent when a Meta key is saved. */
export const PRIMARY_META_MODEL = "muse-ember-1.1"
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
 * The models this PC can call: a provider is used only when its key is saved locally. Model IDs and base URLs can be
 * overridden through the engine environment. A Meta key runs Muse Ember 1.1 (Standard mode: inputs are not used for
 * training). Muse Spark's contributor tier lets Meta use the inputs, and claim context includes order details, so an
 * AGENT_META_MODEL override to a contributor model still needs AGENT_ALLOW_CONTRIBUTOR_MODELS=1.
 */
export function configuredModels(keyFor: (provider: ProviderId) => string | null, env: NodeJS.ProcessEnv = process.env): ModelOption[] {
  const options: ModelOption[] = []
  const setting = (name: string) => String(env[name] || "").trim()
  const key = (provider: ProviderId) => String(keyFor(provider) || "").trim()
  if (key("deepseek")) {
    options.push({ provider: "deepseek", model: setting("AGENT_DEEPSEEK_MODEL") || "deepseek-flash", baseUrl: setting("DEEPSEEK_BASE_URL") || "https://api.deepseek.com", apiKey: key("deepseek") })
  }
  if (key("zai")) {
    options.push({ provider: "zai", model: setting("AGENT_GLM_MODEL") || "glm-5.3-flash", baseUrl: setting("ZAI_BASE_URL") || "https://api.z.ai/api/paas/v4", apiKey: key("zai") })
  }
  const metaModel = setting("AGENT_META_MODEL") || PRIMARY_META_MODEL
  if (key("meta") && (!/contributor/i.test(metaModel) || setting("AGENT_ALLOW_CONTRIBUTOR_MODELS") === "1")) {
    options.push({ provider: "meta", model: metaModel, baseUrl: setting("META_BASE_URL") || "https://api.meta.ai/v1", apiKey: key("meta") })
  }
  return options
}

// A typical agent call: about 3,000 prompt tokens and 400 output tokens.
const blended = (p: Price) => p.input * 3000 + p.output * 400

/**
 * Order to try models in. Muse Ember 1.1 goes first for every task (owner, 2026-12-14). After it, rejection analysis
 * follows the operator's priority (DeepSeek, then GLM, then Meta) and every other task goes cheapest first at the
 * current time of day. Providers in back-off go last.
 */
export function routeModels(task: AgentTask, options: ModelOption[], now: Date, health: ProviderHealth): ModelOption[] {
  const rank: Record<ProviderId, number> = { deepseek: 0, zai: 1, meta: 2 }
  const primary = (o: ModelOption) => (o.model === PRIMARY_META_MODEL ? 0 : 1)
  const ordered = [...options].sort((a, b) =>
    primary(a) - primary(b) ||
    (task === "rejection" ? rank[a.provider] - rank[b.provider] : blended(priceFor(a, now)) - blended(priceFor(b, now))),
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
