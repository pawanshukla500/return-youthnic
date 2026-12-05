import type { ModelOption } from "./models.js"

/**
 * One chat completion against an OpenAI-compatible endpoint (DeepSeek, Z.ai and Meta all speak this format),
 * in JSON mode. The API key goes in the Authorization header only and is never logged or echoed in errors.
 */

export type LlmUsage = { inputTokens: number; cachedTokens: number; outputTokens: number }
export type LlmResult = { text: string; usage: LlmUsage; latencyMs: number }

export class LlmError extends Error {
  constructor(readonly category: "rate_limited" | "unavailable" | "auth" | "bad_request" | "network", message: string) {
    super(message)
  }
  get retryable(): boolean {
    return this.category === "rate_limited" || this.category === "unavailable" || this.category === "network"
  }
}

export async function chatJson(
  option: ModelOption,
  system: string,
  user: string,
  opts: { maxTokens?: number; timeoutMs?: number; fetchFn?: typeof fetch } = {},
): Promise<LlmResult> {
  const fetchFn = opts.fetchFn ?? fetch
  const started = Date.now()
  let res: Response
  try {
    res = await fetchFn(`${option.baseUrl.replace(/\/+$/, "")}/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${option.apiKey}`, "content-type": "application/json" },
      body: JSON.stringify({
        model: option.model,
        // The fixed system prompt goes first so providers with automatic prefix caching reuse it across calls.
        messages: [
          { role: "system", content: system },
          { role: "user", content: user },
        ],
        max_tokens: opts.maxTokens ?? 700,
        temperature: 0.2,
        response_format: { type: "json_object" },
      }),
      signal: AbortSignal.timeout(opts.timeoutMs ?? 45_000),
    })
  } catch {
    throw new LlmError("network", `${option.provider}: request failed or timed out`)
  }
  if (!res.ok) {
    const category = res.status === 429 ? "rate_limited" : res.status >= 500 ? "unavailable" : res.status === 401 || res.status === 403 ? "auth" : "bad_request"
    throw new LlmError(category, `${option.provider}: HTTP ${res.status}`)
  }
  const data = (await res.json().catch(() => null)) as any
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
