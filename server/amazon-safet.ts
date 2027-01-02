import type pg from "pg"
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
export function amazonSafeTMissing(marketplace: string, issueCode: string, details: AmazonSafeT, items?: unknown): string[] {
  if (!isAmazonMarketplace(marketplace)) return []
  // On a multi-item return the claim's own details matter only when a chosen item is claimed under its issue.
  if (Array.isArray(items) && items.length && !items.some((item) => item?.issueCode === issueCode)) return []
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

/*
 * A return of two or more different items in one parcel (one can come back wrong and another not come back at all).
 * SAFE-T lists each item on its own row and files one claim per ASIN, so a person says what happened to each, and the
 * desktop files one claim per chosen item.
 */
export const SAFET_ITEM_WRONG = "wrong_return"
export const SAFET_ITEM_NOT_RECEIVED = "item_not_received"

/** One item of a multi-item return as the bench scanned it. */
export type SafeTLine = { asin: string; sku: string; name: string; maxQuantity: number }
/** What is claimed for one item: issueCode "" claims nothing; claimId is Amazon's SAFE-T Claim ID once filed. */
export type SafeTItem = SafeTLine & { issueCode: string; quantity: number; claimId: string }
type StoredSafeTItem = { asin: string; issueCode: string; quantity: number; claimId: string }

const CLAIM_ID = /^\d[\d-]*\d$/

/**
 * What an item can be claimed as: wrong, not received, or the claim's own damaged, used or missing-part issue (the claim
 * records one damage option and one parts list, so only one item can carry that).
 */
export function safeTItemIssueCodes(claimIssueCode: string): string[] {
  const own = DAMAGE_ISSUES.has(claimIssueCode) || claimIssueCode === MISSING_ISSUE ? [claimIssueCode] : []
  return [SAFET_ITEM_WRONG, SAFET_ITEM_NOT_RECEIVED, ...own]
}

/*
 * The reason a claim is filed under, which a person can change before it is filed (Claims → View details).
 */

/** Amazon's words for each reason a return that came back is filed under (live values, read on 2027-01-02). */
const AMAZON_REASON_NAMES: Record<string, string> = {
  NOCOT: "I received different item/ empty box",
  ADMGD: "I received damaged/ used item",
  MSNG: "I received item with missing parts/ accessories or incorrect quantity",
}

/**
 * Every sub-reason the desktop files, with the issue code and label the claim is stored under. Each wrong or missing
 * sub-reason has a code of its own, so a desktop too old to know it stops for a person instead of filing another reason
 * (desktop-agent/src/marketplaces/amazon.ts). The damage options share two codes and are told apart by safet_sub_reason.
 */
export const AMAZON_CHOICES = ([
  ["NOCOT-a", "Different item received", "wrong_return", "Wrong / Different Item Returned"],
  ["NOCOT-b", "Empty box received", "empty_box", "Empty Box Received"],
  ["NOCOT-c", "Fake/ replica/ counterfeit item received", "fake_product", "Fake / Counterfeit Item Returned"],
  ...Object.entries(AMAZON_DAMAGE_OPTIONS).map(([sub, text]) =>
    sub === "ADMGD-e" || sub === "ADMGD-f"
      ? [sub, text, "used_product", "Used / Unsellable Item Returned"]
      : [sub, text, "damaged_return", "Damaged / Defective Return"]),
  ["MSNG-a", "Missing parts/ accessories/ components", MISSING_ISSUE, "Missing Item / Empty Package"],
  ["MSNG-b", "Main product missing", SAFET_ITEM_NOT_RECEIVED, "Main Product Missing"],
  ["MSNG-c", "Missing quantity", "shortage_in_return", "Missing Quantity"],
] as Array<[string, string, string, string]>).map(([subReason, text, issueCode, label]) => (
  { subReason, text, issueCode, label, reason: AMAZON_REASON_NAMES[subReason.split("-")[0]] }
))

/** Amazon has no wrong-barcode reason: the phone's RTO pick is a different item received (owner, 2026-12-14). */
export const amazonIssueCode = (code: string): string => (code === "wrong_barcode_rto" ? "wrong_return" : code)

/** The sub-reason a claim files under now, "" when one still has to be chosen. */
export function amazonSubReasonOf(issueCode: string, stored: string): string {
  const matches = AMAZON_CHOICES.filter((choice) => choice.issueCode === amazonIssueCode(issueCode))
  return matches.length === 1 ? matches[0].subReason : matches.find((choice) => choice.subReason === stored)?.subReason || ""
}

/** A person's choice of sub-reason, with the observed condition a damaged or used return's claim text is written from. */
export function readAmazonReason(body: Record<string, unknown>): { choice: (typeof AMAZON_CHOICES)[number]; observedCondition: string } {
  const choice = AMAZON_CHOICES.find((entry) => entry.subReason === oneLine(body.subReason))
  if (!choice) throw new ServiceError(400, "Choose one of Amazon's sub-reasons.")
  const damaged = choice.subReason.startsWith("ADMGD-")
  const observedCondition = damaged ? oneLine(body.observedCondition) : ""
  if (damaged && !observedCondition) throw new ServiceError(400, "Describe the observed condition: it goes into the claim text.")
  if (observedCondition.length > CONDITION_LIMIT) throw new ServiceError(400, `Describe the observed condition in ${CONDITION_LIMIT} characters or fewer.`)
  return { choice, observedCondition }
}

/*
 * Amazon takes one claim per item, so two claims of one order are duplicates only when their returns share an item.
 */

/** SQL, true when claim `other` is an Amazon return holding none of the items (ASINs) of the scan `scanId`. */
export const otherAmazonItemSql = (scanId: string, other: string): string => `(
  EXISTS (SELECT 1 FROM marketplaces am WHERE am.id = ${other}.marketplace_id AND am.name ILIKE 'amazon%')
  AND EXISTS (SELECT 1 FROM receipt_scan_items a WHERE a.receipt_scan_id = ${scanId} AND btrim(a.marketplace_sku_identifier) <> '')
  AND EXISTS (SELECT 1 FROM receipt_scan_items b WHERE b.receipt_scan_id = ${other}.receipt_scan_id AND btrim(b.marketplace_sku_identifier) <> '')
  AND NOT EXISTS (
    SELECT 1 FROM receipt_scan_items a JOIN receipt_scan_items b ON btrim(b.marketplace_sku_identifier) = btrim(a.marketplace_sku_identifier)
    WHERE a.receipt_scan_id = ${scanId} AND b.receipt_scan_id = ${other}.receipt_scan_id)
)`

/**
 * SAFE-T Claim IDs other claims of the same order hold for its other items: Amazon's list names no item, so the desktop
 * is told which listed claims are not this return's. The caller has checked the claim's scope.
 */
export async function loadOtherItemClaimIds(db: Pick<pg.Pool, "query">, claimId: number): Promise<string[]> {
  const result = await db.query(
    `SELECT t.ticket
     FROM claims c
     JOIN receipt_scans rs ON rs.id = c.receipt_scan_id
     JOIN expected_returns er ON er.id = rs.expected_return_id
     JOIN claims o ON o.marketplace_id = c.marketplace_id AND o.id <> c.id
     JOIN receipt_scans ors ON ors.id = o.receipt_scan_id
     JOIN expected_returns oer ON oer.id = ors.expected_return_id AND upper(btrim(oer.order_number)) = upper(btrim(er.order_number))
     JOIN (
       SELECT claim_id, marketplace_claim_id AS ticket FROM claim_automation_jobs
       UNION SELECT claim_id, marketplace_claim_id FROM claim_automation_follow_ups
     ) t ON t.claim_id = o.id AND t.ticket <> ''
     WHERE c.id = $1 AND btrim(er.order_number) <> '' AND ${otherAmazonItemSql("c.receipt_scan_id", "o")}`,
    [claimId],
  )
  return [...new Set(result.rows.flatMap((row) => String(row.ticket).split(",").map((id) => id.trim()).filter(Boolean)))]
}

/** The scan's items by ASIN, or [] for a return of one item (nothing to choose). The caller has checked the claim's scope. */
export async function loadSafeTLines(db: Pick<pg.Pool, "query">, scanId: number): Promise<SafeTLine[]> {
  const result = await db.query(
    `SELECT btrim(marketplace_sku_identifier) AS asin, MAX(btrim(product_sku)) AS sku, MAX(product_name) AS name,
            SUM(expected_qty)::int AS max_quantity
     FROM receipt_scan_items
     WHERE receipt_scan_id = $1 AND btrim(marketplace_sku_identifier) <> ''
     GROUP BY 1
     ORDER BY MIN(line_no)`,
    [scanId],
  )
  if (result.rows.length < 2) return []
  return result.rows.map((row) => ({ asin: String(row.asin), sku: String(row.sku || ""), name: String(row.name || ""), maxQuantity: Number(row.max_quantity) }))
}

const storedSafeTItems = (value: unknown): StoredSafeTItem[] =>
  (Array.isArray(value) ? (value as Array<Record<string, unknown>>) : []).map((item) => ({
    asin: String(item.asin || ""),
    issueCode: String(item.issueCode || ""),
    quantity: Number(item.quantity) || 0,
    claimId: String(item.claimId || ""),
  }))

/** Every item of the return with what is stored for it (claims.safet_items). */
export function safeTItemsFor(lines: SafeTLine[], stored: unknown): SafeTItem[] {
  const byAsin = new Map(storedSafeTItems(stored).map((item) => [item.asin, item]))
  return lines.map((line) => {
    const item = byAsin.get(line.asin)
    return { ...line, issueCode: item?.issueCode || "", quantity: item?.quantity || line.maxQuantity, claimId: item?.claimId || "" }
  })
}

/**
 * The choices a person sent, checked against the return's items. An item with a SAFE-T Claim ID cannot be dropped or
 * change its issue: that claim exists on Amazon. A recorded ID stays unless the request sends one, and a blank one clears
 * a mistyped ID (the desktop still files nothing while Amazon lists a claim the record does not name).
 */
export function readSafeTItems(items: SafeTItem[], claimIssueCode: string, body: unknown): StoredSafeTItem[] {
  if (!Array.isArray(body)) throw new ServiceError(400, "Send the choice for each item.")
  const allowed = safeTItemIssueCodes(claimIssueCode)
  const sent = new Map<string, Record<string, unknown>>()
  for (const entry of body as Array<Record<string, unknown>>) {
    const asin = oneLine(entry?.asin)
    if (!items.some((item) => item.asin === asin)) throw new ServiceError(400, `"${asin.slice(0, 20)}" is not an item of this return.`)
    if (sent.has(asin)) throw new ServiceError(400, `Item ${asin} is listed twice.`)
    sent.set(asin, entry)
  }
  const chosen = items.flatMap((item) => {
    const entry = sent.get(item.asin)
    const issueCode = oneLine(entry ? entry.issueCode : item.issueCode)
    const claimId = entry && "claimId" in entry ? oneLine(entry.claimId) : item.claimId
    if (item.claimId && issueCode !== item.issueCode) {
      throw new ServiceError(409, `Item ${item.asin} already has SAFE-T claim ${item.claimId}, so its choice cannot change.`)
    }
    if (!issueCode) {
      if (claimId) throw new ServiceError(400, `Choose what SAFE-T claim ${claimId.slice(0, 40)} was filed for.`)
      return []
    }
    if (!allowed.includes(issueCode)) throw new ServiceError(400, `"${issueCode.slice(0, 30)}" cannot be claimed for an item of this return.`)
    const quantity = Number(entry?.quantity ?? item.quantity)
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > item.maxQuantity) {
      throw new ServiceError(400, `Item ${item.asin} takes a quantity from 1 to ${item.maxQuantity}.`)
    }
    if (item.claimId && claimId && quantity !== item.quantity) {
      throw new ServiceError(409, `Item ${item.asin} already has SAFE-T claim ${item.claimId}, so its quantity cannot change.`)
    }
    if (claimId && !CLAIM_ID.test(claimId)) throw new ServiceError(400, `"${claimId.slice(0, 40)}" is not a SAFE-T Claim ID.`)
    return [{ asin: item.asin, issueCode, quantity, claimId }]
  })
  if (!chosen.length) throw new ServiceError(400, "Choose at least one item to claim.")
  if (chosen.filter((item) => item.issueCode !== SAFET_ITEM_WRONG && item.issueCode !== SAFET_ITEM_NOT_RECEIVED).length > 1) {
    throw new ServiceError(400, "Only one item can carry the claim's damage or missing-part details.")
  }
  return chosen
}

/** The claim columns amazonSafeTFromRow reads, for a query on `claims c`. */
export const SAFET_COLUMNS = "c.safet_sub_reason, c.observed_condition, c.missing_parts, c.missing_item_amount, c.amount_basis, c.safet_items"
