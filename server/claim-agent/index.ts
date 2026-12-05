import http from "node:http"
import { databaseUrl, getPool } from "../db.js"
import { budgetFromEnv, configuredModels, ProviderHealth } from "./models.js"
import { agentTablesReady, spentUsd } from "./store.js"
import { runAgentCycle, type AgentConfig } from "./worker.js"

/**
 * Central claim agent: its own container (Claim-Agent), same image as the web app. It reads the ticket readings
 * the desktop reports, decides the next step per ticket, and drafts replies and appeals with low-cost models.
 * It opens no marketplace page and exposes nothing outside the container: the health endpoint listens on
 * 127.0.0.1 for the Docker health check only. The web app applies the schema; this process never runs DDL.
 */

const num = (name: string, fallback: number) => {
  const raw = String(process.env[name] ?? "").trim()
  const value = Number(raw)
  return raw !== "" && Number.isFinite(value) && value >= 0 ? value : fallback
}

const budget = budgetFromEnv()
const config: AgentConfig = {
  models: configuredModels(),
  dailyBudgetUsd: budget.dailyUsd,
  monthlyBudgetUsd: budget.monthlyUsd,
  batchSize: Math.max(1, Math.floor(num("AGENT_BATCH_SIZE", 10))),
}
const intervalMs = Math.max(30, num("AGENT_POLL_SECONDS", 300)) * 1000
const health = new ProviderHealth()
const state = { startedAt: new Date().toISOString(), lastCycleAt: "", lastError: "", decidedTotal: 0 }
const log = (message: string) => console.log(`[claim-agent] ${new Date().toISOString()} ${message}`)

if (!databaseUrl()) {
  log("DATABASE_URL is not set; exiting.")
  process.exit(1)
}
const db = getPool()

async function cycle(): Promise<void> {
  try {
    if (!(await agentTablesReady(db))) {
      state.lastError = "claim_agent_decisions does not exist yet; the web app applies the schema on start"
      log(state.lastError)
      return
    }
    const result = await runAgentCycle({ db, config, health, log })
    state.decidedTotal += result.decided
    state.lastCycleAt = new Date().toISOString()
    state.lastError = result.failed ? `${result.failed} ticket(s) failed in the last cycle` : ""
  } catch (error) {
    state.lastError = error instanceof Error ? error.message : String(error)
    log(`cycle failed: ${state.lastError}`)
  }
}

// Healthy once a cycle has finished within three poll intervals. Provider keys are reported by name only.
const server = http.createServer(async (req, res) => {
  if (req.url !== "/health") {
    res.writeHead(404).end()
    return
  }
  const fresh = Boolean(state.lastCycleAt) && Date.now() - Date.parse(state.lastCycleAt) < intervalMs * 3
  const spent = await spentUsd(db).catch(() => null)
  res.writeHead(fresh ? 200 : 503, { "content-type": "application/json" })
  res.end(JSON.stringify({
    ok: fresh,
    ...state,
    pollSeconds: intervalMs / 1000,
    models: config.models.map((m) => ({ provider: m.provider, model: m.model })),
    providerHealth: health.snapshot(new Date()),
    budget: { dailyUsd: config.dailyBudgetUsd, monthlyUsd: config.monthlyBudgetUsd, spent },
  }))
})
server.listen(Number(process.env.AGENT_HEALTH_PORT) || 3010, "127.0.0.1")

let timer: NodeJS.Timeout | undefined
let running: Promise<void> = Promise.resolve()
const loop = () => {
  running = cycle().finally(() => {
    timer = setTimeout(loop, intervalMs)
  })
}

const stop = async () => {
  if (timer) clearTimeout(timer)
  await running.catch(() => {})
  server.close()
  await db.end().catch(() => {})
  process.exit(0)
}
process.on("SIGTERM", stop)
process.on("SIGINT", stop)

log(`started; models: ${config.models.map((m) => m.model).join(", ") || "none (rules only)"}; every ${intervalMs / 1000}s`)
loop()
