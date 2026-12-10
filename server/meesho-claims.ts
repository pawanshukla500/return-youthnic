import type pg from "pg"
import { accountCondition, type AccountScope } from "./access.js"
import { ServiceError } from "./register-service.js"

export const MEESHO_PACKET_STATES = ["Intact", "Tampered", "Unknown"] as const
export type MeeshoPacketState = (typeof MEESHO_PACKET_STATES)[number]
/**
 * Normalize an operator-supplied parcel condition. Anything missing or unrecognized
 * means "Unknown" (requires review): automation must never infer Tampered.
 */
export function normalizeMeeshoPacketState(value: unknown): MeeshoPacketState {
  const wanted = String(value ?? "").trim().toLowerCase()
  const found = MEESHO_PACKET_STATES.find((state) => state.toLowerCase() === wanted)
  return found ?? "Unknown"
}
export const MEESHO_TAT_DAYS = 7

export const MEESHO_ISSUES = {
  wrong_return: "I have received wrong return",
  missing_items: "Item/s are missing in my return",
  wrong_barcode_rto: "I have received a wrong barcoded package in RTO",
  damaged_return: "I have received damaged return",
  used_product: "I have received used product as return",
} as const

export type MeeshoIssueCode = keyof typeof MEESHO_ISSUES

export type MeeshoMissingItem = {
  label: string
  quantity: number
  amountEach: number
  amount: number
}

export type MeeshoClaimDraft = {
  scanId: number
  marketplaceId: number
  marketplace: string
  subOrderId: string
  orderId: string
  awb: string
  packetState: string
  packetId: string
  flyerState: string
  returnType: string
  receivedAt: string
  receivedDate: string
  dueDate: string
  tatDays: number
  daysRemaining: number
  overdue: boolean
  productNames: string[]
  missingItems: MeeshoMissingItem[]
  missingAmount: number
  issueOptions: Array<{ code: MeeshoIssueCode; label: string; description: string }>
}

type Queryable = pg.Pool | pg.PoolClient

export function istDate(value: Date | string): string {
  const date = value instanceof Date ? value : new Date(value)
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(date)
  const part = (type: string) => parts.find((entry) => entry.type === type)?.value || ""
  return `${part("year")}-${part("month")}-${part("day")}`
}

export function addDays(day: string, days: number): string {
  const date = new Date(`${day}T00:00:00.000Z`)
  date.setUTCDate(date.getUTCDate() + days)
  return date.toISOString().slice(0, 10)
}

export function meeshoClaimDueDate(receivedAt: Date | string): string {
  // Seven calendar days inclusive: received on 1 January means file by 7 January.
  return addDays(istDate(receivedAt), MEESHO_TAT_DAYS - 1)
}

export function daysBetween(from: string, to: string): number {
  const start = Date.parse(`${from}T00:00:00.000Z`)
  const end = Date.parse(`${to}T00:00:00.000Z`)
  return Math.floor((end - start) / 86_400_000)
}

function rupees(value: number): string {
  return `₹${value.toFixed(2)}`
}

export function meeshoClaimDescription(
  issueCode: MeeshoIssueCode,
  input: {
    subOrderId: string
    awb: string
    packetState?: string
    packetId?: string
    masterSku?: string
    productNames?: string[]
    missingItems?: MeeshoMissingItem[]
    missingAmount?: number
  },
): string {
  const packetState = normalizeMeeshoPacketState(input.packetState ?? "Tampered")
  const packetId = input.packetId || "NA"
  const reference =
    `Sub Order ID: ${input.subOrderId}\n` +
    `AWB Number: ${input.awb}\n` +
    `State of the packet: ${packetState}\n` +
    `Packet ID: ${packetId}`
  const skuInfo = input.masterSku ? ` (${input.masterSku})` : ""

  if (issueCode === "missing_items") {
    const missing = (input.missingItems && input.missingItems.length > 0)
      ? input.missingItems
          .map((item) => `${item.label} (${item.quantity} × ${rupees(item.amountEach)} = ${rupees(item.amount)})`)
          .join(", ")
      : "Missing item / component"
    const amountStr = (input.missingAmount && input.missingAmount > 0) ? `Total claim amount: ${rupees(input.missingAmount)}.\n` : ""
    return (
      `Team,\n\n` +
      `Please Note This Sub Order ID ${input.subOrderId} has item/s missing in the return package: ${missing}.${skuInfo ? ` Ordered: ${skuInfo}.` : ""}\n` +
      `${amountStr}` +
      `Please check attached all proof and video and make sure our claim will be approved.\n\n` +
      `${reference}\n\n` +
      `Regards,\n` +
      `Return Team Tullipprints`
    )
  }

  if (issueCode === "wrong_barcode_rto") {
    return (
      `Team,\n\n` +
      `Please Note This Sub Order ID ${input.subOrderId} has received a wrong barcoded package in RTO${skuInfo}. Package barcode does not match return manifest. Please check attached proof and video and make sure our claim will be approved.\n\n` +
      `${reference}\n\n` +
      `Regards,\n` +
      `Return Team Tullipprints`
    )
  }

  if (issueCode === "damaged_return") {
    return (
      `Team,\n\n` +
      `Please Note This Sub Order ID ${input.subOrderId} has received damaged return product${skuInfo}. Product arrived physically damaged/torn. Please check attached proof and video and make sure our claim will be approved.\n\n` +
      `${reference}\n\n` +
      `Regards,\n` +
      `Return Team Tullipprints`
    )
  }

  if (issueCode === "used_product") {
    return (
      `Team,\n\n` +
      `Please Note This Sub Order ID ${input.subOrderId} has received used/soiled product as return${skuInfo}. Returned product shows evident signs of wear/use. Please check attached proof and video and make sure our claim will be approved.\n\n` +
      `${reference}\n\n` +
      `Regards,\n` +
      `Return Team Tullipprints`
    )
  }

  // Default: wrong_return
  return (
    `Team,\n\n` +
    `Please Note This Sub Order ID ${input.subOrderId} Has received Us the wrong please check attached all the proof and video and make sure we claim will be approved\n\n` +
    `${reference}\n\n` +
    `Regards,\n` +
    `Return Team Tullipprints`
  )
}

/**
 * The sub-order a Meesho claim is about: the scan line(s) carrying an issue. Several issue
 * sub-orders stay joined with ", " so the desktop stops for a person instead of filing on
 * one of them; a scan with no issue rows keeps its first sub-order. The "Claim Filed" row the register sync adds is not
 * an issue the bench saw, so it never counts (it used to join a clean line's id to the claim's on every reopen).
 */
export function meeshoClaimSubOrder(rows: Array<{ order_item_id?: unknown; category_code?: unknown; sub_issue_label?: unknown }>): string {
  const all = new Set<string>()
  const withIssue = new Set<string>()
  for (const row of rows) {
    const subOrder = String(row.order_item_id || "").trim()
    if (!subOrder) continue
    all.add(subOrder)
    if (String(row.category_code || "").trim() && row.sub_issue_label !== "Claim Filed") withIssue.add(subOrder)
  }
  return (withIssue.size ? [...withIssue] : [...all].slice(0, 1)).join(", ")
}

export async function getMeeshoClaimDraft(
  db: Queryable,
  scope: AccountScope,
  scanId: number,
): Promise<MeeshoClaimDraft> {
  const params: unknown[] = [scanId]
  const scoped = accountCondition(scope, "er.marketplace_id", params)
  const scanResult = await db.query(
    `SELECT rs.id, er.marketplace_id, m.name AS marketplace,
            COALESCE(NULLIF(rs.order_number_snapshot, ''), er.order_number, '') AS order_id,
            COALESCE(NULLIF(rs.scanned_tracking, ''), NULLIF(rs.tracking_id_snapshot, ''),
                     NULLIF(rs.csv_tracking_snapshot, ''), er.tracking_id, '') AS awb,
            COALESCE(rs.flyer_id, '') AS flyer_id, COALESCE(rs.flyer_state, 'not_required') AS flyer_state,
            rs.scanned_at
     FROM receipt_scans rs
     JOIN expected_returns er ON er.id = rs.expected_return_id
     JOIN marketplaces m ON m.id = er.marketplace_id
     WHERE rs.id = $1 AND lower(m.name) = 'meesho' AND ${scoped}`,
    params,
  )
  const scan = scanResult.rows[0]
  if (!scan) throw new ServiceError(404, "Meesho scanned return not found.")

  const itemsResult = await db.query(
    `SELECT rsi.id, rsi.order_item_id, rsi.product_name, rsi.return_type,
            rsi_issue.category_code, rsi_issue.sub_issue_label, rsi_issue.qty,
            COALESCE(option.claim_amount, 0)::numeric AS claim_amount
     FROM receipt_scan_items rsi
     LEFT JOIN receipt_scan_issues rsi_issue ON rsi_issue.receipt_scan_item_id = rsi.id
     LEFT JOIN missing_component_options option ON option.id = rsi_issue.sub_issue_id
     WHERE rsi.receipt_scan_id = $1
     ORDER BY rsi.line_no, rsi_issue.id`,
    [scanId],
  )

  const productNames = new Set<string>()
  const returnTypes = new Set<string>()
  const categories = new Set<string>()
  const missingItems: MeeshoMissingItem[] = []
  for (const row of itemsResult.rows) {
    const product = String(row.product_name || "").trim()
    if (product) productNames.add(product)
    const returnType = String(row.return_type || "").trim()
    if (returnType) returnTypes.add(returnType)
    const category = String(row.category_code || "").trim()
    if (category) categories.add(category)
    if (category === "missing_component") {
      const quantity = Number(row.qty || 0)
      const amountEach = Number(row.claim_amount || 0)
      missingItems.push({
        label: String(row.sub_issue_label || "Missing item"),
        quantity,
        amountEach,
        amount: quantity * amountEach,
      })
    }
  }

  const returnType = [...returnTypes].join(", ")
  const isRto = /\brto\b/i.test(returnType)
  const available: MeeshoIssueCode[] = []
  if (categories.has("wrong_product") && isRto) available.push("wrong_barcode_rto")
  else if (categories.has("wrong_product")) available.push("wrong_return")
  else if (categories.has("missing_component")) available.push("missing_items")
  else if (categories.has("damaged")) available.push("damaged_return")
  else if (categories.has("used")) available.push("used_product")

  // Ensure all standard Meesho portal issues are available to select
  for (const code of Object.keys(MEESHO_ISSUES) as MeeshoIssueCode[]) {
    if (!available.includes(code)) available.push(code)
  }

  const receivedAt = scan.scanned_at instanceof Date ? scan.scanned_at.toISOString() : String(scan.scanned_at)
  const receivedDate = istDate(receivedAt)
  const dueDate = meeshoClaimDueDate(receivedAt)
  const today = istDate(new Date())
  const daysRemaining = daysBetween(today, dueDate)
  const missingAmount = missingItems.reduce((total, item) => total + item.amount, 0)
  const base = {
    subOrderId: meeshoClaimSubOrder(itemsResult.rows) || String(scan.order_id || ""),
    awb: String(scan.awb || ""),
    packetId: String(scan.flyer_id || "NA"),
    missingItems,
    missingAmount,
  }

  return {
    scanId: Number(scan.id),
    marketplaceId: Number(scan.marketplace_id),
    marketplace: String(scan.marketplace),
    subOrderId: base.subOrderId,
    orderId: String(scan.order_id || ""),
    awb: base.awb,
    packetState: "Unknown",
    packetId: base.packetId,
    flyerState: String(scan.flyer_state),
    returnType,
    receivedAt,
    receivedDate,
    dueDate,
    tatDays: MEESHO_TAT_DAYS,
    daysRemaining,
    overdue: daysRemaining < 0,
    productNames: [...productNames],
    missingItems,
    missingAmount,
    issueOptions: available.map((code) => ({
      code,
      label: MEESHO_ISSUES[code],
      description: meeshoClaimDescription(code, base),
    })),
  }
}

export async function prepareMeeshoClaim(
  db: Queryable,
  scope: AccountScope,
  scanId: number,
  issueCode: string,
  overrides?: {
    packetState?: string
    packetId?: string
    customDescription?: string
    missingAmount?: number
    subOrderId?: string
  },
): Promise<{
  reason: string
  title: string
  description: string
  issueCode: MeeshoIssueCode
  issueLabel: string
  subOrderId: string
  awb: string
  packetState: string
  packetId: string
  returnType: string
  receivedDate: string
  dueDate: string
  missingAmount: number
}> {
  const draft = await getMeeshoClaimDraft(db, scope, scanId)
  const rawCode = String(issueCode || "").trim()
  if (rawCode && !(rawCode in MEESHO_ISSUES)) {
    throw new ServiceError(400, `Unknown Meesho issue code "${rawCode}". Pick a verified category; the claim will not be filed as a different issue.`)
  }
  const normalizedCode = (rawCode in MEESHO_ISSUES)
    ? (issueCode as MeeshoIssueCode)
    : (draft.issueOptions[0]?.code ?? "wrong_return")
  const packetState = normalizeMeeshoPacketState(overrides?.packetState ?? "Unknown")
  const selected = draft.issueOptions.find((option) => option.code === normalizedCode) || {
    code: normalizedCode,
    label: MEESHO_ISSUES[normalizedCode] || "I have received wrong return",
    description: meeshoClaimDescription(normalizedCode, {
      subOrderId: overrides?.subOrderId || draft.subOrderId,
      awb: draft.awb,
      packetState,
      packetId: overrides?.packetId || draft.packetId || "NA",
      missingItems: draft.missingItems,
      missingAmount: overrides?.missingAmount ?? draft.missingAmount,
    }),
  }

  const packetId = (overrides?.packetId?.trim() || draft.packetId || "NA").trim()
  if (packetId && packetId !== "NA" && (!draft.packetId || draft.flyerState !== "scanned")) {
    await db.query(
      `UPDATE receipt_scans SET flyer_id = $1, flyer_state = 'scanned' WHERE id = $2 AND (flyer_id IS NULL OR flyer_id = '')`,
      [packetId, scanId],
    )
  }

  const missingAmount = overrides?.missingAmount !== undefined && overrides.missingAmount > 0
    ? overrides.missingAmount
    : draft.missingAmount

  const finalDescription = overrides?.customDescription?.trim() || selected.description

  return {
    reason: selected.label,
    title: selected.label,
    description: finalDescription,
    issueCode: selected.code,
    issueLabel: selected.label,
    subOrderId: overrides?.subOrderId || draft.subOrderId,
    awb: draft.awb,
    packetState,
    packetId,
    returnType: draft.returnType,
    receivedDate: draft.receivedDate,
    dueDate: draft.dueDate,
    missingAmount,
  }
}
