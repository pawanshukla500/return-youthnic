import type { MarketplaceAutomationResult } from "./marketplaces/base-automation.js"

/** The body the claim worker posts to /api/automation/jobs/:id/progress when a filing ends without a ticket. */
export type JobProgress = { stage: string; checkpoint: string; logMessage: string; screenshotPath?: string; manualActionReason?: string }

/**
 * Progress for an engine result that ends the run with nothing held open: "failed" makes the server queue the job again
 * with backoff, "not_eligible" keeps it for manual review (with checkpoint "refused_by_policy" the server rejects the
 * claim instead). Null for the stages the worker handles itself.
 */
export function settledJobProgress(result: MarketplaceAutomationResult): JobProgress | null {
  if (result.stage !== "failed" && result.stage !== "not_eligible") return null
  const failed = result.stage === "failed"
  return {
    stage: result.stage,
    checkpoint: result.checkpoint || (failed ? "error_retry_scheduled" : "not_eligible"),
    logMessage:
      result.manualActionReason ||
      (failed ? "The supplier panel did not answer; the claim is tried again." : "The marketplace says this order is not eligible for a claim."),
    screenshotPath: result.screenshotPath,
    manualActionReason: result.manualActionReason,
  }
}

/**
 * Progress for a filing cycle that threw. A ticket the portal returned but the server never acknowledged is held for a
 * person with its number, never queued again, so it cannot be filed twice.
 */
export function crashedJobProgress(marketplace: string, unackedTicketId: string, reason: string): JobProgress {
  if (!unackedTicketId) return { stage: "failed", checkpoint: "error_retry_scheduled", logMessage: reason, manualActionReason: reason }
  const lostAck = `${marketplace} returned ticket ${unackedTicketId}, but the server did not acknowledge it. Record ticket ${unackedTicketId} on this claim; do not file it again.`
  return { stage: "manual_intervention_required", checkpoint: "submit_ack_uncertain", logMessage: lostAck, manualActionReason: lostAck }
}
