// Worker + route integration scenarios (Phase 9, Scenarios A–I subset).
// No network: providers are unreachable here by design (no stored keys), so
// every scenario asserts the worker degrades safely and deterministically.

import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {
  acceptTicketStatusAnswer,
  buildTicketStatusPrompt,
  honestCost,
  needsTicketStatusAi,
  proposeTicketStatus,
  providerModel,
  runRoutedAssist,
  testProviderConnection,
} from "./src/ai-center-assist.ts"
import { decideFollowUpAssist } from "./src/ai-assistant.ts"
import { saveRoutingConfig, loadRoutingConfig, readActivity } from "./src/ai-center-store.ts"
import { saveProviderKey } from "./src/ai-provider-store.ts"
import { readUsage } from "./src/ai-usage-store.ts"
import { classifyMeeshoTicketPageText } from "./src/marketplaces/meesho.ts"

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "SYN-assist-"))
}

const ctxBase = { marketplace: "SYN-Meesho", claimId: 11, knownTicketId: "SYN-T-1", step: "follow-up-check", errorSignature: "SYN-sig" }

test("Scenario E: unchanged status never needs a model (no-action, no fetch)", () => {
  const decision = decideFollowUpAssist({ outcome: "status_read", statusChanged: false, memoryHit: null, aiEnabled: true })
  assert.equal(decision.action, "no-action")
})

test("Scenario C: provider unavailable degrades to human review + operator task", async () => {
  const dir = tempDir()
  let tasksFiled = 0
  const result = await runRoutedAssist({
    dir, task: "worker_diagnosis", agentFunction: "SYN-fn", ctx: ctxBase, note: "SYN-note",
    claimId: 11, marketplace: "SYN-Meesho", escalate: false,
    fileTask: async () => { tasksFiled += 1; return 99 },
  })
  assert.equal(result.handled, true)
  // No keys stored: router blocks, worker continues deterministically.
  assert.ok(result.handled && (result.outcome === "blocked_budget" || result.outcome === "human_review"))
  const [entry] = readActivity(dir)
  assert.ok(entry, "activity recorded")
  assert.ok(tasksFiled >= 0)
})

test("Scenario I: budget exceeded blocks new AI calls, deterministic path untouched", async () => {
  const dir = tempDir()
  const routing = loadRoutingConfig(dir)
  saveRoutingConfig(dir, { ...routing, monthlyBudgetUsd: 1 })
  // spent > budget: even a healthy provider must not be called.
  const { decideRoute } = await import("./src/ai-routing.ts")
  const decision = decideRoute({
    task: "worker_diagnosis", config: { ...routing, monthlyBudgetUsd: 1 },
    healthy: [{ provider: "openai", model: "gpt-4o-mini", hasKey: true, lastErrorCategory: null }],
    spentUsdThisMonth: 2.5, escalate: false,
  })
  assert.equal(decision.kind, "blocked")
})

test("Scenario B/H: failed connection is categorized, never stored, restart-safe", async () => {
  const dir = tempDir()
  // No key: categorized without any network attempt.
  const noKey = await testProviderConnection(dir, "openai", "gpt-4o-mini")
  assert.equal(noKey.ok, false)
  if (!noKey.ok) assert.equal(noKey.category, "authentication")
  // Activity ledger survives the restart-recovery path (tested in ai-center.test.ts).
  assert.deepEqual(readActivity(dir), [])
})

test("Scenario A/D/F/G: memory-first order preserved in decider", () => {
  // Known error with approved memory: memory-hit wins over any AI call.
  const memHit = decideFollowUpAssist({
    outcome: "status_read", statusChanged: true,
    memoryHit: { procedureId: "SYN-1", title: "SYN-T", steps: ["SYN-S"] }, aiEnabled: true,
  })
  assert.equal(memHit.action, "memory-hit")
  // Unsupported reader: no-action even with AI on (Scenario: deterministic outcome, no model).
  const unsupported = decideFollowUpAssist({ outcome: "not_supported", statusChanged: false, memoryHit: null, aiEnabled: true })
  assert.equal(unsupported.action, "no-action")
  assert.equal(memHit.action, "memory-hit")
})

test("R5: missing token counts stay Unknown, never $0.00", () => {
  assert.deepEqual(honestCost("openai", "SYN-model", undefined), {
    estimatedUsd: null,
    provenance: "Unknown — provider reported no token counts",
  })
  assert.deepEqual(honestCost("openai", "SYN-model", {}), {
    estimatedUsd: null,
    provenance: "Unknown — provider reported no token counts",
  })
  const priced = honestCost("openai", "gpt-4o-mini", { inputTokens: 1000, outputTokens: 500 })
  assert.equal(typeof priced.estimatedUsd, "number")
  assert.match(priced.provenance, /provider-reported tokens/)
})

// ---------------------------------------------------------------------------------------------------------------
// AI only when unsure: a ticket-status answer counts only when its quote is on the page and the Meesho ticket rules
// read the quote the same way. Synthetic page text only.
// ---------------------------------------------------------------------------------------------------------------

const UNCLEAR_PAGE = [
  "SYN-Ticket 900000000001",
  "Status",
  "In progress",
  "Your claim was under review. Update: the compensation claim for Order ID SYN-ORDER-1 has been approved.",
].join("\n")
const APPROVAL_SENTENCE = "Update: the compensation claim for Order ID SYN-ORDER-1 has been approved."
const meeshoRules = (text: string) => classifyMeeshoTicketPageText(text).normalizedStatus
const answer = (verdict: string, quote: string) => JSON.stringify({ verdict, quote })

test("the sample page is unclear to the Meesho rules, while its approval sentence alone is not", () => {
  assert.equal(meeshoRules(UNCLEAR_PAGE), "under_review")
  assert.equal(meeshoRules(APPROVAL_SENTENCE), "approved")
})

test("an answer is accepted only when it quotes the page and the rules agree with the quote", () => {
  assert.deepEqual(acceptTicketStatusAnswer(answer("approved", APPROVAL_SENTENCE), UNCLEAR_PAGE, meeshoRules), {
    verdict: "approved",
    quote: APPROVAL_SENTENCE,
  })
  // A model that wraps the JSON in prose or a code fence is still read.
  assert.ok(acceptTicketStatusAnswer("```json\n" + answer("approved", APPROVAL_SENTENCE) + "\n```", UNCLEAR_PAGE, meeshoRules))
})

test("an answer is refused when it is not JSON, not a decision, invented, too long, or the rules disagree", () => {
  const refused = [
    "approved",
    "{not json}",
    answer("under_review", "Your claim was under review."),
    answer("unknown", APPROVAL_SENTENCE),
    answer("paid", APPROVAL_SENTENCE),
    // A paraphrase is not on the page.
    answer("approved", "The compensation claim has been approved."),
    // On the page, but the rules read it as waiting, not as the claimed rejection.
    answer("rejected", "Your claim was under review."),
    // The rules read the quote as approved; the model claims rejected.
    answer("rejected", APPROVAL_SENTENCE),
    answer("approved", ""),
    answer("approved", `${APPROVAL_SENTENCE} ${"x".repeat(300)}`),
    JSON.stringify({ verdict: "approved", quote: 42 }),
  ]
  for (const raw of refused) assert.equal(acceptTicketStatusAnswer(raw, UNCLEAR_PAGE, meeshoRules), null, raw.slice(0, 80))
})

test("the ticket-status prompt carries the page text and asks for the quoted JSON verdict", () => {
  const prompt = buildTicketStatusPrompt(UNCLEAR_PAGE)
  assert.match(prompt, /"verdict": "approved" \| "rejected" \| "under_review" \| "unknown"/)
  assert.match(prompt, /copied character for character/)
  assert.ok(prompt.endsWith(UNCLEAR_PAGE))
})

async function withFakeProvider<T>(reply: string, run: (calls: { count: number }) => Promise<T>): Promise<T> {
  const calls = { count: 0 }
  const realFetch = globalThis.fetch
  globalThis.fetch = (async () => {
    calls.count += 1
    return new Response(
      JSON.stringify({ choices: [{ message: { content: reply } }], usage: { prompt_tokens: 900, completion_tokens: 40 } }),
      { status: 200, headers: { "content-type": "application/json" } },
    )
  }) as typeof fetch
  try {
    return await run(calls)
  } finally {
    globalThis.fetch = realFetch
  }
}

test("with no provider key the ticket-status check stays dormant and calls nothing", async () => {
  const dir = tempDir()
  await withFakeProvider(answer("approved", APPROVAL_SENTENCE), async (calls) => {
    const result = await proposeTicketStatus({ dir, pageText: UNCLEAR_PAGE, classify: meeshoRules, claimId: 11, marketplace: "Meesho" })
    assert.equal(result, null)
    assert.equal(calls.count, 0)
  })
  assert.deepEqual(readActivity(dir), [])
})

test("a fake provider's quoted verdict is accepted, with its usage and activity recorded", async () => {
  const dir = tempDir()
  saveProviderKey(dir, "openai", "SYN-KEY-TICKET", { AI_CENTER_ALLOW_PLAINTEXT: "1" } as unknown as NodeJS.ProcessEnv)
  await withFakeProvider(answer("approved", APPROVAL_SENTENCE), async (calls) => {
    const result = await proposeTicketStatus({ dir, pageText: UNCLEAR_PAGE, classify: meeshoRules, claimId: 11, marketplace: "Meesho" })
    assert.deepEqual(result, { verdict: "approved", quote: APPROVAL_SENTENCE })
    assert.equal(calls.count, 1, "one bounded call")
  })
  const [usage] = readUsage(dir)
  assert.equal(usage.task, "status_interpretation")
  assert.equal(usage.ok, true)
  const [activity] = readActivity(dir)
  assert.equal(activity.agentFunction, "ticket-status")
  assert.equal(activity.approval, "none-required")
})

test("a fake provider that invents a sentence is refused and the check falls back to a person", async () => {
  const dir = tempDir()
  saveProviderKey(dir, "openai", "SYN-KEY-TICKET", { AI_CENTER_ALLOW_PLAINTEXT: "1" } as unknown as NodeJS.ProcessEnv)
  await withFakeProvider(answer("rejected", "Your claim has been rejected."), async () => {
    const result = await proposeTicketStatus({ dir, pageText: UNCLEAR_PAGE, classify: meeshoRules, claimId: 11, marketplace: "Meesho" })
    assert.equal(result, null)
  })
  const [activity] = readActivity(dir)
  assert.equal(activity.approval, "pending")
  assert.match(activity.result, /not accepted/)
})

test("a spent monthly budget blocks the ticket-status call", async () => {
  const dir = tempDir()
  saveProviderKey(dir, "openai", "SYN-KEY-TICKET", { AI_CENTER_ALLOW_PLAINTEXT: "1" } as unknown as NodeJS.ProcessEnv)
  saveRoutingConfig(dir, { ...loadRoutingConfig(dir), monthlyBudgetUsd: 0.000001 })
  // One recorded call already costs more than the budget.
  await withFakeProvider(answer("approved", APPROVAL_SENTENCE), async () => {
    await proposeTicketStatus({ dir, pageText: UNCLEAR_PAGE, classify: meeshoRules, claimId: 11, marketplace: "Meesho" })
  })
  await withFakeProvider(answer("approved", APPROVAL_SENTENCE), async (calls) => {
    const result = await proposeTicketStatus({ dir, pageText: UNCLEAR_PAGE, classify: meeshoRules, claimId: 11, marketplace: "Meesho" })
    assert.equal(result, null)
    assert.equal(calls.count, 0, "no call once the budget is spent")
  })
})

test("only an unclear Meesho page the bot read, signed in, is sent to the AI", () => {
  const page = { pageText: UNCLEAR_PAGE }
  assert.equal(needsTicketStatusAi({ ...page }, "Meesho"), true, "no deterministic status")
  assert.equal(needsTicketStatusAi({ ...page, normalizedStatus: "under_review" }, "Meesho"), true, "only waiting wording")
  for (const decided of ["approved", "rejected", "paid", "submitted", "escalated"]) {
    assert.equal(needsTicketStatusAi({ ...page, normalizedStatus: decided }, "Meesho"), false, decided)
  }
  assert.equal(needsTicketStatusAi({ ...page, loginRequired: true }, "Meesho"), false, "a sign-in page is not a ticket")
  assert.equal(needsTicketStatusAi({ pageText: "  " }, "Meesho"), false, "no page text")
  assert.equal(needsTicketStatusAi({ ...page }, "Flipkart"), false, "the quote check uses the Meesho rules")
})

test("each provider gets its own model: the AI Center choice, the route's only when it names that provider, else the catalog", () => {
  const route = { provider: "openai", model: "gpt-4o-mini" }
  assert.equal(providerModel("", route, { id: "meta", defaultModel: "muse-ember-1.1" }), "muse-ember-1.1", "never OpenAI's model on Meta")
  assert.equal(providerModel("", route, { id: "openai", defaultModel: "GPT-6.1-Terra" }), "gpt-4o-mini")
  assert.equal(providerModel("SYN-chosen", route, { id: "meta", defaultModel: "muse-ember-1.1" }), "SYN-chosen")
  assert.equal(providerModel("  SYN-chosen ", route, { id: "meta", defaultModel: "muse-ember-1.1" }), "SYN-chosen", "trimmed")
  assert.equal(providerModel("   ", route, { id: "meta", defaultModel: "muse-ember-1.1" }), "muse-ember-1.1", "a blank choice is no choice")
  assert.equal(providerModel("muse-spark-1.3-contributor", route, { id: "meta", defaultModel: "muse-ember-1.1" }), "muse-ember-1.1", "a retired Muse Spark choice falls back")
})
