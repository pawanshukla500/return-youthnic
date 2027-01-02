import crypto from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import os from "node:os"
import { Readable } from "node:stream"
import { pipeline } from "node:stream/promises"
import { loadAgentConfig, saveAgentConfig, type AgentConfig } from "./config.js"
import { operatorAuthorization } from "./operator-session.js"
import { logger } from "./logger.js"
import { getPanelStatuses } from "./panel-queue.js"
import type { DecisionPost, PendingBatch } from "./claim-agent/worker.js"
import type { TrackingEntry } from "./tracking-state.js"
import { RecallRejected, type RecallApi, type RecallWork } from "./flipkart-recall.js"


const appVersion = (): string => process.env.RETURN_APP_VERSION || process.env.npm_package_version || "1.1.0"

// Heartbeat state kept between heartbeats (contract C1): the job being filed now, and the last agent-level failure.
let heartbeatJob: { activeJobId: number; marketplace: string } | null = null
let lastAgentError: { message: string; at: string } | null = null

/** The job the worker is filing now (null when it settles); every heartbeat reports it until then. */
export function setHeartbeatJob(job: { activeJobId: number; marketplace: string } | null): void {
  heartbeatJob = job
}

/** Records an agent-level failure (registration, job poll, waiting for sign-in) for the dashboard; a good poll clears it. */
export function noteAgentError(message: string): void {
  lastAgentError = { message: scrubLocalPaths(message), at: new Date().toISOString() }
}

/** Heartbeats leave this PC: a local file path in a panel's last result is replaced, never sent. */
export function scrubLocalPaths(text: string): string {
  const home = os.homedir()
  // A Windows profile folder may hold a space ("SYN User"), so the home folder and quoted paths are replaced whole first.
  if (home.length > 3) text = text.replace(new RegExp(`${home.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[^\\s'"<>)]*`, "g"), "[local path]")
  text = text.replace(/(['"])(?:[A-Za-z]:[\\/]|\\\\|\/(?:home|Users|tmp|var|root|opt|mnt|private)\/)[^'"]*\1/g, "$1[local path]$1")
  // Only where a path starts (line start, space, quote, bracket), so a URL such as https://host/tmp/x is left alone.
  return text.replace(/(?<=^|[\s'"(])(?:[A-Za-z]:[\\/]|\\\\|\/(?:home|Users|tmp|var|root|opt|mnt|private)\/)[^\s'"<>)]*/g, "[local path]")
}

/** The heartbeat's currentTaskInfo (contract C1): no profile folder, local path or secret ever goes in it. */
function heartbeatTaskInfo(userDataDir: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ...extra,
    status: heartbeatJob ? "busy" : "idle",
    version: appVersion(),
    ...(heartbeatJob || {}),
    panels: getPanelStatuses(userDataDir).map((panel) => ({
      key: panel.key,
      name: panel.name,
      automated: panel.automated,
      state: panel.state,
      reloginRequired: panel.reloginRequired,
      sessionSavedAt: panel.sessionSavedAt,
      sessionCheckedAt: panel.sessionCheckedAt,
      sessionValid: panel.sessionValid,
      lastResult: panel.lastResult === null ? null : scrubLocalPaths(panel.lastResult),
      lastResultAt: panel.lastResultAt,
      consecutiveErrors: panel.consecutiveErrors,
    })),
    ...(lastAgentError ? { lastError: lastAgentError } : {}),
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

export type JobPollResult = {
  hasJob: boolean
  job?: {
    jobId: number
    claimId: number
    stage: string
    checkpoint?: string
    marketplace: string
    orderNumber: string
    trackingId: string
  }
}

export type FollowUpOutcome = "status_read" | "not_supported" | "login_required" | "not_found" | "error"

export type FollowUpPollResult = {
  hasFollowUp: boolean
  followUp?: {
    followUpId: number
    claimId: number
    marketplace: string
    accountName: string
    marketplaceClaimId: string
    portalUrl: string
    /** Sent by servers from 1.3.51; Flipkart reads an Incident ID ticket by it. */
    trackingId?: string
    /** The claim's item (Flipkart Order Item ID), when the server sends it: Flipkart trusts only that item's claim panel. */
    subOrderId?: string
  }
}

export type AiMemoryProcedureDto = {
  id: number
  marketplace: string
  errorSignature: string
  title: string
  steps: string[]
  status: string
  updatedAt: string
}

export type OperatorTaskKind = "missing_evidence" | "pending_approval" | "claim_rejection" | "tracking_failure" | "expired_session" | "operator_action" | "overdue_work"

export type FollowUpReportResult = { statusChanged: boolean; isActive: boolean; normalizedStatus: string; nextCheckAt: string }

export type FollowUpReport = {
  outcome: FollowUpOutcome
  statusText?: string
  normalizedStatus?: string
  note?: string
  screenshotPath?: string
  /** Flipkart: the claim's Incident ID ("IN" + 20 digits) read on its own details panel; sent only when found. */
  incidentId?: string
  /** True when the claim's own panel was read; servers flag a stored Claim ID with no Incident ID only then. */
  incidentChecked?: boolean
}

/**
 * The dashboard's follow-up read. `ok: false` means the list could not be read, and `error` says why, so the
 * dashboard never shows "nothing is tracked" for a failed read.
 */
export type FollowUpListResult = {
  ok: boolean
  status: number
  error: string
  rows: any[]
  total: number
  summary: unknown
}

export type JobExecutionBundle = {
  jobId: number
  claimId: number
  stage: string
  checkpoint?: string
  claimStatus: string
  marketplace: string
  accountName: string
  portalUrl: string
  credentials: { username: string; password: string; authState: Record<string, unknown> }
  automationMode: string
  requireApprovalBeforeSubmit: boolean
  claim: {
    orderNumber: string
    subOrderId: string
    trackingId: string
    packetId: string
    packetState: string
    marketplaceIssueCode: string
    sku: string
    customerName: string
    totalPrice: number
    claimReason: string
    claimTitle: string
    claimDescription: string
    claimContent: string
    remarks: string
    returnType?: string
    /** Missing component names recorded at the bench (e.g. ["Top", "Dupatta"]); servers before 1.3.47 send none. */
    missingComponents?: string[]
    /** Units of the item the issue affects, from the bench scan's issues; 0 or missing means "not recorded". */
    affectedQuantity?: number
    /**
     * Myntra "Partial Return": the disputed amount for the missing parts of this order line, from the amounts set in
     * Admin ("350" or "350.50", exact rupees), and the parts it covers. `problem` says why there is no amount.
     * Servers before 1.3.71 send none.
     */
    partialReturn?: { amount: string; parts: string; problem: string }
    /**
     * Amazon SAFE-T details recorded on the phone (server amazon-safet.ts, 1.3.85): the sub-reason (ADMGD-a…f for a
     * damaged or used return, MSNG-a for missing parts), the observed condition, each missing part with its quantity and
     * amount ("350.00", or "" when only the total is known), the INR total and its basis. Older servers send none.
     */
    safeT?: {
      subReason: string
      observedCondition: string
      missingParts: Array<{ part: string; quantity: number; amount: string }>
      amount: string
      amountBasis: string
    }
    /**
     * Amazon return of two or more items: what a person chose to claim for each (Claims → View details), with the SAFE-T
     * Claim ID of any already filed; [] until someone chooses. Absent for a one-item return.
     */
    safeTItems?: Array<{ asin: string; sku: string; name: string; maxQuantity: number; issueCode: string; quantity: number; claimId: string }>
    /** Amazon: SAFE-T Claim IDs that other claims hold for the order's other items, which are not this return's. */
    otherItemClaimIds?: string[]
    /** Flipkart: the uploaded "OBD Remarks" saved with the scan and the server's OBD check of the issues against them. */
    obdRemarks?: string
    obdCheck?: string
  }
  evidenceFiles: Array<{
    id: number
    fieldKey: string
    fieldType: string
    originalFilename: string
    mimeType: string
    sizeBytes: number
    contentHash: string
    storageObjectPath: string
  }>
}

/**
 * Time allowed for one evidence download, body included: 90 s plus about 4 Mbit/s for its size, at most 10 minutes
 * (inside the 15-minute job lease). A flat 90 s aborted a large HD video on a slow line on every retry.
 */
export function evidenceDownloadTimeoutMs(sizeBytes: number): number {
  return Math.min(10 * 60_000, 90_000 + Math.ceil(Math.max(0, sizeBytes || 0) / 500))
}

export class AgentBackendClient {
  private apiKey: string
  private agentId = 0
  private authorized = true
  private isRegistered = false

  constructor(private config: AgentConfig) {
    this.apiKey = config.apiKey
  }

  private async fetchWithTimeout(url: string, init: RequestInit = {}, timeoutMs = 20_000): Promise<Response> {
    return fetch(url, {
      ...init,
      signal: init.signal ?? AbortSignal.timeout(timeoutMs),
    })
  }

  async register(): Promise<boolean> {
    try {
      const url = `${this.config.backendUrl}/api/automation/agent/register`
      const res = await this.fetchWithTimeout(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(operatorAuthorization() ? { Authorization: operatorAuthorization()! } : {}),
        },
        body: JSON.stringify({
          agentUuid: this.config.agentUuid,
          agentName: this.config.agentName,
          hostname: os.hostname(),
          platform: process.platform,
          version: appVersion(),
          apiKey: this.apiKey,
        }),
      })

      if (!res.ok) {
        logger.error(`Agent registration failed with status ${res.status}: ${await res.text()}`)
        noteAgentError(`Agent registration failed (HTTP ${res.status}).`)
        this.isRegistered = false
        return false
      }

      const data = (await res.json()) as { agentId: number; apiKey: string; authorized: boolean }
      this.agentId = data.agentId
      this.apiKey = data.apiKey
      saveAgentConfig({ apiKey: data.apiKey })
      this.authorized = data.authorized
      this.isRegistered = true
      logger.info(`Agent registered successfully (ID: ${this.agentId}, Authorized: ${this.authorized}).`)
      return true
    } catch (err) {
      this.isRegistered = false
      noteAgentError("Agent registration failed: the Return App server could not be reached.")
      logger.error("Failed to connect to backend during registration:", err)
      return false
    }
  }

  async sendHeartbeat(status: "online" | "busy" | "offline" | "error", taskInfo: Record<string, unknown> = {}): Promise<void> {
    if (!this.isRegistered) {
      await this.register()
      if (!this.isRegistered) return
    }
    try {
      const url = `${this.config.backendUrl}/api/automation/agent/heartbeat`
      const res = await this.fetchWithTimeout(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Agent-UUID": this.config.agentUuid,
          "X-Agent-Key": this.apiKey,
        },
        body: JSON.stringify({
          agentUuid: this.config.agentUuid,
          status,
          // The agent row keeps the version it registered with; this shows which build is running now.
          currentTaskInfo: heartbeatTaskInfo(this.config.userDataDir, taskInfo),
        }),
      }, 10_000)
      if (res.status === 401 || res.status === 404) {
        this.isRegistered = false
      }
    } catch {
      // Heartbeat silently fails on network jitter
    }
  }

  /** `skipMarketplaces`: marketplaces whose panel is held; the server leaves their queued jobs unleased. */
  async pollJob(skipMarketplaces: readonly string[] = []): Promise<JobPollResult> {
    if (!this.isRegistered) {
      const ok = await this.register()
      if (!ok) return { hasJob: false }
    }
    try {
      const skip = skipMarketplaces.length > 0 ? `&skipMarketplaces=${encodeURIComponent(skipMarketplaces.join(","))}` : ""
      const url = `${this.config.backendUrl}/api/automation/agent/poll?agentUuid=${encodeURIComponent(this.config.agentUuid)}${skip}`
      const res = await this.fetchWithTimeout(url, {
        headers: {
          "X-Agent-UUID": this.config.agentUuid,
          "X-Agent-Key": this.apiKey,
        },
      })
      if (!res.ok) {
        if (res.status === 401 || res.status === 404) {
          this.isRegistered = false
        }
        noteAgentError(`The job poll answered HTTP ${res.status}.`)
        return { hasJob: false }
      }
      lastAgentError = null
      return (await res.json()) as JobPollResult
    } catch (err) {
      logger.debug("Poll job check failed:", err)
      return { hasJob: false }
    }
  }

  /**
   * Ask the server for the next follow-up ticket check that is due for this agent.
   *
   * The server only hands out a row when one is actually due (every 2 days by default), so an empty answer is
   * the normal case for most cycles.
   */
  /** The recall collection that is due, or null: nothing due, not the active desktop, or a server without recalls. */
  async recallNext(): Promise<RecallWork | null> {
    if (!this.isRegistered && !(await this.register())) return null
    try {
      const data = (await this.recallPost("next", "{}", "application/json")) as { run?: RecallWork | null }
      return data.run ?? null
    } catch (err) {
      logger.debug("Recall check failed:", err)
      return null
    }
  }

  recallApi(): RecallApi {
    return {
      bulk: async (runId, csv, sellerId) =>
        ((await this.recallPost(`runs/${runId}/bulk`, csv, "text/csv", { "X-Seller-Id": sellerId, "X-File-Name": "flipkart-recall.csv" })) as { pending: string[] }).pending,
      detail: async (runId, key, file) => {
        await this.recallPost(`runs/${runId}/details/${key}`, new Uint8Array(file), "application/octet-stream")
      },
      report: async (runId, outcome, error, failures) =>
        ((await this.recallPost(`runs/${runId}/report`, JSON.stringify({ outcome, error, failures }), "application/json")) as { remaining: number }).remaining,
    }
  }

  private async recallPost(route: string, body: string | Uint8Array<ArrayBuffer>, type: string, headers: Record<string, string> = {}): Promise<unknown> {
    const res = await this.fetchWithTimeout(
      `${this.config.backendUrl}/api/automation/recall/${route}`,
      {
        method: "POST",
        headers: { "Content-Type": type, "X-Agent-UUID": this.config.agentUuid, "X-Agent-Key": this.apiKey, ...headers },
        body,
      },
      60_000,
    )
    const data = (await res.json().catch(() => ({}))) as { error?: unknown }
    if (res.ok) return data
    if (res.status === 401) this.isRegistered = false
    const message = String(data.error || `HTTP ${res.status}`)
    if (res.status >= 400 && res.status < 500 && res.status !== 401) throw new RecallRejected(message)
    throw new Error(message)
  }

  async pollFollowUp(): Promise<FollowUpPollResult> {
    if (!this.isRegistered) {
      const ok = await this.register()
      if (!ok) return { hasFollowUp: false }
    }
    try {
      const url = `${this.config.backendUrl}/api/automation/follow-ups/due?agentUuid=${encodeURIComponent(this.config.agentUuid)}`
      const res = await this.fetchWithTimeout(url, {
        headers: {
          "X-Agent-UUID": this.config.agentUuid,
          "X-Agent-Key": this.apiKey,
        },
      })
      if (!res.ok) {
        if (res.status === 401 || res.status === 404) this.isRegistered = false
        return { hasFollowUp: false }
      }
      return (await res.json()) as FollowUpPollResult
    } catch (err) {
      logger.debug("Follow-up check failed:", err)
      return { hasFollowUp: false }
    }
  }

  /**
   * Report the outcome of one follow-up check so the server can reschedule or stop
   * the ticket. Returns whether the ticket state changed since the previous check, so
   * the worker can skip assistance work when nothing changed.
   */
  async reportFollowUp(followUpId: number, data: FollowUpReport): Promise<FollowUpReportResult> {
    try {
      const url = `${this.config.backendUrl}/api/automation/follow-ups/${followUpId}/result`
      const res = await this.fetchWithTimeout(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Agent-UUID": this.config.agentUuid,
          "X-Agent-Key": this.apiKey,
        },
        body: JSON.stringify(data),
      })
      if (!res.ok) throw new Error(`Follow-up report failed with HTTP ${res.status}.`)
      logger.info(`Follow-up #${followUpId} reported (${data.outcome}${data.statusText ? `: ${data.statusText}` : ""}).`)
      const body = (await res.json().catch(() => null)) as Record<string, unknown> | null
      return {
        statusChanged: body?.statusChanged === true,
        // Servers before 1.3.92 send no isActive: the ticket is then treated as still tracked.
        isActive: body?.isActive !== false,
        normalizedStatus: String(body?.normalizedStatus || ""),
        nextCheckAt: String(body?.nextCheckAt || ""),
      }
    } catch (err) {
      logger.error("Failed to report follow-up result:", err)
      throw err
    }
  }

  /** Tracking backup (server/tracking-backup.ts): the follow-ups still tracked and their backed-up copies. Null when unreachable. */
  async trackingBackupRead(): Promise<{ activeFollowUpIds: number[]; entries: Record<string, unknown> | null; error?: string } | null> {
    if (!this.isRegistered && !(await this.register())) return null
    try {
      const res = await this.fetchWithTimeout(`${this.config.backendUrl}/api/automation/tracking-backup`, {
        headers: { "X-Agent-UUID": this.config.agentUuid, "X-Agent-Key": this.apiKey },
      })
      if (!res.ok) return null
      const body = (await res.json().catch(() => null)) as { activeFollowUpIds?: unknown; entries?: unknown; error?: unknown } | null
      if (!body || !Array.isArray(body.activeFollowUpIds)) return null
      const entries = body.entries && typeof body.entries === "object" ? (body.entries as Record<string, unknown>) : null
      return { activeFollowUpIds: body.activeFollowUpIds.map(Number), entries, error: String(body.error || "") }
    } catch {
      return null
    }
  }

  /** Write (entry) or delete (null) one ticket's backup copy. "gone": the server no longer tracks it or it is not in scope. */
  async trackingBackupWrite(followUpId: number, entry: TrackingEntry | null): Promise<"ok" | "gone" | "failed"> {
    try {
      const res = await this.fetchWithTimeout(`${this.config.backendUrl}/api/automation/tracking-backup/${followUpId}`, {
        method: entry ? "PUT" : "DELETE",
        headers: { "Content-Type": "application/json", "X-Agent-UUID": this.config.agentUuid, "X-Agent-Key": this.apiKey },
        body: entry ? JSON.stringify(entry) : undefined,
      })
      if (res.status === 404) return "gone"
      if (!res.ok) return "failed"
      const body = (await res.json().catch(() => null)) as { written?: unknown } | null
      return entry && body?.written === false ? "gone" : "ok"
    } catch {
      return "failed"
    }
  }

  /**
   * Claim agent: ticket readings in this agent's scope that have no decision yet, with their memory and the
   * server's budget and spend. Null when the server cannot be reached or does not have the route yet.
   */
  async claimAgentPending(limit: number): Promise<PendingBatch | null> {
    if (!this.isRegistered && !(await this.register())) return null
    try {
      const url = `${this.config.backendUrl}/api/automation/claim-agent/pending?limit=${Math.max(1, Math.floor(limit))}`
      const res = await this.fetchWithTimeout(url, {
        headers: { "X-Agent-UUID": this.config.agentUuid, "X-Agent-Key": this.apiKey },
      })
      if (!res.ok) {
        if (res.status === 401) this.isRegistered = false
        logger.debug(`Claim agent: pending readings answered HTTP ${res.status}.`)
        return null
      }
      const body = (await res.json().catch(() => null)) as PendingBatch | null
      return body && Array.isArray(body.tickets) && body.budget && body.spent ? body : null
    } catch (err) {
      logger.debug("Claim agent: pending readings could not be read:", err)
      return null
    }
  }

  /** Claim agent: store one decision. True when stored; false when another writer already decided that reading. */
  async claimAgentSubmit(post: DecisionPost): Promise<boolean> {
    const res = await this.fetchWithTimeout(`${this.config.backendUrl}/api/automation/claim-agent/decisions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Agent-UUID": this.config.agentUuid, "X-Agent-Key": this.apiKey },
      body: JSON.stringify(post),
    })
    if (!res.ok) throw new Error(`Decision not stored (HTTP ${res.status}).`)
    const body = (await res.json().catch(() => null)) as { saved?: unknown } | null
    return body?.saved === true
  }

  /** Approved recovery procedures in this agent's scope, for the local memory cache sync. */
  async getApprovedProcedures(): Promise<AiMemoryProcedureDto[] | null> {
    try {
      const url = `${this.config.backendUrl}/api/automation/ai-memory/procedures`
      const res = await fetch(url, {
        headers: { "X-Agent-UUID": this.config.agentUuid, "X-Agent-Key": this.apiKey },
      })
      if (!res.ok) {
        logger.error(`Approved procedures sync failed (${res.status}). Keeping the local cache.`)
        return null
      }
      const body = (await res.json().catch(() => null)) as { procedures?: unknown } | null
      const rows = Array.isArray(body?.procedures) ? (body.procedures as AiMemoryProcedureDto[]) : []
      return rows.filter((r) => r && typeof r.id !== "undefined" && Array.isArray(r.steps))
    } catch (err) {
      logger.error("Approved procedures sync failed; keeping the local cache:", err)
      return null
    }
  }

  /** File an operator task the worker cannot finish alone. Scoped server-side; never throws. */
  async createOperatorTask(data: { claimId: number; marketplace: string; kind: OperatorTaskKind; title: string; note?: string }): Promise<number | null> {
    try {
      const url = `${this.config.backendUrl}/api/automation/tasks`
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Agent-UUID": this.config.agentUuid, "X-Agent-Key": this.apiKey },
        body: JSON.stringify(data),
      })
      if (!res.ok) {
        logger.error(`Operator task creation failed (${res.status}). The check result was still reported.`)
        return null
      }
      const body = (await res.json().catch(() => null)) as { task?: { id?: unknown } } | null
      const id = Number(body?.task?.id)
      return Number.isInteger(id) && id > 0 ? id : null
    } catch (err) {
      logger.error("Operator task creation failed; the check result was still reported:", err)
      return null
    }
  }

  /** Report one AI agent execution (advisory ledger). Scoped server-side; never throws. */
  async reportAgentRun(row: {
    claimId: number; marketplace: string; agentFunction: string; provider: string; model: string;
    stage: string; memoryHit: boolean; result: string; errorCategory: string; fallback: boolean; approval: string;
  }): Promise<void> {
    try {
      const url = `${this.config.backendUrl}/api/automation/ai-center/agent-runs`
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Agent-UUID": this.config.agentUuid, "X-Agent-Key": this.apiKey },
        body: JSON.stringify(row),
      })
      if (!res.ok) logger.error(`Agent-run report failed (${res.status}). Local activity ledger kept.`)
    } catch (err) {
      logger.error("Agent-run report failed; local activity ledger kept:", err)
    }
  }

  /** Report one provider usage record (token counts, estimate + provenance). Never throws. */
  async reportUsage(row: {
    provider: string; model: string; task: string; ok: boolean; errorCategory: string;
    inputTokens: number; outputTokens: number; cachedTokens: number; reasoningTokens: number;
    latencyMs: number; estimatedUsd: number | null; pricingProvenance: string;
  }): Promise<void> {
    try {
      const url = `${this.config.backendUrl}/api/automation/ai-center/usage`
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Agent-UUID": this.config.agentUuid, "X-Agent-Key": this.apiKey },
        body: JSON.stringify(row),
      })
      if (!res.ok) logger.error(`Usage report failed (${res.status}). Local usage ledger kept.`)
    } catch (err) {
      logger.error("Usage report failed; local usage ledger kept:", err)
    }
  }

  async getExecutionBundle(jobId: number): Promise<JobExecutionBundle | null> {
    try {
      const url = `${this.config.backendUrl}/api/automation/jobs/${jobId}/bundle`
      const res = await this.fetchWithTimeout(url, {
        headers: { "X-Agent-UUID": this.config.agentUuid, "X-Agent-Key": this.apiKey },
      })
      if (!res.ok) {
        logger.error(`Failed to fetch job bundle (${res.status}): ${await res.text()}`)
        return null
      }
      return (await res.json()) as JobExecutionBundle
    } catch (err) {
      logger.error("Error retrieving job bundle:", err)
      return null
    }
  }

  async downloadEvidenceFiles(claimId: number, files: JobExecutionBundle["evidenceFiles"], jobId?: number): Promise<Map<string, string[]>> {
    const downloadedMap = new Map<string, string[]>()
    const claimDir = path.join(this.config.workDir, `claim-${claimId}`)
    await fs.promises.mkdir(claimDir, { recursive: true })

    await Promise.all(
      files.map(async (f) => {
        const cleanName = path.basename(f.originalFilename).replace(/[^a-zA-Z0-9._-]/g, "_")
        const safeName = `${f.id}_${f.fieldKey}_${cleanName}`
        const localPath = path.join(claimDir, safeName)
        const partialPath = `${localPath}.part`

        if (await this.isCompleteEvidenceFile(localPath, f.sizeBytes, f.contentHash)) {
          const list = downloadedMap.get(f.fieldKey) || []
          list.push(localPath)
          downloadedMap.set(f.fieldKey, list)
          return
        }
        await fs.promises.rm(localPath, { force: true }).catch(() => undefined)
        await fs.promises.rm(partialPath, { force: true }).catch(() => undefined)

        try {
          logger.info(`Downloading evidence file in parallel: ${f.fieldKey} (${f.originalFilename})...`)
          // One deadline for both routes and the body: a slow 404 must not give the fallback a second full limit.
          const signal = AbortSignal.timeout(evidenceDownloadTimeoutMs(f.sizeBytes))
          // The agent's own route for the job it leased; a server without it (404/405) gets the operator route.
          let res = jobId
            ? await this.fetchWithTimeout(`${this.config.backendUrl}/api/automation/jobs/${jobId}/media/${f.id}`, {
                headers: { "X-Agent-UUID": this.config.agentUuid, "X-Agent-Key": this.apiKey },
                signal,
              })
            : null
          if (!res || res.status === 404 || res.status === 405) {
            const headers: Record<string, string> = { "X-Agent-UUID": this.config.agentUuid }
            const authorization = operatorAuthorization()
            if (authorization) headers.Authorization = authorization
            res = await this.fetchWithTimeout(`${this.config.backendUrl}/api/claims/${claimId}/media/${f.id}`, { headers, signal })
          }

          if (res.ok && res.body) {
            await pipeline(Readable.fromWeb(res.body as any), fs.createWriteStream(partialPath))
            const totalBytes = (await fs.promises.stat(partialPath)).size
            if (f.sizeBytes > 0 && totalBytes !== f.sizeBytes) {
              throw new Error(`Evidence size mismatch for ${f.originalFilename}.`)
            }
            if (!(await this.isCompleteEvidenceFile(partialPath, f.sizeBytes, f.contentHash))) {
              throw new Error(`Evidence integrity check failed for ${f.originalFilename}.`)
            }
            await fs.promises.rename(partialPath, localPath)
            const list = downloadedMap.get(f.fieldKey) || []
            list.push(localPath)
            downloadedMap.set(f.fieldKey, list)
            logger.info(`Saved ${f.fieldKey} to ${localPath} (${totalBytes} bytes).`)
          } else {
            logger.warn(`Could not download ${f.fieldKey} (${res.status}).`)
          }
        } catch (err) {
          await fs.promises.rm(partialPath, { force: true }).catch(() => undefined)
          logger.error(`Failed downloading ${f.fieldKey}:`, err)
        }
      }),
    )

    const downloadedCount = Array.from(downloadedMap.values()).reduce((total, entries) => total + entries.length, 0)
    if (files.length > 0 && downloadedCount === 0) {
      throw new Error(`All ${files.length} evidence file downloads failed for claim ${claimId}.`)
    }
    if (downloadedCount !== files.length) {
      throw new Error(`Downloaded ${downloadedCount} of ${files.length} evidence files. The claim will be retried.`)
    }
    return downloadedMap
  }

  private async isCompleteEvidenceFile(filePath: string, sizeBytes: number, contentHash: string): Promise<boolean> {
    try {
      const stat = await fs.promises.stat(filePath)
      if (!stat.isFile() || stat.size <= 0 || (sizeBytes > 0 && stat.size !== sizeBytes)) return false
      if (!contentHash) return true
      const hash = crypto.createHash("sha256")
      const stream = fs.createReadStream(filePath)
      for await (const chunk of stream) hash.update(chunk)
      return hash.digest("hex") === contentHash
    } catch {
      return false
    }
  }

  /**
   * Remove downloaded evidence after the job settles, but keep screenshots the
   * job references (submission/prepare shots operators inspect). They live inside
   * the claim dir, so the 24h evidence prune still reclaims them.
   */
  async cleanClaimEvidenceFiles(claimId: number, keepBasenames: string[] = []): Promise<void> {
    const claimDir = path.join(this.config.workDir, `claim-${claimId}`)
    const keep = new Set(keepBasenames.map((name) => path.basename(name)).filter(Boolean))
    try {
      const entries = await fs.promises.readdir(claimDir).catch(() => [] as string[])
      await Promise.all(
        entries
          .filter((entry) => !keep.has(entry))
          .map((entry) => fs.promises.rm(path.join(claimDir, entry), { recursive: true, force: true })),
      )
      if (keep.size) logger.info(`[Cleanup] Kept ${keep.size} referenced screenshot(s) for claim #${claimId}`)
      else logger.info(`[Cleanup] Deleted local temporary evidence directory for claim #${claimId}`)
    } catch (err) {
      logger.warn(`[Cleanup] Failed to delete temporary claim directory ${claimDir}:`, err)
    }
  }

  async pruneOldEvidenceFiles(maxAgeHours = 24): Promise<void> {
    try {
      await fs.promises.stat(this.config.workDir)
    } catch {
      return
    }
    try {
      const now = Date.now()
      const maxAgeMs = maxAgeHours * 60 * 60 * 1000
      const entries = await fs.promises.readdir(this.config.workDir, { withFileTypes: true })
      for (const entry of entries) {
        // claim-<id>: a claim's media; follow-up-<id>: a ticket check's screenshots (left by builds before 1.3.88).
        if (entry.isDirectory() && (entry.name.startsWith("claim-") || entry.name.startsWith("follow-up-"))) {
          const fullPath = path.join(this.config.workDir, entry.name)
          const stats = await fs.promises.stat(fullPath)
          if (now - stats.mtimeMs > maxAgeMs) {
            await fs.promises.rm(fullPath, { recursive: true, force: true }).catch(() => undefined)
            logger.info(`[Prune] Pruned old temporary evidence directory: ${entry.name}`)
          }
        }
      }
    } catch (err) {
      logger.warn("[Prune] Failed to prune old evidence files:", err)
    }
  }

  async updateProgress(
    jobId: number,
    data: {
      stage: string; checkpoint?: string; logMessage?: string; screenshotPath?: string; manualActionReason?: string; nextRetrySeconds?: number
      safetItem?: { asin: string; claimId: string }
    },
  ): Promise<void> {
    try {
      const url = `${this.config.backendUrl}/api/automation/jobs/${jobId}/progress`
      const res = await this.fetchWithTimeout(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Agent-UUID": this.config.agentUuid, "X-Agent-Key": this.apiKey },
        body: JSON.stringify(data),
      })
      if (!res.ok) throw new Error(`Progress update failed with HTTP ${res.status}.`)
    } catch (err) {
      logger.error("Failed to report progress to backend:", err)
      throw err
    }
  }

  /**
   * Records the filed ticket. A network error or a 5xx is tried again with backoff (the server ignores a replay of the
   * same ticket); a 4xx is final. Throws when it never got through, so the caller hands the ticket to a person.
   */
  async completeJob(
    jobId: number,
    data: { marketplaceClaimId: string; screenshotPath?: string; notes?: string },
    retryDelaysMs: readonly number[] = [2000, 5000, 10000],
  ): Promise<void> {
    const url = `${this.config.backendUrl}/api/automation/jobs/${jobId}/complete`
    for (let attempt = 0; ; attempt++) {
      let failure: Error
      let status = 0
      try {
        const res = await this.fetchWithTimeout(url, {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Agent-UUID": this.config.agentUuid, "X-Agent-Key": this.apiKey },
          body: JSON.stringify(data),
        })
        if (res.ok) {
          logger.info(`Job #${jobId} reported as COMPLETED (Marketplace Ref: ${data.marketplaceClaimId}).`)
          return
        }
        status = res.status
        failure = new Error(`Completion update failed with HTTP ${res.status}.`)
      } catch (err) {
        failure = err instanceof Error ? err : new Error(String(err))
      }
      // A 4xx is the server's answer, not a lost request: sending it again would not change it.
      if ((status > 0 && status < 500) || attempt >= retryDelaysMs.length) {
        logger.error(`Failed to report job completion after ${attempt + 1} tries:`, failure)
        throw failure
      }
      logger.warn(`Job #${jobId} completion did not reach the server (${failure.message}); trying again.`)
      await sleep(retryDelaysMs[attempt])
    }
  }

  async testConnection(): Promise<{ ok: boolean; status: number; message: string; latencyMs: number }> {
    const start = Date.now()
    try {
      const url = `${this.config.backendUrl}/api/health`
      const res = await fetch(url)
      const latencyMs = Date.now() - start
      if (res.ok) {
        return { ok: true, status: res.status, message: "Backend connected successfully.", latencyMs }
      }
      return { ok: false, status: res.status, message: `Backend responded with HTTP ${res.status}`, latencyMs }
    } catch (err: any) {
      return { ok: false, status: 0, message: err?.message || String(err), latencyMs: Date.now() - start }
    }
  }

  /**
   * Read the ticket follow-ups for the dashboard.
   *
   * This is a signed-in operator read, not an agent poll, so it carries the operator's bearer token, exactly
   * like the evidence download.
   *
   * A failure is reported as a failure. Returning an empty list for a backend outage or an expired sign-in
   * would make the dashboard's follow-up table say "no tickets are tracked" when the truth is that nothing
   * could be read — the same class of mistake as reporting an unrun check as passed.
   */
  async getFollowUps(
    filter: { pageSize?: number; search?: string; page?: number; activeOnly?: boolean } = {},
  ): Promise<FollowUpListResult> {
    const failure = (status: number, error: string): FollowUpListResult => ({
      ok: false,
      status,
      error,
      rows: [],
      total: 0,
      summary: {},
    })
    try {
      const authorization = operatorAuthorization()
      if (!authorization) return failure(401, "Sign in on the claim bot to see ticket follow-ups.")
      const q = new URLSearchParams()
      if (filter.pageSize) q.set("pageSize", String(filter.pageSize))
      if (filter.search) q.set("search", String(filter.search))
      if (filter.page) q.set("page", String(filter.page))
      if (filter.activeOnly) q.set("activeOnly", "true")
      const url = `${this.config.backendUrl}/api/automation/follow-ups?${q.toString()}`
      const res = await fetch(url, { headers: { Authorization: authorization } })
      if (!res.ok) {
        // An expired or refused token is a sign-in problem, not a server problem: the dashboard must ask the
        // operator to sign in rather than blame the backend.
        if (res.status === 401 || res.status === 403) {
          return failure(401, "The saved sign-in is no longer accepted. Sign in again to see ticket follow-ups.")
        }
        return failure(502, `The Return App server answered HTTP ${res.status} for ticket follow-ups.`)
      }
      const data = (await res.json()) as { rows?: any[]; total?: number; summary?: unknown }
      return {
        ok: true,
        status: 200,
        error: "",
        rows: Array.isArray(data.rows) ? data.rows : [],
        total: Number(data.total || 0),
        summary: data.summary || {},
      }
    } catch (err) {
      logger.debug("Failed to fetch ticket follow-ups from backend:", err)
      return failure(503, "The Return App server could not be reached, so ticket follow-ups could not be read.")
    }
  }

  async getRecentJobs(filter: { stage?: string; search?: string; page?: number; pageSize?: number } = {}): Promise<{ rows: any[]; total: number }> {
    try {
      this.apiKey = loadAgentConfig().apiKey
      const q = new URLSearchParams()
      q.set("agentUuid", this.config.agentUuid)
      if (filter.stage) q.set("stage", filter.stage)
      if (filter.search) q.set("search", filter.search)
      if (filter.page) q.set("page", String(filter.page))
      if (filter.pageSize) q.set("pageSize", String(filter.pageSize))
      const url = `${this.config.backendUrl}/api/automation/agent/jobs?${q.toString()}`
      const res = await this.fetchWithTimeout(url, {
        headers: { "X-Agent-UUID": this.config.agentUuid, "X-Agent-Key": this.apiKey },
      })
      if (!res.ok) return { rows: [], total: 0 }
      return (await res.json()) as { rows: any[]; total: number }
    } catch (err) {
      logger.error("Failed to fetch jobs list from backend:", err)
      return { rows: [], total: 0 }
    }
  }
}
