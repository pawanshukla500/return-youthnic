import type { Express, RequestHandler } from "express"
import { getPool } from "./db.js"
import { actorOf, requireAdmin, requireSupervisorOrAdmin, scopeOf, sendError } from "./http.js"
import { publishChange } from "./live.js"
import {
  approveJobForSubmission,
  authenticateAutomationAgent,
  completeJobSubmission,
  createOrQueueAutomationJob,
  getJobExecutionBundle,
  isActiveFilingAgent,
  listAutomationAgents,
  listAutomationJobs,
  getPortalLoginForSetup,
  listMarketplaceCredentials,
  lookupReturnForClaim,
  pollNextAutomationJob,
  recordAgentHeartbeat,
  registerOrUpdateAgent,
  resolveClaimScanId,
  retryAutomationJob,
  saveMarketplaceCredential,
  scopeAgentTaskInfo,
  scopeForAutomationAgent,
  syncClaimTicketToRegister,
  updateExistingClaimForSubmission,
  updateJobProgress,
} from "./claim-automation-service.js"
import {
  createClaim,
  getClaim,
  getClaimMediaMeta,
  isEvidenceStorageConfigured,
  purgeFiledClaimEvidenceFor,
  setClaimPacketState,
  claimAmountError,
} from "./claims-service.js"
import { sendStoredEvidence } from "./evidence-stream.js"
import { accessibleAccounts, ServiceError } from "./register-service.js"
import { normalizeMeeshoPacketState } from "./meesho-claims.js"
import { mountAiMemoryRoutes } from "./ai-memory-routes.js"
import {
  correctFlipkartTicket,
  leaseNextDueFollowUp,
  listFollowUps,
  recordFollowUpResult,
  type FollowUpOutcome,
} from "./claim-follow-up-service.js"
import { budgetFromEnv, pendingBatch, spentUsd, storeDecision } from "./claim-agent/store.js"
import { deleteTrackingEntry, readTrackingBackup, writeTrackingEntry } from "./tracking-backup.js"

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : ""
}

function positiveId(value: unknown): number | null {
  const id = Number(value)
  return Number.isInteger(id) && id > 0 ? id : null
}

function agentCredentials(req: Parameters<RequestHandler>[0]): { uuid: string; apiKey: string } {
  return {
    uuid: text(req.headers["x-agent-uuid"]),
    apiKey: text(req.headers["x-agent-key"]),
  }
}

export function mountClaimAutomationRoutes(app: Express, requireUser: RequestHandler): void {
  // -------------------------------------------------------------------------------------------------------------
  // Return Details Lookup for Claims (Mobile + Web, Scanned or Independent)
  // -------------------------------------------------------------------------------------------------------------
  app.get("/api/claims/return-lookup", requireUser, async (req, res, next) => {
    try {
      const q = req.query as Record<string, unknown>
      const query = text(q.query || q.search || q.awb || q.orderId)
      if (query.length < 3) {
        throw new ServiceError(400, "Enter at least 3 characters from the AWB, Packet ID, or Order ID.")
      }

      const lookup = await lookupReturnForClaim(
        getPool(),
        scopeOf(req),
        query,
        positiveId(q.marketplaceId),
      )

      if (!lookup) {
        res.status(404).json({ found: false, message: "No matching return found for that tracking number or order." })
        return
      }

      res.json(lookup)
    } catch (error) {
      sendError(res, error, next)
    }
  })

  // Unified claim creation (phone and console). The claim attaches to a saved bench scan in the caller's accounts:
  // send its id as scanId (receiptScanId is the older name). This route never creates a receipt scan.
  app.post("/api/claims/unified-create", requireUser, async (req, res, next) => {
    try {
      const body = (req.body ?? {}) as Record<string, unknown>
      // Before anything is written: this route stores both figures itself, so a later refusal would leave half a claim.
      const amountErr = claimAmountError(Number(body.missingAmount) || 0, "The missing item amount")
        // Only the size is checked: a negative price was always accepted here and must not start blocking a phone's claim.
        ?? claimAmountError(Math.abs(Number(body.totalPrice) || 0), "The total price")
      if (amountErr) throw new ServiceError(400, amountErr)
      const db = getPool()
      const actor = actorOf(req)
      const scope = scopeOf(req)

      const receiptScanId = await resolveClaimScanId(db, scope, {
        scanId: positiveId(body.scanId) ?? positiveId(body.receiptScanId),
        keys: [text(body.awb), text(body.subOrderId), text(body.orderId)],
      })

      // Check if claim already exists for this receiptScanId
      const existingClaim = await db.query(
        `SELECT id FROM claims WHERE receipt_scan_id = $1`,
        [receiptScanId],
      )

      // Parse shipped date safely
      let parsedShippedDate: string | null = null
      const rawShipped = text(body.shippedDate)
      if (rawShipped) {
        const d = new Date(rawShipped)
        if (!isNaN(d.getTime())) {
          parsedShippedDate = d.toISOString().split("T")[0]
        }
      }

      let claim: any
      let updated = false
      let updatedIssue = false
      let requeued = false
      let alreadyFiled = false

      if (existingClaim.rows[0]) {
        const claimId = Number(existingClaim.rows[0].id)
        const result = await updateExistingClaimForSubmission(db, actor, scope, claimId, {
          claimReason: text(body.claimReason),
          claimTitle: text(body.claimTitle),
          claimDescription: text(body.claimDescription || body.claimContent),
          claimContent: text(body.claimContent || body.claimDescription),
          marketplaceIssueCode: text(body.marketplaceIssueCode),
          packetState: text(body.packetState),
          packetId: text(body.packetId),
          subOrderId: text(body.subOrderId),
          awb: text(body.awb),
          customerName: text(body.customerName),
          totalPrice: Number(body.totalPrice) || 0,
          shippedDate: parsedShippedDate,
          sku: text(body.sku),
          missingAmount: Number(body.missingAmount) || 0,
          safeTBody: body,
        })
        claim = result.claim
        updated = true
        updatedIssue = result.updatedIssue
        requeued = result.requeued
        alreadyFiled = result.alreadyFiled
      } else {
        // Create claim
        claim = await createClaim(db, actor, scope, {
          receiptScanId,
          claimReason: (text(body.claimReason) || "Wrong Product").slice(0, 200),
          claimTitle: (text(body.claimTitle) || `Claim for ${text(body.orderId || body.awb)}`).slice(0, 200),
          claimDescription: text(body.claimDescription || body.claimContent).slice(0, 2000),
          remarks: text(body.remarks).slice(0, 2000),
          claimTemplateId: positiveId(body.claimTemplateId),
          marketplaceIssueCode: text(body.marketplaceIssueCode),
          packetState: text(body.packetState),
          packetId: text(body.packetId),
          missingAmount: Number(body.missingAmount) || 0,
          subOrderId: text(body.subOrderId),
          safeTBody: body,
        })

        // Only overwrite packet_state_snapshot when the caller explicitly supplied a
        // verified Intact/Tampered value; an omitted or "Unknown" value preserves any
        // existing verified observation on the claim row.
        const rawPacketState = text(body.packetState)
        const normalizedPacketState = rawPacketState ? normalizeMeeshoPacketState(rawPacketState) : "Unknown"
        const packetStateUpdate = normalizedPacketState === "Unknown" ? "" : normalizedPacketState

        // Update snapshots on newly created claim row
        await db.query(
          `UPDATE claims
           SET customer_name_snapshot = COALESCE(NULLIF($2, ''), customer_name_snapshot),
               total_price_snapshot = COALESCE(NULLIF($3::numeric, 0), total_price_snapshot),
               claim_amount = COALESCE(NULLIF($11::numeric, 0), NULLIF($3::numeric, 0), claim_amount),
               shipped_date = COALESCE($4::date, shipped_date),
               sku_snapshot = COALESCE(NULLIF($5, ''), sku_snapshot),
               packet_id_snapshot = COALESCE(NULLIF($6, ''), packet_id_snapshot),
               sub_order_id_snapshot = COALESCE(NULLIF($7, ''), sub_order_id_snapshot),
               awb_snapshot = COALESCE(NULLIF($8, ''), awb_snapshot),
               packet_state_snapshot = COALESCE(NULLIF($9, ''), packet_state_snapshot, 'Unknown'),
               claim_content = COALESCE(NULLIF($10, ''), claim_content)
           WHERE id = $1`,
          [
            claim.id,
            text(body.customerName),
            Number(body.totalPrice) || 0,
            parsedShippedDate,
            text(body.sku),
            text(body.packetId),
            text(body.subOrderId),
            text(body.awb),
            packetStateUpdate,
            text(body.claimContent || body.claimDescription).slice(0, 2000),
            Number(body.missingAmount) || 0,
          ],
        )
      }

      // A claim already filed or closed keeps its register ticket and gets no job: the phone only sent it again.
      let jobId: number | null = null
      const initialTicketCode = text(body.ticketCode) || `CLM-${claim.id}`
      if (!alreadyFiled) {
        // Queue automation job
        try {
          jobId = await createOrQueueAutomationJob(db, claim.id, { requeueReopened: updated })
        } catch (err) {
          console.warn("[unified-create] createOrQueueAutomationJob warning:", err)
        }

        // Sync ticket ID and issue category to return register
        try {
          await syncClaimTicketToRegister(db, {
            receiptScanId,
            ticketCode: initialTicketCode,
            status: "Draft",
            actorId: actor.id,
            issueCategoryCode: claim.marketplaceIssueCode || text(body.marketplaceIssueCode) || "wrong_item",
            issueCategoryLabel: claim.claimReason || text(body.claimReason) || "Wrong Product",
            notes: updatedIssue
              ? `Claim issue updated (${initialTicketCode}): ${claim.claimReason}`
              : `Claim created: ${initialTicketCode}`,
          })
        } catch (err) {
          console.warn("[unified-create] syncClaimTicketToRegister warning:", err)
        }
      }

      publishChange({ kind: "claim.updated", marketplaceId: claim.marketplaceId, actorId: actor.id })
      res.status(201).json({ claim, jobId, ticketCode: claim.registerTicketCode || initialTicketCode, updated, updatedIssue, requeued: requeued || Boolean(jobId) })
    } catch (error) {
      console.error("[unified-create error]", error)
      sendError(res, error, next)
    }
  })

  // C5: a supervisor records the Meesho parcel condition (Intact or Tampered) a claim was saved without.
  app.post("/api/claims/:id/packet-state", requireUser, requireSupervisorOrAdmin, async (req, res, next) => {
    try {
      const id = positiveId(req.params.id)
      if (!id) throw new ServiceError(404, "Claim not found.")
      const actor = actorOf(req)
      const result = await setClaimPacketState(getPool(), actor, scopeOf(req), id, (req.body ?? {}).packetState)
      publishChange({ kind: "claim.updated", marketplaceId: result.marketplaceId, actorId: actor.id })
      res.json({ ok: true, packetState: result.packetState })
    } catch (error) {
      sendError(res, error, next)
    }
  })

  // A Flipkart claim's ticket is its Incident ID ("IN" + 20 digits), never the SPF Claim ID: a supervisor records it.
  app.post("/api/claims/:id/flipkart-incident", requireUser, requireSupervisorOrAdmin, async (req, res, next) => {
    try {
      const id = positiveId(req.params.id)
      if (!id) throw new ServiceError(404, "Claim not found.")
      const actor = actorOf(req)
      const result = await correctFlipkartTicket(getPool(), actor, scopeOf(req), id, text((req.body ?? {}).incidentId))
      if (result.changed) publishChange({ kind: "claim.updated", marketplaceId: result.marketplaceId, actorId: actor.id })
      res.json({ ok: true, from: result.from, to: result.to, changed: result.changed })
    } catch (error) {
      sendError(res, error, next)
    }
  })

  // -------------------------------------------------------------------------------------------------------------
  // Windows Desktop EXE Automation Agent Endpoints
  // -------------------------------------------------------------------------------------------------------------

  app.post("/api/automation/agent/register", requireUser, requireSupervisorOrAdmin, async (req, res, next) => {
    try {
      const body = (req.body ?? {}) as Record<string, unknown>
      const result = await registerOrUpdateAgent(getPool(), {
        agentUuid: text(body.agentUuid),
        agentName: text(body.agentName),
        hostname: text(body.hostname),
        platform: text(body.platform),
        version: text(body.version),
        apiKey: text(body.apiKey),
        registeredByUserId: actorOf(req).id,
      })
      res.json(result)
    } catch (error) {
      sendError(res, error, next)
    }
  })

  app.post("/api/automation/agent/heartbeat", async (req, res, next) => {
    try {
      const body = (req.body ?? {}) as Record<string, unknown>
      const uuid = text(body.agentUuid)
      if (!uuid) throw new ServiceError(400, "Agent UUID required.")
      const credentials = agentCredentials(req)
      await authenticateAutomationAgent(getPool(), uuid, credentials.apiKey)
      await recordAgentHeartbeat(
        getPool(),
        uuid,
        (text(body.status) as any) || "online",
        (body.currentTaskInfo || {}) as Record<string, unknown>,
      )
      res.json({ ok: true })
    } catch (error) {
      sendError(res, error, next)
    }
  })

  app.get("/api/automation/agent/poll", async (req, res, next) => {
    try {
      const agentUuid = text(req.query.agentUuid || req.headers["x-agent-uuid"])
      if (!agentUuid) throw new ServiceError(400, "Agent UUID required.")
      const db = getPool()
      await authenticateAutomationAgent(db, agentUuid, agentCredentials(req).apiKey)
      // Optional, comma separated: marketplaces whose desktop panel is held, so their queued jobs are not leased.
      const skipMarketplaces = text(req.query.skipMarketplaces).split(",")
      const job = await pollNextAutomationJob(db, agentUuid, await scopeForAutomationAgent(db, agentUuid), skipMarketplaces)
      res.json({ hasJob: Boolean(job), job })
    } catch (error) {
      sendError(res, error, next)
    }
  })

  app.get("/api/automation/agent/jobs", async (req, res, next) => {
    try {
      const agentUuid = text(req.query.agentUuid || req.headers["x-agent-uuid"])
      if (!agentUuid) throw new ServiceError(400, "Agent UUID required.")
      const db = getPool()
      await authenticateAutomationAgent(db, agentUuid, agentCredentials(req).apiKey)

      const q = req.query as Record<string, unknown>
      const result = await listAutomationJobs(db, await scopeForAutomationAgent(db, agentUuid), {
        stage: text(q.stage) || undefined,
        marketplaceId: positiveId(q.marketplaceId) || undefined,
        search: text(q.search) || undefined,
        page: positiveId(q.page) || 1,
        pageSize: positiveId(q.pageSize) || 50,
      })
      res.json(result)
    } catch (error) {
      sendError(res, error, next)
    }
  })

  app.get("/api/automation/jobs/:id/bundle", async (req, res, next) => {
    try {
      const id = positiveId(req.params.id)
      if (!id) throw new ServiceError(404, "Job not found.")
      const credentials = agentCredentials(req)
      await authenticateAutomationAgent(getPool(), credentials.uuid, credentials.apiKey, id)
      const bundle = await getJobExecutionBundle(getPool(), id)
      res.json(bundle)
    } catch (error) {
      sendError(res, error, next)
    }
  })

  // C4: the desktop downloads a leased job's evidence with its agent key; the file must belong to that job's claim.
  app.get("/api/automation/jobs/:id/media/:mediaId", async (req, res, next) => {
    try {
      const id = positiveId(req.params.id)
      const mediaId = positiveId(req.params.mediaId)
      if (!id || !mediaId) throw new ServiceError(404, "Media not found.")
      const db = getPool()
      const credentials = agentCredentials(req)
      await authenticateAutomationAgent(db, credentials.uuid, credentials.apiKey, id)
      const job = await db.query(`SELECT claim_id FROM claim_automation_jobs WHERE id = $1`, [id])
      const meta = await getClaimMediaMeta(db, await scopeForAutomationAgent(db, credentials.uuid), Number(job.rows[0]?.claim_id), mediaId)
      if (!isEvidenceStorageConfigured()) {
        throw new ServiceError(503, "Evidence storage is not configured. Set up Firebase credentials to retrieve media.")
      }
      await sendStoredEvidence(req, res, meta)
    } catch (error) {
      sendError(res, error, next)
    }
  })

  app.post("/api/automation/jobs/:id/progress", async (req, res, next) => {
    try {
      const id = positiveId(req.params.id)
      if (!id) throw new ServiceError(404, "Job not found.")
      const credentials = agentCredentials(req)
      const agent = await authenticateAutomationAgent(getPool(), credentials.uuid, credentials.apiKey, id)
      const body = (req.body ?? {}) as Record<string, unknown>
      // M9: the lease-holder check inside updateJobProgress rejects progress
      // from a worker that no longer holds a live lease on this job.
      const marketplaceId = await updateJobProgress(getPool(), id, {
        stage: text(body.stage) || "processing",
        checkpoint: text(body.checkpoint) || undefined,
        logMessage: text(body.logMessage),
        screenshotPath: text(body.screenshotPath),
        manualActionReason: text(body.manualActionReason),
        nextRetrySeconds: Number.isFinite(Number(body.nextRetrySeconds)) ? Number(body.nextRetrySeconds) : undefined,
        ...(body.safetItem && typeof body.safetItem === "object"
          ? { safetItem: { asin: text((body.safetItem as Record<string, unknown>).asin), claimId: text((body.safetItem as Record<string, unknown>).claimId) } }
          : {}),
      }, agent.id)
      publishChange({ kind: "claim.updated", marketplaceId })
      res.json({ ok: true })
    } catch (error) {
      sendError(res, error, next)
    }
  })

  app.post("/api/automation/jobs/:id/complete", async (req, res, next) => {
    try {
      const id = positiveId(req.params.id)
      if (!id) throw new ServiceError(404, "Job not found.")
      const credentials = agentCredentials(req)
      const agent = await authenticateAutomationAgent(getPool(), credentials.uuid, credentials.apiKey, id)
      const body = (req.body ?? {}) as Record<string, unknown>
      // M9: the endpoint verifies lease ownership, lease liveness and the
      // account's submission authorization atomically before recording a ticket.
      const marketplaceId = await completeJobSubmission(getPool(), id, {
        marketplaceClaimId: text(body.marketplaceClaimId),
        screenshotPath: text(body.screenshotPath),
        notes: text(body.notes),
      }, undefined, { agentId: agent.id })
      await purgeFiledClaimEvidenceFor(getPool(), "claim_automation_jobs", id)
      publishChange({ kind: "claim.updated", marketplaceId })
      res.json({ ok: true })
    } catch (error) {
      sendError(res, error, next)
    }
  })

  // -------------------------------------------------------------------------------------------------------------
  // Follow-up ticket checks (the desktop re-opens a supplier portal on a cadence and reads the ticket status)
  // -------------------------------------------------------------------------------------------------------------

  app.get("/api/automation/follow-ups/due", async (req, res, next) => {
    try {
      const agentUuid = text(req.query.agentUuid || req.headers["x-agent-uuid"])
      if (!agentUuid) throw new ServiceError(400, "Agent UUID required.")
      const db = getPool()
      await authenticateAutomationAgent(db, agentUuid, agentCredentials(req).apiKey)
      const followUp = await leaseNextDueFollowUp(db, agentUuid, await scopeForAutomationAgent(db, agentUuid))
      res.json({ hasFollowUp: Boolean(followUp), followUp })
    } catch (error) {
      sendError(res, error, next)
    }
  })

  app.post("/api/automation/follow-ups/:id/result", async (req, res, next) => {
    try {
      const id = positiveId(req.params.id)
      if (!id) throw new ServiceError(404, "Follow-up not found.")
      const credentials = agentCredentials(req)
      await authenticateAutomationAgent(getPool(), credentials.uuid, credentials.apiKey)
      const body = (req.body ?? {}) as Record<string, unknown>
      const result = await recordFollowUpResult(getPool(), credentials.uuid, id, {
        outcome: (text(body.outcome) as FollowUpOutcome) || "error",
        statusText: text(body.statusText),
        normalizedStatus: text(body.normalizedStatus),
        note: text(body.note),
        screenshotPath: text(body.screenshotPath),
        incidentId: text(body.incidentId),
        incidentChecked: body.incidentChecked === true,
      }, await scopeForAutomationAgent(getPool(), credentials.uuid))
      await purgeFiledClaimEvidenceFor(getPool(), "claim_automation_follow_ups", id)
      if (result.marketplaceId !== null) publishChange({ kind: "claim.updated", marketplaceId: result.marketplaceId })
      res.json({ ok: true, ...result })
    } catch (error) {
      sendError(res, error, next)
    }
  })

  // -------------------------------------------------------------------------------------------------------------
  // Claim agent bridge. The desktop engine decides; the server only hands out undecided ticket readings in the
  // agent's scope and stores what comes back (server/claim-agent/store.ts, docs/CLAIM-AGENT.md).
  // -------------------------------------------------------------------------------------------------------------

  app.get("/api/automation/claim-agent/pending", async (req, res, next) => {
    try {
      const credentials = agentCredentials(req)
      const db = getPool()
      const agent = await authenticateAutomationAgent(db, credentials.uuid, credentials.apiKey)
      if (!(await isActiveFilingAgent(db, agent.id))) {
        res.json({ tickets: [], budget: budgetFromEnv(), spent: await spentUsd(db) })
        return
      }
      res.json(await pendingBatch(db, await scopeForAutomationAgent(db, credentials.uuid), Number(req.query.limit) || 5))
    } catch (error) {
      sendError(res, error, next)
    }
  })

  app.post("/api/automation/claim-agent/decisions", async (req, res, next) => {
    try {
      const credentials = agentCredentials(req)
      const db = getPool()
      await authenticateAutomationAgent(db, credentials.uuid, credentials.apiKey)
      const scope = await scopeForAutomationAgent(db, credentials.uuid)
      const result = await storeDecision(db, scope, (req.body ?? {}) as Record<string, unknown>)
      if (result.saved) publishChange({ kind: "claim.updated", marketplaceId: result.marketplaceId })
      res.json({ ok: true, saved: result.saved })
    } catch (error) {
      sendError(res, error, next)
    }
  })

  // Claim-tracking backup (server/tracking-backup.ts). The desktop keeps the state of the tickets it tracks on the PC;
  // the server writes its copy to the app's Firebase Realtime Database with its own service account, at paths it works
  // out from its own follow-up rows inside the agent's account scope. No Firebase token reaches the PC.
  const backupScope = async (req: Parameters<RequestHandler>[0]) => {
    const credentials = agentCredentials(req)
    const db = getPool()
    const agent = await authenticateAutomationAgent(db, credentials.uuid, credentials.apiKey)
    if (!(await isActiveFilingAgent(db, agent.id))) throw new ServiceError(409, "Only the active desktop backs up ticket tracking.")
    return scopeForAutomationAgent(db, credentials.uuid)
  }

  app.get("/api/automation/tracking-backup", async (req, res, next) => {
    try {
      res.json(await readTrackingBackup(getPool(), await backupScope(req)))
    } catch (error) {
      sendError(res, error, next)
    }
  })

  app.put("/api/automation/tracking-backup/:followUpId", async (req, res, next) => {
    try {
      const followUpId = positiveId(req.params.followUpId)
      if (!followUpId) throw new ServiceError(404, "Follow-up not found.")
      const written = await writeTrackingEntry(getPool(), await backupScope(req), followUpId, req.body)
      res.json({ ok: true, written })
    } catch (error) {
      sendError(res, error, next)
    }
  })

  app.delete("/api/automation/tracking-backup/:followUpId", async (req, res, next) => {
    try {
      const followUpId = positiveId(req.params.followUpId)
      if (!followUpId) throw new ServiceError(404, "Follow-up not found.")
      await deleteTrackingEntry(getPool(), await backupScope(req), followUpId)
      res.json({ ok: true })
    } catch (error) {
      sendError(res, error, next)
    }
  })

  // -------------------------------------------------------------------------------------------------------------
  // Admin & Supervisor Operations (Dashboard, Jobs, Credentials, Approvals)
  // -------------------------------------------------------------------------------------------------------------

  app.get("/api/automation/agents", requireUser, requireSupervisorOrAdmin, async (req, res, next) => {
    try {
      const scope = scopeOf(req)
      const agents = await listAutomationAgents(getPool())
      if (!scope.all) {
        const names = new Set((await accessibleAccounts(getPool(), scope)).map((account) => account.name.toLowerCase()))
        for (const agent of agents) agent.currentTaskInfo = scopeAgentTaskInfo(agent.currentTaskInfo, names)
      }
      res.json({ agents })
    } catch (error) {
      sendError(res, error, next)
    }
  })

  app.get("/api/automation/jobs", requireUser, async (req, res, next) => {
    try {
      const q = req.query as Record<string, unknown>
      const result = await listAutomationJobs(getPool(), scopeOf(req), {
        stage: text(q.stage) || undefined,
        marketplaceId: positiveId(q.marketplaceId) || undefined,
        claimId: positiveId(q.claimId) || undefined,
        search: text(q.search) || undefined,
        page: positiveId(q.page) || 1,
        pageSize: positiveId(q.pageSize) || 25,
      })
      res.json(result)
    } catch (error) {
      sendError(res, error, next)
    }
  })

  app.get("/api/automation/follow-ups", requireUser, async (req, res, next) => {
    try {
      const q = req.query as Record<string, unknown>
      const result = await listFollowUps(getPool(), scopeOf(req), {
        activeOnly: String(q.activeOnly || "") === "true",
        search: text(q.search) || undefined,
        page: positiveId(q.page) || 1,
        pageSize: positiveId(q.pageSize) || 50,
      })
      res.json(result)
    } catch (error) {
      sendError(res, error, next)
    }
  })

  app.post("/api/automation/jobs/:id/approve", requireUser, requireSupervisorOrAdmin, async (req, res, next) => {
    try {
      const id = positiveId(req.params.id)
      if (!id) throw new ServiceError(404, "Job not found.")
      const marketplaceId = await approveJobForSubmission(getPool(), actorOf(req), scopeOf(req), id)
      publishChange({ kind: "claim.updated", marketplaceId, actorId: actorOf(req).id })
      res.json({ ok: true })
    } catch (error) {
      sendError(res, error, next)
    }
  })

  app.post("/api/automation/jobs/:id/retry", requireUser, requireSupervisorOrAdmin, async (req, res, next) => {
    try {
      const id = positiveId(req.params.id)
      if (!id) throw new ServiceError(404, "Job not found.")
      const marketplaceId = await retryAutomationJob(getPool(), actorOf(req), scopeOf(req), id)
      publishChange({ kind: "claim.updated", marketplaceId, actorId: actorOf(req).id })
      res.json({ ok: true })
    } catch (error) {
      sendError(res, error, next)
    }
  })

  app.post("/api/automation/jobs/:id/manual-resolve", requireUser, requireSupervisorOrAdmin, async (req, res, next) => {
    try {
      const id = positiveId(req.params.id)
      if (!id) throw new ServiceError(404, "Job not found.")
      const body = (req.body ?? {}) as Record<string, unknown>
      const refId = text(body.marketplaceClaimId)
      if (!refId) throw new ServiceError(400, "Marketplace Claim Reference ID is required.")
      // M9: operator-approved manual resolution stays separate from automated
      // submission: the route is Supervisor/Admin-gated and carries the
      // operator override instead of a worker lease.
      const marketplaceId = await completeJobSubmission(getPool(), id, {
        marketplaceClaimId: refId,
        screenshotPath: text(body.screenshotPath),
        notes: text(body.notes),
      }, scopeOf(req), { operatorOverride: true })
      await purgeFiledClaimEvidenceFor(getPool(), "claim_automation_jobs", id, actorOf(req).id)
      publishChange({ kind: "claim.updated", marketplaceId, actorId: actorOf(req).id })
      res.json({ ok: true })
    } catch (error) {
      sendError(res, error, next)
    }
  })

  app.get("/api/automation/portal-login-secret", requireUser, requireAdmin, async (req, res, next) => {
    try {
      const account = text(req.query.account)
      if (!account) throw new ServiceError(400, "Account name is required.")
      const secret = await getPortalLoginForSetup(getPool(), account)
      if (!secret) throw new ServiceError(404, "No bot password is saved for this marketplace.")
      res.json(secret)
    } catch (error) {
      sendError(res, error, next)
    }
  })

  app.get("/api/automation/credentials", requireUser, async (req, res, next) => {
    try {
      const credentials = await listMarketplaceCredentials(getPool(), scopeOf(req))
      res.json({ credentials })
    } catch (error) {
      sendError(res, error, next)
    }
  })

  app.post("/api/admin/automation/credentials", requireUser, requireAdmin, async (req, res, next) => {
    try {
      const body = (req.body ?? {}) as Record<string, unknown>
      const credId = await saveMarketplaceCredential(getPool(), actorOf(req), {
        id: positiveId(body.id) || undefined,
        marketplaceId: positiveId(body.marketplaceId),
        accountName: text(body.accountName),
        portalUrl: text(body.portalUrl),
        username: text(body.username) || undefined,
        password: text(body.password) || undefined,
        automationMode: text(body.automationMode) || undefined,
        requireApprovalBeforeSubmit:
          typeof body.requireApprovalBeforeSubmit === "boolean" ? body.requireApprovalBeforeSubmit : undefined,
        autoPrepare: body.autoPrepare !== false,
      })
      res.json({ id: credId })
    } catch (error) {
      sendError(res, error, next)
    }
  })

  mountAiMemoryRoutes(app, requireUser)
}
