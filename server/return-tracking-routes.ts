// API routes for Myntra EJ/VB return tracking: report preview and commit, list, counters, order counts, export,
// operator notes, policy coverage, scan backfill and the SPF claim draft/submit lifecycle.
//
// Rule 1: every route resolves the signed-in user's accounts and binds them. Rule 2: coverage and backfill are Admin-only.

import type { Express, Request, RequestHandler } from "express"
import multer from "multer"
import { allowsAccount, isAdminRole, NO_ACCESS_MESSAGE } from "./access.js"
import { getPool } from "./db.js"
import { requireAdmin, scopeOf, userOf } from "./http.js"
import { publishChange } from "./live.js"
import { claimGuideFor } from "./return-tracking-marketplaces.js"
import {
  TrackingClaimError,
  backfillScanLinks,
  commitTrackingReport,
  fileHash,
  getReturnTrackingList,
  getReturnTrackingOrderCounts,
  istToday,
  getReturnTrackingSummary,
  listPolicyScopes,
  listTrackingUploads,
  reportMonthError,
  parseMyntraReturnsReport,
  prepareSpfClaimDraft,
  recordFiledSpfClaim,
  releaseBenchScan,
  reviewErrorCsv,
  setOperatorNote,
  submitSpfClaim,
  trackingCsv,
  spfClaimCsv,
  type ParsedTrackingReport,
  type ReturnTrackingFilters,
} from "./return-tracking.js"

const uploadMemory = multer({ storage: multer.memoryStorage(), limits: { fileSize: 50 * 1024 * 1024 } })

async function allowedIds(req: Request): Promise<number[]> {
  const scope = scopeOf(req)
  if (scope.all) return (await getPool().query("SELECT id FROM marketplaces ORDER BY id")).rows.map((r: any) => Number(r.id))
  return scope.marketplaceIds
}

function filtersOf(query: Record<string, unknown>): ReturnTrackingFilters {
  const q = (k: string) => (typeof query[k] === "string" ? (query[k] as string) : undefined)
  return {
    marketplaceId: q("marketplaceId"),
    reportMonth: q("reportMonth"),
    dateFrom: q("dateFrom"),
    dateTo: q("dateTo"),
    returnType: q("returnType"),
    warehouse: q("warehouse"),
    model: q("model"),
    receiptState: q("receiptState"),
    status: q("status"),
    search: q("search"),
    page: q("page") ? Number(q("page")) : 1,
    limit: q("limit") ? Number(q("limit")) : 50,
  }
}

type Resolved = { error: string; status: number } | { parsed: ParsedTrackingReport; marketplaceId: number; hash: string; content: string; reportMonth: string }

// Parses the upload and resolves its account from the exact seller ID; an explicitly selected account must agree.
async function resolveUpload(req: Request): Promise<Resolved> {
  const file = req.file
  if (!file) return { status: 400, error: "Select the Myntra returns report CSV." }
  // Required: a report that does not say its month is how one month's file ends up in another's.
  const reportMonth = String(req.body?.reportMonth || "").trim()
  const monthError = reportMonthError(reportMonth)
  if (monthError) return { status: 400, error: monthError }
  let overrides: Record<string, string> = {}
  const rawOverrides = String(req.body?.headerOverrides || "").trim()
  if (rawOverrides) {
    if (!isAdminRole(userOf(req).role)) return { status: 403, error: "Only an administrator can confirm a new header mapping." }
    try {
      overrides = JSON.parse(rawOverrides)
    } catch {
      return { status: 400, error: "Header overrides must be JSON." }
    }
  }
  const content = file.buffer.toString("utf8")
  const parsed = parseMyntraReturnsReport(content, {
    overrides,
    slashFormat: req.body?.slashFormat === "mdy" ? "mdy" : undefined,
    exportAt: String(req.body?.exportAt || "").trim() || null,
    reportMonth,
  })
  let marketplaceId = 0
  if (parsed.marketplaceName) {
    const m = await getPool().query("SELECT id FROM marketplaces WHERE name = $1", [parsed.marketplaceName])
    if (!m.rows[0]) parsed.fatal.push(`Account ${parsed.marketplaceName} (seller ${parsed.sellerId}) is not set up.`)
    else marketplaceId = Number(m.rows[0].id)
  }
  const selected = String(req.body?.marketplaceId || "").trim()
  if (marketplaceId && selected && selected !== "auto" && Number(selected) !== marketplaceId) {
    parsed.fatal.push(`The selected account does not match seller ${parsed.sellerId} (${parsed.marketplaceName}) in the file.`)
  }
  if (marketplaceId && !allowsAccount(scopeOf(req), marketplaceId)) return { status: 403, error: NO_ACCESS_MESSAGE }
  return { parsed, marketplaceId, hash: fileHash(file.buffer), content, reportMonth }
}

function previewBody(r: Extract<Resolved, { parsed: ParsedTrackingReport }>, filename: string) {
  const p = r.parsed
  return {
    filename,
    fileHash: r.hash,
    marketplaceId: r.marketplaceId || null,
    marketplaceName: p.marketplaceName,
    sellerId: p.sellerId,
    reportFrom: p.reportFrom,
    reportTo: p.reportTo,
    cohortMonths: [...new Set(p.rows.map((x) => x.record?.effectiveReturnDate?.slice(0, 7)).filter(Boolean))].sort(),
    reportMonth: r.reportMonth,
    monthCounts: p.monthCounts,
    otherMonthRows: p.rows.filter((x) => x.reasons.some((reason) => reason.startsWith("other_month"))).length,
    exportAt: p.exportAt,
    exportPrecision: p.exportPrecision,
    blocked: p.fatal.length > 0,
    fatal: p.fatal,
    headerMap: p.headerMap.mapping,
    unknownColumns: p.headerMap.unknownColumns,
    counts: p.counts,
    rows: p.rows.slice(0, 200).map((x) => ({
      lineNo: x.lineNo,
      status: x.status,
      reasons: x.reasons,
      returnType: x.record?.returnTypeNormalized || "",
      returnCreationDate: x.record?.effectiveReturnDate || null,
      dateSource: x.record?.effectiveDateSource || "",
      orderId: x.record?.orderId || String(x.raw.order_id ?? ""),
      orderLineId: x.record?.orderLineId || String(x.raw.order_line_id ?? ""),
      returnId: x.record?.returnId || "",
      returnAwb: x.record?.returnTrackingNumber || "",
      forwardAwb: x.record?.forwardTrackingNumber || "",
      quantity: x.record?.quantity ?? null,
    })),
    errorCsv: reviewErrorCsv(p.rows),
  }
}

// Tells every open page of the account what the new report left undelivered. A failure here never fails the upload.
async function announceUndelivered(marketplaceId: number, actorId: number): Promise<void> {
  try {
    const summary = await getReturnTrackingSummary(getPool(), [marketplaceId])
    publishChange({
      kind: "tracking.report", marketplaceId, actorId,
      notDelivered: summary.inTransit, claimNow: summary.claimDemand, dueSoon: summary.claimDueSoon, opensSoon: summary.opensSoon,
    })
  } catch {
    // Pages still reload from upload.activated.
  }
}

export function mountReturnTrackingRoutes(app: Express, requireUser: RequestHandler): void {
  app.get("/api/returns/tracking", requireUser, async (req, res, next) => {
    try {
      const ids = await allowedIds(req)
      const filters = filtersOf(req.query as Record<string, unknown>)
      const [list, summary] = await Promise.all([
        getReturnTrackingList(getPool(), ids, filters),
        getReturnTrackingSummary(getPool(), ids, filters),
      ])
      res.json({ ...list, summary })
    } catch (error) {
      next(error)
    }
  })

  app.get("/api/returns/tracking/summary", requireUser, async (req, res, next) => {
    try {
      res.json(await getReturnTrackingSummary(getPool(), await allowedIds(req), filtersOf(req.query as Record<string, unknown>)))
    } catch (error) {
      next(error)
    }
  })

  app.get("/api/returns/tracking/order-counts", requireUser, async (req, res, next) => {
    try {
      const groupBy = req.query.groupBy === "day" ? "day" : "month"
      res.json({ groupBy, rows: await getReturnTrackingOrderCounts(getPool(), await allowedIds(req), filtersOf(req.query as Record<string, unknown>), groupBy) })
    } catch (error) {
      next(error)
    }
  })

  // Which months each account has a report for, and the reports themselves.
  app.get("/api/returns/tracking/uploads", requireUser, async (req, res, next) => {
    try {
      res.json(await listTrackingUploads(getPool(), await allowedIds(req)))
    } catch (error) {
      next(error)
    }
  })

  // What a person needs to file a claim on each account's marketplace, with the live claim coverage (rule 1: scoped accounts only).
  app.get("/api/returns/tracking/marketplace-guides", requireUser, async (req, res, next) => {
    try {
      const ids = await allowedIds(req)
      const [accounts, scopes] = await Promise.all([
        ids.length ? getPool().query("SELECT id, name FROM marketplaces WHERE id = ANY($1::int[]) ORDER BY name", [ids]) : { rows: [] },
        listPolicyScopes(getPool(), ids),
      ])
      res.json({
        guides: accounts.rows.map((a: any) => {
          const own = scopes.filter((scope) => scope.marketplaceId === Number(a.id))
          return {
            marketplaceId: Number(a.id), marketplaceName: String(a.name), guide: claimGuideFor(String(a.name)),
            coverage: {
              claimed: own.filter((scope) => scope.active === true).map(({ model, warehouseId, lines, open }) => ({ model, warehouseId, lines, open })),
              trackedOnly: own.filter((scope) => scope.active === false).length,
              undecided: own.filter((scope) => scope.active === null).length,
            },
          }
        }),
      })
    } catch (error) {
      next(error)
    }
  })

  app.post("/api/returns/tracking/upload/preview", requireUser, uploadMemory.single("file"), async (req, res, next) => {
    try {
      const r = await resolveUpload(req)
      if ("error" in r) return res.status(r.status).json({ error: r.error })
      res.json(previewBody(r, req.file!.originalname))
    } catch (error) {
      next(error)
    }
  })

  const commit: RequestHandler = async (req, res, next) => {
    try {
      const r = await resolveUpload(req)
      if ("error" in r) return res.status(r.status).json({ error: r.error })
      if (r.parsed.fatal.length) return res.status(400).json({ error: r.parsed.fatal[0], preview: previewBody(r, req.file!.originalname) })
      const expected = String(req.body?.fileHash || "").trim()
      if (req.path.endsWith("/commit") && !expected) return res.status(400).json({ error: "Preview the file before committing it." })
      if (expected && expected !== r.hash) return res.status(409).json({ error: "The file changed after preview. Preview it again." })
      if (!r.parsed.rows.some(row => row.record)) return res.status(400).json({ error: "No trackable rows. Resolve the file errors before committing." })
      const user = userOf(req)
      const result = await commitTrackingReport(getPool(), {
        marketplaceId: r.marketplaceId, filename: req.file!.originalname, fileHash: r.hash, parsed: r.parsed, userId: user.id, reportMonth: r.reportMonth,
      })
      publishChange({ kind: "upload.activated", marketplaceId: r.marketplaceId })
      if (!result.idempotent) await announceUndelivered(r.marketplaceId, user.id)
      res.json({ ...result, marketplaceId: r.marketplaceId, marketplaceName: r.parsed.marketplaceName })
    } catch (error) {
      next(error)
    }
  }
  app.post("/api/returns/tracking/upload/commit", requireUser, uploadMemory.single("file"), commit)
  app.post("/api/returns/tracking/upload", requireUser, uploadMemory.single("file"), commit)

  app.patch("/api/returns/tracking/:id/note", requireUser, async (req, res, next) => {
    try {
      const note = String(req.body?.note ?? "").trim()
      if (note.length > 2000) return res.status(400).json({ error: "Keep the note under 2,000 characters." })
      const ok = await setOperatorNote(getPool(), await allowedIds(req), Number(req.params.id), note, userOf(req).id)
      if (!ok) return res.status(404).json({ error: "Return tracking record not found." })
      res.json({ ok: true })
    } catch (error) {
      next(error)
    }
  })

  // The bench scanned a parcel that might be this return; a person checked that it is not, so its claim is open again.
  app.post("/api/returns/tracking/:id/not-at-bench", requireUser, async (req, res, next) => {
    try {
      if (!(await releaseBenchScan(getPool(), await allowedIds(req), Number(req.params.id), userOf(req).id))) {
        return res.status(404).json({ error: "No unconfirmed bench scan was found for this return." })
      }
      res.json({ ok: true })
    } catch (error) {
      next(error)
    }
  })

  const ticketOf = (req: Request) => ({
    ticketNumber: String(req.body?.ticketNumber || "").trim(), filedOn: String(req.body?.filedOn || "") || undefined,
    confirmed: req.body?.confirmed === true, today: istToday(),
  })
  const claimError = (error: unknown, res: Parameters<RequestHandler>[1], next: Parameters<RequestHandler>[2]) => {
    if (error instanceof TrackingClaimError) return res.status(error.status).json({ error: error.message, confirmable: error.confirmable })
    next(error)
  }

  // Saves a draft. With `ticketNumber` (and `filedOn`) it records a claim already filed on Myntra, draft and ticket together.
  app.post("/api/returns/tracking/claim", requireUser, async (req, res, next) => {
    try {
      const recordId = Number(req.body?.trackingRecordId)
      if (!Number.isInteger(recordId) || recordId <= 0) return res.status(400).json({ error: "Invalid trackingRecordId" })
      const ids = await allowedIds(req)
      const input = ticketOf(req)
      const result = input.ticketNumber
        ? await recordFiledSpfClaim(getPool(), ids, recordId, input, userOf(req).id)
        : await prepareSpfClaimDraft(getPool(), ids, recordId, userOf(req).id)
      publishChange({ kind: "claim.updated", marketplaceId: result.marketplaceId, actorId: userOf(req).id })
      res.json({ success: true, ...result })
    } catch (error) {
      claimError(error, res, next)
    }
  })

  app.post("/api/returns/tracking/claims/:id/submit", requireUser, async (req, res, next) => {
    try {
      const result = await submitSpfClaim(getPool(), await allowedIds(req), Number(req.params.id), ticketOf(req), userOf(req).id)
      publishChange({ kind: "claim.updated", marketplaceId: result.marketplaceId, actorId: userOf(req).id })
      res.json({ success: true, ...result })
    } catch (error) {
      claimError(error, res, next)
    }
  })

  app.get("/api/returns/tracking/policy-scopes", requireUser, requireAdmin, async (req, res, next) => {
    try {
      res.json({ scopes: await listPolicyScopes(getPool(), await allowedIds(req)) })
    } catch (error) {
      next(error)
    }
  })

  // Switched on or off, never deleted (rule 5); every change is audited.
  app.post("/api/returns/tracking/policy-scopes", requireUser, requireAdmin, async (req, res, next) => {
    try {
      const marketplaceId = Number(req.body?.marketplaceId)
      const model = String(req.body?.model || "").trim().toUpperCase()
      const warehouseId = String(req.body?.warehouseId || "").trim()
      if (!marketplaceId || !model || !warehouseId) return res.status(400).json({ error: "Account, model and warehouse ID are required." })
      if (typeof (req.body?.active ?? true) !== "boolean") return res.status(400).json({ error: "Switch claims on or off." })
      if (!allowsAccount(scopeOf(req), marketplaceId)) return res.status(403).json({ error: NO_ACCESS_MESSAGE })
      const user = userOf(req)
      const r = await getPool().query(
        `INSERT INTO return_tracking_policy_scopes (marketplace_id, model, warehouse_id, receiving_site, active, note, updated_by)
         VALUES ($1, $2, $3, COALESCE($4::text, ''), $5, COALESCE($6::text, ''), $7)
         ON CONFLICT (marketplace_id, model, warehouse_id) DO UPDATE SET active = EXCLUDED.active,
           receiving_site = COALESCE($4, return_tracking_policy_scopes.receiving_site), note = COALESCE($6, return_tracking_policy_scopes.note), updated_by = EXCLUDED.updated_by, updated_at = now()
         RETURNING id`,
        [marketplaceId, model, warehouseId, req.body?.receivingSite ?? null, req.body?.active !== false, req.body?.note ?? null, user.id],
      )
      await getPool().query(
        `INSERT INTO register_audit_log (actor_user_id, action, entity_type, entity_id, details)
         VALUES ($1, 'return_tracking.policy_scope', 'return_tracking_policy_scope', $2, $3::jsonb)`,
        [user.id, String(r.rows[0].id), JSON.stringify(req.body || {})],
      )
      publishChange({ kind: "claim.updated", marketplaceId, actorId: user.id })
      res.json({ id: Number(r.rows[0].id) })
    } catch (error) {
      next(error)
    }
  })

  app.post("/api/returns/tracking/reconcile", requireUser, requireAdmin, async (req, res, next) => {
    try {
      const marketplaceId = Number(req.body?.marketplaceId)
      if (!marketplaceId || !allowsAccount(scopeOf(req), marketplaceId)) return res.status(403).json({ error: NO_ACCESS_MESSAGE })
      res.json(await backfillScanLinks(getPool(), marketplaceId))
    } catch (error) {
      next(error)
    }
  })

  app.get("/api/returns/tracking/export", requireUser, async (req, res, next) => {
    try {
      const spf = req.query.format === "spf"
      const filters = { ...filtersOf(req.query as Record<string, unknown>), page: 1, limit: 10_000 }
      if (spf) { filters.status = "claimable"; filters.receiptState = undefined }
      const ids = await allowedIds(req)
      const first = await getReturnTrackingList(getPool(), ids, filters)
      filters.refDay = first.refDay
      const records = first.records
      for (let page = 2; records.length < first.total; page++) {
        const next = await getReturnTrackingList(getPool(), ids, { ...filters, page })
        if (!next.records.length) break
        records.push(...next.records)
      }
      res.setHeader("Content-Type", "text/csv; charset=utf-8")
      res.setHeader("Content-Disposition", `attachment; filename=${spf ? "spf-claims" : "return-tracking"}-${new Date().toISOString().slice(0, 10)}.csv`)
      res.send(`\uFEFF${spf ? spfClaimCsv(records) : trackingCsv(records)}`)
    } catch (error) {
      next(error)
    }
  })
}
