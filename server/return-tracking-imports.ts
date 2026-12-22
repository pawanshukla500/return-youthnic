// Large AJIO and Flipkart reports are imported in the background: the file is kept, parsed into staging rows a batch at
// a time, shown as a preview, and saved in one transaction only when a person commits it. Staging rows are never read as
// tracking data. One job runs at a time; a job whose lease ran out (a restart) is taken up again from its file.

import type pg from "pg"
import { commitReportSource, fileHash, type CommitResult, type ParsedTrackingRow, type ReportSource } from "./return-tracking.js"
import { TRACKING_PROFILES, type TrackingProfileId } from "./return-tracking-policy.js"
import { WORKBOOK_HEADER_VERSION, workbookParser, type WorkbookSummary } from "./return-tracking-profiles.js"
import { readSheetRows, XlsxError } from "./xlsx-stream.js"

const LEASE_MINUTES = 3
const MAX_ATTEMPTS = 3
const STAGE_BATCH = 1000
const PREVIEW_ERRORS = 200
const PREVIEW_SAMPLES = 20

export class ImportError extends Error {
  constructor(public status: number, message: string) {
    super(message)
  }
}

export type ImportJobStatus = "pending" | "parsing" | "validating" | "ready" | "committing" | "reconciling" | "completed" | "failed" | "cancelled"

export type ImportPreview = Omit<WorkbookSummary, "headers" | "conflictedKeys" | "fatal"> & {
  sheet: string
  headerVersion: string
  columns: number
  /** AJIO only: an Admin has said this POB ID is this account. */
  sellerConfirmed: boolean
  errors: { line: number; status: string; reasons: string[] }[]
  samples: { line: number; rawSku: string; sku: string; returnType: string; fulfilment: string; delivered: boolean }[]
}

export type ImportJob = {
  id: number
  marketplaceId: number
  profile: TrackingProfileId
  filename: string
  reportMonth: string
  exportAt: string
  status: ImportJobStatus
  rowsDone: number
  preview: ImportPreview | null
  result: CommitResult | null
  error: string
  createdAt: string
}

const JOB_COLUMNS = "id, marketplace_id, profile, filename, report_month, export_at_input, status, rows_done, summary, result, error, created_at"

const toJob = (row: any): ImportJob => ({
  id: Number(row.id),
  marketplaceId: Number(row.marketplace_id),
  profile: row.profile,
  filename: String(row.filename),
  reportMonth: String(row.report_month),
  exportAt: String(row.export_at_input),
  status: row.status,
  rowsDone: Number(row.rows_done),
  preview: row.summary?.sheet ? row.summary : null,
  result: row.result ?? null,
  error: String(row.error || ""),
  createdAt: new Date(row.created_at).toISOString(),
})

export async function getImportJob(db: pg.Pool, allowedIds: number[], id: number): Promise<ImportJob> {
  const res = await db.query(`SELECT ${JOB_COLUMNS} FROM return_tracking_import_jobs WHERE id = $1 AND marketplace_id = ANY($2::int[])`, [id, allowedIds])
  if (!res.rows[0]) throw new ImportError(404, "That import was not found.")
  return toJob(res.rows[0])
}

export async function listImportJobs(db: pg.Pool, allowedIds: number[]): Promise<ImportJob[]> {
  const res = await db.query(
    `SELECT ${JOB_COLUMNS} FROM return_tracking_import_jobs WHERE marketplace_id = ANY($1::int[]) ORDER BY id DESC LIMIT 20`,
    [allowedIds],
  )
  return res.rows.map(toJob)
}

async function audit(db: pg.Pool | pg.PoolClient, userId: number, action: string, entityId: number, details: unknown) {
  await db.query(
    `INSERT INTO register_audit_log (actor_user_id, action, entity_type, entity_id, details)
     VALUES ($1, $2, 'return_tracking_import', $3, $4::jsonb)`,
    [userId, action, String(entityId), JSON.stringify(details)],
  )
}

export type NewImport = {
  marketplaceId: number
  profile: TrackingProfileId
  filename: string
  bytes: Buffer
  reportMonth: string
  exportAt: string
  userId: number
}

/** The same file for the same account, month and export time is one import, however often it is sent. */
export async function createImportJob(pool: pg.Pool, input: NewImport): Promise<{ job: ImportJob; repeated: boolean }> {
  const profile = TRACKING_PROFILES[input.profile]
  if (!profile.sheet) throw new ImportError(400, "Myntra reports are uploaded as CSV.")
  if (!/\.xlsx$/i.test(input.filename)) throw new ImportError(400, `A ${profile.label} report is an .xlsx workbook.`)
  const hash = fileHash(input.bytes)
  const client = await pool.connect()
  try {
    await client.query("BEGIN")
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`return-tracking-import:${input.marketplaceId}`])
    const same = await client.query(
      `SELECT ${JOB_COLUMNS} FROM return_tracking_import_jobs
       WHERE marketplace_id = $1 AND file_hash = $2 AND report_month = $3 AND export_at_input = $4
         AND status NOT IN ('failed', 'cancelled')
         AND NOT (status = 'completed' AND COALESCE((result->'counts'->>'snapshotConflict')::int, 0) > 0)
       ORDER BY id DESC LIMIT 1`,
      [input.marketplaceId, hash, input.reportMonth, input.exportAt],
    )
    if (same.rows[0]) {
      await client.query("COMMIT")
      return { job: toJob(same.rows[0]), repeated: true }
    }
    const res = await client.query(
      `INSERT INTO return_tracking_import_jobs (marketplace_id, profile, filename, file_hash, file_bytes, report_month, export_at_input, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING ${JOB_COLUMNS}`,
      [input.marketplaceId, input.profile, input.filename, hash, input.bytes, input.reportMonth, input.exportAt, input.userId],
    )
    // The account is the person's explicit choice (a Flipkart report names no seller), so it is on record.
    await client.query(
      `INSERT INTO register_audit_log (actor_user_id, action, entity_type, entity_id, details)
       VALUES ($1, 'return_tracking.import_requested', 'return_tracking_import', $2, $3::jsonb)`,
      [input.userId, String(res.rows[0].id), JSON.stringify({ marketplaceId: input.marketplaceId, profile: input.profile, filename: input.filename, fileHash: hash, reportMonth: input.reportMonth })],
    )
    await client.query("COMMIT")
    return { job: toJob(res.rows[0]), repeated: false }
  } catch (error) {
    await client.query("ROLLBACK")
    throw error
  } finally {
    client.release()
  }
}

async function sellerAccount(db: pg.Pool, profile: string, sellerId: string): Promise<number | null> {
  const res = await db.query(
    "SELECT marketplace_id FROM return_tracking_seller_accounts WHERE profile = $1 AND seller_id = $2 AND active",
    [profile, sellerId],
  )
  return res.rows[0] ? Number(res.rows[0].marketplace_id) : null
}

/** An Admin says the seller ID in this preview belongs to the account the report was uploaded to. */
export async function confirmImportSeller(pool: pg.Pool, allowedIds: number[], id: number, userId: number): Promise<ImportJob> {
  const job = await getImportJob(pool, allowedIds, id)
  const preview = job.preview
  if (job.status !== "ready" || !preview?.sellerId) throw new ImportError(409, "Confirm the seller from a preview that is ready.")
  const held = await sellerAccount(pool, job.profile, preview.sellerId)
  if (held !== null && held !== job.marketplaceId) throw new ImportError(409, "That seller ID is already confirmed for another account.")
  await pool.query(
    `INSERT INTO return_tracking_seller_accounts (profile, seller_id, seller_name, marketplace_id, confirmed_by)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (profile, seller_id) DO UPDATE SET marketplace_id = EXCLUDED.marketplace_id, seller_name = EXCLUDED.seller_name,
       active = true, confirmed_by = EXCLUDED.confirmed_by, confirmed_at = now()`,
    [job.profile, preview.sellerId, preview.sellerName, job.marketplaceId, userId],
  )
  await audit(pool, userId, "return_tracking.seller_confirmed", id, { marketplaceId: job.marketplaceId, profile: job.profile, sellerId: preview.sellerId })
  await pool.query(
    "UPDATE return_tracking_import_jobs SET summary = jsonb_set(summary, '{sellerConfirmed}', 'true'), updated_at = now() WHERE id = $1",
    [id],
  )
  return getImportJob(pool, allowedIds, id)
}

export async function requestImportCommit(pool: pg.Pool, allowedIds: number[], id: number, userId: number): Promise<ImportJob> {
  const job = await getImportJob(pool, allowedIds, id)
  if (job.status === "completed" || job.status === "committing" || job.status === "reconciling") return job
  if (job.status !== "ready") throw new ImportError(409, "The preview of this import is not ready.")
  if (job.profile === "ajio" && (await sellerAccount(pool, job.profile, job.preview!.sellerId)) !== job.marketplaceId) {
    throw new ImportError(409, "An Admin has to confirm that this POB ID belongs to this account before it is imported.")
  }
  await pool.query(
    `UPDATE return_tracking_import_jobs SET status = 'committing', commit_requested = true, attempts = 0, lease_until = NULL, updated_at = now()
     WHERE id = $1 AND status = 'ready'`,
    [id],
  )
  await audit(pool, userId, "return_tracking.import_committed", id, { marketplaceId: job.marketplaceId })
  return getImportJob(pool, allowedIds, id)
}

export async function cancelImportJob(pool: pg.Pool, allowedIds: number[], id: number, userId: number): Promise<ImportJob> {
  await getImportJob(pool, allowedIds, id)
  const res = await pool.query(
    `UPDATE return_tracking_import_jobs SET status = 'cancelled', file_bytes = ''::bytea, lease_until = NULL, updated_at = now()
     WHERE id = $1 AND status IN ('pending', 'parsing', 'validating', 'ready', 'failed') RETURNING id`,
    [id],
  )
  if (!res.rows.length) throw new ImportError(409, "This import can no longer be cancelled.")
  await pool.query("DELETE FROM return_tracking_import_rows WHERE job_id = $1", [id])
  await audit(pool, userId, "return_tracking.import_cancelled", id, {})
  return getImportJob(pool, allowedIds, id)
}

export async function retryImportJob(pool: pg.Pool, allowedIds: number[], id: number): Promise<ImportJob> {
  await getImportJob(pool, allowedIds, id)
  const res = await pool.query(
    `UPDATE return_tracking_import_jobs SET status = CASE WHEN commit_requested THEN 'committing' ELSE 'pending' END,
       attempts = 0, error = '', lease_until = NULL, updated_at = now()
     WHERE id = $1 AND status = 'failed' RETURNING id`,
    [id],
  )
  if (!res.rows.length) throw new ImportError(409, "Only a failed import can be retried.")
  return getImportJob(pool, allowedIds, id)
}

async function claimJob(pool: pg.Pool) {
  const res = await pool.query(
    `UPDATE return_tracking_import_jobs SET lease_until = now() + make_interval(mins => $1), attempts = attempts + 1, updated_at = now()
     WHERE id = (
       SELECT id FROM return_tracking_import_jobs
       WHERE status IN ('pending', 'parsing', 'validating', 'committing', 'reconciling') AND (lease_until IS NULL OR lease_until < now())
       ORDER BY id FOR UPDATE SKIP LOCKED LIMIT 1)
     RETURNING *`,
    [LEASE_MINUTES],
  )
  return res.rows[0] ?? null
}

/** Moves the job on, unless somebody cancelled it meanwhile. */
async function setStatus(pool: pg.Pool, id: number, status: ImportJobStatus, fields: { rowsDone?: number; summary?: unknown; error?: string } = {}) {
  const res = await pool.query(
    `UPDATE return_tracking_import_jobs SET status = $2, rows_done = COALESCE($3, rows_done), summary = COALESCE($4::jsonb, summary),
       error = COALESCE($5, error), lease_until = CASE WHEN $2 IN ('ready', 'failed', 'completed') THEN NULL ELSE now() + make_interval(mins => $6) END,
       updated_at = now()
     WHERE id = $1 AND status <> 'cancelled' RETURNING id`,
    [id, status, fields.rowsDone ?? null, fields.summary === undefined ? null : JSON.stringify(fields.summary), fields.error ?? null, LEASE_MINUTES],
  )
  return res.rows.length > 0
}

async function stageJob(pool: pg.Pool, job: any): Promise<void> {
  const id = Number(job.id)
  const profile = TRACKING_PROFILES[job.profile as TrackingProfileId]
  if (!(await setStatus(pool, id, "parsing", { rowsDone: 0 }))) return
  await pool.query("DELETE FROM return_tracking_import_rows WHERE job_id = $1", [id])
  const parser = workbookParser(profile, { reportMonth: job.report_month, exportAt: job.export_at_input || null })
  const errors: ImportPreview["errors"] = []
  const samples: ImportPreview["samples"] = []
  let batch: ParsedTrackingRow[] = []
  let done = 0
  const flush = async () => {
    if (!batch.length) return true
    await pool.query(
      `INSERT INTO return_tracking_import_rows (job_id, line_no, status, reasons, identity_key, skipped_key, record, raw)
       SELECT $1, line_no, status, ARRAY(SELECT jsonb_array_elements_text(reasons)), identity_key, skipped_key, record, raw
       FROM jsonb_to_recordset($2::jsonb) AS x(line_no int, status text, reasons jsonb, identity_key text, skipped_key text, record jsonb, raw jsonb)`,
      [id, JSON.stringify(batch.map((r) => ({
        line_no: r.lineNo, status: r.status, reasons: r.reasons, identity_key: r.record?.identityKey ?? "",
        skipped_key: r.skippedKey ?? "", record: r.record, raw: r.raw,
      })))],
    )
    done += batch.length
    batch = []
    return setStatus(pool, id, "parsing", { rowsDone: done })
  }
  for await (const sheetRow of readSheetRows(job.file_bytes, profile.sheet!)) {
    const row = parser.push(sheetRow)
    if (!row) continue
    if (row.status !== "accepted" && errors.length < PREVIEW_ERRORS) errors.push({ line: row.lineNo, status: row.status, reasons: row.reasons })
    if (row.record && samples.length < PREVIEW_SAMPLES) {
      samples.push({
        line: row.lineNo, rawSku: row.raw.sku ?? row.raw["SELLER SKU"] ?? "", sku: row.record.sku,
        returnType: row.record.returnTypeNormalized, fulfilment: row.record.model, delivered: Boolean(row.record.portalDelivered),
      })
    }
    batch.push(row)
    if (batch.length >= STAGE_BATCH && !(await flush())) return
  }
  if (!(await flush())) return
  const { fatal, headers, conflictedKeys, ...summary } = parser.finish()
  if (!(await setStatus(pool, id, "validating"))) return
  if (conflictedKeys.length) {
    const moved = await pool.query(
      `UPDATE return_tracking_import_rows SET status = 'quarantine', reasons = ARRAY['conflicting_identity_in_file: ' || identity_key],
         record = NULL WHERE job_id = $1 AND identity_key = ANY($2::text[]) AND record IS NOT NULL RETURNING status`,
      [id, conflictedKeys],
    )
    summary.counts.quarantine += moved.rows.length
    summary.counts.accepted = Math.max(0, summary.counts.accepted - moved.rows.length)
  }
  let sellerConfirmed = false
  if (!fatal.length && profile.id === "ajio") {
    const held = await sellerAccount(pool, profile.id, summary.sellerId)
    if (held !== null && held !== Number(job.marketplace_id)) fatal.push("This file's POB ID belongs to another account. Choose that account.")
    sellerConfirmed = held === Number(job.marketplace_id)
  }
  const preview: ImportPreview = {
    ...summary, sheet: profile.sheet!, headerVersion: WORKBOOK_HEADER_VERSION, columns: headers.length, sellerConfirmed, errors, samples,
  }
  if (fatal.length) await setStatus(pool, id, "failed", { summary: preview, error: fatal.join(" ") })
  else await setStatus(pool, id, "ready", { summary: preview })
}

async function commitJob(pool: pg.Pool, job: any): Promise<void> {
  const id = Number(job.id)
  const profile = TRACKING_PROFILES[job.profile as TrackingProfileId]
  const preview = job.summary as ImportPreview
  if (!(await setStatus(pool, id, "committing"))) return
  const source: ReportSource = {
    profile: profile.id,
    marketplaceId: Number(job.marketplace_id),
    filename: job.filename,
    fileHash: job.file_hash,
    userId: Number(job.created_by),
    reportMonth: job.report_month,
    fatal: [],
    exportAt: preview.exportAt,
    exportPrecision: preview.exportPrecision,
    reportFrom: preview.reportFrom,
    reportTo: preview.reportTo,
    headerMap: JSON.stringify({ sheet: preview.sheet, columns: preview.columns }),
    headerVersion: preview.headerVersion,
    rowCount: preview.counts.total,
    counts: preview.counts,
    fileKeys: new Set(),
    pages: async function* (db) {
      for (let after = 0; ; ) {
        const res = await db.query(
          `SELECT line_no, status, reasons, skipped_key, record, raw FROM return_tracking_import_rows
           WHERE job_id = $1 AND line_no > $2 ORDER BY line_no LIMIT 2000`,
          [id, after],
        )
        if (!res.rows.length) return
        after = Number(res.rows[res.rows.length - 1].line_no)
        yield res.rows.map((r: any): ParsedTrackingRow => ({
          lineNo: Number(r.line_no), status: r.status, reasons: r.reasons, raw: r.raw, record: r.record, skippedKey: r.skipped_key || undefined,
        }))
      }
    },
    onSaved: async () => void (await setStatus(pool, id, "reconciling")),
  }
  const result = await commitReportSource(pool, source)
  await pool.query(
    `UPDATE return_tracking_import_jobs SET status = 'completed', result = $2::jsonb, upload_batch_id = $3, error = '',
       file_bytes = ''::bytea, lease_until = NULL, updated_at = now() WHERE id = $1`,
    [id, JSON.stringify(result), result.batchId],
  )
  // The staged copy and the workbook are scratch: the file's hash stays on the job, changed or refused lines in upload history.
  await pool.query("DELETE FROM return_tracking_import_rows WHERE job_id = $1", [id])
}

export type ImportListener = (job: ImportJob) => void

/** Takes one waiting job through its next step. False when there is nothing to do. */
export async function runNextImportJob(pool: pg.Pool, listener?: ImportListener): Promise<boolean> {
  const job = await claimJob(pool)
  if (!job) return false
  const id = Number(job.id)
  try {
    if (Number(job.attempts) > MAX_ATTEMPTS) {
      await setStatus(pool, id, "failed", { error: "The import stopped part way several times. Retry it, or upload the file again." })
    } else if (job.status === "committing" || job.status === "reconciling") await commitJob(pool, job)
    else await stageJob(pool, job)
  } catch (error) {
    console.error(`[return-tracking] import ${id} failed:`, error instanceof Error ? error.message : error)
    await setStatus(pool, id, "failed", {
      error: error instanceof XlsxError ? error.message : "The import failed. Nothing was changed. Retry it, or upload the file again.",
    })
  }
  if (listener) {
    const row = await pool.query(`SELECT ${JOB_COLUMNS} FROM return_tracking_import_jobs WHERE id = $1`, [id])
    listener(toJob(row.rows[0]))
  }
  return true
}

let running: Promise<void> | null = null

/** Works through waiting jobs one at a time. Safe to call at any moment. */
export function kickImportWorker(pool: pg.Pool, listener?: ImportListener): Promise<void> {
  running ??= (async () => {
    try {
      while (await runNextImportJob(pool, listener)) { /* next */ }
    } catch (error) {
      console.error("[return-tracking] import worker:", error instanceof Error ? error.message : error)
    } finally {
      running = null
    }
  })()
  return running
}
