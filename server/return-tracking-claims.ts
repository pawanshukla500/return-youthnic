// Claims for AJIO and Flipkart returns found by Return tracking. A person files them on the marketplace; nothing here
// submits anything and the desktop never files them. One claim covers an AJIO return order or a Flipkart order item.
// Myntra's lifecycle stays in return-tracking.ts.

import type pg from "pg"
import * as XLSX from "xlsx"
import { flipkartTicketError, isFlipkartIncidentId } from "./claim-follow-up-service.js"
import {
  evaluatedReturns, istToday, liveClaimSql, lockOrder, saveSpfTicket, TrackingClaimError, type ReturnTrackingRow,
} from "./return-tracking.js"
import { isPlainTicketReference, TRACKING_PROFILES, VERIFIED_PORTAL_STATUSES, type TrackingProfileId } from "./return-tracking-policy.js"

export const MARKET_CATEGORIES: Record<string, { reason: string; evidence: string[] }> = {
  ajio_non_delivered: { reason: "AJIO SPF · Non-Delivered Return", evidence: [] },
  ajio_delivery_dispute: { reason: "AJIO SPF · Delivery Dispute (reported delivered, not received)", evidence: [] },
  flipkart_rnr: { reason: "Flipkart SPF · Return Not Received", evidence: [] },
}

const CLAIMABLE = ["eligible_rnr", "dispute_eligible"]

async function inTransaction<T>(pool: pg.Pool, work: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect()
  try {
    await client.query("BEGIN")
    const result = await work(client)
    await client.query("COMMIT")
    return result
  } catch (error) {
    await client.query("ROLLBACK")
    throw error
  } finally {
    client.release()
  }
}

/** The tracking profile of a return in one of these accounts, or null when it is not theirs. */
export async function profileOfReturn(db: pg.Pool, allowedIds: number[], recordId: number): Promise<TrackingProfileId | null> {
  const res = await db.query("SELECT profile FROM return_tracking_records WHERE id = $1 AND marketplace_id = ANY($2::int[])", [recordId, allowedIds])
  return res.rows[0]?.profile ?? null
}

/** True for a claim made here for an AJIO or Flipkart return. */
export async function isMarketClaim(db: pg.Pool, allowedIds: number[], claimId: number): Promise<boolean> {
  const res = await db.query(
    "SELECT 1 FROM claims WHERE id = $1 AND marketplace_id = ANY($2::int[]) AND claim_subject_type IN ('return_order', 'order_item')",
    [claimId, allowedIds],
  )
  return res.rows.length > 0
}

export type MarketDraft = { claimId: number; created: boolean; recordIds: number[]; marketplaceId: number }

async function draftIn(
  client: pg.PoolClient, allowedIds: number[], recordId: number, actorId: number, refDay: string, confirmed: boolean,
): Promise<MarketDraft> {
  const rec = (await client.query(
    `SELECT marketplace_id, profile, order_id, order_line_id, return_id FROM return_tracking_records
     WHERE id = $1 AND marketplace_id = ANY($2::int[]) AND profile <> 'myntra'`,
    [recordId, allowedIds],
  )).rows[0]
  if (!rec) throw new TrackingClaimError(404, "Return tracking record not found.")
  const profile = TRACKING_PROFILES[rec.profile as TrackingProfileId]
  const marketplaceId = Number(rec.marketplace_id)
  const byItem = profile.claimSubject === "order_item"
  const subject = byItem ? `OI:${rec.order_line_id}` : String(rec.return_id)
  await lockOrder(client, marketplaceId, subject)
  const own = await client.query(
    `SELECT id FROM claims c WHERE c.marketplace_id = $1 AND c.spf_order_id = $2 AND ${liveClaimSql("c")} ORDER BY id LIMIT 1`,
    [marketplaceId, subject],
  )
  if (own.rows[0]) return { claimId: Number(own.rows[0].id), created: false, recordIds: [], marketplaceId }

  const lines = await evaluatedReturns(client, marketplaceId, byItem ? "order_line_id" : "return_id", byItem ? rec.order_line_id : rec.return_id, refDay)
  const target = lines.find((line) => line.id === recordId)!
  if (!CLAIMABLE.includes(target.spfStatus)) {
    throw new TrackingClaimError(409, `This return cannot be claimed today (${target.spfStatus}): ${target.deliveryRemark}.`)
  }
  // Another claim on the same order or item, filed from the bench or elsewhere, has to be looked at first.
  const other = await client.query(
    `SELECT DISTINCT c.id FROM claims c
     LEFT JOIN receipt_scans rs ON rs.id = c.receipt_scan_id
     LEFT JOIN expected_returns er ON er.id = rs.expected_return_id
     LEFT JOIN receipt_scan_items i ON i.receipt_scan_id = rs.id
     LEFT JOIN return_tracking_records rt ON rt.id = c.return_tracking_id
     WHERE c.marketplace_id = $1 AND ${liveClaimSql("c")}
       AND (($2 <> '' AND (rs.order_number_snapshot = $2 OR er.order_number = $2 OR rt.order_id = $2))
         OR i.order_line_id = $3 OR i.order_item_id = $3)
     ORDER BY c.id LIMIT 3`,
    [marketplaceId, String(rec.order_id), byItem ? rec.order_line_id : rec.return_id],
  )
  const doubts: string[] = []
  if (other.rows.length) doubts.push(`Claim #${other.rows.map((r: any) => r.id).join(", #")} may already cover this ${byItem ? "order item" : "order"}.`)
  if (byItem && lines.length > 1) doubts.push(`The reports list ${lines.length} returns for this order item. A marketplace pays an item once.`)
  if (doubts.length && !confirmed) throw new TrackingClaimError(409, doubts.join(" "), true)

  const claimed = byItem ? [target] : lines.filter((line) => line.spfStatus === target.spfStatus)
  const category = target.spfStatus === "dispute_eligible" ? `${profile.id}_delivery_dispute` : byItem ? "flipkart_rnr" : "ajio_non_delivered"
  const deadline = claimed.map((line) => line.deadline).filter(Boolean).sort()[0] ?? null
  const ins = await client.query(
    `INSERT INTO claims (marketplace_id, return_tracking_id, claim_reason, claim_title, status, created_by, spf_state, spf_category,
       spf_policy_version, spf_deadline, spf_order_id, claim_subject_type, awb_snapshot, return_type_snapshot, claim_due_date,
       sub_order_id_snapshot, evidence_summary)
     VALUES ($1, $2, $3, $4, 'pending_evidence', $5, 'draft', $6, $7, $8, $9, $10, $11, $12, $8, $13, $14::jsonb)
     RETURNING id`,
    [
      marketplaceId, recordId, MARKET_CATEGORIES[category].reason, `${profile.label} SPF ${subject}`, actorId, category, profile.policyVersion,
      deadline, subject, profile.claimSubject, target.returnTrackingNumber || target.forwardTrackingNumber, target.returnType,
      target.orderLineId || target.marketplaceSkuCode,
      JSON.stringify({
        lines: claimed.map((l) => ({ id: l.id, orderLineId: l.orderLineId, marketplaceSkuCode: l.marketplaceSkuCode, returnId: l.returnId, status: l.spfStatus, deadline: l.deadline })),
        requiredEvidence: MARKET_CATEGORIES[category].evidence,
        basis: {
          eventDate: target.returnCreationDate, openDay: target.openDay, closeDay: target.closeDay, reportAt: target.portalSnapshotAt,
          portalDeliveryDate: target.portalDeliveryDate, verifiedStatus: target.verifiedStatus, verifiedAt: target.verifiedStatusAt,
          warehouse: target.warehouseId, fulfilment: target.model, confirmedDoubts: doubts,
        },
      }),
    ],
  )
  const claimId = Number(ins.rows[0].id)
  const recordIds = claimed.map((line) => line.id)
  await client.query(
    "UPDATE return_tracking_records SET claim_id = $1, updated_at = now() WHERE marketplace_id = $2 AND id = ANY($3::int[])",
    [claimId, marketplaceId, recordIds],
  )
  await client.query(
    "INSERT INTO claim_status_history (claim_id, from_status, to_status, reason, changed_by) VALUES ($1, NULL, 'pending_evidence', $2, $3)",
    [claimId, `${profile.label} claim draft prepared (${profile.policyVersion}, deadline ${deadline ?? "not known"}).`, actorId],
  )
  return { claimId, created: true, recordIds, marketplaceId }
}

export const prepareMarketDraft = (pool: pg.Pool, allowedIds: number[], recordId: number, actorId: number, confirmed = false, refDay = istToday()) =>
  inTransaction(pool, (client) => draftIn(client, allowedIds, recordId, actorId, refDay, confirmed))

export type TicketInput = { ticketNumber: string; filedOn?: string; confirmed?: boolean }
export type MarketTicket = { claimId: number; ticketNumber: string; marketplaceId: number }

const CLAIM_SQL = `SELECT id, marketplace_id, status, spf_state, spf_order_id, spf_ticket_number, claim_subject_type FROM claims
  WHERE id = $1 AND marketplace_id = ANY($2::int[]) AND claim_subject_type IN ('return_order', 'order_item')`

async function lockedClaim(client: pg.PoolClient, allowedIds: number[], claimId: number) {
  const found = (await client.query(CLAIM_SQL, [claimId, allowedIds])).rows[0]
  if (!found) throw new TrackingClaimError(404, "Claim not found.")
  await lockOrder(client, Number(found.marketplace_id), String(found.spf_order_id))
  return (await client.query(`${CLAIM_SQL} FOR UPDATE`, [claimId, allowedIds])).rows[0]
}

/** What a ticket of this claim may look like. A Flipkart ticket is the Incident ID, never the SPF Claim ID. */
export function marketTicketError(subjectType: string, ticket: string): string | null {
  if (subjectType === "order_item") {
    return isFlipkartIncidentId(ticket) ? null
      : flipkartTicketError("Flipkart", ticket) || "Enter the Flipkart Incident ID: IN followed by 20 digits."
  }
  return isPlainTicketReference(ticket) ? null : "Enter the AJIO ticket number as the portal shows it (letters, digits, - _ /)."
}

async function ticketIn(client: pg.PoolClient, allowedIds: number[], claimId: number, input: TicketInput, actorId: number): Promise<MarketTicket> {
  const ticket = String(input.ticketNumber || "").trim()
  const today = istToday()
  const filedOn = input.filedOn || today
  if (!/^\d{4}-\d{2}-\d{2}$/.test(filedOn) || Number.isNaN(Date.parse(filedOn)) || filedOn > today) {
    throw new TrackingClaimError(400, "Enter the day the claim was filed, today or earlier.")
  }
  const claim = await lockedClaim(client, allowedIds, claimId)
  const invalid = marketTicketError(claim.claim_subject_type, ticket)
  if (invalid) throw new TrackingClaimError(400, invalid)
  const marketplaceId = Number(claim.marketplace_id)
  const done = { claimId, ticketNumber: ticket, marketplaceId }
  const correcting = claim.spf_state === "submitted"
  if (correcting && claim.spf_ticket_number === ticket) return done
  const doubts: string[] = []
  if (correcting) {
    if (!["submitted", "under_review", "escalated"].includes(claim.status)) {
      throw new TrackingClaimError(409, `Claim #${claimId} is already decided with ticket ${claim.spf_ticket_number}.`)
    }
    doubts.push(`Claim #${claimId} is already saved with ticket ${claim.spf_ticket_number}. Saving replaces that number.`)
  } else if (claim.spf_state !== "draft") {
    doubts.push("This draft was set aside because the data changed. Save the ticket only if the marketplace really gave it.")
  }
  await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`myntra-ticket:${marketplaceId}:${ticket}`])
  const held = await client.query(
    `SELECT id AS claim_id FROM claims WHERE marketplace_id = $1 AND spf_ticket_number = $2 AND id <> $3
     UNION SELECT claim_id FROM claim_automation_follow_ups WHERE marketplace_id = $1 AND marketplace_claim_id = $2 AND claim_id <> $3
     LIMIT 1`,
    [marketplaceId, ticket, claimId],
  )
  if (held.rows[0]) throw new TrackingClaimError(409, `Ticket ${ticket} is already saved on claim #${held.rows[0].claim_id}. Check the number.`)
  if (!correcting) {
    const lines = await evaluatedReturns(client, marketplaceId, "claim_id", claimId, filedOn)
    const unfit = lines.find((l) => !["claim_draft", "claim_pending_confirmation", ...CLAIMABLE].includes(l.spfStatus))
    if (!lines.length || unfit) doubts.push(`This return could not be claimed on ${filedOn}${unfit ? `: ${unfit.deliveryRemark}` : ""}.`)
  }
  if (claim.claim_subject_type === "return_order") doubts.push("AJIO's ticket format is not confirmed: check the number on the AJIO portal.")
  if (doubts.length && !input.confirmed) throw new TrackingClaimError(409, doubts.join(" "), true)

  await client.query("UPDATE claims SET status = 'submitted', updated_at = now() WHERE id = $1 AND marketplace_id = $2", [claimId, marketplaceId])
  await client.query(
    "INSERT INTO claim_status_history (claim_id, from_status, to_status, reason, changed_by) VALUES ($1, $2, 'submitted', $3, $4)",
    [claimId, claim.status, correcting ? `Ticket corrected from ${claim.spf_ticket_number} to ${ticket}.`
      : `Ticket ${ticket} recorded, filed on ${filedOn}${input.confirmed ? "; the person confirmed it" : ""}.`, actorId],
  )
  // No automatic ticket follow-up: no desktop reader is confirmed for these not-received claims.
  await saveSpfTicket(client, marketplaceId, claimId, ticket, actorId, filedOn)
  await client.query(
    `INSERT INTO register_audit_log (actor_user_id, action, entity_type, entity_id, details)
     VALUES ($1, $2, 'claim', $3, $4::jsonb)`,
    [actorId, correcting ? "claim.ticket_corrected" : "return_tracking.ticket_recorded", String(claimId), JSON.stringify({ marketplaceId, ticket, filedOn, doubts })],
  )
  return done
}

export const submitMarketTicket = (pool: pg.Pool, allowedIds: number[], claimId: number, input: TicketInput, actorId: number) =>
  inTransaction(pool, (client) => ticketIn(client, allowedIds, claimId, input, actorId))

/** The draft and its ticket saved together, or neither: for a claim already filed on the marketplace. */
export const recordFiledMarketClaim = (pool: pg.Pool, allowedIds: number[], recordId: number, input: TicketInput, actorId: number) =>
  inTransaction(pool, async (client) => {
    const draft = await draftIn(client, allowedIds, recordId, actorId, input.filedOn || istToday(), Boolean(input.confirmed))
    return ticketIn(client, allowedIds, draft.claimId, input, actorId)
  })

/** The claim was sent to the marketplace (a bulk file, say) and no ticket is known yet. It is not offered again. */
export const markSubmissionPending = (pool: pg.Pool, allowedIds: number[], claimId: number, reference: string, actorId: number) =>
  inTransaction(pool, async (client) => {
    const ref = reference.trim()
    if (!ref || ref.length > 100) throw new TrackingClaimError(400, "Enter the upload or submission reference, 100 characters at most.")
    const claim = await lockedClaim(client, allowedIds, claimId)
    if (claim.spf_state !== "draft") throw new TrackingClaimError(409, "Only a draft can be marked as submitted to the portal.")
    await client.query("UPDATE claims SET spf_submission_ref = $2, updated_at = now() WHERE id = $1", [claimId, ref])
    await client.query(
      "INSERT INTO claim_status_history (claim_id, from_status, to_status, reason, changed_by) VALUES ($1, $2, $2, $3, $4)",
      [claimId, claim.status, `Sent to the marketplace (reference ${ref}). Waiting for the ticket.`, actorId],
    )
    return { claimId, marketplaceId: Number(claim.marketplace_id) }
  })

/**
 * What a person read on the marketplace about one return. It counts until a later report changes what the portal says,
 * and it answers the flags a report raised about that return.
 */
export const setVerifiedStatus = (pool: pg.Pool, allowedIds: number[], recordId: number, status: string, actorId: number) =>
  inTransaction(pool, async (client) => {
    if (status && !(VERIFIED_PORTAL_STATUSES as readonly string[]).includes(status)) {
      throw new TrackingClaimError(400, `Choose one of: ${VERIFIED_PORTAL_STATUSES.join(", ")}.`)
    }
    const res = await client.query(
      `UPDATE return_tracking_records SET verified_status = $3, verified_status_at = now(), verified_status_by = $4,
         review_reasons = ARRAY(SELECT x FROM unnest(review_reasons) x
           WHERE $3 = '' OR x NOT IN ('sku_changed', 'delivery_evidence_withdrawn', 'zero_qty_in_newer_report')), updated_at = now()
       WHERE id = $1 AND marketplace_id = ANY($2::int[]) AND profile <> 'myntra'
       RETURNING marketplace_id, claim_id`,
      [recordId, allowedIds, status, actorId],
    )
    const row = res.rows[0]
    if (!row) throw new TrackingClaimError(404, "Return tracking record not found.")
    const marketplaceId = Number(row.marketplace_id)
    // An unsubmitted not-received claim cannot stand on a return now read as delivered, cancelled or refused.
    if (row.claim_id && ["Delivered", "Cancelled", "Refused at delivery"].includes(status)) {
      const invalidated = await client.query(
        `UPDATE claims SET spf_state = 'invalidated', status = 'manual_action_required', updated_at = now()
         WHERE id = $1 AND marketplace_id = $2 AND spf_state = 'draft' AND spf_submission_ref = ''
           AND ($3 <> 'Delivered' OR spf_category NOT LIKE '%delivery_dispute') RETURNING id`,
        [row.claim_id, marketplaceId, status],
      )
      if (invalidated.rows.length) await client.query(
        "INSERT INTO claim_status_history (claim_id, from_status, to_status, reason, changed_by) VALUES ($1, 'pending_evidence', 'manual_action_required', $2, $3)",
        [row.claim_id, `Portal status verified as ${status}; draft set aside.`, actorId],
      )
    }
    await client.query(
      `INSERT INTO register_audit_log (actor_user_id, action, entity_type, entity_id, details)
       VALUES ($1, 'return_tracking.portal_status_verified', 'return_tracking_record', $2, $3::jsonb)`,
      [actorId, String(recordId), JSON.stringify({ marketplaceId, status })],
    )
    return { marketplaceId }
  })

// ---------------------------------------------------------------------------------------------------------------
// Claim files. Identifiers are text cells, so a spreadsheet cannot round a long ID.
// ---------------------------------------------------------------------------------------------------------------

function workbook(sheets: [string, (string | number)[][]][]): Buffer {
  const book = XLSX.utils.book_new()
  // aoa_to_sheet stores a string as a text cell and never as a formula.
  for (const [name, rows] of sheets) XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet(rows), name)
  return XLSX.write(book, { type: "buffer", bookType: "xlsx", compression: true }) as Buffer
}

/**
 * The claimable returns of one account as a work file. Flipkart's first sheet is one Order Item ID per line, once each,
 * to paste into the official SPF format (whose headers are not known here). AJIO gets one line per return order and reason.
 */
export function marketClaimFile(rows: ReturnTrackingRow[], profile: Exclude<TrackingProfileId, "myntra">): Buffer {
  const audit: (string | number)[][] = [[
    "Account", "Order ID", "Order Item ID", "Return ID", "JioCode / FSN", "Seller SKU", "Quantity", "Return AWB", "Fulfilment",
    profile === "flipkart" ? "Return Approved" : "Return Created", "Claim Type", "File By", "Verified Status", "Portal Delivery Date", "Report Date",
  ]]
  const kind = (r: ReturnTrackingRow) => (r.spfStatus === "dispute_eligible" || (r.portalDelivered && r.spfStatus === "claim_draft") ? "Delivery dispute" : "Not received")
  for (const r of rows) {
    audit.push([
      r.marketplaceName, r.orderId, r.orderLineId, r.returnId, r.marketplaceSkuCode, r.sku, r.quantity, r.returnTrackingNumber, r.model,
      r.returnCreationDate ?? "", kind(r), r.deadline ?? "", r.verifiedStatus, r.portalDeliveryDate ?? "", r.portalSnapshotAt?.slice(0, 10) ?? "",
    ])
  }
  if (profile === "flipkart") {
    const items = [...new Set(rows.map((r) => r.orderLineId).filter(Boolean))]
    return workbook([
      ["Order Item IDs", [["Order Item ID"], ...items.map((id) => [id])]],
      ["Audit (not for upload)", audit],
    ])
  }
  const grouped = new Map<string, ReturnTrackingRow[]>()
  for (const r of rows) {
    const key = `${r.returnId}|${kind(r)}`
    grouped.set(key, [...(grouped.get(key) || []), r])
  }
  const summary: (string | number)[][] = [["Return Order Number", "Customer Order No", "Forward Shipment", "Return AWB", "Claim Type", "File By", "Units", "Seller SKUs"]]
  for (const group of grouped.values()) {
    const [first] = group
    const join = (pick: (r: ReturnTrackingRow) => string) => [...new Set(group.map(pick).filter(Boolean))].join("; ")
    summary.push([
      first.returnId, first.orderId, first.sellerOrderId, join((r) => r.returnTrackingNumber), kind(first),
      group.map((r) => r.deadline ?? "").filter(Boolean).sort()[0] ?? "", group.reduce((n, r) => n + r.quantity, 0), join((r) => r.sku),
    ])
  }
  return workbook([["AJIO claims", summary], ["Lines", audit]])
}
