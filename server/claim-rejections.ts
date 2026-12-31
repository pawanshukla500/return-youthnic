// Why marketplaces reject claims. Their wording is free text (Flipkart messages, Meesho ticket text, what a
// supervisor typed), so it is put under a few named reasons by keywords; the wording itself is kept as the example.

// First match wins, so the specific rules sit above the general ones. The names of Flipkart's eight templates and the
// owner's two Meesho reasons match as they are stored.
const RULES: [string, RegExp][] = [
  ["Package and label not linked (Meesho policy)", /not linked|forward team mistake/i],
  ["RTO policy: barcoded packet not scanned", /rto policy|barcoded (packet|packaging)/i],
  ["No response from our side", /no response|without a seller response|no response from seller/i],
  ["OBD issue not marked at delivery", /\bobd\b|open box/i],
  ["Sealed packet returned intact, no proof inside", /sealed (flyer|packet)|returned intact|no inside proof/i],
  ["Wrong claim type selected", /wrong (sub[- ]?)?claim|claim selected/i],
  ["Packing video not recorded or unclear", /video|\bvms\b/i],
  ["AWB or barcode not clear in the proof", /\bawb\b|barcode|way ?bill/i],
  ["No issue found on verification", /no issue found|no discrepancy|correct shipment/i],
  ["Images or proof missing or unclear", /image|photo|picture|proof|evidence/i],
  ["Wrong product shipped from our end", /seller end|from seller|shipped from our/i],
  ["Claim raised too late", /time ?limit|claim window|window (has )?(closed|expired)|\bexpired\b|beyond \d+|raised late/i],
  ["Already compensated or duplicate claim", /already (been )?(compensated|claimed|paid|processed)|duplicate/i],
  ["Not eligible under marketplace policy", /not eligible|policy/i],
]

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
