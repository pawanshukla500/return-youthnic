import type pg from "pg"

/** Myntra "Partial Return": the disputed amount in exact rupees ("350", "350.50"), what it covers, or why there is none. */
export type PartialReturn = { amount: string; parts: string; problem: string }

/** One missing-part issue of a bench scan, with the order line it was recorded on and the amount set for it in Admin. */
export type MissingPartRow = {
  order_line_id: string
  line_units: number | string
  label: string
  units: number | string
  option_id: number | null
  claim_amount: string | null
}

const toPaise = (rupees: string | null): number => {
  const match = /^(\d+)(?:\.(\d{1,2}))?$/.exec(String(rupees ?? "").trim())
  return match ? Number(match[1]) * 100 + Number((match[2] || "").padEnd(2, "0")) : 0
}

/**
 * The disputed amount for one order line: each missing part's own amount times its units, in whole paise. A set missing
 * two parts is one option with its own amount ("Top + Dupatta"), never the sum of the single parts. Parts recorded on
 * another line of the order never count. Anything unclear gives no amount and a reason, so a person files the claim.
 */
export function partialReturnAmount(rows: MissingPartRow[], orderLineId: string): PartialReturn {
  const own = rows.filter((row) => row.order_line_id.trim() === orderLineId.trim())
  const parts = own.map((row) => `${row.label.trim() || "Missing item"} x${Number(row.units)}`).join(", ")
  const none = (problem: string): PartialReturn => ({ amount: "", parts, problem })
  if (!orderLineId.trim() || !own.length) {
    return none(rows.length ? "the missing parts were recorded on another order line of this return." : "the scan records no missing part for this order line.")
  }
  const units = own.reduce((sum, row) => sum + Number(row.units), 0)
  if (units > Number(own[0].line_units)) return none(`${parts} are more missing units than the ${Number(own[0].line_units)} ordered, so it is not clear what is missing.`)
  const unset = own.filter((row) => row.option_id === null || toPaise(row.claim_amount) <= 0)
  if (unset.length) {
    return none(`no claim amount is set for ${[...new Set(unset.map((row) => `"${row.label.trim() || "Missing item"}"`))].join(", ")} (Admin, Missing-item sub-issues).`)
  }
  const paise = own.reduce((sum, row) => sum + toPaise(row.claim_amount) * Number(row.units), 0)
  return { amount: paise % 100 ? (paise / 100).toFixed(2) : String(paise / 100), parts, problem: "" }
}

/** The disputed amount for a claim's order line, from its bench scan. A part removed in Admin keeps its row but gives no amount. */
export async function loadPartialReturn(db: pg.Pool | pg.PoolClient, scanId: number, orderLineId: string): Promise<PartialReturn> {
  return partialReturnAmount(await loadMissingPartRows(db, scanId), orderLineId)
}

/**
 * Every missing part the bench scan recorded, with its order line and its amount in Admin (null option: removed in
 * Admin). Rows with no part on them are the register sync's (syncClaimTicketToRegister), not something the bench saw.
 */
export async function loadMissingPartRows(db: pg.Pool | pg.PoolClient, scanId: number): Promise<MissingPartRow[]> {
  const result = await db.query<MissingPartRow>(
    `SELECT line.order_item_id AS order_line_id, line.expected_qty AS line_units, issue.sub_issue_label AS label,
            issue.qty AS units, option.id AS option_id, option.claim_amount::text AS claim_amount
     FROM receipt_scan_items line
     JOIN receipt_scan_issues issue ON issue.receipt_scan_item_id = line.id AND issue.category_code = 'missing_component'
     LEFT JOIN missing_component_options option ON option.id = issue.sub_issue_id AND option.active
     WHERE line.receipt_scan_id = $1
       AND NOT (issue.sub_issue_id IS NULL AND issue.sub_issue_label IN ('', 'Claim Filed'))
     ORDER BY line.line_no, issue.id`,
    [scanId],
  )
  return result.rows
}
