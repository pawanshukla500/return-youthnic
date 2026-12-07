// Pure rules for the scan bench: the line forms, the per-item quantity buckets and the shipment totals.
// The server (server/register-rules.ts validateScanSubmission) decides on save; these mirror its rules for the screen.
import type { IssueCategory, LookupItem, LookupShipment, ObdCheck, ObdInfo } from "../../types"

export type IssueForm = {
  uid: string
  categoryCode: string
  subIssueId: string
  qty: string
  ticketCode: string
  notes: string
}

export type LineForm = {
  verified: boolean
  // The text typed in the box. Empty until the employee enters it, so nothing is assumed.
  received: string
  issues: IssueForm[]
}

let issueCounter = 0
export function nextUid(): string {
  issueCounter += 1
  return `issue-${issueCounter}`
}

// The garment size in a SKU, for the size tile. The same tokens as extractGarmentSize on the server.
const SIZE_TOKENS: Record<string, string> = {
  xs: "XS", s: "S", m: "M", l: "L", xl: "XL", xxl: "XXL", "2xl": "XXL", "3xl": "3XL", xxxl: "3XL", "4xl": "4XL", "5xl": "5XL", "6xl": "6XL",
}
export function sizeFromSku(...values: string[]): string {
  for (const value of values) {
    const text = String(value || "").trim()
    if (!text) continue
    if (/\b(free\s*size|freesize)\b/i.test(text)) return "Free Size"
    const match = text.match(/[_\-\s](xs|s|m|l|xl|xxl|2xl|3xl|xxxl|4xl|5xl|6xl)(?:[_\-\s]|$)/i)
    if (match) return SIZE_TOKENS[match[1].toLowerCase()] ?? ""
    // "Size: XXL" in a title, as extractGarmentSize also reads it.
    const labelled = text.match(/\bsize[:\s-]+([a-z0-9]+)\b/i)
    if (labelled && SIZE_TOKENS[labelled[1].toLowerCase()]) return SIZE_TOKENS[labelled[1].toLowerCase()]
  }
  return ""
}

export function unitsOf(shipment: LookupShipment): number {
  return shipment.items.reduce((sum, item) => sum + item.expectedQty, 0)
}

// Single SKU with quantity 1 saves at once as a normal return. Anything bigger is verified in the dialog.
export function needsVerification(shipment: LookupShipment): boolean {
  return shipment.items.length > 1 || unitsOf(shipment) > 1
}

export function normalLine(item: LookupItem): LineForm {
  return { verified: true, received: String(item.expectedQty), issues: [] }
}

export function normalLines(shipment: LookupShipment): Record<number, LineForm> {
  const ready: Record<number, LineForm> = {}
  for (const item of shipment.items) ready[item.itemId] = normalLine(item)
  return ready
}

// The dialog starts with nothing confirmed: every item must be checked (or marked healthy) before it can save.
export function uncheckedLines(shipment: LookupShipment): Record<number, LineForm> {
  const ready: Record<number, LineForm> = {}
  for (const item of shipment.items) ready[item.itemId] = { verified: false, received: String(item.expectedQty), issues: [] }
  return ready
}

export function hasAnyIssue(ready: Record<number, LineForm>): boolean {
  return Object.values(ready).some((line) => line.issues.length > 0)
}

// True when every chosen issue has what its category needs (sub-issue, ticket). False when there are no issues.
export function issueReady(ready: Record<number, LineForm>, categories: IssueCategory[]): boolean {
  const issues = Object.values(ready).flatMap((line) => line.issues)
  if (issues.length === 0) return false
  return issues.every((issue) => {
    const category = categories.find((entry) => entry.code === issue.categoryCode)
    if (!category) return false
    if (category.requiresSubIssue && !issue.subIssueId) return false
    if (category.requiresTicket && !issue.ticketCode.trim()) return false
    return true
  })
}

// The same rules the server applies, for the messages shown while working. The server decides on save.
export function linePlan(
  item: LookupItem,
  line: LineForm,
  categories: IssueCategory[],
  label = `Item ${item.marketplaceSku || item.itemId}`,
): { problems: string[]; missing: number } {
  const problems: string[] = []
  const received = Number(line.received)
  if (line.received === "" || !Number.isInteger(received) || received < 0 || received > item.expectedQty) {
    problems.push(`${label}: enter the received quantity, from 0 to ${item.expectedQty}.`)
    return { problems, missing: 0 }
  }
  if (!line.verified) problems.push(`${label}: check this item, or mark it healthy.`)
  const missing = item.expectedQty - received
  let missingQty = 0
  let otherQty = 0
  for (const issue of line.issues) {
    const category = categories.find((entry) => entry.code === issue.categoryCode)
    const qty = Number(issue.qty)
    if (!category) {
      problems.push(`${label}: choose an issue category.`)
      continue
    }
    if (!Number.isInteger(qty) || qty < 1 || qty > item.expectedQty) {
      problems.push(`${label}: ${category.label} needs a quantity from 1 to ${item.expectedQty}.`)
      continue
    }
    if (category.requiresSubIssue && !issue.subIssueId) problems.push(`${label}: choose what is missing.`)
    if (category.requiresTicket && !issue.ticketCode.trim()) problems.push(`${label}: ${category.label} needs a ticket ID.`)
    if (category.isMissing) missingQty += qty
    else otherQty += qty
  }
  if (missingQty !== missing) {
    problems.push(`${label}: ${missing} unit(s) not received, and the missing-item issues cover ${missingQty}.`)
  }
  if (otherQty > received) {
    problems.push(`${label}: other issues cover ${otherQty} unit(s), which is more than the ${received} received.`)
  }
  return { problems, missing }
}

// Everything that stops a multi-item return from saving: each item's problems, then repeated ticket IDs.
export function verificationProblems(shipment: LookupShipment, ready: Record<number, LineForm>, categories: IssueCategory[]): string[] {
  return [
    ...shipment.items.flatMap(
      (item, position) => linePlan(item, ready[item.itemId] ?? { verified: false, received: "", issues: [] }, categories, `Item ${position + 1}`).problems,
    ),
    ...duplicateTickets(ready),
  ]
}

// Ticket IDs used more than once anywhere in the save; the server refuses them (validateScanSubmission).
export function duplicateTickets(ready: Record<number, LineForm>): string[] {
  const seen = new Set<string>()
  const repeated = new Set<string>()
  for (const issue of Object.values(ready).flatMap((line) => line.issues)) {
    const code = issue.ticketCode.trim()
    if (!code) continue
    if (seen.has(code)) repeated.add(code)
    seen.add(code)
  }
  return [...repeated].map((code) => `The ticket ${code} is used more than once.`)
}

export function categoryQty(line: LineForm, code: string): number {
  return line.issues.filter((issue) => issue.categoryCode === code).reduce((sum, issue) => sum + (Number(issue.qty) || 0), 0)
}

// Units of this item that are received and carry no issue. Iron Send units count as issues here (they are set aside).
export function healthyQty(item: LookupItem, line: LineForm, categories: IssueCategory[]): number {
  const received = Number(line.received)
  if (!Number.isInteger(received)) return 0
  let other = 0
  for (const issue of line.issues) {
    const category = categories.find((entry) => entry.code === issue.categoryCode)
    if (category && !category.isMissing) other += Number(issue.qty) || 0
  }
  return Math.max(0, Math.min(item.expectedQty, received) - other)
}

// Sets how many units of this item carry one issue category. Missing units lower the received quantity; every other
// category takes units from the healthy ones. The quantity is clamped to (its current quantity + the healthy units), so
// the item always adds up to its expected quantity, which is the rule the server checks. Touching an item checks it.
export function setCategoryQty(
  item: LookupItem,
  line: LineForm,
  category: IssueCategory,
  qty: number,
  categories: IssueCategory[],
): LineForm {
  const current = categoryQty(line, category.code)
  const max = current + healthyQty(item, line, categories)
  const next = Math.max(0, Math.min(max, Math.floor(qty)))
  const received = Number(line.received)
  const safeReceived = Number.isInteger(received) ? Math.max(0, Math.min(item.expectedQty, received)) : item.expectedQty
  // The category keeps its place in the list (several entries of it merge into the first), and a new entry starts with
  // the item's note, so the one note field of an item always matches what is saved.
  const issues: IssueForm[] = []
  let placed = false
  for (const issue of line.issues) {
    if (issue.categoryCode !== category.code) issues.push(issue)
    else if (!placed && next > 0) {
      issues.push({ ...issue, qty: String(next) })
      placed = true
    } else placed = true
  }
  if (!placed && next > 0) {
    issues.push({ uid: nextUid(), categoryCode: category.code, subIssueId: "", qty: String(next), ticketCode: "", notes: line.issues[0]?.notes ?? "" })
  }
  return { verified: true, received: String(category.isMissing ? item.expectedQty - next : safeReceived), issues }
}

// Changes one field (sub-issue, ticket, notes) of the issue entry of a category on a line.
export function patchIssue(line: LineForm, code: string, patch: Partial<Pick<IssueForm, "subIssueId" | "ticketCode" | "notes">>): LineForm {
  return { ...line, issues: line.issues.map((issue) => (issue.categoryCode === code ? { ...issue, ...patch } : issue)) }
}

export type ShipmentTotals = {
  expected: number
  received: number
  missing: number
  healthy: number
  // Return issues on received units (damaged, wrong product, SKU/size change, other). Missing and Iron Send are apart.
  issues: number
  ironSend: number
  checked: number
  items: number
}

export function shipmentTotals(
  shipment: LookupShipment,
  lines: Record<number, LineForm>,
  categories: IssueCategory[],
): ShipmentTotals {
  const totals: ShipmentTotals = { expected: 0, received: 0, missing: 0, healthy: 0, issues: 0, ironSend: 0, checked: 0, items: shipment.items.length }
  for (const item of shipment.items) {
    const line = lines[item.itemId] ?? { verified: false, received: String(item.expectedQty), issues: [] }
    const received = Number(line.received)
    const safeReceived = Number.isInteger(received) ? Math.max(0, Math.min(item.expectedQty, received)) : 0
    totals.expected += item.expectedQty
    totals.received += safeReceived
    totals.missing += item.expectedQty - safeReceived
    // Units of an item nobody has checked yet are not counted as healthy.
    if (line.verified) {
      totals.healthy += healthyQty(item, line, categories)
      totals.checked += 1
    }
    for (const issue of line.issues) {
      const category = categories.find((entry) => entry.code === issue.categoryCode)
      if (!category || category.isMissing) continue
      if (category.isOperational) totals.ironSend += Number(issue.qty) || 0
      else totals.issues += Number(issue.qty) || 0
    }
  }
  return totals
}

export type SubmittedIssue = { categoryCode: string; subIssueId: number | null; qty: number; ticketCode: string; notes: string }
export type SubmittedItem = { itemId: number; receivedQty: number; verified: boolean; issues: SubmittedIssue[] }

// The items part of a save body. A line the screen never touched is sent as a normal, checked line.
export function submissionItems(shipment: LookupShipment, ready: Record<number, LineForm>): SubmittedItem[] {
  return shipment.items.map((item) => {
    const line = ready[item.itemId] ?? normalLine(item)
    return {
      itemId: item.itemId,
      receivedQty: Number(line.received),
      verified: line.verified,
      issues: line.issues.map((issue) => ({
        categoryCode: issue.categoryCode,
        subIssueId: issue.subIssueId ? Number(issue.subIssueId) : null,
        qty: Number(issue.qty),
        ticketCode: issue.ticketCode.trim(),
        notes: issue.notes.trim(),
      })),
    }
  })
}

// One tap on the bench covers the item's whole expected quantity: missing lowers received to 0, any other issue keeps
// every unit received. Normal (clear) puts every item back to a checked, issue-free line.
export function oneTapLines(shipment: LookupShipment, item: LookupItem, category: IssueCategory): Record<number, LineForm> {
  const next: Record<number, LineForm> = {}
  for (const entry of shipment.items) {
    if (entry.itemId !== item.itemId || category.isClear) {
      next[entry.itemId] = normalLine(entry)
      continue
    }
    const qty = String(entry.expectedQty)
    next[entry.itemId] = {
      verified: true,
      received: category.isMissing ? "0" : qty,
      issues: [{ uid: nextUid(), categoryCode: category.code, subIssueId: "", qty, ticketCode: "", notes: "" }],
    }
  }
  return next
}

export function issueCodesOf(ready: Record<number, LineForm>): string[] {
  return [...new Set(Object.values(ready).flatMap((line) => line.issues.map((issue) => issue.categoryCode)))]
}

// The same decision as obdCheckFor in server/register-rules.ts, from the remarks the lookup returned. The server
// repeats it on save from its own data; this only decides whether the bench shows the OBD warning first.
export function obdCheck(obd: ObdInfo | undefined, issueCodes: string[]): ObdCheck {
  if (!obd?.applicable) return "not_applicable"
  const relevant = issueCodes.filter((code) => Object.prototype.hasOwnProperty.call(obd.covers, code))
  if (!relevant.length) return "not_applicable"
  if (obd.state === "blank" || obd.state === "no_issue") return "not_recorded"
  if (obd.state === "unrecognized") return "unrecognized"
  return relevant.every((code) => obd.covers[code]) ? "verified" : "mismatch"
}

export function obdNeedsWarning(check: ObdCheck): boolean {
  return check === "not_recorded" || check === "unrecognized" || check === "mismatch"
}

// A short reading of an item's condition for the bench: "Healthy", or each issue with its units.
export function conditionText(item: LookupItem, line: LineForm | undefined, categories: IssueCategory[], labelOf: (category: IssueCategory) => string): string {
  if (!line) return "Not checked"
  if (!line.issues.length) return line.verified ? "Healthy" : "Not checked"
  const parts = line.issues.map((issue) => {
    const category = categories.find((entry) => entry.code === issue.categoryCode)
    return `${category ? labelOf(category) : issue.categoryCode} × ${issue.qty}`
  })
  const healthy = healthyQty(item, line, categories)
  return healthy > 0 ? `${parts.join(", ")} · Healthy × ${healthy}` : parts.join(", ")
}
