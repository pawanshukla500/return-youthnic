import type { JobExecutionBundle } from "./agent-client.js"

/**
 * A minimal execution bundle for a follow-up ticket check.
 *
 * A follow-up has no filing data and no evidence. It only needs the panel's saved
 * browser profile (chosen from `marketplace`) and the ticket reference, which is
 * passed to `checkClaimStatus()`. The marketplace classes read the job object only
 * inside `execute()`, which a follow-up never calls, so these placeholders are
 * never used for a decision.
 *
 * Building it here, in one tested place, keeps the worker from inventing a bundle
 * at the call site and keeps the required fields of `JobExecutionBundle` in step
 * with the type.
 */
export function followUpExecutionBundle(input: {
  claimId: number
  marketplace: string
  accountName: string
  portalUrl: string
  /** The claim's tracking ID: Flipkart reads a ticket recorded as an Incident ID by it. Servers before 1.3.51 send none. */
  trackingId?: string
  /** The claim's item (Flipkart Order Item ID); Flipkart reads the Incident ID only from that item's claim panel. */
  subOrderId?: string
  /** The saved login from the latest filing for this panel (held in memory only), so an ended session can sign in again. */
  credentials?: { username: string; password: string }
}): JobExecutionBundle {
  return {
    jobId: 0,
    claimId: input.claimId,
    stage: "follow_up",
    claimStatus: "",
    marketplace: input.marketplace,
    accountName: input.accountName,
    portalUrl: input.portalUrl,
    credentials: { username: input.credentials?.username || "", password: input.credentials?.password || "", authState: {} },
    automationMode: "follow_up",
    requireApprovalBeforeSubmit: false,
    claim: {
      orderNumber: "",
      subOrderId: input.subOrderId || "",
      trackingId: input.trackingId || "",
      packetState: "",
      marketplaceIssueCode: "",
      packetId: "",
      sku: "",
      customerName: "",
      totalPrice: 0,
      claimReason: "",
      claimTitle: "",
      claimDescription: "",
      claimContent: "",
      remarks: "",
    },
    evidenceFiles: [],
  }
}
