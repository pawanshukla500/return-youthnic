// Pure checks for the server side of the claim agent (server/claim-agent/store.ts): the budget settings it serves to
// the desktop, and the validation a posted decision passes before any query runs. The decide step itself (rules,
// models, answer checks) runs in the desktop engine and is tested in desktop-agent/claim-agent.test.ts.
import { test } from "node:test"
import assert from "node:assert/strict"
import type pg from "pg"
import { budgetFromEnv, storeDecision } from "../claim-agent/store.js"
import { ServiceError } from "../register-service.js"

test("budget settings: blank uses the default, 0 turns models off", () => {
  assert.deepEqual(budgetFromEnv({}), { dailyUsd: 0.5, monthlyUsd: 10 })
  assert.deepEqual(budgetFromEnv({ AGENT_DAILY_BUDGET_USD: "", AGENT_MONTHLY_BUDGET_USD: "0" }), { dailyUsd: 0.5, monthlyUsd: 0 })
  assert.deepEqual(budgetFromEnv({ AGENT_DAILY_BUDGET_USD: "abc" }), { dailyUsd: 0.5, monthlyUsd: 10 })
})

test("a posted decision is refused before any query when its shape is wrong", async () => {
  const noDb = { query: () => assert.fail("no query may run for an invalid body") } as unknown as pg.Pool
  const valid = { followUpId: 1, checkCount: 1, action: "wait", decidedBy: "rules" }
  for (const body of [
    { ...valid, followUpId: 0 },
    { ...valid, checkCount: "x" },
    { ...valid, action: "send" },
    { ...valid, decidedBy: "server" },
    { ...valid, task: "SYN-task" },
  ]) {
    await assert.rejects(storeDecision(noDb, { all: true }, body), (err: unknown) => err instanceof ServiceError && err.status === 400, JSON.stringify(body))
  }
})
