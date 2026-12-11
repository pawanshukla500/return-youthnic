// Ticket tracking block in the claim View Details modal (src/pages/Claims.tsx). The server owns the rules
// (server/claim-follow-up-service.ts); these mirror them so a control is disabled with the reason before a request.

/** Claim states whose marketplace ticket is still open (TRACKABLE_CLAIM_STATUSES on the server). */
export const TRACKABLE_CLAIM_STATUSES: readonly string[] = ["submitted", "under_review", "escalated", "reclaim"]

export function isTicketNumber(value: string): boolean {
  return /^[0-9]{6,25}$/.test(String(value || "").trim())
}

/** Why the Track button is disabled, or "" when it can be used. */
export function trackDisabledReason(canTrack: boolean, ticket: string): string {
  if (!canTrack) return "Only a supervisor or administrator can start ticket tracking."
  if (!isTicketNumber(ticket)) return "Enter the marketplace ticket number: 6 to 25 digits."
  return ""
}

/** A Flipkart SPF Claim ID (20 to 25 digits). Flipkart's ticket is the Incident ID, so a stored Claim ID needs one. */
export function isFlipkartClaimId(value: string): boolean {
  return /^[0-9]{20,25}$/.test(String(value || "").trim())
}

/** Why Save Incident ID is disabled, or "" when it can be used (POST /api/claims/:id/flipkart-incident). */
export function incidentDisabledReason(canSave: boolean, incidentId: string): string {
  if (!canSave) return "Only a supervisor or administrator can record the Incident ID."
  if (!/^IN[0-9]{20}$/.test(String(incidentId || "").trim().toUpperCase())) return "Enter the Incident ID: IN followed by 20 digits."
  return ""
}

const STOP_REASON_LABELS: Record<string, string> = {
  ticket_resolved: "the ticket reached a final state",
  claim_settled: "the claim is already reconciled or paid",
  check_not_supported: "this marketplace has no ticket reader yet",
  repeated_errors: "repeated check failures",
  max_checks_reached: "the check limit was reached",
}

/** "Tracked" for an active follow-up, else "Stopped" with the reason in words. */
export function trackingStateLabel(isActive: boolean, stopReason: string): string {
  if (isActive) return "Tracked"
  const reason = STOP_REASON_LABELS[stopReason] || stopReason.replace(/_/g, " ")
  return reason ? `Stopped: ${reason}` : "Stopped"
}

/** The answers a supervisor can teach for unclear ticket text (POST /api/claims/:id/teach-status). */
export const TEACH_CHOICES: ReadonlyArray<{ verdict: string; label: string }> = [
  { verdict: "approved", label: "Approved" },
  { verdict: "rejected", label: "Rejected" },
  { verdict: "under_review", label: "Still under review" },
]

/** The last check could not decide: the rules found no outcome, or only waiting wording. */
export function isUnclearReading(statusAtLastCheck: string): boolean {
  return statusAtLastCheck === "unknown" || statusAtLastCheck === "under_review"
}

/** Mirrors isLearnablePhrase on the server: at least six words with a letter once ids and numbers are dropped. */
export function isLearnableText(text: string): boolean {
  const words = String(text || "")
    .toLowerCase()
    .replace(/\bsyn-[a-z0-9-]*/g, " ")
    .split(/\s+/)
    .filter((word) => /[a-z]/.test(word))
  return words.length >= 6
}

/** Why a teach button is disabled, or "" when it can be used. */
export function teachDisabledReason(
  canTeach: boolean,
  lastStatusText: string,
  claimStatus: string,
  verdict: string,
  allowedNext: readonly string[],
): string {
  if (!canTeach) return "Only a supervisor or administrator can teach the bot."
  if (!isLearnableText(lastStatusText)) return "The text the bot read is too short to learn from: it needs at least 6 words."
  if (verdict !== claimStatus && !allowedNext.includes(verdict)) {
    return `A ${claimStatus.replace(/_/g, " ")} claim cannot move to ${verdict.replace(/_/g, " ")}.`
  }
  return ""
}

// Claim queue tabs (src/pages/Claims.tsx). The server decides which statuses a tab lists (CLAIM_QUEUE_TAB_STATUSES in
// server/claims-service.ts); this copy only narrows the status dropdown to the selected tab.
export type ClaimQueueTab = "open" | "submitted" | "approved" | "rejected"

export const CLAIM_QUEUE_TABS: { key: ClaimQueueTab; label: string; hint: string; statuses: string[] }[] = [
  {
    key: "open",
    label: "Open",
    hint: "Not filed yet: with the bot, or a person must file it and enter the ticket ID",
    statuses: ["pending_evidence", "ready_for_claim", "waiting_for_approval", "processing", "failed", "manual_action_required"],
  },
  {
    key: "submitted",
    label: "Claim Submitted",
    hint: "Filed with the marketplace and waiting for its decision. The bot checks the ticket only on marketplaces whose tickets it can read; check the others on the portal",
    statuses: ["submitted", "under_review", "escalated", "reclaim"],
  },
  { key: "approved", label: "Approved", hint: "Approved, reconciled or paid", statuses: ["approved", "reconciled", "paid"] },
  { key: "rejected", label: "Rejected", hint: "Rejected by the marketplace", statuses: ["rejected"] },
]

/** The statuses the dropdown offers on a tab. */
export function statusesForQueueTab(tab: ClaimQueueTab): string[] {
  return CLAIM_QUEUE_TABS.find((candidate) => candidate.key === tab)?.statuses ?? []
}

/** Unfiled claims a supervisor can file by hand: entering the marketplace ticket ID marks them submitted. Not while the
 * bot is filing it (processing), or the marketplace would get the claim twice. */
export function canEnterManualTicket(status: string, spf = false): boolean {
  // A person files an SPF claim again after Reclaim; the desktop files the others.
  if (spf && status === "reclaim") return true
  return status !== "processing" && CLAIM_QUEUE_TABS[0].statuses.includes(status)
}
