// Recall routes. /api/recall/* serves the web screen; /api/automation/recall/* serves the active desktop, which only
// downloads the reports and posts the files here unchanged.

import express, { type Express, type Request, type RequestHandler } from "express"
import { evidenceContentError, isEvidenceStorageConfigured } from "./claims-service.js"
import { evidenceUpload, removeEvidenceTempFile, sendStoredEvidence, type EvidenceTempFile } from "./evidence-stream.js"
import { openFirebaseStorageDownload, uploadFileToFirebaseStorage } from "./firebase-storage.js"
import { authenticateAutomationAgent, isActiveFilingAgent, scopeForAutomationAgent } from "./claim-automation-service.js"
import { getPool } from "./db.js"
import { actorOf, requireSupervisorOrAdmin, scopeOf, sendError, userOf } from "./http.js"
import {
  importBulkReport, importDetailFile, nextRecallWork, recallLines, recallOverview, reportRecallRun, requestRecallSync,
} from "./recall.js"
import { recallKey } from "./recall-parse.js"
import {
  addBoxMedia, boxFiles, boxMediaMeta, boxMediaTarget, openBox, openRecall, receiptView, receiveScan, removeBox, removeUnit, setRecallComplete, setUnitIssue,
} from "./recall-receive.js"
import { recallSheetFile, recallSheetPage } from "./recall-sheet.js"
import { ServiceError } from "./register-service.js"
import { writeZip } from "./zip-stream.js"

function positiveId(value: unknown): number {
  const id = Number(value)
  if (!Number.isInteger(id) || id <= 0) throw new ServiceError(404, "Not found.")
  return id
}

const header = (req: Request, name: string) => String(req.headers[name] ?? "").trim()

const fileStamp = () => new Date().toLocaleString("sv-SE", { timeZone: "Asia/Kolkata" }).replace(/[-:]/g, "").replace(" ", "-")

export type RecallStorage = {
  configured: () => boolean
  upload: typeof uploadFileToFirebaseStorage
  open: typeof openFirebaseStorageDownload
}
const firebase: RecallStorage = { configured: isEvidenceStorageConfigured, upload: uploadFileToFirebaseStorage, open: openFirebaseStorageDownload }

export function mountRecallRoutes(app: Express, requireUser: RequestHandler, storage: RecallStorage = firebase): void {
  app.get("/api/recall", requireUser, async (req, res, next) => {
    try {
      const q = req.query as Record<string, unknown>
      res.json(await recallOverview(getPool(), scopeOf(req), {
        search: typeof q.search === "string" ? q.search : "",
        status: typeof q.status === "string" ? q.status : "",
        page: Number(q.page) || 1,
      }))
    } catch (error) {
      sendError(res, error, next)
    }
  })

  app.get("/api/recall/sheet", requireUser, async (req, res, next) => {
    try {
      const q = req.query as Record<string, unknown>
      res.json(await recallSheetPage(getPool(), scopeOf(req), typeof q.search === "string" ? q.search : "", Number(q.page) || 1))
    } catch (error) {
      sendError(res, error, next)
    }
  })

  app.get("/api/recall/sheet/export", requireUser, async (req, res, next) => {
    try {
      const q = req.query as Record<string, unknown>
      const file = await recallSheetFile(getPool(), scopeOf(req), typeof q.search === "string" ? q.search : "")
      res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")
      res.setHeader("Content-Disposition", "attachment; filename=flipkart-recall.xlsx")
      res.send(file)
    } catch (error) {
      sendError(res, error, next)
    }
  })

  app.get("/api/recall/:id/lines", requireUser, async (req, res, next) => {
    try {
      res.json({ lines: await recallLines(getPool(), scopeOf(req), positiveId(req.params.id)) })
    } catch (error) {
      sendError(res, error, next)
    }
  })

  app.post("/api/recall/sync", requireUser, requireSupervisorOrAdmin, async (req, res, next) => {
    try {
      res.json(await requestRecallSync(getPool(), scopeOf(req), actorOf(req).id))
    } catch (error) {
      sendError(res, error, next)
    }
  })

  // Bench receiving. Any signed-in user with the account can scan; completing or reopening needs a supervisor.
  const bench = (handle: (req: Request) => Promise<unknown>): RequestHandler => async (req, res, next) => {
    try {
      res.json(await handle(req))
    } catch (error) {
      sendError(res, error, next)
    }
  }
  const body = (req: Request) => (req.body ?? {}) as Record<string, unknown>
  const text = (value: unknown) => (typeof value === "string" ? value : "")

  app.post("/api/recall/receive", requireUser, bench((req) => openRecall(getPool(), scopeOf(req), text(body(req).code))))
  app.get("/api/recall/:id/receipt", requireUser, bench((req) => receiptView(getPool(), scopeOf(req), positiveId(req.params.id))))
  app.post("/api/recall/:id/scan", requireUser, bench((req) =>
    receiveScan(getPool(), scopeOf(req), userOf(req), positiveId(req.params.id), {
      code: text(body(req).code), clientScanKey: text(body(req).clientScanKey), unlisted: body(req).unlisted === true,
      boxId: body(req).boxId ? positiveId(body(req).boxId) : null,
    })))
  app.post("/api/recall/:id/boxes", requireUser, bench((req) =>
    openBox(getPool(), scopeOf(req), userOf(req), positiveId(req.params.id), text(body(req).code))))
  app.post("/api/recall/:id/boxes/:boxId/remove", requireUser, bench((req) =>
    removeBox(getPool(), scopeOf(req), userOf(req), positiveId(req.params.id), positiveId(req.params.boxId))))

  // A box's photos and videos, one file per request, kept in evidence storage.
  app.post("/api/recall/:id/boxes/:boxId/media", requireUser, evidenceUpload(), async (req, res, next) => {
    const file = req.file as EvidenceTempFile | undefined
    try {
      const orderId = positiveId(req.params.id)
      const boxId = positiveId(req.params.boxId)
      if (!file) throw new ServiceError(400, "Choose a photo or video to upload.")
      if (!storage.configured()) throw new ServiceError(503, "Evidence storage is not configured.")
      const kind = file.mimetype.startsWith("video/") ? "video" : "image"
      const contentError = evidenceContentError(kind, file.head)
      if (contentError) throw new ServiceError(400, contentError)
      const target = await boxMediaTarget(getPool(), scopeOf(req), orderId, boxId)
      const extension = file.originalname.slice(file.originalname.lastIndexOf("."))
      const objectPath = `recall-evidence/${target.marketplaceId}/${recallKey(target.recallId)}/box-${boxId}/${file.contentHash.slice(0, 32)}${extension}`
      const uploaded = await storage.upload(objectPath, file.path, file.mimetype)
      const safe = (value: string) => value.replace(/[^A-Za-z0-9_-]+/g, "-").slice(0, 40)
      const id = await addBoxMedia(getPool(), userOf(req), orderId, boxId, {
        objectPath,
        contentHash: file.contentHash,
        sizeBytes: uploaded.size || file.size,
        mimeType: file.mimetype,
        filename: `${safe(target.recallId)}_${safe(target.boxCode)}_${fileStamp()}${extension}`,
      })
      res.status(201).json({ id })
    } catch (error) {
      sendError(res, error, next)
    } finally {
      removeEvidenceTempFile(file)
    }
  })
  // All of a box's photos and videos as one ZIP, streamed from storage file by file.
  app.get("/api/recall/:id/boxes/:boxId/zip", requireUser, async (req, res, next) => {
    try {
      const box = await boxFiles(getPool(), scopeOf(req), positiveId(req.params.id), positiveId(req.params.boxId))
      if (!box.files.length) throw new ServiceError(404, "This box has no photos or videos.")
      if (!storage.configured()) throw new ServiceError(503, "Evidence storage is not configured.")
      const name = `${box.recallId}_${box.boxCode}`.replace(/[^A-Za-z0-9_-]+/g, "-").slice(0, 80)
      res.setHeader("Content-Type", "application/zip")
      res.setHeader("Content-Disposition", `attachment; filename="${name}.zip"`)
      res.setHeader("Cache-Control", "private, no-store")
      await writeZip(res, box.files.map((file, index) => ({
        // Numbered: two photos taken in the same second share a name.
        name: `${index + 1}_${file.filename}`,
        open: async () => {
          const download = await storage.open(file.storageObjectPath)
          // A claim's ZIP must not look complete with a file missing, so the download fails instead.
          if (!download) throw new Error(`Recall file missing from storage: ${file.storageObjectPath}`)
          return download.body
        },
      })))
      res.end()
    } catch (error) {
      // Once the ZIP has started, an error can only cut the download short.
      if (res.headersSent) res.destroy(error instanceof Error ? error : new Error(String(error)))
      else {
        res.removeHeader("Content-Disposition") // an error reply must not be saved as the ZIP
        sendError(res, error, next)
      }
    }
  })
  app.get("/api/recall/media/:mediaId", requireUser, async (req, res, next) => {
    try {
      const meta = await boxMediaMeta(getPool(), scopeOf(req), positiveId(req.params.mediaId))
      if (!storage.configured()) throw new ServiceError(503, "Evidence storage is not configured.")
      await sendStoredEvidence(req, res, meta)
    } catch (error) {
      sendError(res, error, next)
    }
  })
  app.post("/api/recall/:id/units/:unitId/issue", requireUser, bench((req) =>
    setUnitIssue(getPool(), scopeOf(req), userOf(req), positiveId(req.params.id), positiveId(req.params.unitId), {
      categoryCode: text(body(req).categoryCode),
      subIssueId: body(req).subIssueId ? positiveId(body(req).subIssueId) : null,
      notes: text(body(req).notes),
    })))
  app.post("/api/recall/:id/units/:unitId/remove", requireUser, bench((req) =>
    removeUnit(getPool(), scopeOf(req), userOf(req), positiveId(req.params.id), positiveId(req.params.unitId))))
  for (const [path, complete] of [["complete", true], ["reopen", false]] as const) {
    app.post(`/api/recall/:id/${path}`, requireUser, requireSupervisorOrAdmin, bench((req) =>
      setRecallComplete(getPool(), scopeOf(req), userOf(req), positiveId(req.params.id), complete)))
  }

  // One desktop leases work at a time, the same one that files claims.
  const agent = async (req: Request) => {
    const db = getPool()
    const uuid = header(req, "x-agent-uuid")
    const found = await authenticateAutomationAgent(db, uuid, header(req, "x-agent-key"))
    if (!(await isActiveFilingAgent(db, found.id))) return null
    return { db, id: found.id, scope: await scopeForAutomationAgent(db, uuid) }
  }
  type Agent = NonNullable<Awaited<ReturnType<typeof agent>>>
  // Runs before a route's body parser, so a caller without the desktop's key never has a large body read.
  const activeAgent: RequestHandler = async (req, res, next) => {
    try {
      const found = await agent(req)
      if (!found) throw new ServiceError(409, "Another desktop is the active one.")
      res.locals.agent = found
      next()
    } catch (error) {
      sendError(res, error, next)
    }
  }

  app.post("/api/automation/recall/next", async (req, res, next) => {
    try {
      const found = await agent(req)
      res.json(found ? await nextRecallWork(found.db, found.id, found.scope) : { run: null })
    } catch (error) {
      sendError(res, error, next)
    }
  })

  app.post("/api/automation/recall/runs/:id/bulk", activeAgent, express.text({ type: "text/csv", limit: "10mb" }), async (req, res, next) => {
    try {
      const found = res.locals.agent as Agent
      if (typeof req.body !== "string" || !req.body) throw new ServiceError(400, "The recall report is empty.")
      res.json(await importBulkReport(found.db, {
        runId: positiveId(req.params.id),
        scope: found.scope,
        csv: req.body,
        sellerId: header(req, "x-seller-id"),
        filename: header(req, "x-file-name"),
      }))
    } catch (error) {
      sendError(res, error, next)
    }
  })

  app.post(
    "/api/automation/recall/runs/:id/details/:key",
    activeAgent,
    express.raw({ type: "application/octet-stream", limit: "5mb" }),
    async (req, res, next) => {
      try {
        const found = res.locals.agent as Agent
        const key = recallKey(String(req.params.key))
        if (!key || !Buffer.isBuffer(req.body)) throw new ServiceError(400, "A recall number and its file are required.")
        res.json(await importDetailFile(found.db, { runId: positiveId(req.params.id), scope: found.scope, key, file: req.body }))
      } catch (error) {
        sendError(res, error, next)
      }
    },
  )

  app.post("/api/automation/recall/runs/:id/report", activeAgent, async (req, res, next) => {
    try {
      const found = res.locals.agent as Agent
      const body = (req.body ?? {}) as { outcome?: unknown; error?: unknown; failures?: unknown }
      res.json(await reportRecallRun(found.db, {
        runId: positiveId(req.params.id),
        scope: found.scope,
        outcome: body.outcome as "batch",
        error: typeof body.error === "string" ? body.error : "",
        failures: Array.isArray(body.failures) ? (body.failures as Array<{ recallKey: string; reason: string }>) : [],
      }))
    } catch (error) {
      sendError(res, error, next)
    }
  })
}
