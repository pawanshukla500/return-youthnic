// Checks for the local AI orchestration core: disabled-by-default config,
// safe-action validation (never invent, never bypass, never submit), bounded
// retries that degrade to human review, and metadata-only usage tracking.

import test from "node:test"
import assert from "node:assert/strict"
import {
  aiUsageSnapshot,
  ASSIST_SYSTEM_PROMPT,
  buildDiagnosticPrompt,
  decideFollowUpAssist,
  GatewayProvider,
  loadAiAssistConfig,
  providerFromConfig,
  requestAiProposal,
  resetAiUsageForTests,
  validateAiProposal,
  type AssistanceContext,
  type AiProvider,
} from "./src/ai-assistant.ts"

const CTX: AssistanceContext = {
  marketplace: "Meesho",
  claimId: 42,
  knownTicketId: "SYN-TICKET-1",
  step: "submit",
  errorSignature: "claim button not found",
}

test("AI assistance is off until the operator opts in", () => {
  const clean = loadAiAssistConfig({} as NodeJS.ProcessEnv)
  assert.equal(clean.enabled, false)
  assert.equal(clean.maxCallsPerJob, 2)
  assert.equal(clean.timeoutMs, 20000)
  assert.equal(providerFromConfig(clean), null)
})

test("gateway provider needs an explicit URL and token", () => {
  const configured = loadAiAssistConfig({
    AI_ASSIST_ENABLED: "1",
    AI_GATEWAY_URL: "https://gateway.example",
    AI_GATEWAY_TOKEN: "syn-token",
    AI_MODEL_NAME: "syn-model",
    AI_MAX_CALLS_PER_JOB: "3",
    AI_TIMEOUT_MS: "5000",
  } as NodeJS.ProcessEnv)
  assert.equal(configured.enabled, true)
  assert.equal(configured.maxCallsPerJob, 3)
  assert.ok(providerFromConfig(configured) instanceof GatewayProvider)
  assert.throws(() => new GatewayProvider("", "token", "model", 1000), /AI_GATEWAY_URL/)
  assert.throws(() => new GatewayProvider("https://x.example", "", "model", 1000), /AI_GATEWAY_TOKEN/)
})

test("only safe, evidence-grounded proposals validate", () => {
  assert.equal(
    validateAiProposal({ kind: "suggest_selector", summary: "SYN-Try the secondary submit button." }, CTX),
    true,
  )
  // Sending, submitting, auth bypass, and code changes are never safe.
  for (const kind of ["submit_claim", "send_response", "bypass_captcha", "edit_source", "run_sql", ""]) {
    assert.equal(validateAiProposal({ kind, summary: "SYN-Do it." }, CTX), false, kind || "(blank)")
  }
  // The model must never invent a ticket reference.
  assert.equal(
    validateAiProposal(
      { kind: "draft_response", summary: "SYN-Draft.", ticketRef: "SYN-TICKET-9" },
      CTX,
    ),
    false,
  )
  assert.equal(
    validateAiProposal(
      { kind: "draft_response", summary: "SYN-Draft.", ticketRef: "SYN-TICKET-1" },
      CTX,
    ),
    true,
  )
  assert.equal(validateAiProposal({ kind: "retry_step", summary: "  " }, CTX), false)
  assert.equal(validateAiProposal({ kind: "retry_step", summary: "x".repeat(2001) }, CTX), false)
})

test("no provider means no call and no throw", async () => {
  resetAiUsageForTests()
  assert.equal(await requestAiProposal(null, { prompt: "SYN-Hello" }, 2), null)
  assert.equal(aiUsageSnapshot().calls, 0)
})

test("retries are bounded and failures degrade to human review", async () => {
  resetAiUsageForTests()
  let calls = 0
  const failing: AiProvider = {
    generateText: async () => {
      calls += 1
      throw new Error("SYN-Gateway down")
    },
  }
  assert.equal(await requestAiProposal(failing, { prompt: "SYN-Hello" }, 2), null)
  assert.equal(calls, 2)
  assert.equal(aiUsageSnapshot().failures, 2)
})

test("attempts never exceed the cap even when asked for more", async () => {
  resetAiUsageForTests()
  let calls = 0
  const failing: AiProvider = {
    generateText: async () => {
      calls += 1
      throw new Error("SYN-Still down")
    },
  }
  assert.equal(await requestAiProposal(failing, { prompt: "SYN-Hello" }, 99), null)
  assert.equal(calls, 3)
})

test("a recovery on retry returns the text", async () => {
  resetAiUsageForTests()
  let calls = 0
  const flaky: AiProvider = {
    generateText: async () => {
      calls += 1
      if (calls === 1) throw new Error("SYN-Blip")
      return { text: "SYN-Try the secondary selector." }
    },
  }
  assert.equal((await requestAiProposal(flaky, { prompt: "SYN-Hello" }, 2))?.text, "SYN-Try the secondary selector.")
})

test("diagnostic prompts carry context, never credentials", () => {
  const prompt = buildDiagnosticPrompt(CTX, "SYN-Extra note here.")
  assert.match(prompt, /Meesho/)
  assert.match(prompt, /SYN-TICKET-1/)
  assert.match(prompt, /claim button not found/)
  assert.match(prompt, /SYN-Extra note here/)
  assert.doesNotMatch(prompt, /token/i)
})

test("unchanged tickets and unsupported readers need no assistance", () => {
  assert.deepEqual(
    decideFollowUpAssist({ outcome: "status_read", statusChanged: false, memoryHit: null, aiEnabled: true }),
    { action: "no-action", reason: "ticket state unchanged since the previous check" },
  )
  assert.deepEqual(
    decideFollowUpAssist({ outcome: "not_supported", statusChanged: false, memoryHit: null, aiEnabled: true }),
    { action: "no-action", reason: "marketplace has no status reader" },
  )
})

test("an approved procedure beats a model call", () => {
  const hit = { procedureId: "SYN-P1", title: "SYN-Fix", steps: ["SYN-Step"] }
  const decision = decideFollowUpAssist({ outcome: "error", statusChanged: false, memoryHit: hit, aiEnabled: true })
  assert.equal(decision.action, "memory-hit")
  if (decision.action === "memory-hit") assert.equal(decision.procedure.procedureId, "SYN-P1")
})

test("without memory the worker uses AI only when enabled", () => {
  assert.equal(
    decideFollowUpAssist({ outcome: "error", statusChanged: false, memoryHit: null, aiEnabled: true }).action,
    "ai-needed",
  )
  assert.deepEqual(
    decideFollowUpAssist({ outcome: "login_required", statusChanged: false, memoryHit: null, aiEnabled: false }),
    { action: "human-review", reason: "no approved procedure and AI assistance is off" },
  )
  // A changed ticket reading is the claim agent's to decide: no "needs review" task for it.
  assert.deepEqual(
    decideFollowUpAssist({ outcome: "status_read", statusChanged: true, memoryHit: null, aiEnabled: false }),
    { action: "no-action", reason: "the claim agent decides ticket readings" },
  )
})

test("proposals keep provider-reported usage in the result and ledger", async () => {
  resetAiUsageForTests()
  const provider: AiProvider = {
    generateText: async () => ({
      text: "SYN-Draft.",
      usage: { inputTokens: 11, outputTokens: 7, cachedTokens: 3, reasoningTokens: 2 },
    }),
  }
  const answered = await requestAiProposal(provider, { prompt: "SYN-Hello" }, 1)
  assert.deepEqual(answered?.usage, { inputTokens: 11, outputTokens: 7, cachedTokens: 3, reasoningTokens: 2 })
  assert.deepEqual(aiUsageSnapshot().lastUsage, { inputTokens: 11, outputTokens: 7, cachedTokens: 3, reasoningTokens: 2 })
})

test("the assist system prompt keeps its never-invent instruction (no stray unary plus)", () => {
  assert.ok(ASSIST_SYSTEM_PROMPT.includes("Never invent ticket IDs, evidence, or credentials."))
  assert.ok(!ASSIST_SYSTEM_PROMPT.includes("NaN"))
})
