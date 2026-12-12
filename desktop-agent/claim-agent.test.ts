// Pure checks for the claim agent the desktop engine runs (desktop-agent/src/claim-agent): rules, history summary,
// answer validation, model routing, pricing, back-off, local keys and the HTTP client, then the decide pass against
// a fake server bridge. No database, no network. All values start with SYN.
import { test } from "node:test"
import assert from "node:assert/strict"
import { buildPrompt, decideByRules, summarizeHistory, validateModelAnswer, type ClaimContext } from "./src/claim-agent/decide.js"
import { configuredModels, costUsd, isDeepSeekPeak, priceFor, ProviderHealth, routeModels, type ModelOption, type ProviderId } from "./src/claim-agent/models.js"
import { chatJson, LlmError } from "./src/claim-agent/llm.js"
import { decideTicket, runAgentCycle, type AgentBridge, type AgentDeps, type DecisionPost, type PendingBatch, type PendingTicket } from "./src/claim-agent/worker.js"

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
  for (const text of ["Action Required: share unboxing video", "Please upload the invoice", "Kindly provide additional details", "Awaiting Seller Response", "Awaiting your response"]) {
    assert.equal(decideByRules(ctx({ normalizedStatus: "under_review", statusText: text })).action, "reply", text)
  }
})

test("rules: open states wait for free; unknown wording asks a model to classify", () => {
  assert.equal(decideByRules(ctx({ normalizedStatus: "under_review", statusText: "Under review" })).action, "wait")
  assert.equal(decideByRules(ctx({ normalizedStatus: "under_review", statusText: "Awaiting Agent Response" })).action, "wait", "the portal's own wait")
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

test("configured models: only providers with a key saved on this PC; Muse Spark contributor needs the explicit opt-in", () => {
  const keys = (saved: Partial<Record<ProviderId, string>>) => (provider: ProviderId) => saved[provider] ?? null
  assert.deepEqual(configuredModels(keys({}), {}), [])
  assert.deepEqual(configuredModels(keys({ deepseek: "SYN", meta: "SYN" }), {}).map((m) => m.model), ["deepseek-flash"])
  assert.deepEqual(
    configuredModels(keys({ zai: "SYN", meta: "SYN" }), { AGENT_ALLOW_CONTRIBUTOR_MODELS: "1" }).map((m) => m.model),
    ["glm-5.3-flash", "muse-spark-1.3-contributor"],
  )
  assert.equal(configuredModels(keys({ deepseek: "SYN-KEY" }), { AGENT_DEEPSEEK_MODEL: "SYN-model" })[0].model, "SYN-model")
  assert.equal(configuredModels(keys({ deepseek: "  " }), {}).length, 0, "a blank saved key is no key")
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
  await assert.rejects(chatJson(option("zai", "glm-5.3-flash"), "s", "u", { fetchFn: down }), (err: unknown) => err instanceof LlmError && err.category === "network")
})

// ---------------------------------------------------------------------------------------------------------------
// The decide pass against a fake server bridge
// ---------------------------------------------------------------------------------------------------------------

let chatCalls = 0
// Answers with the first allowed action and a draft that carries no number, so it always validates.
const fakeChat: AgentDeps["chat"] = async (_option, _system, user) => {
  chatCalls += 1
  const action = /Allowed actions: (\w+)/.exec(user)?.[1] ?? "operator"
  return {
    text: JSON.stringify({ action, draft: "SYN draft: the unboxing video and photos are attached for your review.", rationale: "SYN rationale", missing: [] }),
    usage: { inputTokens: 1200, cachedTokens: 0, outputTokens: 80 },
    latencyMs: 5,
  }
}

const ticket = (followUpId: number, statusText: string, normalizedStatus: string, over: Partial<PendingTicket> = {}): PendingTicket => ({
  ...ctx({ claimId: 100 + followUpId, followUpId, statusText, normalizedStatus }),
  procedures: [{ id: 7, title: "SYN procedure", steps: ["SYN step"] }],
  cases: [{ claimId: 55, outcome: "approved", issue: "Damaged", reason: "SYN", lastTicketText: "SYN approved", draft: "" }],
  ...over,
})

const budget = { dailyUsd: 100, monthlyUsd: 100 }

function fakeBridge(tickets: PendingTicket[], over: Partial<PendingBatch> = {}): AgentBridge & { posts: DecisionPost[] } {
  const posts: DecisionPost[] = []
  return {
    posts,
    pending: async () => ({ tickets, budget, spent: { day: 0, month: 0 }, ...over }),
    submit: async (post) => {
      posts.push(post)
      return true
    },
  }
}

const deps = (bridge: AgentBridge, models: ModelOption[] = [option("deepseek", "deepseek-flash")]): AgentDeps => ({
  bridge, config: { models, batchSize: 5, maxCycleMs: 60_000 }, health: new ProviderHealth(), chat: fakeChat,
  now: () => new Date("2026-12-07T12:00:00Z"),
})

test("decide pass: a proof request gets a model-drafted reply with its cost, memory and usage row", async () => {
  chatCalls = 0
  const bridge = fakeBridge([ticket(1, "Action Required: please share the unboxing video", "under_review")])
  assert.deepEqual(await runAgentCycle(deps(bridge)), { decided: 1, failed: 0, pending: 1 })
  const [post] = bridge.posts
  assert.equal(post.action, "reply")
  assert.equal(post.decidedBy, "model")
  assert.equal(post.model, "deepseek-flash")
  assert.match(post.draftText, /^SYN draft/)
  assert.ok(post.costUsd > 0)
  assert.equal(post.retry, false)
  assert.equal(post.task, "reply")
  assert.deepEqual([post.procedureIds, post.similarClaimIds], [[7], [55]])
  assert.equal(post.usage.length, 1)
  assert.deepEqual([post.usage[0].task, post.usage[0].ok, post.usage[0].estimatedUsd], ["reply", true, post.costUsd])
  assert.equal(chatCalls, 1)
})

test("decide pass: under review waits and approved closes, both without a model call", async () => {
  chatCalls = 0
  const bridge = fakeBridge([ticket(2, "Under review", "under_review"), ticket(3, "Claim approved", "approved")])
  await runAgentCycle(deps(bridge))
  assert.deepEqual(bridge.posts.map((p) => [p.action, p.decidedBy, p.costUsd, p.usage.length, p.task]), [["wait", "rules", 0, 0, ""], ["close", "rules", 0, 0, ""]])
  assert.deepEqual(bridge.posts[0].procedureIds, [], "rules alone use no memory")
  assert.equal(chatCalls, 0)
})

test("decide pass: no saved key, or the budget reached, hands the rejection to a person and asks for a retry", async () => {
  chatCalls = 0
  const noKey = fakeBridge([ticket(4, "Rejected | Reason: SYN product not received", "rejected")])
  await runAgentCycle(deps(noKey, []))
  assert.equal(noKey.posts[0].action, "operator")
  assert.match(noKey.posts[0].rationale, /no AI provider key is saved in the desktop app/)
  assert.equal(noKey.posts[0].draftText, "")
  assert.equal(noKey.posts[0].retry, true)

  const broke = fakeBridge([ticket(5, "Rejected | Reason: SYN product not received", "rejected")], { spent: { day: 100, month: 1 } })
  await runAgentCycle(deps(broke))
  assert.match(broke.posts[0].rationale, /AI budget reached/)
  assert.equal(broke.posts[0].retry, true)
  assert.equal(chatCalls, 0)
})

test("decide pass: spend made earlier in the pass counts against the budget before the server sees it", async () => {
  chatCalls = 0
  // Each fake call costs (1200 * 0.15 + 80 * 0.6) / 1e6 = $0.000228. Under a $0.0002 cap the first call may go
  // (nothing spent yet) and the second may not (spent is now over the cap).
  const bridge = fakeBridge(
    [ticket(6, "Rejected | Reason: SYN", "rejected"), ticket(7, "Rejected | Reason: SYN", "rejected")],
    { budget: { dailyUsd: 0.0002, monthlyUsd: 10 } },
  )
  await runAgentCycle(deps(bridge))
  assert.deepEqual(bridge.posts.map((p) => p.action), ["appeal", "operator"])
  assert.match(bridge.posts[1].rationale, /AI budget reached/)
  assert.equal(chatCalls, 1)
})

test("decide pass: an invalid answer falls back to the next model, failed calls are still usage rows", async () => {
  let calls = 0
  const chat: AgentDeps["chat"] = async (option, system, user) => {
    calls += 1
    if (option.provider === "deepseek") throw new LlmError("rate_limited", "deepseek: HTTP 429")
    return fakeChat!(option, system, user)
  }
  const bridge = fakeBridge([ticket(8, "Rejected | Reason: SYN", "rejected")])
  await runAgentCycle({ ...deps(bridge, [option("deepseek", "deepseek-flash"), option("zai", "glm-5.3-flash")]), chat })
  const [post] = bridge.posts
  assert.deepEqual([post.action, post.provider, post.fallback], ["appeal", "zai", true])
  assert.deepEqual(post.usage.map((u) => [u.provider, u.ok, u.errorCategory]), [["deepseek", false, "rate_limited"], ["zai", true, ""]])
  assert.equal(calls, 2)
})

test("decide pass: a failed post is counted and the rest still run; an unreachable server decides nothing", async () => {
  const bridge = fakeBridge([ticket(9, "Under review", "under_review"), ticket(10, "Under review", "under_review")])
  let first = true
  bridge.submit = async (post) => {
    if (first) {
      first = false
      throw new Error("Decision not stored (HTTP 503).")
    }
    bridge.posts.push(post)
    return true
  }
  assert.deepEqual(await runAgentCycle(deps(bridge)), { decided: 1, failed: 1, pending: 2 })
  const offline: AgentBridge = { pending: async () => null, submit: async () => assert.fail("nothing to submit") }
  assert.deepEqual(await runAgentCycle(deps(offline)), { decided: 0, failed: 0, pending: 0 })
})

test("decide pass: starts no new reading once the pass time is used up", async () => {
  let clock = 0
  const bridge = fakeBridge([ticket(11, "Under review", "under_review"), ticket(12, "Under review", "under_review")])
  bridge.submit = async (post) => {
    bridge.posts.push(post)
    clock += 61_000
    return true
  }
  await runAgentCycle({ ...deps(bridge), now: () => new Date(Date.UTC(2026, 11, 7) + clock) })
  assert.equal(bridge.posts.length, 1)
})

test("decideTicket: rejected after two appeal drafts goes to a person without a model", async () => {
  chatCalls = 0
  const post = await decideTicket(deps(fakeBridge([])), ticket(13, "Rejected", "rejected", { priorAppeals: 2 }), budget, { day: 0, month: 0 })
  assert.deepEqual([post.action, post.decidedBy, post.retry, post.task], ["operator", "rules", false, ""])
  assert.equal(chatCalls, 0)
})
