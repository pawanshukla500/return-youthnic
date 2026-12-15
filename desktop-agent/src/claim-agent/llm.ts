import type { ModelOption } from "./models.js"

/**
 * One chat completion against an OpenAI-compatible endpoint (DeepSeek, Z.ai and Meta all speak this format),
 * in JSON mode. The API key goes in the Authorization header only and is never logged or echoed in errors.
 */

export type LlmUsage = { inputTokens: number; cachedTokens: number; outputTokens: number }
export type LlmResult = { text: string; usage: LlmUsage; latencyMs: number }

export class LlmError extends Error {
  constructor(readonly category: "rate_limited" | "unavailable" | "auth" | "bad_request" | "network" | "timeout", message: string) {
    super(message)
  }
}

/**
 * The request body. Muse Ember reasons before it answers and defaults to its maximum effort, which can spend the
 * whole token budget on reasoning: it gets low effort and a completion budget that counts reasoning and answer.
 */
export function requestBody(option: Pick<ModelOption, "provider" | "model">, system: string, user: string, maxTokens: number): Record<string, unknown> {
  // The fixed system prompt goes first so providers with automatic prefix caching reuse it across calls.
  const base = {
    model: option.model,
    messages: [
      { role: "system", content: system },
      { role: "user", content: user },
    ],
    response_format: { type: "json_object" },
  }
  if (isEmber(option)) {
    return { ...base, reasoning_effort: "low", max_completion_tokens: maxTokens + 2000 }
  }
  return { ...base, max_tokens: maxTokens, temperature: 0.2 }
}

const isEmber = (option: Pick<ModelOption, "provider" | "model">) => option.provider === "meta" && /^muse-ember/i.test(option.model)

export async function chatJson(
  option: ModelOption,
  system: string,
  user: string,
  opts: { maxTokens?: number; timeoutMs?: number; fetchFn?: typeof fetch } = {},
): Promise<LlmResult> {
  const fetchFn = opts.fetchFn ?? fetch
  const started = Date.now()
  // Muse Ember reasons before it answers, so it gets longer than the others.
  const timeoutMs = opts.timeoutMs ?? (isEmber(option) ? 90_000 : 45_000)
  // A header can carry only visible ASCII: anything else fails before the request leaves the PC, so say what to do.
  if (/[^\x21-\x7E]/.test(option.apiKey)) {
    throw new LlmError("auth", `${option.provider}: the saved key has characters an API key cannot have; paste it again in AI Center > Providers`)
  }
  const timedOut = () => new LlmError("timeout", `${option.provider}: no answer within ${Math.round(timeoutMs / 1000)} s`)
  const isTimeout = (error: unknown) => ["TimeoutError", "AbortError"].includes(String((error as { name?: unknown } | null)?.name))
  let res: Response
  try {
    res = await fetchFn(`${option.baseUrl.replace(/\/+$/, "")}/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${option.apiKey}`, "content-type": "application/json" },
      body: JSON.stringify(requestBody(option, system, user, opts.maxTokens ?? 700)),
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (error) {
    // Which failure it was, so a person can act on it: no answer in time, or the connection itself (DNS, TLS, refused).
    if (isTimeout(error)) throw timedOut()
    const cause = (error as { cause?: { code?: unknown } } | null)?.cause
    const code = String(cause?.code ?? "").slice(0, 60)
    // Building the request failed (a header or the address), nothing went on the wire: a TypeError with no cause, or an
    // address that does not parse. Undici's wire failures are "fetch failed" with a cause.
    if (error instanceof TypeError && (!cause || code === "ERR_INVALID_URL")) {
      throw new LlmError("bad_request", `${option.provider}: the request could not be built (check the saved key and the provider address)`)
    }
    throw new LlmError("network", `${option.provider}: connection failed${code ? ` (${code})` : ""}`)
  }
  if (!res.ok) {
    const category = res.status === 429 ? "rate_limited" : res.status >= 500 ? "unavailable" : res.status === 401 || res.status === 403 ? "auth" : "bad_request"
    throw new LlmError(category, `${option.provider}: HTTP ${res.status}`)
  }
  // The time limit also covers the body: a provider can send its headers at once and the answer much later.
  const data = (await res.json().catch((error) => {
    if (isTimeout(error)) throw timedOut()
    // A body that is not JSON is an empty answer; anything else broke the connection mid-answer.
    if (error instanceof SyntaxError) return null
    const code = String((error as { cause?: { code?: unknown } } | null)?.cause?.code ?? "").slice(0, 60)
    throw new LlmError("network", `${option.provider}: connection failed${code ? ` (${code})` : ""}`)
  })) as any
  const text = data?.choices?.[0]?.message?.content
  if (typeof text !== "string" || !text.trim()) throw new LlmError("bad_request", `${option.provider}: empty response`)
  const usage = data?.usage ?? {}
  return {
    text,
    latencyMs: Date.now() - started,
    usage: {
      inputTokens: Number(usage.prompt_tokens) || 0,
      // DeepSeek reports prompt_cache_hit_tokens; OpenAI-style providers report prompt_tokens_details.cached_tokens.
      cachedTokens: Number(usage.prompt_cache_hit_tokens ?? usage.prompt_tokens_details?.cached_tokens) || 0,
      outputTokens: Number(usage.completion_tokens) || 0,
    },
  }
}
