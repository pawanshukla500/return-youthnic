// Recall storage and sync runs (Flipkart FBF). PostgreSQL is the record; every write is inside one transaction and one
// advisory lock, so retried or overlapping requests cannot import a file twice or start two runs.

import crypto from "node:crypto"
import type pg from "pg"
import { accountCondition, allowsAccount, type AccountScope } from "./access.js"
import {
  ELIGIBLE_STATUSES, nextRecallStep, PARSER_VERSION, parseBulkReport, parseDetailWorkbook, recallDayStart,
  type BulkRecall,
} from "./recall-parse.js"
import { ServiceError } from "./register-service.js"

const ADAPTER = "flipkart_fbf"
/** Detail files the desktop downloads before it hands the supplier browser back to filing and ticket checks. */
export const RECALL_BATCH = 20

async function flipkartAccount(db: pg.Pool | pg.PoolClient): Promise<{ id: number; name: string }> {
  const row = (await db.query("SELECT id, name FROM marketplaces WHERE code = 'FLIP'")).rows[0]
  if (!row) throw new ServiceError(409, "The Flipkart account is not set up.")
  return { id: Number(row.id), name: String(row.name) }
}

async function locked<T>(db: pg.Pool, work: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await db.connect()
  try {
    await client.query("BEGIN")
    await client.query("SELECT pg_advisory_xact_lock(hashtext('recall_sync'))")
    const result = await work(client)
    await client.query("COMMIT")
    return result
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined)
    throw error
  } finally {
    client.release()
  }
}

type RunRow = {
  id: number
  status: string
  started_at: Date | null
  finished_at: Date | null
  attempts: number
  bulk_received_at: Date | null
}

async function latestRun(client: pg.PoolClient, marketplaceId: number): Promise<RunRow | null> {
  return (await client.query<RunRow>(
    "SELECT * FROM recall_sync_runs WHERE marketplace_id = $1 AND adapter = $2 ORDER BY id DESC LIMIT 1",
    [marketplaceId, ADAPTER],
  )).rows[0] ?? null
}

// A detail file is collected once, and once more when the recall turns Completed after that: its quantities, SPF and
// reasons can still change until then. The first Completed event dates the change. `o` is recall_orders.
const NEEDS_DETAIL = `(o.detail_imported_at IS NULL OR (o.source_status = 'COMPLETED' AND o.detail_imported_at <
  (SELECT min(e.seen_at) FROM recall_status_events e WHERE e.recall_order_id = o.id AND e.status = 'COMPLETED')))`

/** Eligible recalls still to collect, leaving out the ones that already failed in this run. */
async function pendingKeys(client: pg.PoolClient, marketplaceId: number, runId: number): Promise<string[]> {
  const rows = (await client.query(
    `SELECT recall_key FROM recall_orders o
      WHERE marketplace_id = $1 AND adapter = $2 AND source_status = ANY($3::text[])
        AND ${NEEDS_DETAIL} AND detail_failed_run_id IS DISTINCT FROM $4
      ORDER BY action_at NULLS LAST, id`,
    [marketplaceId, ADAPTER, ELIGIBLE_STATUSES, runId],
  )).rows
  return rows.map((r) => String(r.recall_key))
}

export type RecallWork = { run: null } | { run: { id: number; needsBulk: boolean; pending: string[] } }

export async function nextRecallWork(db: pg.Pool, agentId: number, scope: AccountScope, now = new Date()): Promise<RecallWork> {
  return locked(db, async (client) => {
    const account = await flipkartAccount(client)
    if (!allowsAccount(scope, account.id)) return { run: null }
    const latest = await latestRun(client, account.id)
    const step = nextRecallStep(
      latest && { status: latest.status, startedAt: latest.started_at, finishedAt: latest.finished_at, attempts: latest.attempts },
      now,
    )
    if (!step) return { run: null }

    let id = latest?.id ?? 0
    if (step === "close") {
      await client.query(
        "UPDATE recall_sync_runs SET status = 'partial', finished_at = $2, error = 'Not finished before the next day.' WHERE id = $1",
        [id, now],
      )
    }
    if (step === "new" || step === "close") {
      id = Number((await client.query(
        `INSERT INTO recall_sync_runs (marketplace_id, adapter, trigger, status, agent_id, started_at, attempts, parser_version)
         VALUES ($1, $2, 'schedule', 'running', $3, $4, 1, $5) RETURNING id`,
        [account.id, ADAPTER, agentId, now, PARSER_VERSION],
      )).rows[0].id)
    } else if (step === "start") {
      // A retry of the same run tries its failed recalls again.
      await client.query("UPDATE recall_orders SET detail_failed_run_id = NULL WHERE detail_failed_run_id = $1", [id])
      await client.query(
        `UPDATE recall_sync_runs SET status = 'running', agent_id = $2, started_at = $3, finished_at = NULL,
                attempts = attempts + 1, bulk_received_at = NULL, failed = '[]', error = '', warning = '', parser_version = $4
          WHERE id = $1`,
        [id, agentId, now, PARSER_VERSION],
      )
    } else {
      await client.query("UPDATE recall_sync_runs SET agent_id = $2 WHERE id = $1", [id, agentId])
    }
    const needsBulk = step !== "continue" || !latest?.bulk_received_at
    const pending = needsBulk ? [] : (await pendingKeys(client, account.id, id)).slice(0, RECALL_BATCH)
    return { run: { id, needsBulk, pending } }
  })
}

/** The running run a desktop may write to, in its own account scope. */
async function runningRun(client: pg.PoolClient, runId: number, scope: AccountScope) {
  const run = (await client.query("SELECT * FROM recall_sync_runs WHERE id = $1", [runId])).rows[0]
  if (!run || !allowsAccount(scope, Number(run.marketplace_id))) throw new ServiceError(404, "Recall run not found.")
  if (run.status !== "running") throw new ServiceError(409, "This recall run is no longer running.")
  return run
}

async function upsertOrder(client: pg.PoolClient, marketplaceId: number, runId: number, recall: BulkRecall): Promise<void> {
  const before = (await client.query(
    "SELECT id, source_status, action_at FROM recall_orders WHERE marketplace_id = $1 AND adapter = $2 AND recall_key = $3",
    [marketplaceId, ADAPTER, recall.recallKey],
  )).rows[0]
  const order = (await client.query(
    `INSERT INTO recall_orders (marketplace_id, adapter, recall_key, source_recall_id, source_status, recall_type, warehouse_id,
       requested_units, confirmed_units, packed_units, created_at_source, action_at, source_row)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
     ON CONFLICT (marketplace_id, adapter, recall_key) DO UPDATE SET
       source_recall_id = EXCLUDED.source_recall_id, source_status = EXCLUDED.source_status, recall_type = EXCLUDED.recall_type,
       warehouse_id = EXCLUDED.warehouse_id, requested_units = EXCLUDED.requested_units,
       confirmed_units = EXCLUDED.confirmed_units, packed_units = EXCLUDED.packed_units,
       created_at_source = EXCLUDED.created_at_source, action_at = EXCLUDED.action_at, source_row = EXCLUDED.source_row,
       last_seen_at = now()
     RETURNING id`,
    [marketplaceId, ADAPTER, recall.recallKey, recall.sourceRecallId, recall.status, recall.recallType, recall.warehouseId,
      recall.requestedUnits, recall.confirmedUnits, recall.packedUnits, recall.createdAt, recall.actionAt, recall.row],
  )).rows[0]
  const changed = !before || before.source_status !== recall.status ||
    (before.action_at?.toISOString() ?? null) !== recall.actionAt
  if (changed) {
    await client.query(
      "INSERT INTO recall_status_events (recall_order_id, run_id, status, action_at) VALUES ($1,$2,$3,$4)",
      [order.id, runId, recall.status, recall.actionAt],
    )
  }
}

export async function importBulkReport(
  db: pg.Pool,
  input: { runId: number; scope: AccountScope; csv: string; sellerId: string; filename: string },
): Promise<{ pending: string[] }> {
  if (!input.sellerId) throw new ServiceError(400, "Seller ID required.")
  const report = parseBulkReport(input.csv, input.sellerId)
  return locked(db, async (client) => {
    const run = await runningRun(client, input.runId, input.scope)
    const marketplaceId = Number(run.marketplace_id)
    const known = (await client.query(
      "SELECT seller_id FROM recall_sync_runs WHERE marketplace_id = $1 AND adapter = $2 AND seller_id <> '' ORDER BY id DESC LIMIT 1",
      [marketplaceId, ADAPTER],
    )).rows[0]
    if (known && known.seller_id !== input.sellerId) {
      throw new ServiceError(409, "The Flipkart panel is signed in to a different seller account than earlier runs.")
    }
    for (const recall of report.recalls) await upsertOrder(client, marketplaceId, input.runId, recall)
    const eligible = report.recalls.filter((r) => ELIGIBLE_STATUSES.includes(r.status))
    const skipped = eligible.length - Number((await client.query(
      `SELECT count(*) FROM recall_orders o WHERE marketplace_id = $1 AND adapter = $2 AND recall_key = ANY($3::text[]) AND ${NEEDS_DETAIL}`,
      [marketplaceId, ADAPTER, eligible.map((r) => r.recallKey)],
    )).rows[0].count)
    await client.query(
      `UPDATE recall_sync_runs SET seller_id = $2, bulk_received_at = now(), bulk_filename = $3, bulk_checksum = $4,
              bulk_rows = $5, eligible_rows = $6, skipped_recalls = $7, status_counts = $8, warning = $9 WHERE id = $1`,
      [input.runId, input.sellerId, input.filename.slice(0, 200), sha256(input.csv), report.rows, eligible.length, skipped,
        report.statusCounts, report.warnings.join(" ").slice(0, 1000)],
    )
    return { pending: (await pendingKeys(client, marketplaceId, input.runId)).slice(0, RECALL_BATCH) }
  })
}

function sha256(value: string | Buffer): string {
  return crypto.createHash("sha256").update(value).digest("hex")
}

export async function importDetailFile(
  db: pg.Pool,
  input: { runId: number; scope: AccountScope; key: string; file: Buffer },
): Promise<{ lines: number; duplicate: boolean }> {
  const lines = parseDetailWorkbook(input.file)
  const checksum = sha256(input.file)
  return locked(db, async (client) => {
    const run = await runningRun(client, input.runId, input.scope)
    const order = (await client.query(
      "SELECT id, detail_checksum FROM recall_orders WHERE marketplace_id = $1 AND adapter = $2 AND recall_key = $3 AND source_status = ANY($4::text[])",
      [run.marketplace_id, ADAPTER, input.key, ELIGIBLE_STATUSES],
    )).rows[0]
    if (!order) throw new ServiceError(404, "This recall is not waiting for a detail file.")
    // The same file again changes and counts no lines. If the recall was waiting to be collected again, it now has been.
    if (order.detail_checksum === checksum) {
      await client.query(`UPDATE recall_orders o SET detail_imported_at = now(), detail_error = '' WHERE o.id = $1 AND ${NEEDS_DETAIL}`, [order.id])
      return { lines: lines.length, duplicate: true }
    }
    await client.query("UPDATE recall_lines SET superseded_at = now() WHERE recall_order_id = $1 AND superseded_at IS NULL", [order.id])
    for (const line of lines) {
      const row = line.row
      await client.query(
        `INSERT INTO recall_lines (recall_order_id, line_key, occurrence, sku_id, fsn, listing_id, wsn, order_id, return_id,
           product_name, size, color, brand, requested_qty, dispatched_qty, delivered_qty, source_row)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)
         ON CONFLICT (recall_order_id, line_key, occurrence) DO UPDATE SET
           sku_id = EXCLUDED.sku_id, fsn = EXCLUDED.fsn, listing_id = EXCLUDED.listing_id, wsn = EXCLUDED.wsn,
           order_id = EXCLUDED.order_id, return_id = EXCLUDED.return_id, product_name = EXCLUDED.product_name,
           size = EXCLUDED.size, color = EXCLUDED.color, brand = EXCLUDED.brand, requested_qty = EXCLUDED.requested_qty,
           dispatched_qty = EXCLUDED.dispatched_qty, delivered_qty = EXCLUDED.delivered_qty, source_row = EXCLUDED.source_row,
           superseded_at = NULL`,
        [order.id, line.lineKey, line.occurrence, row["SKU Id"], row["FSN"], row["Listing ID"], row["WSN"], row["Order ID"],
          row["Return ID"], row["Product Name"], row["Size"], row["Color"], row["Brand"], line.requestedQty,
          line.dispatchedQty, line.deliveredQty, row],
      )
    }
    await client.query(
      "UPDATE recall_orders SET detail_checksum = $2, detail_imported_at = now(), detail_run_id = $3, detail_error = '' WHERE id = $1",
      [order.id, checksum, input.runId],
    )
    await client.query(
      "UPDATE recall_sync_runs SET imported_recalls = imported_recalls + 1, imported_lines = imported_lines + $2 WHERE id = $1",
      [input.runId, lines.length],
    )
    return { lines: lines.length, duplicate: false }
  })
}

export type RecallReport = {
  outcome: "batch" | "needs_login" | "failed"
  error?: string
  failures?: Array<{ recallKey: string; reason: string }>
}

export async function reportRecallRun(
  db: pg.Pool,
  input: { runId: number; scope: AccountScope } & RecallReport,
  now = new Date(),
): Promise<{ status: string; remaining: number }> {
  if (!["batch", "needs_login", "failed"].includes(input.outcome)) throw new ServiceError(400, "Unknown recall outcome.")
  return locked(db, async (client) => {
    const run = await runningRun(client, input.runId, input.scope)
    const marketplaceId = Number(run.marketplace_id)
    const failures = (Array.isArray(input.failures) ? input.failures : [])
      .slice(0, RECALL_BATCH)
      .map((f) => ({ recallId: String(f.recallKey ?? "").slice(0, 20), reason: String(f.reason ?? "").slice(0, 300) }))
    for (const failure of failures) {
      await client.query(
        "UPDATE recall_orders SET detail_error = $4, detail_failed_run_id = $5 WHERE marketplace_id = $1 AND adapter = $2 AND recall_key = $3",
        [marketplaceId, ADAPTER, failure.recallId, failure.reason, input.runId],
      )
    }
    const failed = [...(run.failed as Array<{ recallId: string; reason: string }>), ...failures]
    const remaining = (await pendingKeys(client, marketplaceId, input.runId)).length
    let status = "running"
    let error = String(input.error ?? "").slice(0, 500)
    if (input.outcome !== "batch") status = input.outcome
    else if (!run.bulk_received_at) {
      status = "failed"
      error ||= "No recall report was received."
    } else if (remaining === 0) status = failed.length ? "partial" : "success"
    await client.query(
      "UPDATE recall_sync_runs SET status = $2, failed = $3, error = $4, finished_at = $5 WHERE id = $1",
      [input.runId, status, JSON.stringify(failed), error, status === "running" ? null : now],
    )
    return { status, remaining }
  })
}

export async function requestRecallSync(db: pg.Pool, scope: AccountScope, userId: number): Promise<{ id: number }> {
  return locked(db, async (client) => {
    const account = await flipkartAccount(client)
    if (!allowsAccount(scope, account.id)) throw new ServiceError(403, "You do not have access to the Flipkart account.")
    const latest = await latestRun(client, account.id)
    if (latest && (latest.status === "queued" || latest.status === "running")) {
      throw new ServiceError(409, "A recall collection is already queued or running.")
    }
    const row = (await client.query(
      `INSERT INTO recall_sync_runs (marketplace_id, adapter, trigger, status, requested_by, parser_version)
       VALUES ($1, $2, 'manual', 'queued', $3, $4) RETURNING id`,
      [account.id, ADAPTER, userId, PARSER_VERSION],
    )).rows[0]
    return { id: Number(row.id) }
  })
}

const PAGE_SIZE = 50

export async function recallOverview(
  db: pg.Pool,
  scope: AccountScope,
  query: { search?: string; status?: string; page?: number },
  now = new Date(),
) {
  const account = await flipkartAccount(db)
  if (!allowsAccount(scope, account.id)) throw new ServiceError(403, "You do not have access to the Flipkart account.")
  const runs = (await db.query(
    `SELECT r.id, r.trigger, r.status, r.created_at AS "createdAt", r.started_at AS "startedAt", r.finished_at AS "finishedAt",
            r.attempts, r.bulk_rows AS "bulkRows", r.eligible_rows AS "eligibleRows", r.skipped_recalls AS "skippedRecalls",
            r.imported_recalls AS "importedRecalls", r.imported_lines AS "importedLines", r.failed, r.warning, r.error,
            u.name AS "requestedBy"
       FROM recall_sync_runs r LEFT JOIN users u ON u.id = r.requested_by
      WHERE r.marketplace_id = $1 AND r.adapter = $2 ORDER BY r.id DESC LIMIT 20`,
    [account.id, ADAPTER],
  )).rows

  const totals = (await db.query(
    `SELECT count(*)::int AS recalls,
            count(*) FILTER (WHERE detail_imported_at IS NOT NULL)::int AS imported,
            count(*) FILTER (WHERE source_status = ANY($3::text[]) AND ${NEEDS_DETAIL})::int AS pending
       FROM recall_orders o WHERE marketplace_id = $1 AND adapter = $2`,
    [account.id, ADAPTER, ELIGIBLE_STATUSES],
  )).rows[0]
  const statuses = (await db.query(
    "SELECT DISTINCT source_status FROM recall_orders WHERE marketplace_id = $1 AND adapter = $2 ORDER BY 1",
    [account.id, ADAPTER],
  )).rows.map((r) => String(r.source_status))

  const params: unknown[] = [ADAPTER]
  const where = ["o.adapter = $1", accountCondition(scope, "o.marketplace_id", params)]
  params.push(account.id)
  where.push(`o.marketplace_id = $${params.length}`)
  if (query.status) {
    params.push(query.status)
    where.push(`o.source_status = $${params.length}`)
  }
  const search = (query.search ?? "").trim().slice(0, 100)
  if (search) {
    params.push(search.replace(/^SP[_-]?(?=\d)/i, ""))
    const exact = `$${params.length}`
    where.push(`(o.recall_key = ${exact} OR EXISTS (SELECT 1 FROM recall_lines l WHERE l.recall_order_id = o.id
      AND l.superseded_at IS NULL AND ${exact} IN (l.sku_id, l.fsn, l.wsn, l.order_id, l.return_id)))`)
  }
  const condition = where.join(" AND ")
  const total = Number((await db.query(`SELECT count(*) FROM recall_orders o WHERE ${condition}`, params)).rows[0].count)
  const page = Math.max(1, Math.floor(query.page || 1))
  const recalls = (await db.query(
    `SELECT o.id, o.source_recall_id AS "recallId", o.source_status AS status, o.recall_type AS "recallType",
            o.warehouse_id AS "warehouseId", o.requested_units AS "requestedUnits", o.action_at AS "actionAt",
            o.detail_imported_at AS "detailImportedAt", o.detail_error AS "detailError",
            (o.source_status = ANY($${params.length + 1}::text[])) AS eligible,
            count(l.id)::int AS lines, sum(l.dispatched_qty)::int AS "dispatchedUnits", sum(l.delivered_qty)::int AS "deliveredUnits",
            (SELECT count(*)::int FROM recall_receipt_units r WHERE r.recall_order_id = o.id AND r.voided_at IS NULL) AS "scannedUnits",
            o.received_closed_at AS "completedAt"
       FROM recall_orders o LEFT JOIN recall_lines l ON l.recall_order_id = o.id AND l.superseded_at IS NULL
      WHERE ${condition}
      GROUP BY o.id ORDER BY o.action_at DESC NULLS LAST, o.id DESC
      LIMIT ${PAGE_SIZE} OFFSET ${(page - 1) * PAGE_SIZE}`,
    [...params, ELIGIBLE_STATUSES],
  )).rows

  return {
    account: account.name,
    // The next scheduled day; a day already missed is collected as soon as the desktop asks.
    nextRunAt: new Date(recallDayStart(now).getTime() + 24 * 60 * 60_000).toISOString(),
    totals, statuses, runs, recalls, total, page, pageSize: PAGE_SIZE,
  }
}

export async function recallLines(db: pg.Pool, scope: AccountScope, orderId: number) {
  const params: unknown[] = [orderId]
  const condition = accountCondition(scope, "o.marketplace_id", params)
  const order = (await db.query(`SELECT o.id FROM recall_orders o WHERE o.id = $1 AND ${condition}`, params)).rows[0]
  if (!order) throw new ServiceError(404, "Recall not found.")
  return (await db.query(
    `SELECT id, sku_id AS "skuId", fsn, wsn, order_id AS "orderId", return_id AS "returnId", product_name AS "productName",
            size, color, brand, requested_qty AS "requestedQty", dispatched_qty AS "dispatchedQty", delivered_qty AS "deliveredQty"
       FROM recall_lines WHERE recall_order_id = $1 AND superseded_at IS NULL ORDER BY product_name, size, id LIMIT 2000`,
    [orderId],
  )).rows
}
