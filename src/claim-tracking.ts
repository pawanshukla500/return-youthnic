// Ticket tracking block in the claim View Details modal (src/pages/Claims.tsx). The server owns the rules
// (server/claim-follow-up-service.ts); these mirror them so a control is disabled with the reason before a request.

/** Claim states whose marketplace ticket is still open (TRACKABLE_CLAIM_STATUSES on the server). */
export const TRACKABLE_CLAIM_STATUSES: readonly string[] = ["submitted", "under_review", "escalated", "reclaim"]

export function isTicketNumber(value: string): boolean {
  return /^[0-9]{9,20}$/.test(String(value || "").trim())
}

/** Why the Track button is disabled, or "" when it can be used. */
export function trackDisabledReason(canTrack: boolean, ticket: string): string {
  if (!canTrack) return "Only a supervisor or administrator can start ticket tracking."
  if (!isTicketNumber(ticket)) return "Enter the marketplace ticket number: 9 to 20 digits."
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
