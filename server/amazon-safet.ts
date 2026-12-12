import { ServiceError } from "./register-service.js"
import { loadMissingPartRows, type MissingPartRow } from "./partial-return.js"

/*
 * Amazon SAFE-T details the phone records (owner's document "Amazon SAFE-T Claim Coding Agent Prompt" §3-4,
 * 2026-12-12). A damaged or used return is filed under ADMGD with one of Amazon's six damage options and the observed
 * condition; a missing-part return under MSNG-a with each part the bench scan recorded, its quantity and its price set in
 * Admin → Missing-item sub-issues (owner's decision, 2026-12-12: Admin price per part, never a typed amount).
 */

/** Amazon's six damage options under "I received damaged/ used item" (live values, read on 2026-12-12). */
export const AMAZON_DAMAGE_OPTIONS: Readonly<Record<string, string>> = {
  "ADMGD-a": "Product heavily damaged",
  "ADMGD-b": "Product with minor damaged/dents/scratches",
  "ADMGD-c": "Only product packaging damaged",
  "ADMGD-d": "Item received with open seal",
  "ADMGD-e": "Mildly used product received",
  "ADMGD-f": "Heavily used product received",
}

/** "Missing parts/ accessories/ components", the owner's mapping for missing parts (§3). */
export const AMAZON_MISSING_SUB_REASON = "MSNG-a"

/** What a missing-part amount is based on, in the claim text's words ("…based on <this>."; owner, 2026-12-12). */
export const AMAZON_AMOUNT_BASIS = "the price per part set for these components"

const DAMAGE_ISSUES = new Set(["damaged_return", "used_product"])
const MISSING_ISSUE = "missing_items"
const CONDITION_LIMIT = 300

export type MissingPart = { part: string; quantity: number; amount: string }
export type AmazonSafeT = { subReason: string; observedCondition: string; missingParts: MissingPart[]; amount: string; amountBasis: string }

export const isAmazonMarketplace = (marketplace: string): boolean => /^amazon\b/i.test(String(marketplace || "").trim())

/** Whole paise for a rupee value with at most two decimals ("350", "350.5", 350.5); -1 when it is not one. */
export function toPaise(value: unknown): number {
  const match = /^(\d{1,9})(?:\.(\d{1,2}))?$/.exec(String(value ?? "").trim())
  return match ? Number(match[1]) * 100 + Number((match[2] || "").padEnd(2, "0")) : -1
}

/** Paise as rupees with two decimals ("350.00"), the way the claim text shows an amount. */
export const formatRupees = (paise: number): string => (paise / 100).toFixed(2)

const oneLine = (value: unknown): string => String(value ?? "").replace(/\s+/g, " ").trim()

/**
 * The damage option and observed condition a request sent for a damaged or used Amazon return, checked at the boundary:
 * null when it sent neither (an older phone; the stored values stay) or the issue is not one of those. A value that is
 * present but wrong is refused, so a bad capture never reaches Amazon.
 */
export function readAmazonDamage(issueCode: string, body: Record<string, unknown>): AmazonSafeT | null {
  if (!DAMAGE_ISSUES.has(issueCode) || (body.safetSubReason == null && body.observedCondition == null)) return null
  const subReason = oneLine(body.safetSubReason)
  if (subReason && !AMAZON_DAMAGE_OPTIONS[subReason]) throw new ServiceError(400, `"${subReason.slice(0, 20)}" is not one of Amazon's six damage options.`)
  const observedCondition = oneLine(body.observedCondition)
  if (observedCondition.length > CONDITION_LIMIT) throw new ServiceError(400, `Describe the observed condition in ${CONDITION_LIMIT} characters or fewer.`)
  return { subReason, observedCondition, missingParts: [], amount: "", amountBasis: "" }
}

/**
 * The missing parts the bench scan recorded, each at its Admin price times its quantity, and their total; `problem`
 * says why there is no amount (no part recorded, or a part with no price set in Admin), which holds the claim.
 */
export function amazonMissingParts(rows: MissingPartRow[]): { parts: MissingPart[]; amount: string; problem: string } {
  const parts = rows.map((row) => {
    const each = row.option_id === null ? 0 : Math.max(0, toPaise(row.claim_amount))
    const quantity = Number(row.units)
    return { part: row.label.trim() || "Missing item", quantity, amount: each > 0 ? formatRupees(each * quantity) : "" }
  })
  if (!parts.length) return { parts, amount: "", problem: "The bench scan records no missing part for this return." }
  const unpriced = [...new Set(parts.filter((p) => !p.amount).map((p) => `"${p.part}"`))]
  if (unpriced.length) return { parts, amount: "", problem: `No price is set for ${unpriced.join(", ")} (Admin → Missing-item sub-issues).` }
  return { parts, amount: formatRupees(parts.reduce((sum, p) => sum + toPaise(p.amount), 0)), problem: "" }
}

/**
 * The SAFE-T details to store when an Amazon claim is saved, or null to keep what is stored: a damaged or used return's
 * as the phone sent them, a missing-part return's always from its bench scan and the Admin prices of that moment.
 */
export async function amazonSafeTFor(
  db: Parameters<typeof loadMissingPartRows>[0],
  scanId: number,
  issueCode: string,
  body: Record<string, unknown>,
): Promise<AmazonSafeT | null> {
  if (issueCode !== MISSING_ISSUE) return readAmazonDamage(issueCode, body)
  const { parts, amount } = amazonMissingParts(await loadMissingPartRows(db, scanId))
  return { subReason: AMAZON_MISSING_SUB_REASON, observedCondition: "", missingParts: parts, amount, amountBasis: AMAZON_AMOUNT_BASIS }
}

/** The stored SAFE-T details of a claim row (safet_sub_reason, observed_condition, missing_parts, missing_item_amount, amount_basis). */
export function amazonSafeTFromRow(row: Record<string, unknown>): AmazonSafeT {
  const parts = Array.isArray(row.missing_parts) ? (row.missing_parts as Array<Record<string, unknown>>) : []
  const paise = toPaise(row.missing_item_amount)
  return {
    subReason: String(row.safet_sub_reason || ""),
    observedCondition: String(row.observed_condition || ""),
    missingParts: parts.map((p) => ({ part: String(p.part || ""), quantity: Number(p.quantity) || 0, amount: String(p.amount || "") })),
    amount: paise > 0 ? formatRupees(paise) : "",
    amountBasis: String(row.amount_basis || ""),
  }
}

/**
 * What an Amazon claim still lacks before the desktop can file it, as labels shown with its missing evidence. A
 * damaged or used return needs its damage option and observed condition; a missing-part return the bench scan's parts,
 * each with its Admin price. Other marketplaces and issues need nothing here.
 */
export function amazonSafeTMissing(marketplace: string, issueCode: string, details: AmazonSafeT): string[] {
  if (!isAmazonMarketplace(marketplace)) return []
  const missing: string[] = []
  if (DAMAGE_ISSUES.has(issueCode)) {
    if (!AMAZON_DAMAGE_OPTIONS[details.subReason]) missing.push("Amazon damage option")
    if (!details.observedCondition.trim()) missing.push("Observed condition")
  } else if (issueCode === MISSING_ISSUE) {
    if (!details.missingParts.length) missing.push("Missing parts on the bench scan")
    else if (!(toPaise(details.amount) > 0) || details.missingParts.some((p) => !p.amount)) missing.push("Admin price per part")
  }
  return missing
}

type Queryable = { query(text: string, values?: unknown[]): Promise<unknown> }

/** Stores the details on the claim, inside the caller's transaction (before it decides whether the claim is ready). */
export async function saveAmazonSafeT(db: Queryable, claimId: number, details: AmazonSafeT): Promise<void> {
  await db.query(
    `UPDATE claims SET safet_sub_reason = $2, observed_condition = $3, missing_parts = $4::jsonb, amount_basis = $5 WHERE id = $1`,
    [claimId, details.subReason, details.observedCondition, JSON.stringify(details.missingParts), details.amountBasis],
  )
}

/** The claim columns amazonSafeTFromRow reads, for a query on `claims c`. */
export const SAFET_COLUMNS = "c.safet_sub_reason, c.observed_condition, c.missing_parts, c.missing_item_amount, c.amount_basis"
