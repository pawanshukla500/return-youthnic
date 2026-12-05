// Pure checks for the central claim agent (server/claim-agent): rules, history summary, answer validation,
// model routing, pricing, back-off, budget settings and the HTTP client. No database, no network.
import { test } from "node:test"
import assert from "node:assert/strict"
import { buildPrompt, decideByRules, summarizeHistory, validateModelAnswer, type ClaimContext } from "../claim-agent/decide.js"
import { budgetFromEnv, configuredModels, costUsd, isDeepSeekPeak, priceFor, ProviderHealth, routeModels, type ModelOption } from "../claim-agent/models.js"
import { chatJson, LlmError } from "../claim-agent/llm.js"

const ctx = (over: Partial<ClaimContext> = {}): ClaimContext => ({
  claimId: 1, followUpId: 1, checkCount: 1, marketplace: "Meesho", ticketId: "SYN-123456789012345678",
  claimStatus: "submitted", claimReason: "SYN damaged product", issueLabel: "Damaged", title: "", description: "",
  claimAmount: 499, sku: "SYN-SKU-1", dueDate: "", evidence: "photos: 4", statusText: "", normalizedStatus: "unknown",
  history: [], priorAppeals: 0, ...over,
})

test("rules: approved, paid and reconciled close without a model", () => {
  for (const status of ["approved", "paid", "reconciled"]) {
    const d = decideByRules(ctx({ normalizedStatus: status, statusText: status }))
    assert.equal(d.action, "close")
    assert.equal(d.task, null)
  }
})

test("rules: a rejection drafts an appeal, until two appeal drafts were written", () => {
  assert.deepEqual([decideByRules(ctx({ normalizedStatus: "rejected" })).action, decideByRules(ctx({ normalizedStatus: "rejected" })).task], ["appeal", "rejection"])
  const third = decideByRules(ctx({ normalizedStatus: "rejected", priorAppeals: 2 }))
  assert.equal(third.action, "operator")
  assert.equal(third.task, null)
})

test("rules: a request for proof drafts a reply even while the ticket reads under review", () => {
  for (const text of ["Action Required: share unboxing video", "Please upload the invoice", "Kindly provide additional details"]) {
    assert.equal(decideByRules(ctx({ normalizedStatus: "under_review", statusText: text })).action, "reply", text)
  }
})

test("rules: open states wait for free; unknown wording asks a model to classify", () => {
  assert.equal(decideByRules(ctx({ normalizedStatus: "under_review", statusText: "Under review" })).action, "wait")
  assert.equal(decideByRules(ctx({ normalizedStatus: "submitted", statusText: "Ticket open" })).action, "wait")
  const unknown = decideByRules(ctx({ normalizedStatus: "unknown", statusText: "Seller to note the following" }))
  assert.equal(unknown.action, "operator")
  assert.equal(unknown.task, "classify")
})

test("history summary collapses repeated readings and keeps the last ones", () => {
  const history = [
    { at: "2026-11-01T00:00:00Z", outcome: "status_read", statusText: "Under review" },
    { at: "2026-11-03T00:00:00Z", outcome: "status_read", statusText: "Under review" },
    { at: "2026-11-04T00:00:00Z", outcome: "error", statusText: "" },
    { at: "2026-11-05T00:00:00Z", outcome: "status_read", statusText: "Action Required: video" },
  ]
  assert.deepEqual(summarizeHistory(history), [
    "2026-11-01 to 2026-11-03 (2 checks): Under review",
    "2026-11-05: Action Required: video",
  ])
  const long = Array.from({ length: 12 }, (_, i) => ({ at: "2026-11-01T00:00:00Z", outcome: "status_read", statusText: `state ${i}` }))
  const lines = summarizeHistory(long)
  assert.equal(lines[0], "(4 earlier states left out)")
  assert.equal(lines.length, 9)
})

test("prompt leaves out the customer and lists only the allowed actions", () => {
  const { system, user } = buildPrompt(ctx({ statusText: "Action Required: video" }), "reply", [], [])
  assert.match(system, /JSON/)
  assert.match(user, /Allowed actions: reply, operator/)
  assert.match(user, /SYN-123456789012345678/)
  assert.doesNotMatch(user, /customer/i)
})

test("answer validation refuses invented numbers, links, emails and wrong actions", () => {
  const prompt = "Ticket number: SYN-123456789012345678. Claim amount: Rs 499"
  const ok = validateModelAnswer(JSON.stringify({ action: "reply", draft: "Please find the unboxing video for ticket 123456789012345678 attached.", rationale: "asked for video", missing: [] }), "reply", prompt)
  assert.equal(ok.ok, true)
  const fenced = validateModelAnswer("```json\n" + JSON.stringify({ action: "operator", draft: "", rationale: "x", missing: ["video"] }) + "\n```", "reply", prompt)
  assert.ok(fenced.ok && fenced.answer.missing[0] === "video")
  const invented = validateModelAnswer(JSON.stringify({ action: "reply", draft: "Order 98765432 was damaged in transit, please refund.", rationale: "" }), "reply", prompt)
  assert.deepEqual(invented, { ok: false, reason: "draft contains a number not in the record (98765432)" })
  assert.equal(validateModelAnswer(JSON.stringify({ action: "reply", draft: "See https://example.test for the video proof here." }), "reply", prompt).ok, false)
  assert.equal(validateModelAnswer(JSON.stringify({ action: "reply", draft: "Write to syn@example.test for the video proof here." }), "reply", prompt).ok, false)
  assert.equal(validateModelAnswer(JSON.stringify({ action: "close", draft: "" }), "classify", prompt).ok, false)
  assert.equal(validateModelAnswer(JSON.stringify({ action: "appeal", draft: "short" }), "rejection", prompt).ok, false)
  assert.equal(validateModelAnswer("not json", "reply", prompt).ok, false)
})

const option = (provider: ModelOption["provider"], model: string): ModelOption => ({ provider, model, baseUrl: "https://syn.example.test", apiKey: "SYN-KEY" })

test("DeepSeek peak hours double its price; GLM is unchanged", () => {
  const peak = new Date("2026-12-07T07:00:00Z") // Monday 07:00 UTC
  const offPeak = new Date("2026-12-07T12:00:00Z")
  const weekend = new Date("2026-12-05T07:00:00Z") // Saturday
  assert.equal(isDeepSeekPeak(peak), true)
  assert.equal(isDeepSeekPeak(offPeak), false)
  assert.equal(isDeepSeekPeak(weekend), false)
  assert.equal(priceFor(option("deepseek", "deepseek-flash"), peak).output, 1.2)
  assert.equal(priceFor(option("deepseek", "deepseek-flash"), offPeak).output, 0.6)
  assert.equal(priceFor(option("zai", "glm-5.3-flash"), peak).output, 0.5)
  assert.equal(priceFor(option("deepseek", "SYN-unknown"), offPeak).output, 8)
})

test("cost counts cached prompt tokens at the cached rate", () => {
  const usd = costUsd({ input: 1, cachedInput: 0.1, output: 2 }, { inputTokens: 1_000_000, cachedTokens: 500_000, outputTokens: 100_000 })
  assert.equal(Number(usd.toFixed(6)), 0.75)
})

test("routing: rejection follows DeepSeek first; routine goes cheapest first; backed-off providers go last", () => {
  const models = [option("zai", "glm-5.3-flash"), option("deepseek", "deepseek-flash")]
  const offPeak = new Date("2026-12-07T12:00:00Z")
  const health = new ProviderHealth()
  assert.deepEqual(routeModels("rejection", models, offPeak, health).map((m) => m.provider), ["deepseek", "zai"])
  assert.deepEqual(routeModels("reply", models, offPeak, health).map((m) => m.provider), ["zai", "deepseek"])
  health.recordFailure("zai", "rate_limited", offPeak)
  assert.deepEqual(routeModels("reply", models, offPeak, health).map((m) => m.provider), ["deepseek", "zai"])
  assert.equal(health.isAvailable("zai", new Date(offPeak.getTime() + 61_000)), true)
  health.recordFailure("zai", "rate_limited", offPeak)
  assert.equal(health.isAvailable("zai", new Date(offPeak.getTime() + 61_000)), false, "second failure backs off two minutes")
  health.recordSuccess("zai", offPeak)
  assert.equal(health.isAvailable("zai", offPeak), true)
})

test("configured models: only providers with a key; Muse Spark contributor needs the explicit opt-in", () => {
  assert.deepEqual(configuredModels({}), [])
  assert.deepEqual(configuredModels({ DEEPSEEK_API_KEY: "SYN", META_API_KEY: "SYN" }).map((m) => m.model), ["deepseek-flash"])
  assert.deepEqual(
    configuredModels({ ZAI_API_KEY: "SYN", META_API_KEY: "SYN", AGENT_ALLOW_CONTRIBUTOR_MODELS: "1" }).map((m) => m.model),
    ["glm-5.3-flash", "muse-spark-1.3-contributor"],
  )
})

test("budget settings: blank uses the default, 0 turns models off", () => {
  assert.deepEqual(budgetFromEnv({}), { dailyUsd: 0.5, monthlyUsd: 10 })
  assert.deepEqual(budgetFromEnv({ AGENT_DAILY_BUDGET_USD: "", AGENT_MONTHLY_BUDGET_USD: "0" }), { dailyUsd: 0.5, monthlyUsd: 0 })
  assert.deepEqual(budgetFromEnv({ AGENT_DAILY_BUDGET_USD: "abc" }), { dailyUsd: 0.5, monthlyUsd: 10 })
})

test("HTTP client: JSON mode, usage with DeepSeek cache hits, errors by category without the key", async () => {
  let sent: any
  const okFetch = (async (url: string, init: RequestInit) => {
    sent = { url, init }
    return new Response(JSON.stringify({ choices: [{ message: { content: "{\"action\":\"wait\"}" } }], usage: { prompt_tokens: 100, prompt_cache_hit_tokens: 60, completion_tokens: 20 } }), { status: 200 })
  }) as typeof fetch
  const result = await chatJson(option("deepseek", "deepseek-flash"), "sys", "user", { fetchFn: okFetch })
  assert.equal(sent.url, "https://syn.example.test/chat/completions")
  assert.equal(JSON.parse(String(sent.init.body)).response_format.type, "json_object")
  assert.deepEqual(result.usage, { inputTokens: 100, cachedTokens: 60, outputTokens: 20 })

  for (const [status, category] of [[429, "rate_limited"], [503, "unavailable"], [401, "auth"], [400, "bad_request"]] as const) {
    const fail = (async () => new Response("SYN-KEY echoed", { status })) as unknown as typeof fetch
    await assert.rejects(chatJson(option("zai", "glm-5.3-flash"), "s", "u", { fetchFn: fail }), (err: unknown) => {
      assert.ok(err instanceof LlmError)
      assert.equal(err.category, category)
      assert.doesNotMatch(err.message, /SYN-KEY/)
      return true
    })
  }
  const down = (async () => { throw new Error("SYN-KEY offline") }) as unknown as typeof fetch
  await assert.rejects(chatJson(option("zai", "glm-5.3-flash"), "s", "u", { fetchFn: down }), (err: unknown) => err instanceof LlmError && err.category === "network" && err.retryable)
})
