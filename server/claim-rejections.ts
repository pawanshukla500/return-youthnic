// Why marketplaces reject claims. Their wording is free text (Flipkart messages, Meesho ticket text, what a
// supervisor typed), so it is put under a few named reasons by keywords; the wording itself is kept as the example.

export const DEPARTMENTS = ["Forward Team", "Return Team", "Courier", "Marketplace", "Not decided"] as const
export type Department = (typeof DEPARTMENTS)[number]

// First match wins, so the specific rules sit above the general ones. The names of Flipkart's eight templates and the
// owner's two Meesho reasons match as they are stored. The last column is who made the mistake, by default: the owner
// gave VMS and "not linked" to the Forward Team and a wrong sub issue to the Return Team (2027-01-01). A person can
// change it per claim in the console.
const RULES: [string, RegExp, Department][] = [
  ["Package and label not linked (Meesho policy)", /not linked|forward team mistake/i, "Forward Team"],
  ["RTO policy: barcoded packet not scanned", /rto policy|barcoded (packet|packaging)/i, "Forward Team"],
  ["No response from our side", /no response|without a seller response|no response from seller/i, "Return Team"],
  ["OBD issue not marked at delivery", /\bobd\b|open box/i, "Return Team"],
  ["Sealed packet returned intact, no proof inside", /sealed (flyer|packet)|returned intact|no inside proof/i, "Not decided"],
  ["Wrong claim type or sub issue selected", /(wrong|incorrect) (sub[- ]?)?(claim|issue)|claim selected/i, "Return Team"],
  ["VMS / packing video missing or unclear", /video|\bvms\b/i, "Forward Team"],
  ["AWB or barcode not clear in the proof", /\bawb\b|barcode|way ?bill/i, "Return Team"],
  ["No issue found on verification", /no issue found|no discrepancy|correct shipment/i, "Marketplace"],
  ["Images or proof missing or unclear", /image|photo|picture|proof|evidence/i, "Return Team"],
  ["Wrong product shipped from our end", /seller end|from seller|shipped from our/i, "Forward Team"],
  ["Claim raised too late", /time ?limit|claim window|window (has )?(closed|expired)|\bexpired\b|beyond \d+|raised late/i, "Return Team"],
  ["Already compensated or duplicate claim", /already (been )?(compensated|claimed|paid|processed)|duplicate/i, "Not decided"],
  ["Not eligible under marketplace policy", /not eligible|policy/i, "Marketplace"],
]

/** Who made the mistake behind a rejection reason; no reason and "other" wait for a person. */
export function rejectionDepartment(reason: string): Department {
  return RULES.find(([name]) => name === reason)?.[2] ?? "Not decided"
}

export const NO_REASON = "No reason given by the marketplace"
export const OTHER_REASON = "Other reason"

// Text that says a claim was refused and nothing about why.
const BOILERPLATE =
  /follow-up check:|rejected\s*-\s*reason:|rejection reason:|rejected on marketplace portal|we regret to inform you|that your claim has not been approved|your claim (has been|is) (rejected|declined)|\b(rejected|declined|not approved|reason|status|claim|dear seller)\b|decided by a phrase a supervisor taught|[^a-z]+/gi

export function rejectionCategory(text: string): string {
  const rule = RULES.find(([, pattern]) => pattern.test(text))
  if (rule) return rule[0]
  return text.replace(BOILERPLATE, "") === "" ? NO_REASON : OTHER_REASON
}

/**
 * The best wording kept for one rejected claim: the register ticket's stored reason, else the status-history note of
 * the rejection, else the "Rejection reason:" left in the claim's remarks.
 */
export function rejectionText(sources: { ticketReason?: unknown; historyReason?: unknown; remarks?: unknown }): string {
  const clean = (value: unknown) =>
    String(value ?? "")
      .replace(/^Follow-up check:\s*(Rejected\s*-\s*Reason:\s*)?/i, "")
      .replace(/\.?\s*Decided by a phrase a supervisor taught\.?$/i, "")
      .trim()
  const ticket = clean(sources.ticketReason)
  const history = clean(sources.historyReason)
  const remarks = clean(String(sources.remarks ?? "").match(/(?:Rejection reason:|Rejected:)\s*([^|\n]+)/i)?.[1])
  const all = [ticket, history, remarks].filter(Boolean)
  return all.find((value) => rejectionCategory(value) !== NO_REASON) ?? all[0] ?? ""
}

export type RejectionReason = {
  reason: string
  count: number
  value: number
  /** False for "no reason" and "other", which are not a reason anyone can act on. */
  named: boolean
  /** The wording seen most often under this reason, "" when the marketplace gave none. */
  example: string
}

/** Named reasons first, each group most common first; the larger claim value breaks a tie. */
export function rejectionReasons(claims: { text: string; value: number }[]): RejectionReason[] {
  const groups = new Map<string, { count: number; value: number; texts: Map<string, number> }>()
  for (const claim of claims) {
    const reason = rejectionCategory(claim.text)
    const group = groups.get(reason) ?? { count: 0, value: 0, texts: new Map<string, number>() }
    group.count += 1
    group.value += claim.value
    if (claim.text) group.texts.set(claim.text, (group.texts.get(claim.text) ?? 0) + 1)
    groups.set(reason, group)
  }
  return [...groups]
    .map(([reason, g]) => ({
      reason,
      count: g.count,
      value: Math.round(g.value * 100) / 100,
      named: reason !== NO_REASON && reason !== OTHER_REASON,
      example: reason === NO_REASON ? "" : [...g.texts].sort((a, b) => b[1] - a[1])[0]?.[0] ?? "",
    }))
    .sort((a, b) => Number(b.named) - Number(a.named) || b.count - a.count || b.value - a.value)
}

export type DepartmentMistakes = {
  department: Department
  count: number
  value: number
  open: number
  resolved: number
  /** Most common first. */
  reasons: { reason: string; count: number }[]
}

/** Rejected claims by the department responsible, the one with the most still to check first. */
export function departmentMistakes(claims: { department: Department; reason: string; value: number; resolved: boolean }[]): DepartmentMistakes[] {
  return DEPARTMENTS.flatMap((department) => {
    const own = claims.filter((claim) => claim.department === department)
    if (!own.length) return []
    const reasons = new Map<string, number>()
    for (const claim of own) reasons.set(claim.reason, (reasons.get(claim.reason) ?? 0) + 1)
    const resolved = own.filter((claim) => claim.resolved).length
    return [{
      department,
      count: own.length,
      value: Math.round(own.reduce((sum, claim) => sum + claim.value, 0) * 100) / 100,
      open: own.length - resolved,
      resolved,
      reasons: [...reasons].map(([reason, count]) => ({ reason, count })).sort((a, b) => b.count - a.count),
    }]
  }).sort((a, b) => b.open - a.open || b.count - a.count)
}
