// Marking who made the mistake behind a rejected claim, and that it has been dealt with (Claims > Overview).
// The rejected claims and their default departments come from claim-analytics.ts and claim-rejections.ts.
import type pg from "pg"
import { allowsAccount, type AccountScope } from "./access.js"
import { DEPARTMENTS } from "./claim-rejections.js"
import { ServiceError, writeAudit, type Actor } from "./register-service.js"

export const MAX_MISTAKE_NOTE = 500

export type MistakeReviewInput = { claimId: number | null; scanId: number | null; department: string; resolved: boolean; note: string }

export function mistakeReviewError(input: MistakeReviewInput): string | null {
  if (!input.claimId && !input.scanId) return "Choose a rejected claim."
  if (input.department && !(DEPARTMENTS as readonly string[]).includes(input.department)) return "Choose a department from the list."
  if (input.note.length > MAX_MISTAKE_NOTE) return `The note must be ${MAX_MISTAKE_NOTE} characters or fewer.`
  return null
}

/** Saves the department, note and resolved mark of one rejected claim. Audited; outside the account scope it is 404. */
export async function saveMistakeReview(db: pg.Pool, actor: Actor, scope: AccountScope, input: MistakeReviewInput) {
  const note = input.note.trim()
  const problem = mistakeReviewError({ ...input, note })
  if (problem) throw new ServiceError(400, problem)
  const client = await db.connect()
  try {
    await client.query("BEGIN")
    // A claim is keyed by its return scan, so it and an older register ticket of the same return share one review.
    const found = (
      input.claimId
        ? await client.query("SELECT marketplace_id, receipt_scan_id FROM claims WHERE id = $1", [input.claimId])
        : await client.query(
            `SELECT er.marketplace_id, rs.id AS receipt_scan_id FROM receipt_scans rs
             JOIN expected_returns er ON er.id = rs.expected_return_id WHERE rs.id = $1`,
            [input.scanId],
          )
    ).rows[0]
    const marketplaceId = found ? Number(found.marketplace_id) : null
    if (marketplaceId === null || !allowsAccount(scope, marketplaceId)) throw new ServiceError(404, "That claim does not exist.")
    const scanId = found.receipt_scan_id ? Number(found.receipt_scan_id) : null
    const key = scanId ? "receipt_scan_id" : "claim_id"
    const id = scanId ?? input.claimId
    await client.query(
      `INSERT INTO claim_mistake_reviews (${key}, department, note, resolved_at, updated_by)
       VALUES ($1, $2, $3, CASE WHEN $4 THEN now() END, $5)
       ON CONFLICT (${key}) DO UPDATE SET department = $2, note = $3,
         resolved_at = CASE WHEN $4 THEN now() END, updated_by = $5, updated_at = now()`,
      [id, input.department, note, input.resolved, actor.id],
    )
    await writeAudit(client, actor.id, "claim.mistake_reviewed", scanId ? "receipt_scan" : "claim", String(id), {
      department: input.department,
      resolved: input.resolved,
      note,
    })
    await client.query("COMMIT")
    return { marketplaceId }
  } catch (error) {
    await client.query("ROLLBACK")
    throw error
  } finally {
    client.release()
  }
}
