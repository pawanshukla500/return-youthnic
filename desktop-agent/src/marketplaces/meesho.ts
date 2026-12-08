import fs from "node:fs"
import path from "node:path"
import { BaseMarketplaceAutomation, type ClaimStatusCheckResult, type MarketplaceAutomationResult } from "./base-automation.js"
import { completePortalLogin, isPortalLoggedIn, resolvePortalLoginUrl } from "../portal-login.js"
import { agentDataDir } from "../paths.js"
import { proposeSelectorFallback, type VisibleDomCandidate } from "../ai-center-assist.js"
import { logger } from "../logger.js"
import {
  analyzeMeeshoFollowUpResponse,
  isMeeshoTicketTerminal,
} from "./meesho-scenarios.js"

/**
 * Portal issue labels behind the Meesho "Raise a Ticket" categories.
 * Authority is server/meesho-claims.ts MEESHO_ISSUES. The desktop never invents
 * a label: an unmapped claim issue code stops for human review instead of
 * silently substituting a wrong-return claim.
 */
export const MEESHO_PORTAL_ISSUE_LABELS: Record<string, string> = {
  wrong_return: "I have received wrong return",
  missing_items: "Item/s are missing in my return",
  wrong_barcode_rto: "I have received a wrong barcoded package in RTO",
  damaged_return: "I have received damaged return",
  used_product: "I have received used product as return",
}

/** Portal category for a claim issue code, or null when no verified mapping exists. */
export function resolveMeeshoIssueLabel(issueCode: string): string | null {
  return MEESHO_PORTAL_ISSUE_LABELS[(issueCode || "").trim()] ?? null
}

/**
 * Portal "State of the packet" choice for a verified shipment condition, or null
 * when the condition is missing or unverified (Intact/Tampered only; never infer).
 */
export function resolveMeeshoPacketLabel(packetState: string): "Intact" | "Tampered" | null {
  const norm = (packetState || "").trim().toLowerCase()
  if (norm === "intact") return "Intact"
  if (norm === "tampered") return "Tampered"
  return null
}

/**
 * Finds a ticket the portal already shows for one of the order references, or null.
 * Pure: takes support-table rows as cell arrays plus the claim's order references,
 * so fixtures can test it without a browser. A row counts as already-filed only
 * when it names one of the order references AND a ticket ID that is not itself one
 * of the reference numbers (order/AWB digits must not be mistaken for tickets).
 */
export function findExistingTicketForOrder(rows: string[][], orderRefs: Array<string | undefined | null>): string | null {
  const needleRuns = new Set<string>()
  for (const ref of orderRefs) {
    for (const digits of String(ref || "").match(/\d{8,25}/g) || []) needleRuns.add(digits)
  }
  if (!needleRuns.size) return null
  if (!Array.isArray(rows)) return null
  for (const cells of rows) {
    if (!Array.isArray(cells)) continue
    const text = cells.join(" | ")
    // Whole digit runs only: an 8-digit packet ID must not match inside another row's 18-digit sub-order.
    if (!(text.match(/\d{8,25}/g) || []).some((run) => needleRuns.has(run))) continue
    const ticket = (text.match(/\b\d{9,15}\b/g) || []).find((id) => !needleRuns.has(id))
    if (ticket) return ticket
  }
  return null
}

/**
 * True when a support row holding ticketId also names this claim's exact sub-order, suffix included as a whole token.
 * Meesho sub-orders are "<orderId>_<n>", so a sibling item's row (_1 for a claim on _2, or _10 for _1) never counts.
 */
export function ticketRowNamesSubOrder(rows: string[][], ticketId: string, subOrderId: string | undefined | null): boolean {
  const sub = String(subOrderId || "").trim()
  if (!sub || !ticketId || !Array.isArray(rows)) return false
  const token = (value: string) => new RegExp(`(^|\\D)${value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(\\D|$)`)
  return rows.some((cells) => {
    const text = Array.isArray(cells) ? cells.join(" | ") : ""
    return token(ticketId).test(text) && token(sub).test(text)
  })
}

/**
 * The ticket a Submit just raised, read from the Support list afterwards, or null when it is not certain which.
 * Tickets listed before Submit are not this claim's, and a row naming this exact sub-order beats a sibling item's
 * row (one order, items _1 and _2). Two candidates and no exact row is ambiguous: a person checks it.
 */
export function ticketForSubmittedClaim(
  afterRows: string[][],
  ticketsBefore: string[],
  orderRefs: Array<string | undefined | null>,
  subOrderId: string | undefined | null,
): string | null {
  const before = new Set(ticketsBefore)
  const found = (Array.isArray(afterRows) ? afterRows : []).flatMap((row) => {
    const ticket = findExistingTicketForOrder([row], orderRefs)
    return ticket && !before.has(ticket) ? [{ ticket, exact: ticketRowNamesSubOrder([row], ticket, subOrderId) }] : []
  })
  const distinct = (list: typeof found) => [...new Set(list.map((entry) => entry.ticket))]
  const exact = distinct(found.filter((entry) => entry.exact))
  if (exact.length) return exact.length === 1 ? exact[0] : null
  const any = distinct(found)
  return any.length === 1 ? any[0] : null
}

/**
 * Matches one row of the Meesho Support ticket table against a ticket reference.
 * Pure: takes table rows as cell arrays so fixtures can test it without a browser.
 * Returns the row's non-reference cells as the portal status text, plus a
 * normalized hint only for unambiguous paid/rejected/approved wording. The server
 * normalizes everything else; nothing is inferred when the row is absent.
 */
export function parseMeeshoTicketRow(
  rows: string[][],
  ticketId: string,
): { statusText: string; normalizedStatus?: string } | null {
  const wanted = (ticketId || "").trim()
  if (!wanted) return null
  for (const cells of rows) {
    if (!cells.some((cell) => cell.includes(wanted))) continue
    const statusText = cells.filter((cell) => !cell.includes(wanted)).join(" | ")
    if (!statusText) return { statusText: wanted }
    const lowered = statusText.toLowerCase()
    let normalizedStatus: string | undefined
    if (/paid|settled|credited/.test(lowered)) normalizedStatus = "paid"
    else if (/reject|denied|declined|cancelled|canceled/.test(lowered)) normalizedStatus = "rejected"
    // A bare Resolved/Completed portal row is not approval evidence: the server re-normalizes
    // the raw text and only an explicit approval (or payment evidence) advances the claim.
    else if (/approv|accept/.test(lowered)) normalizedStatus = "approved"
    return normalizedStatus ? { statusText, normalizedStatus } : { statusText }
  }
  return null
}

/**
 * Scrapes and extracts structured resolution information (rejection reason or approved amount)
 * from Meesho ticket details text, resolution banners, or support conversation timeline.
 */
export function extractMeeshoResolution(text: string): { rejectionReason?: string; approvedAmount?: number } {
  if (!text) return {}
  const result: { rejectionReason?: string; approvedAmount?: number } = {}

  // Approved amount detection
  const amtMatch = text.match(/(?:approved(?:\s+(?:compensation|for|amount|claim))*|compensation(?:\s+amount)?|settlement(?:\s+amount)?|payout(?:\s+amount)?|refund\s+amount|credit(?:ed)?(?:\s+amount)?)\s*(?:is|of|:)?\s*(?:₹|rs\.?)\s*([\d,]+(?:\.\d+)?)/i)
    || text.match(/(?:₹|rs\.?)\s*([\d,]+(?:\.\d+)?)\s*(?:approved|credited|refunded|compensation|settled)/i)
  if (amtMatch) {
    const num = parseFloat(amtMatch[1].replace(/,/g, ""))
    if (!isNaN(num) && num > 0) result.approvedAmount = num
  }

  // Rejection reason patterns from Meesho support. A bare "Reason:" counts only right after a rejection
  // status, never anywhere on the page (the page also shows the customer's "Return reason").
  const rejKeywords = [
    /(?:rejection\s*reason|reason\s*for\s*rejection|resolution\s*notes?|agent\s*remarks?|remarks?|resolution)\s*[:\-]\s*([^.\n\r]+)/i,
    /\brejected\b[^\n|]*(?:\||\r?\n)\s*reason\s*[:\-]\s*([^.\n\r]+)/i,
    /(?:rejected\s*(?:due\s*to|because|as))\s*[:\-]?\s*([^.\n\r]+)/i,
    /(?:claim\s*(?:is|has\s*been)?\s*rejected\s*[:\-])\s*([^.\n\r]+)/i,
    /(?:not\s*eligible\s*for\s*(?:claim|compensation|refund)\s*[:\-]?)\s*([^.\n\r]+)/i,
    /(?:ticket\s*closed\s*(?:due\s*to|because)\s*[:\-]?)\s*([^.\n\r]+)/i,
  ]
  for (const regex of rejKeywords) {
    const m = text.match(regex)
    if (m && m[1]) {
      const cleaned = m[1].trim().replace(/\s+/g, " ")
      if (cleaned.length > 5 && cleaned.length < 500) {
        result.rejectionReason = cleaned
        break
      }
    }
  }

  return result
}

/**
 * Normalized states the per-ticket page classifier may report. Deliberately the
 * same vocabulary as parseMeeshoTicketRow ("paid" | "rejected" | "approved") plus
 * the server-accepted non-terminal keys from server/claim-follow-up-service.ts
 * STATUS_PATTERNS ("under_review" | "escalated" | "submitted"). There is NO
 * "response_needed" key: the server re-normalizes statusText authoritatively and
 * drops any hint it does not recognize, so action-required wording is reported as
 * "under_review" (the server's own mapping for it) with the matched phrase kept
 * in statusText.
 */
export type MeeshoTicketPageNormalizedStatus =
  | "approved"
  | "rejected"
  | "paid"
  | "under_review"
  | "escalated"
  | "submitted"
  | undefined

/**
 * Deterministic keyword classes for the per-ticket deep-link page, checked in
 * priority order so earlier nav/timeline headers ("Open", "Ticket created",
 * "In Progress") never mask a later terminal decision ("Approved", "Rejected",
 * "Credited"). Bare "Resolved" stays excluded so it matches parseMeeshoTicketRow
 * and server normalizeFollowUpStatus, never turning a "Resolved" rejection page
 * into an approval.
 */
const TICKET_PAGE_STATUS_CLASSES: ReadonlyArray<{
  normalizedStatus: Exclude<MeeshoTicketPageNormalizedStatus, undefined>
  keywords: readonly string[]
}> = [
  { normalizedStatus: "rejected", keywords: ["rejected", "not eligible", "denied", "invalid claim", "not approved", "claim rejected", "declined"] },
  { normalizedStatus: "approved", keywords: ["approved", "claim approved", "claim accepted"] },
  { normalizedStatus: "paid", keywords: ["credited", "settled", "refund issued", "payment processed", "payment done", "payment completed", "payment released", "claim paid"] },
  // Response/action-needed wording shares the server's "under_review" bucket; the
  // matched phrase stays visible in statusText so the operator sees what is asked.
  { normalizedStatus: "under_review", keywords: ["please provide", "waiting for you", "share proof", "action required", "reply required", "seller response"] },
  { normalizedStatus: "under_review", keywords: ["pending", "in progress", "under review", "awaiting"] },
  { normalizedStatus: "escalated", keywords: ["escalated"] },
  { normalizedStatus: "submitted", keywords: ["ticket created", "ticket open"] },
]

/** Status-chip-like lines: short banner/chip text is a more reliable verdict than body copy. */
const TICKET_PAGE_CHIP_LINE_MAX_CHARS = 60
/** Cap for the statusText line kept in the result and sent to the server. */
const TICKET_PAGE_STATUS_TEXT_MAX_CHARS = 200
/** Cap for the raw page text extracted from the ticket page. */
export const TICKET_PAGE_TEXT_MAX_CHARS = 8000

const NEGATED_APPROVAL_RE = /\b(?:not|never|cannot|can't|isn't|wasn't|couldn't|could not)\b(?:\s+\w+){0,3}\s+\b(?:approved|accepted)\b/i
const PENDING_YET_RE = /\byet\b/i
const NEGATED_PAYOUT_RE = /\b(?:not|never|hasn't|haven't)\b(?:\s+\w+){0,3}\s+\b(?:settled|credited|paid)\b/i
const STANDALONE_OPEN_RE = /\bstatus\s*:?\s*open\b|^open(?:\s+ticket)?$|\bticket\s+(?:is\s+)?open\b/i
// A conditional/future clause ("make sure our claim will be approved", "otherwise your
// claim will be rejected", "if approved") is not a verdict: our own claim description
// and portal instructions use them on undecided tickets.
// Greedy to the clause's last verdict word, so "before it is approved or rejected" goes whole.
const CONDITIONAL_VERDICT_RE = /\b(?:if|once|when|unless|until|till|before|after|otherwise|else|will|would|may|might|make\s+sure)\b[^.;!?\n]*\b(?:approved|accepted|rejected|declined|denied|credited|settled|paid)\b/gi

function classifyTicketPageLine(line: string): MeeshoTicketPageNormalizedStatus {
  const lowered = line.toLowerCase().replace(CONDITIONAL_VERDICT_RE, " ")
  const beforeReason = lowered.split(/\s*\|\s*reason\s*[:\-]|\breason\s*[:\-]/i)[0] || lowered
  const hasUnderReviewOrAction = TICKET_PAGE_STATUS_CLASSES
    .filter((c) => c.normalizedStatus === "under_review")
    .some((c) => c.keywords.some((kw) => lowered.includes(kw)))

  if (
    /\breject|\bdeclin|\bdenied\b|\bnot eligible\b|\binvalid claim\b/i.test(lowered)
    || (NEGATED_APPROVAL_RE.test(beforeReason) && !PENDING_YET_RE.test(beforeReason))
  ) {
    return "rejected"
  }
  if (hasUnderReviewOrAction || PENDING_YET_RE.test(beforeReason) || NEGATED_PAYOUT_RE.test(beforeReason)) {
    return "under_review"
  }
  for (const cls of TICKET_PAGE_STATUS_CLASSES) {
    if (cls.keywords.some((keyword) => lowered.includes(keyword))) return cls.normalizedStatus
  }
  if (STANDALONE_OPEN_RE.test(lowered)) return "submitted"
  return undefined
}

/**
 * Classifies raw per-ticket page text into a deterministic status across
 * priority tiers (terminal decisions -> progress/escalated -> open), preferring
 * short status-chip lines over long body prose within each tier.
 */
export function classifyMeeshoTicketPageText(text: string): {
  statusText: string
  normalizedStatus: MeeshoTicketPageNormalizedStatus
} {
  const lines = String(text || "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
  if (!lines.length) return { statusText: "", normalizedStatus: undefined }

  const classified = lines.map((line) => ({
    line,
    isChip: line.length <= TICKET_PAGE_CHIP_LINE_MAX_CHARS,
    status: classifyTicketPageLine(line),
  }))

  const passes: Array<{ isChip?: boolean; statuses: readonly Exclude<MeeshoTicketPageNormalizedStatus, undefined>[] }> = [
    { isChip: true, statuses: ["rejected", "approved", "paid"] },
    { statuses: ["rejected", "approved", "paid"] },
    { isChip: true, statuses: ["under_review", "escalated"] },
    { statuses: ["under_review", "escalated"] },
    { isChip: true, statuses: ["submitted"] },
    { statuses: ["submitted"] },
  ]
  for (const pass of passes) {
    for (const targetStatus of pass.statuses) {
      const hit = classified.find(
        (entry) => entry.status === targetStatus && (pass.isChip === undefined || entry.isChip === pass.isChip),
      )
      if (hit) {
        return { statusText: hit.line.slice(0, TICKET_PAGE_STATUS_TEXT_MAX_CHARS), normalizedStatus: targetStatus }
      }
    }
  }
  return { statusText: "", normalizedStatus: undefined }
}

/**
 * Picks the longest non-empty trimmed text from a list of candidate element
 * texts (mirrors the Python tracker's longest-scoped-text rule), capped at
 * TICKET_PAGE_TEXT_MAX_CHARS. Pure. Empty input yields "".
 */
export function pickLongestTicketText(elements: string[]): string {
  let best = ""
  for (const element of elements || []) {
    const text = String(element || "").trim()
    if (text.length > best.length) best = text
  }
  return best.slice(0, TICKET_PAGE_TEXT_MAX_CHARS)
}

/**
 * Meesho evidence-upload verification (M9 Phase 6).
 *
 * Production Claim #1 downloaded 4 files but the native browser failed to
 * verify attachments on:
 *   #barcode_image_link_6, #product_image_link_7,
 *   #product_reverse_way_bill_link_8, #product_openingvideo_link_9, #attachments_12
 *
 * The portal replaces or resets its file input after an upload, so
 * `input.files.length` alone is not proof. A mandatory attachment counts as
 * verified only when the local file exists AND the portal acknowledges it
 * (file-name text, thumbnail/preview, or success chip near the input, with
 * no error text). Anything less keeps the claim out of `prepared` and leaves
 * the browser open for manual recovery with the exact failed field named.
 */

/** Evidence field behind a Meesho upload input. `attachments` is the generic fallback box. */
export type MeeshoUploadField = "barcode_image" | "product_images" | "reverse_waybill" | "unboxing_video" | "attachments"

/** Map a Meesho file-input id to its evidence field. Pure so fixtures can test it without a browser. */
export function resolveMeeshoUploadField(inputId: string): MeeshoUploadField | null {
  const id = (inputId || "").toLowerCase()
  if (!id) return null
  if (id.includes("barcode")) return "barcode_image"
  if (id.includes("reverse") || id.includes("waybill") || id.includes("way_bill")) return "reverse_waybill"
  if (id.includes("openingvideo") || id.includes("opening_video") || (id.includes("video") && !id.includes("product"))) return "unboxing_video"
  if (id.includes("product_image") || (id.includes("product") && !id.includes("video"))) return "product_images"
  if (id.includes("attachment")) return "attachments"
  if (id.includes("video")) return "unboxing_video"
  return null
}

/** One verified (or failed) upload box. */
export type MeeshoUploadVerification = {
  inputId: string
  field: MeeshoUploadField | "unknown"
  ok: boolean
  reason: string
  attachedCount: number
  portalAck: boolean
}

/** Human-readable summary of failed boxes for the claim panel (exact field + status). */
export function summarizeMeeshoUploadFailures(failures: MeeshoUploadVerification[]): string {
  return failures
    .map((f) => `#${f.inputId} (${f.field}): ${f.reason}; attached=${f.attachedCount}, portalAck=${f.portalAck ? "yes" : "no"}`)
    .join(" | ")
}

/** Local pre-flight: the file must exist, be non-empty, and have an accepted MIME by extension. */
export function checkMeeshoEvidenceFileLocal(filePath: string): { ok: boolean; reason: string } {
  try {
    const stat = fs.statSync(filePath)
    if (!stat.isFile() || stat.size <= 0) return { ok: false, reason: "file missing or empty on disk" }
    if (stat.size > 50 * 1024 * 1024) return { ok: false, reason: `file too large (${stat.size} bytes, limit 50 MB)` }
  } catch {
    return { ok: false, reason: "file missing on disk" }
  }
  if (!/\.(jpe?g|png|webp|mp4|webm|mov)$/i.test(filePath)) return { ok: false, reason: "MIME not accepted (need jpg/png/webp/mp4/webm/mov)" }
  return { ok: true, reason: "local file ok" }
}

/**
 * Meesho unpacking-video upload gate (ported from the legacy Selenium filer).
 * The portal's video box (#product_openingvideo_link_9) accepts ONLY .mp4 files
 * of at most 23 MB. A webm/mov or oversized video passes the generic local
 * pre-flight and then fails portal acknowledgement every time, so it is stopped
 * here, before any attachment attempt. The portal-ack verification after a
 * successful upload stays authoritative; this gate only adds a pre-flight.
 */
export const MEESHO_VIDEO_MAX_BYTES = 23 * 1024 * 1024

/**
 * 512 KiB tolerance on top of MEESHO_VIDEO_MAX_BYTES: absorbs the binary-MB vs
 * MiB difference between how encoders report "23 MB" and the portal's check.
 */
export const MEESHO_VIDEO_SIZE_TOLERANCE_BYTES = 512 * 1024

/** True only when the unpacking video satisfies the portal's .mp4 / ≤23 MB rule. */
export function validateMeeshoVideoForUpload(filePath: string, sizeBytes: number): { ok: true } | { ok: false; reason: string } {
  if (!/\.mp4$/i.test(filePath)) {
    return { ok: false, reason: `Unpacking video must be .mp4 for Meesho (got "${path.basename(filePath)}"); the unpacking-video box accepts .mp4 only, up to 23 MB.` }
  }
  if (sizeBytes > MEESHO_VIDEO_MAX_BYTES + MEESHO_VIDEO_SIZE_TOLERANCE_BYTES) {
    return { ok: false, reason: `Unpacking video is ${(sizeBytes / (1024 * 1024)).toFixed(1)} MB; Meesho accepts at most 23 MB (.mp4 only).` }
  }
  return { ok: true }
}

/**
 * Portal skip messages that mean "do not file" (ported from the legacy Selenium
 * filer's early eligibility check). Matched case-insensitively as substrings of
 * visible portal text; returns the matched message for the not_eligible result,
 * or null when the portal shows none of them.
 */
const MEESHO_EARLY_BLOCKERS = [
  "return order has been delivered",
  "ticket already exists",
  "not eligible",
  "you can create this ticket only if",
  "already raised",
  "duplicate",
]

/** First visible portal message that blocks filing, or null when there is none. */
export function detectMeeshoEarlyBlocker(text: string): string | null {
  const raw = (text || "").trim()
  if (!raw) return null
  const haystack = raw.toLowerCase()
  if (!MEESHO_EARLY_BLOCKERS.some((phrase) => haystack.includes(phrase))) return null
  return raw.replace(/\s+/g, " ").slice(0, 400)
}

/**
 * In-page click for the enabled Submit control. Exact visible text only: a
 * "Submit" inside "Submitted on" or a disabled button must not count as a
 * click, or the filer records a ticket that Meesho never created.
 */
export function meeshoSubmitClickScript(): string {
  return `(() => {
    const control = (el) => el.closest('button, a, [role="button"], input[type="submit"]') || el;
    const label = (el) => ((el.textContent || (el instanceof HTMLInputElement ? el.value : '') || '').trim());
    const candidates = Array.from(document.querySelectorAll('button, a, [role="button"], input[type="submit"]'));
    const match = candidates.find((el) => {
      const target = control(el);
      if (label(target) !== 'Submit') return false;
      if (target.disabled || target.getAttribute('aria-disabled') === 'true') return false;
      const rect = target.getBoundingClientRect();
      const style = window.getComputedStyle ? window.getComputedStyle(target) : null;
      if (style && (style.visibility === 'hidden' || style.display === 'none')) return false;
      return rect.width > 0 && rect.height > 0 && (target.offsetParent !== null || (style && style.position === 'fixed'));
    });
    if (!match) return false;
    const target = control(match);
    if (typeof target.scrollIntoView === 'function') target.scrollIntoView({ block: 'center' });
    if (typeof target.click === 'function') target.click();
    return true;
  })()`
}

/**
 * Extracts a newly created numeric Meesho ticket ID (9-15 digits) from either
 * the confirmation URL or page text, ignoring order/AWB/prior ticket numbers.
 */
export function extractTicketIdFromConfirmation(url: string, bodyText: string, exclude: Set<string> = new Set()): string {
  const urlMatch = String(url || "").match(/\/ticket\/(\d{9,15})\b/i)
  if (urlMatch?.[1] && !exclude.has(urlMatch[1])) return urlMatch[1]
  const text = String(bodyText || "")
  for (const m of text.matchAll(/(?:ticket|claim|case|request)[^0-9]{0,40}(\d{9,15})\b/gi)) {
    if (m[1] && !exclude.has(m[1])) return m[1]
  }
  return ""
}

export class MeeshoAutomation extends BaseMarketplaceAutomation {
  readonly marketplaceName = "Meesho"

  /**
   * Executes claim automation for Meesho (prepare evidence files, navigate support categories,
   * verify uploads, and optionally submit the claim ticket).
   */
  async execute(action: "prepare" | "submit"): Promise<MarketplaceAutomationResult> {
    // Fail fast: never substitute a wrong-return claim and never infer the parcel condition.
    const issueLabel = resolveMeeshoIssueLabel(this.job.claim.marketplaceIssueCode)
    if (!issueLabel) {
      return {
        success: false,
        stage: "manual_intervention_required",
        manualActionReason: `Claim issue "${this.job.claim.marketplaceIssueCode || "missing"}" has no verified Meesho portal category. An operator must pick the category by hand; the bot will not substitute a wrong-return claim.`,
      }
    }
    const packetState = resolveMeeshoPacketLabel(this.job.claim.packetState)
    if (!packetState) {
      return {
        success: false,
        stage: "manual_intervention_required",
        manualActionReason: `Parcel condition is "${this.job.claim.packetState || "unknown"}", not a verified Intact/Tampered observation. An operator must confirm the shipment condition before Meesho filing.`,
      }
    }
    const subOrderId = (this.job.claim.subOrderId || this.job.claim.orderNumber || "").trim()
    if (subOrderId.includes(",")) {
      return {
        success: false,
        stage: "manual_intervention_required",
        checkpoint: "multiple_sub_orders",
        manualActionReason: `This scan has issues on more than one sub-order (${subOrderId}). Meesho takes one sub-order per ticket, so an operator must file each one by hand; the bot will not pick one.`,
      }
    }
    // Only the description a person wrote or approved is typed; the bot never writes one from a template.
    const description = (this.job.claim.claimDescription || this.job.claim.claimContent || "").trim()
    if (!description) {
      return {
        success: false,
        stage: "manual_intervention_required",
        checkpoint: "description_missing",
        manualActionReason: "This claim has no description. An operator must write what was observed before Meesho filing; the bot will not invent one.",
      }
    }
    const portalLoginUrl = resolvePortalLoginUrl("Meesho", this.job.portalUrl)
    logger.info(`Starting Meesho claim automation for Job #${this.job.jobId} (Sub-Order: ${this.job.claim.subOrderId}, Action: ${action})...`)

    const hasSavedCreds = Boolean(this.job.credentials.username && this.job.credentials.password)
    const login = await completePortalLogin(this.browser, {
      marketplace: "Meesho",
      portalUrl: portalLoginUrl,
      username: this.job.credentials.username,
      password: this.job.credentials.password,
      failFastOnManualPrompt: true,
      waitMs: hasSavedCreds ? 25000 : 8000,
    })
    if (!login.ok) {
      const loginScreenshot = path.join(this.workDir, `login-required-job-${this.job.jobId}.png`)
      await this.browser.captureScreenshot(loginScreenshot)
      return {
        success: false,
        stage: "manual_intervention_required",
        screenshotPath: loginScreenshot,
        loginRequired: login.loginRequired !== false,
        checkpoint: "login_required",
        manualActionReason: login.message,
      }
    }

    await this.reportCheckpoint("portal_authenticated", "Signed in to Meesho Supplier Panel.")
    logger.info("Opening the Meesho Support page for this seller...")
    const panelUrl = await this.browser.evaluate<string>(`window.location.href`)
    const slug = panelUrl.match(/\/(?:growth|experience)\/([^/]+)/)?.[1]
    if (!slug) {
      const blockedScreenshot = path.join(this.workDir, `support-missing-job-${this.job.jobId}.png`)
      await this.browser.captureScreenshot(blockedScreenshot)
      const hasPassword = await this.browser.evaluate<boolean>(`Boolean(document.querySelector('input[type="password"], input[name="password"]'))`).catch(() => false)
      const sessionLost = !isPortalLoggedIn("Meesho", panelUrl, "", hasPassword)
      return {
        success: false,
        stage: "manual_intervention_required",
        screenshotPath: blockedScreenshot,
        ...(sessionLost ? { loginRequired: true } : {}),
        checkpoint: "support_slug_missing",
        manualActionReason: sessionLost
          ? "Meesho session expired. Log in to Meesho in the Browsers tab and the claim will continue automatically."
          : "Meesho is signed in, but the seller panel address was not found. Open Support in the browser, then run this claim again.",
      }
    }
    const supportUrl = `https://supplier.meesho.com/panel/v3/new/experience/${slug}/support`
    await this.browser.navigate(supportUrl)
    await this.waitForContent()
    const { ids: ticketsBefore, rows: ticketRows } = await this.readSupportTicketsSnapshot(2500)
    logger.info(`Meesho shows ${ticketsBefore.length} recent tickets before this claim.`)

    // F7: an already-filed claim for this order must not be filed again. The
    // support table names the order reference next to its ticket; order/AWB
    // digit runs are excluded from the ticket candidates so they are never
    // mistaken for a filed ticket.
    const alreadyFiled = findExistingTicketForOrder(ticketRows, [
      this.job.claim.subOrderId,
      this.job.claim.orderNumber,
      this.job.claim.trackingId,
      this.job.claim.packetId,
    ])
    if (alreadyFiled) {
      logger.warn(`Meesho already shows ticket ${alreadyFiled} for this order; not filing again.`)
      // Recorded on its own only when the row names this exact sub-order: a sibling item's ticket must not land on this claim.
      const exactSubOrder = ticketRowNamesSubOrder(ticketRows, alreadyFiled, this.job.claim.subOrderId)
      // An account that needs approval records a ticket only from an approved (submitting) run, as on Flipkart.
      if (!exactSubOrder || (action === "prepare" && this.job.requireApprovalBeforeSubmit)) {
        return {
          success: false,
          stage: "manual_intervention_required",
          checkpoint: "duplicate_ticket_found",
          manualActionReason: exactSubOrder
            ? `Meesho already shows ticket ${alreadyFiled} for this order. Approve this job to record it, or record the ticket by hand; it will not be filed again.`
            : `Meesho already shows ticket ${alreadyFiled} for this order. Verify on the portal instead of filing again.`,
        }
      }
      // An earlier run that filed it but could not report back, or a ticket raised by hand: record it, never refile.
      const shot = path.join(this.workDir, `recovered-meesho-${this.job.jobId}.png`)
      await this.browser.captureScreenshot(shot)
      await this.reportCheckpoint("ticket_extracted", `Ticket ${alreadyFiled} was already on Meesho's Support list for this order; recorded without filing again.`)
      return { success: true, stage: "completed", marketplaceClaimId: alreadyFiled, screenshotPath: shot, checkpoint: "ticket_recovered" }
    }

    logger.info(`Selecting issue category: ${issueLabel}...`)
    let openedIssue = false
    const issueOpen = async () => {
      const href = await this.browser.evaluate<string>(`window.location.href`)
      const raiseVisible = await this.browser.evaluate<boolean>(
        `Array.from(document.querySelectorAll('button, a, div, span')).some((el) => (el.textContent || '').trim() === 'Raise a Ticket' && el.getBoundingClientRect().width > 0)`,
      )
      return (href.includes("/support/1/") && !href.endsWith("/support/1") && !href.endsWith("/support/1/")) || Boolean(raiseVisible)
    }

    openedIssue = await issueOpen()
    if (!openedIssue) {
      // Determine return type (Courier Return / RTO vs Customer Return)
      const isWrongBarcodeRto = this.job.claim.marketplaceIssueCode === "wrong_barcode_rto"
      const rawReturnType = (this.job.claim.returnType || "").trim()
      const isRto = isWrongBarcodeRto || /rto|courier/i.test(rawReturnType)
      const isCustomerReturn = !isRto && /customer/i.test(rawReturnType)

      if (!isRto && !isCustomerReturn) {
        return {
          success: false,
          stage: "manual_intervention_required",
          manualActionReason: `Return type for claim ${this.job.claimId} is unverified ("${rawReturnType || "unspecified"}"). Operator review is required to select between Customer Return and Courier Return / RTO before filing.`,
        }
      }

      // Enforce navigation to Returns / RTO category (/support/1)
      const currentUrl = await this.browser.evaluate<string>(`window.location.href`).catch(() => "")
      if (!currentUrl.includes("/support/1")) {
        logger.info(`Opening Returns / RTO category (/support/1)...`)
        const returnsCategoryUrl = `https://supplier.meesho.com/panel/v3/new/experience/${slug}/support/1`
        await this.browser.navigate(returnsCategoryUrl)
        await this.waitForContent()
        await this.delay(1500)
      }

      const tryOpenIssueInCurrentTab = async (attempts: number): Promise<void> => {
        for (let attempt = 0; attempt < attempts && !openedIssue; attempt++) {
          if (attempt % 2 === 0) {
            await this.browser.clickVisibleLabel(issueLabel)
          } else {
            const dom = await this.browser.clickLabelInDom(issueLabel)
            await this.delay(1500)
            if (dom.href && !(await issueOpen())) {
              await this.browser.navigate(dom.href)
              await this.waitForContent()
            }
          }
          await this.delay(1500)
          openedIssue = await issueOpen()
        }
      }

      const selectSubcategoryTab = async (tabs: readonly string[], label: string): Promise<void> => {
        logger.info(`Return type is ${label}. Selecting ${label} subcategory...`)
        for (const tab of tabs) {
          const clicked = await this.browser.clickVisibleLabel(tab)
          if (clicked) {
            await this.delay(1000)
            break
          }
        }
      }

      // Check for subcategory tabs (Customer Return vs Courier Return / RTO)
      if (isRto) {
        await selectSubcategoryTab(["Courier Return", "Courier Return (RTO)", "RTO", "RTO Returns"], "Courier Return / RTO")
      } else {
        await selectSubcategoryTab(["Customer Return", "Customer Returns"], "Customer Return")
      }

      await tryOpenIssueInCurrentTab(6)

      // Legacy RTO claims marked with a Customer Return issue code (e.g. "wrong_return")
      // live on Meesho's Customer Return tab rather than Courier Return; retry that tab
      // with the exact same issueLabel without substituting another issue code.
      const isCustomerCategoryCode = ["wrong_return", "missing_items", "damaged_return", "used_product"].includes(
        this.job.claim.marketplaceIssueCode,
      )
      if (!openedIssue && isRto && isCustomerCategoryCode) {
        await selectSubcategoryTab(["Customer Return", "Customer Returns"], "Customer Return")
        await tryOpenIssueInCurrentTab(4)
      }

      if (!openedIssue) {
        const pickedByAi = await this.tryAiControlFallback(
          "select_issue_category",
          `Open issue category matching "${issueLabel}"`,
          'button, a, [role="button"], [role="listitem"], [role="tab"]',
        )
        if (pickedByAi) {
          await this.delay(1500)
          openedIssue = await issueOpen()
        }
      }
    }
    if (!openedIssue) {
      const href = await this.browser.evaluate<string>(`window.location.href`)
      const rtoHint =
        /rto|courier/i.test(this.job.claim.returnType || "") && this.job.claim.marketplaceIssueCode === "wrong_return"
          ? " Note: this RTO claim still carries Customer Return issue 'wrong_return' (verify if it needs 'wrong_barcode_rto')."
          : ""
      return {
        success: false,
        stage: "manual_intervention_required",
        checkpoint: "category_open_failed",
        manualActionReason: `The Meesho issue page for "${issueLabel}" did not open (page: ${href}). An operator must navigate to the right category by hand.${rtoHint}`,
      }
    }

    await this.reportCheckpoint("category_opened", `Opened Meesho issue category: ${issueLabel}.`)
    logger.info("Clicking 'Raise a Ticket'...")
    let openedForm = false
    const subOrderInputSelector = 'input[placeholder*="Sub Order" i], input[placeholder*="suborder" i], input[name*="suborder" i], input[name*="sub_order" i], input[id*="suborder" i], input[id*="sub_order" i]'
    for (let attempt = 0; attempt < 6 && !openedForm; attempt++) {
      if (attempt % 2 === 0) {
        await this.browser.clickVisibleLabel("Raise a Ticket")
      } else {
        await this.browser.clickLabelInDom("Raise a Ticket")
      }
      await this.delay(1500)
      openedForm = await this.browser.evaluate<boolean>(`Boolean(document.querySelector(${JSON.stringify(subOrderInputSelector)}))`)
    }
    if (!openedForm) {
      const clickedRaiseByAi = await this.tryAiControlFallback("open_raise_ticket_form", 'Button or link that opens the "Raise a Ticket" claim form', 'button, a, [role="button"]')
      if (clickedRaiseByAi) {
        await this.delay(1500)
        openedForm = await this.browser.evaluate<boolean>(`Boolean(document.querySelector(${JSON.stringify(subOrderInputSelector)}))`)
      }
    }
    if (!openedForm) {
      return {
        success: false,
        stage: "manual_intervention_required",
        checkpoint: "raise_ticket_form_missing",
        manualActionReason: "The Meesho Raise a Ticket form did not open. An operator must open it in the browser window, then run this claim again.",
      }
    }

    // Step 6: Fill the Claim Form
    logger.info(`Filling claim details for Sub-Order: ${subOrderId}...`)

    // Sub-order ID / Order ID input
    const hasSubOrderInput = await this.waitForSelector(subOrderInputSelector, 12000)
    if (!hasSubOrderInput) {
      const blockedScreenshot = path.join(this.workDir, `login-required-job-${this.job.jobId}.png`)
      await this.browser.captureScreenshot(blockedScreenshot)
      return {
        success: false,
        stage: "manual_intervention_required",
        screenshotPath: blockedScreenshot,
        manualActionReason: "Meesho claim form is not open. Finish the supplier login in the browser window, then run this claim again.",
      }
    }

    await this.humanType(subOrderInputSelector, subOrderId)
    await this.delay(1000)

    if (this.job.claim.trackingId) {
      const awbSelector = 'input[placeholder*="AWB" i], input[name*="awb" i], input[id*="awb" i]'
      const hasAwb = await this.browser.evaluate<boolean>(`Boolean(document.querySelector(${JSON.stringify(awbSelector)}))`)
      if (hasAwb) {
        await this.humanType(awbSelector, this.job.claim.trackingId)
        await this.delay(1000)
      }
    }
    if (this.job.claim.packetId) {
      const packetSelector = 'input[placeholder*="Packet" i], input[name*="packet" i], input[id*="packet" i]'
      const hasPacket = await this.browser.evaluate<boolean>(`Boolean(document.querySelector(${JSON.stringify(packetSelector)}))`)
      if (hasPacket) {
        await this.humanType(packetSelector, this.job.claim.packetId)
        await this.delay(1000)
      }
    }

    await this.browser.evaluate(`
      (() => {
        const btns = Array.from(document.querySelectorAll('button'));
        const chk = btns.find((b) => {
          const t = (b.textContent || '').trim().toLowerCase();
          return t === 'check' || t === 'verify' || t === 'search';
        });
        if (chk) chk.click();
      })()
    `)
    await this.delay(1500)

    // Meesho checks the AWB against its packaging policy and shows "not eligible" under the field. Such an order is
    // never claimed: it is kept for manual review and the bot moves on.
    const ineligible = await this.readIneligibleMessage()
    if (typeof ineligible === "string" && ineligible.trim()) {
      const shot = path.join(this.workDir, `not-eligible-job-${this.job.jobId}.png`)
      await this.browser.captureScreenshot(shot)
      logger.warn(`Meesho says this order is not eligible for a claim: ${ineligible}`)
      return {
        success: false,
        stage: "not_eligible",
        screenshotPath: shot,
        manualActionReason: `Not eligible on Meesho: ${ineligible.trim().slice(0, 400)}`,
      }
    }

    // Broader pre-submit skip scan (ported from the legacy filer): delivered
    // returns, existing tickets and eligibility windows also block filing, and
    // Meesho does not always style them as the red "not eligible" error above.
    const earlyBlocker = await this.readEarlyBlockerMessage()
    if (typeof earlyBlocker === "string" && earlyBlocker.trim()) {
      const shot = path.join(this.workDir, `not-eligible-job-${this.job.jobId}.png`)
      await this.browser.captureScreenshot(shot)
      logger.warn(`Meesho blocks filing before submit: ${earlyBlocker}`)
      return {
        success: false,
        stage: "not_eligible",
        screenshotPath: shot,
        manualActionReason: `Not eligible on Meesho: ${earlyBlocker.trim().slice(0, 400)}`,
      }
    }

    // Packet condition: Meesho uses a listbox dropdown labelled "State of the packet". packetState is the verified claim condition (fail-fast above).
    let packetSelected = false
    for (let attempt = 0; attempt < 3 && !packetSelected; attempt++) {
      packetSelected = await this.browser.evaluate<boolean>(`
        (async () => {
          const wanted = ${JSON.stringify(packetState)}.toLowerCase();
          const label = Array.from(document.querySelectorAll('label')).find((el) => /state of the packet/i.test(el.textContent || ''));
          const scope = label && (label.closest('div[class*="field"], div[class*="form"], div[class*="item"], div, section') || label.parentElement);
          const button = scope && (scope.querySelector('button[aria-haspopup="listbox"], button[aria-expanded], [role="combobox"]') || scope.querySelector('button'));
          if (!button) return false;
          if ((button.textContent || '').trim().toLowerCase() === wanted) return true;
          button.scrollIntoView({ block: 'center' });
          if (button.getAttribute('aria-expanded') !== 'true') button.click();
          await new Promise((resolve) => setTimeout(resolve, 700));
          const option = Array.from(document.querySelectorAll('[role="option"], li'))
            .find((el) => (el.textContent || '').trim().toLowerCase() === wanted);
          if (!option) return false;
          option.click();
          await new Promise((resolve) => setTimeout(resolve, 500));
          return (button.textContent || '').trim().toLowerCase() === wanted;
        })()
      `)
      if (!packetSelected) await this.delay(1000)
    }
    if (!packetSelected) {
      const shot = path.join(this.workDir, `packet-state-job-${this.job.jobId}.png`)
      await this.browser.captureScreenshot(shot)
      logger.warn(`Could not select packet state '${packetState}' on the Meesho form.`)
      return {
        success: false,
        stage: "manual_intervention_required",
        checkpoint: "packet_state_unselected",
        screenshotPath: shot,
        manualActionReason: `Meesho did not accept packet state "${packetState}". Pick Intact or Tampered in the open browser, then run this claim again.`,
      }
    }
    logger.info(`Selected packet state: ${packetState}.`)

    // Callback Number (ported from the legacy filer): an empty callback field can
    // keep the portal's Submit disabled, stalling an otherwise valid claim. The
    // fill is best-effort from an optional bundle value only — the bot never
    // invents a number. `callbackNumber` is additive and optional: when the
    // server does not thread it yet, this step skips silently.
    const callbackClaim = this.job.claim as { callbackNumber?: unknown }
    const callbackNumber = typeof callbackClaim.callbackNumber === "string" ? callbackClaim.callbackNumber.trim() : ""
    if (callbackNumber) {
      const callbackSelector = 'input[placeholder*="callback" i], input[placeholder*="phone" i], input[placeholder*="mobile" i]'
      const callbackFilled = await this.browser.evaluate<boolean>(`
        (() => {
          const input = Array.from(document.querySelectorAll(${JSON.stringify(callbackSelector)}))
            .find((el) => el.getBoundingClientRect().width > 0 && !el.disabled && el.type !== 'hidden');
          if (!input) return false;
          input.scrollIntoView({ block: 'center' });
          const descriptor = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value');
          if (descriptor && descriptor.set) descriptor.set.call(input, ${JSON.stringify(callbackNumber)});
          else input.value = ${JSON.stringify(callbackNumber)};
          input.dispatchEvent(new Event('input', { bubbles: true }));
          input.dispatchEvent(new Event('change', { bubbles: true }));
          return true;
        })()
      `).catch(() => false)
      if (callbackFilled) {
        logger.info("Filled the Meesho Callback Number field from the claim bundle.")
        await this.delay(500)
      } else {
        logger.info("Meesho Callback Number field is not visible on this form; skipping it.")
      }
    } else {
      logger.info("No callback number in the execution bundle; the Meesho callback field is left untouched.")
    }

    // Barcode / Flyer ID if present
    const flyerId = this.job.claim.packetId || this.job.claim.trackingId
    if (flyerId) {
      const flyerSelector = 'input[placeholder*="flyer" i], input[placeholder*="barcode" i], input[name*="flyer" i], input[name*="barcode" i]'
      const hasFlyer = await this.browser.evaluate<boolean>(`Boolean(document.querySelector(${JSON.stringify(flyerSelector)}))`)
      if (hasFlyer) {
        await this.humanType(flyerSelector, flyerId)
        await this.delay(500)
      }
    }

    await this.reportCheckpoint("details_filled", "Filled Sub Order, AWB, Packet ID, and Packet State.")

    // Evidence Media Upload (Images & Video)
    const allFiles = Array.from(this.evidenceFilesMap.values()).flat()
    if (!allFiles.length) {
      const shot = path.join(this.workDir, `no-evidence-job-${this.job.jobId}.png`)
      await this.browser.captureScreenshot(shot)
      return {
        success: false,
        stage: "manual_intervention_required",
        screenshotPath: shot,
        manualActionReason: "No evidence files were downloaded for this claim. Nothing was filed on Meesho; re-run after the evidence syncs.",
      }
    }
    const imageFiles = allFiles.filter((f) => /\.(jpe?g|png|webp)$/i.test(f))
    const videoFiles = allFiles.filter((f) => /\.(mp4|webm|mov)$/i.test(f))
    const inputIds = await this.browser.evaluate<string[]>(`Array.from(document.querySelectorAll('input[type="file"]')).map((el) => el.id).filter(Boolean)`)
    const attachedFiles = new Set<string>()
    const verifications: MeeshoUploadVerification[] = []
    logger.info(`Attaching evidence to ${inputIds.length} Meesho upload boxes with portal-ack verification.`)
    for (let index = 0; index < inputIds.length; index++) {
      const rawId = inputIds[index]
      const id = rawId.toLowerCase()
      const field = resolveMeeshoUploadField(rawId)
      // Keep the previous fallback mapping for unknown boxes: prefer the
      // field-mapped evidence, else an unused image, so no box is skipped silently.
      const chosen = field === "unboxing_video"
        ? (this.evidenceFilesMap.get("unboxing_video") || videoFiles)
        : field === "reverse_waybill"
          ? (this.evidenceFilesMap.get("reverse_waybill") || imageFiles.filter((file) => file.toLowerCase().includes("waybill")))
          : field === "product_images"
            ? (this.evidenceFilesMap.get("product_images") || (this.job.claim.marketplaceIssueCode === "missing_items" ? (this.evidenceFilesMap.get("attachments") || imageFiles) : imageFiles.filter((file) => file.toLowerCase().includes("product"))))
            : field === "barcode_image"
              ? (this.evidenceFilesMap.get("barcode_image") || imageFiles.filter((file) => file.toLowerCase().includes("barcode")))
              : field === "attachments"
                ? (this.evidenceFilesMap.get("attachments") || imageFiles.filter((file) => !attachedFiles.has(file)).slice(0, 1))
                : id.includes("video")
                  ? (this.evidenceFilesMap.get("unboxing_video") || videoFiles)
                  : id.includes("waybill") || id.includes("reverse")
                    ? (this.evidenceFilesMap.get("reverse_waybill") || imageFiles.filter((file) => file.toLowerCase().includes("waybill")))
                    : id.includes("product")
                      ? (this.evidenceFilesMap.get("product_images") || imageFiles.filter((file) => file.toLowerCase().includes("product")))
                      : id.includes("barcode")
                        ? (this.evidenceFilesMap.get("barcode_image") || imageFiles.filter((file) => file.toLowerCase().includes("barcode")))
                        : imageFiles.filter((file) => !attachedFiles.has(file)).slice(0, 1)
      const fail = (reason: string, portalAck = false): void => {
        verifications.push({ inputId: rawId, field: field ?? "unknown", ok: false, reason, attachedCount: 0, portalAck })
        logger.warn(`Meesho upload unverified on #${rawId} (${field ?? "unknown"}): ${reason}.`)
      }
      if (!chosen.length) {
        if (field === "attachments" || field === "barcode_image") {
          logger.info(`Optional upload box #${rawId} (${field}) skipped (no extra files).`)
          continue
        }
        // No evidence mapped to this mandatory box: do not guess and do not retry blindly.
        fail("no evidence file mapped to this upload box")
        continue
      }
      // Unpacking-video gate (ported from the legacy filer): Meesho accepts only
      // .mp4 up to 23 MB in the video box. An oversized or wrong-format video
      // would pass the generic local check and then fail portal ack every time,
      // so it is stopped here — before any attachment attempt, never retried.
      // Mirrors the two evidence branches below that can pick video files.
      const isVideoBox = field === "unboxing_video" || (field === null && id.includes("video"))
      if (isVideoBox) {
        let gateFailure: { f: string; reason: string } | null = null
        for (const f of chosen) {
          let sizeBytes = 0
          try {
            sizeBytes = fs.statSync(f).size
          } catch {
            sizeBytes = 0 // missing file: the generic local pre-flight below reports it
          }
          const gate = validateMeeshoVideoForUpload(f, sizeBytes)
          if (!gate.ok) {
            gateFailure = { f, reason: gate.reason }
            break
          }
        }
        if (gateFailure) {
          fail(`unpacking video rejected before upload (${path.basename(gateFailure.f)}): ${gateFailure.reason}`)
          continue
        }
      }
      // Local pre-flight: correct file, exists, MIME/size accepted.
      const localBad = chosen.map((f) => ({ f, check: checkMeeshoEvidenceFileLocal(f) })).find((c) => !c.check.ok)
      if (localBad) {
        fail(`local file rejected for ${localBad.f}: ${localBad.check.reason}`)
        continue
      }
      // Single attach attempt: no blind repeats when the outcome is uncertain.
      const attached = await this.uploadFiles(`#${rawId}`, chosen)
      if (!attached) {
        fail("DOM.setFileInputFiles rejected the files")
        continue
      }
      chosen.forEach((file) => attachedFiles.add(file))
      logger.info(`Attached ${chosen.length} file(s) to ${rawId}; verifying portal acknowledgement…`)
      let ack: { files: number; ack: boolean; error: string } = { files: 0, ack: false, error: "no acknowledgement yet" }
      const expectedBasenames = JSON.stringify(chosen.map((f) => path.basename(f).toLowerCase()))
      const ackMaxPolls = isVideoBox ? 16 : 8
      for (let poll = 0; poll < ackMaxPolls; poll++) {
        await this.delay(poll === 0 ? 900 : 750)
        // Portal acknowledgement: visible confirmation near the input (uploaded file
        // name, thumbnail/preview element, or uploaded chip) with no error text.
        // `files.length` alone never counts because setFileInputFiles populates it
        // even before (or even if) the portal uploads the asset.
        ack = await this.browser.evaluate<{ files: number; ack: boolean; error: string }>(`
          (() => {
            const input = document.querySelector(${JSON.stringify(`#${rawId}`)});
            if (!input) return { files: 0, ack: false, error: 'input gone after upload' };
            const files = input.files ? input.files.length : 0;
            const scope = (input.closest('div, section, li, td') || input.parentElement || document.body);
            const text = ((scope && scope.innerText) || '').slice(0, 2000);
            const loweredText = text.toLowerCase();
            const expectedNames = ${expectedBasenames};
            const hasChosenName = expectedNames.some((n) => n && loweredText.includes(n));
            const hasName = hasChosenName || /[^\\s/.\\\\]+\\.(jpe?g|png|webp|mp4|webm|mov)\\b/i.test(text);
            const hasChip = /\\b(?:uploaded|attached|successfully|upload\\s*complete|remove\\s*file)\\b/i.test(text);
            const hasThumb = Boolean(scope && scope.querySelector && scope.querySelector('img[src], video[src], video, canvas'));
            const errEl = scope ? Array.from(scope.querySelectorAll('*')).find((el) => el.childElementCount === 0 && /error|failed|invalid|exceed|limit|required/i.test(el.textContent || '') && (el.textContent || '').trim().length > 8) : null;
            const error = errEl ? (errEl.textContent || '').trim().slice(0, 200) : '';
            return { files, ack: Boolean((hasName || hasChip || hasThumb) && !error), error };
          })()
        `).catch(() => ({ files: 0, ack: false, error: "ack read failed" }))
        if (ack.error || ack.ack) break
      }
      if (ack.error) {
        verifications.push({ inputId: rawId, field: field ?? "unknown", ok: false, reason: `portal reports: ${ack.error}`, attachedCount: ack.files, portalAck: false })
        logger.warn(`Meesho upload rejected on #${rawId}: ${ack.error}.`)
        continue
      }
      if (!ack.ack) {
        fail(`no portal acknowledgement (files=${ack.files}, no file name/thumbnail/success chip nearby)`, false)
        continue
      }
      verifications.push({ inputId: rawId, field: field ?? "unknown", ok: true, reason: "portal acknowledged attachment", attachedCount: ack.files, portalAck: true })
      logger.info(`Verified #${rawId} (${field ?? "unknown"}): portal acknowledged the attachment.`)
      await this.delay(300)
    }
    const failures = verifications.filter((v) => !v.ok)
    if (failures.length) {
      // Mandatory attachments unverified: never report `prepared`. Keep the
      // browser open (manual_intervention_required holds it) for operator recovery.
      const shot = path.join(this.workDir, `upload-unverified-job-${this.job.jobId}.png`)
      await this.browser.captureScreenshot(shot)
      const summary = summarizeMeeshoUploadFailures(failures)
      const verified = verifications.filter((v) => v.ok).length
      logger.warn(`Meesho evidence unverified (${failures.length}/${verifications.length} boxes): ${summary}.`)
      return {
        success: false,
        stage: "manual_intervention_required",
        screenshotPath: shot,
        manualActionReason: `Meesho did not acknowledge ${failures.length} mandatory attachment(s) (${verified}/${verifications.length} verified). Failed: ${summary}. Finish the uploads in the open browser, then run this claim again — nothing was filed.`,
      }
    }
    if (!verifications.length) {
      const shot = path.join(this.workDir, `no-upload-boxes-job-${this.job.jobId}.png`)
      await this.browser.captureScreenshot(shot)
      return {
        success: false,
        stage: "manual_intervention_required",
        screenshotPath: shot,
        manualActionReason: "Meesho showed no file-upload boxes on the claim form. Open the form in the browser, then run this claim again.",
      }
    }

    await this.reportCheckpoint("evidence_uploaded", `Verified ${verifications.length} evidence upload(s) on Meesho form.`)

    if (description) {
      const descReady = await this.browser.evaluate<boolean>(`
        (() => {
          const areas = Array.from(document.querySelectorAll('textarea'));
          // Visibility filter (ported from the legacy filer): hidden template
          // textareas must not swallow the description. Fall back to the last
          // textarea only when none is visible.
          const isVisible = (el) => el.offsetParent !== null
            && el.getAttribute('aria-hidden') !== 'true'
            && el.getAttribute('tabindex') !== '-1';
          const visible = areas.filter(isVisible);
          const target = visible[visible.length - 1] || areas[areas.length - 1];
          if (!target) return false;
          target.id = 'return-claim-description';
          return true;
        })()
      `)
      if (descReady) {
        logger.info("Entering claim description...")
        await this.humanType("#return-claim-description", description)
        await this.delay(300)
      }
    }

    await this.reportCheckpoint("description_filled", "Entered dynamic claim description.")

    // Step 7: Capture Prepared Screenshot (safe no-op if surface hidden)
    const prepScreenshot = path.join(this.workDir, `prepared-meesho-job-${this.job.jobId}.png`)
    await this.browser.captureScreenshot(prepScreenshot)

    if (action === "prepare" && this.job.requireApprovalBeforeSubmit) {
      logger.info(`Meesho claim prepared. Waiting for user approval on Return App before submission (Job #${this.job.jobId}).`)
      return {
        success: true,
        stage: "prepared",
        screenshotPath: prepScreenshot,
      }
    }

    // Step 8: Final Submission
    const submitDisabledJs = `(() => {
      const candidates = Array.from(document.querySelectorAll('button, a, [role="button"], input[type="submit"]'));
      const btn = candidates.find((el) => {
        const text = (el instanceof HTMLInputElement ? el.value : (el.textContent || '')).trim();
        return text === 'Submit';
      });
      if (!btn) return false;
      return Boolean(btn.disabled || btn.getAttribute('aria-disabled') === 'true' || btn.classList.contains('disabled'));
    })()`
    const waitStarted = Date.now()
    while ((await this.browser.evaluate<boolean>(submitDisabledJs)) && Date.now() - waitStarted < 20000) {
      await this.delay(1000)
    }
    if (await this.browser.evaluate<boolean>(submitDisabledJs)) {
      const emptyFields = await this.browser.evaluate<string[]>(`
        Array.from(document.querySelectorAll('input[type="text"], textarea'))
          .filter((el) => !el.value)
          .map((el) => el.placeholder || el.id || el.tagName.toLowerCase())
      `)
      const fieldErrors = await this.browser.evaluate<string[]>(`
        Array.from(document.querySelectorAll('*'))
          .filter((el) => el.childElementCount === 0 && el.getBoundingClientRect().width > 0)
          .filter((el) => /error/i.test(String(el.className || '')) || /not eligible|invalid|is required/i.test(el.textContent || ''))
          .map((el) => (el.textContent || '').trim().replace(/\\s+/g, ' '))
          .filter((text) => text.length > 8)
          .slice(0, 3)
      `)
      const disabledShot = path.join(this.workDir, `submit-disabled-job-${this.job.jobId}.png`)
      await this.browser.captureScreenshot(disabledShot)
      const meeshoSays = Array.isArray(fieldErrors) ? fieldErrors.join(" | ") : ""
      const emptyList = Array.isArray(emptyFields) ? emptyFields.join(", ") : "none found"
      logger.warn(`Meesho kept Submit disabled. ${meeshoSays ? `Meesho says: ${meeshoSays}` : `Empty fields: ${emptyList}`}`)
      if (detectMeeshoEarlyBlocker(meeshoSays)) {
        return {
          success: false,
          stage: "not_eligible",
          screenshotPath: disabledShot,
          manualActionReason: `Not eligible on Meesho: ${meeshoSays.slice(0, 400)}`,
        }
      }
      return {
        success: false,
        stage: "manual_intervention_required",
        screenshotPath: disabledShot,
        manualActionReason: meeshoSays
          ? `Meesho blocked this claim: ${meeshoSays.slice(0, 400)}`
          : `Meesho kept Submit disabled. Empty fields: ${emptyList}. Finish the form in the open browser.`,
      }
    }

    // The server records "submitting_clicked" before Submit is pressed: if this run stops after the click, the claim
    // goes to a person instead of being filed a second time. No record, no click.
    // An approved claim already holds the server's "submitting" lease, which the server sends to a person if the run
    // stops, so only an auto-submit run (no approval) must have this record before it may press Submit.
    const submitRecorded = await this.reportCheckpoint("submitting_clicked", "Pressing Submit on the Meesho form; a retry must not file it again.")
    if (action !== "submit" && !submitRecorded) {
      return {
        success: false,
        stage: "manual_intervention_required",
        checkpoint: "submit_not_recorded",
        screenshotPath: prepScreenshot,
        manualActionReason: "The server did not confirm the submit step, so Submit was not pressed. Retry this claim.",
      }
    }
    logger.info(`Submitting Meesho ticket (Job #${this.job.jobId})...`)
    let submitted = await this.browser.evaluate<boolean>(meeshoSubmitClickScript()).catch(() => false)

    if (!submitted) {
      submitted = await this.humanClick('button[type="submit"]')
    }
    if (!submitted) {
      submitted = await this.tryAiControlFallback("click_submit", "Primary Submit button for raising the support claim ticket", 'button, [role="button"], input[type="submit"]')
    }
    if (!submitted) {
      return {
        success: false,
        stage: "manual_intervention_required",
        checkpoint: "submit_button_missing",
        screenshotPath: prepScreenshot,
        manualActionReason: "Meesho did not submit the claim. Finish the form in the open browser, then run this claim again.",
      }
    }

    await this.reportCheckpoint("submitting_clicked", "Clicked Submit on Meesho form; waiting for Ticket ID confirmation.")
    await this.delay(1500)

    const formErrors = await this.browser.evaluate<string[]>(`
      Array.from(document.querySelectorAll('*'))
        .filter((el) => el.childElementCount === 0 && el.getBoundingClientRect().width > 0)
        .map((el) => (el.textContent || '').trim())
        .filter((text) => text.length > 8 && text.length < 140 && /required|invalid|please|error|failed|exceed|limit/i.test(text))
        .slice(0, 8)
    `)
    if (formErrors.length) logger.warn(`Meesho form messages after Submit: ${formErrors.join(" | ")}`)

    // Extract Ticket ID BEFORE taking the post-submit screenshot so an OS window surface error
    // can never drop a confirmed ticket ID after Submit was already clicked.
    const known = new Set(ticketsBefore)
    for (const value of [this.job.claim.subOrderId, this.job.claim.orderNumber, this.job.claim.trackingId, this.job.claim.packetId]) {
      for (const digits of String(value || "").match(/\d{8,25}/g) || []) known.add(digits)
    }
    let extractedTicketId = ""
    const started = Date.now()
    while (!extractedTicketId && Date.now() - started < 16000) {
      const confirmation = await this.browser.evaluate<{ href: string; text: string }>(`
        ({
          href: window.location.href || '',
          text: (document.body && document.body.innerText) || ''
        })
      `).catch(() => ({ href: "", text: "" }))
      extractedTicketId = extractTicketIdFromConfirmation(confirmation.href, confirmation.text, known)
      if (!extractedTicketId) await this.delay(1000)
    }
    const formStillOpen = await this.browser.evaluate<boolean>(`Boolean(document.querySelector(${JSON.stringify(subOrderInputSelector)}))`).catch(() => false)
    const confScreenshot = path.join(this.workDir, `submitted-meesho-job-${this.job.jobId}.png`)
    if (formErrors.length && formStillOpen && !extractedTicketId) {
      await this.browser.captureScreenshot(confScreenshot)
      return {
        success: false,
        stage: "manual_intervention_required",
        checkpoint: "submit_form_errors",
        screenshotPath: confScreenshot,
        manualActionReason: `Meesho kept the claim form open with errors: ${formErrors.slice(0, 3).join(" | ").slice(0, 400)}`,
      }
    }
    if (!extractedTicketId && !formStillOpen) {
      await this.browser.navigate(supportUrl)
      await this.waitForContent()
      const { ids: after, rows: afterRows } = await this.readSupportTicketsSnapshot(6000)
      // Exact ticket ID matching: confirm the ticket row actually corresponds to this order/AWB
      const matchedByOrder = ticketForSubmittedClaim(afterRows, ticketsBefore, [
        this.job.claim.subOrderId,
        this.job.claim.orderNumber,
        this.job.claim.trackingId,
        this.job.claim.packetId,
      ], this.job.claim.subOrderId)
      if (matchedByOrder) {
        extractedTicketId = matchedByOrder
      } else if (ticketsBefore.length === 0 && after.length === 1 && !known.has(after[0])) {
        // Zero-prior ticket account fallback: exactly 1 new ticket appeared on a clean account
        extractedTicketId = after[0]
      } else if (after.length > 0) {
        logger.warn(
          `Meesho shows tickets [${after.join(", ")}], but none matched order references ` +
          `[${[this.job.claim.subOrderId, this.job.claim.orderNumber, this.job.claim.trackingId].filter(Boolean).join(", ")}]. ` +
          `Refusing to associate unverified ticket ID.`
        )
      }
    }
    await this.browser.captureScreenshot(confScreenshot)

    if (!extractedTicketId) {
      return {
        success: false,
        stage: "manual_intervention_required",
        checkpoint: "ticket_id_missing",
        screenshotPath: confScreenshot,
        manualActionReason: formErrors.length
          ? `Meesho did not raise the ticket: ${formErrors.slice(0, 3).join(" | ")}`
          : "Meesho form closed but no ticket matching this order/AWB was verified on the portal. Check the open browser or My Tickets before retrying.",
      }
    }

    await this.reportCheckpoint("ticket_extracted", `Ticket raised on Meesho: ${extractedTicketId}`)
    logger.info(`Meesho claim submitted. Ticket ID: ${extractedTicketId}`)

    return {
      success: true,
      stage: "completed",
      checkpoint: "ticket_extracted",
      marketplaceClaimId: extractedTicketId,
      screenshotPath: confScreenshot,
    }
  }

  /** Meesho's "not eligible" message under a form field, waiting briefly for its AWB check. Empty when there is none. */
  private async readIneligibleMessage(): Promise<string> {
    for (let attempt = 0; attempt < 3; attempt++) {
      const message = await this.browser.evaluate<string>(`
        (() => {
          const isErrorStyled = (el) => {
            if (/error/i.test(String(el.className || '')) || /error/i.test(String((el.parentElement && el.parentElement.className) || ''))) return true;
            const m = getComputedStyle(el).color.match(/\\d+/g);
            return Boolean(m && Number(m[0]) > 170 && Number(m[1]) < 110 && Number(m[2]) < 110);
          };
          const hit = Array.from(document.querySelectorAll('*'))
            .filter((el) => el.childElementCount === 0 && el.getBoundingClientRect().width > 0)
            .find((el) => /not eligible/i.test(el.textContent || '') && (el.textContent || '').length < 600 && isErrorStyled(el));
          return hit ? (hit.textContent || '').trim().replace(/\\s+/g, ' ') : '';
        })()
      `).catch(() => "")
      if (typeof message === "string" && message.trim()) return message.trim()
      if (attempt < 2) await this.delay(1000)
    }
    return ""
  }

  /**
   * Broader pre-submit skip scan: collects short visible leaf texts from the page
   * and returns the first one matching detectMeeshoEarlyBlocker. Empty when the
   * portal shows none of the skip messages. Single-shot: the AWB check above has
   * already settled the page.
   */
  private async readEarlyBlockerMessage(): Promise<string> {
    const texts = await this.browser.evaluate<string[]>(`
      Array.from(document.querySelectorAll('body *'))
        .filter((el) => el.childElementCount === 0 && el.getBoundingClientRect().width > 0)
        .map((el) => (el.textContent || '').trim().replace(/\\s+/g, ' '))
        .filter((text) => text.length > 12 && text.length < 300)
        .slice(0, 60)
    `).catch(() => [])
    if (!Array.isArray(texts)) return ""
    for (const text of texts) {
      const blocker = detectMeeshoEarlyBlocker(text)
      if (blocker) return blocker
    }
    return ""
  }

  /**
   * Checks the resolution and status of an existing Meesho support ticket.
   * PRIMARY: opens the per-ticket deep link (the operator's legacy meesho_tracker.py
   * approach) and classifies the ticket page text deterministically. FALLBACK: the
   * Support ticket table reader, which may open the ticket drawer for the rejection
   * reason. Any throw still resolves to supported:true with the error note.
   */
  async checkClaimStatus(marketplaceClaimId: string): Promise<ClaimStatusCheckResult> {
    const ticketId = (marketplaceClaimId || "").trim()
    if (!ticketId) return { supported: true, statusText: "", note: "Empty marketplace ticket reference; nothing to read." }
    try {
      let panelUrl = await this.browser.evaluate<string>(`window.location.href`)
      const panelAuth = await this.browser.evaluate<{ text: string; hasPassword: boolean }>(`
        ({ text: (document.body && document.body.innerText) || '', hasPassword: Boolean(document.querySelector('input[type="password"], input[name="password"]')) })
      `).catch(() => ({ text: "", hasPassword: false }))
      let slug = panelUrl.match(/\/(?:growth|experience)\/([^/]+)/)?.[1]
        || this.job.portalUrl.match(/\/(?:growth|experience)\/([^/]+)/)?.[1]
      if (!slug || !isPortalLoggedIn("Meesho", panelUrl, panelAuth.text, panelAuth.hasPassword)) {
        const login = await completePortalLogin(this.browser, {
          marketplace: "Meesho",
          portalUrl: "https://supplier.meesho.com/panel/v3/new/root/login",
          username: this.job.credentials?.username || "",
          password: this.job.credentials?.password || "",
          failFastOnManualPrompt: true,
          waitMs: 8000,
        })
        if (!login.ok) {
          return { supported: true, statusText: "", loginRequired: true, note: "Meesho session expired; sign in again to check ticket status." }
        }
        panelUrl = await this.browser.evaluate<string>(`window.location.href`)
        slug = panelUrl.match(/\/(?:growth|experience)\/([^/]+)/)?.[1] || slug
      }
      if (!slug) {
        return { supported: true, statusText: "", note: "Meesho panel address not found; open the supplier panel first." }
      }

      // PRIMARY read: the ticket page carries the full timeline, so rejection reasons
      // and approved amounts come from the page text itself — no drawer click needed.
      const page = await this.readTicketPage(ticketId, slug)
      // Already capped at TICKET_PAGE_TEXT_MAX_CHARS; the engine's AI check reads it only when the reading is unclear.
      const pageText = page.ok && page.text.length > 30 ? page.text : ""
      if (page.ok && page.text.length > 30) {
        const classification = classifyMeeshoTicketPageText(page.text)
        if (classification.normalizedStatus) {
          const safeId = ticketId.replace(/[^0-9a-z]+/gi, "")
          const shot = path.join(this.workDir, `ticket-page-${safeId}.png`)
          await this.browser.captureScreenshot(shot)
          let statusText = classification.statusText
          let resolutionNote = `Ticket ${ticketId} read from its Meesho ticket page.`
          let normalizedStatus: string | undefined = classification.normalizedStatus

          // Evaluate terminal resolution (approved / rejected) first before checking response demands
          if (classification.normalizedStatus === "rejected") {
            const res = extractMeeshoResolution(page.text)
            if (res.rejectionReason) {
              statusText = `${classification.statusText} | Reason: ${res.rejectionReason}`
              resolutionNote = `Rejected: ${res.rejectionReason}`
            } else {
              resolutionNote = `Ticket ${ticketId} rejected on its Meesho ticket page.`
            }
          } else if (classification.normalizedStatus === "approved" || classification.normalizedStatus === "paid") {
            const res = extractMeeshoResolution(page.text)
            if (res.approvedAmount) {
              statusText = `${classification.statusText} | Approved Amount: ₹${res.approvedAmount}`
              resolutionNote = `Claim approved for ₹${res.approvedAmount}.`
            }
          } else {
            // For non-terminal tickets, evaluate if Meesho demands response or additional proof (unboxing video, clear waybill, etc.)
            const demand = analyzeMeeshoFollowUpResponse(page.text, classification.statusText)
            if (demand.needsSellerResponse) {
              statusText = `Action Required: Demanded ${demand.responseType} (${demand.demandText}) | ${classification.statusText}`
              resolutionNote = `Action Required: Meesho demands ${demand.responseType} ("${demand.demandText}"). Seller response needed; ticket kept active.`
              normalizedStatus = "under_review"
            }
          }
          return {
            supported: true,
            statusText,
            normalizedStatus,
            screenshotPath: shot,
            note: resolutionNote,
            pageText,
          }
        }
        logger.info(`Ticket page for ${ticketId} gave no deterministic status; falling back to the Support table.`)
      } else {
        logger.info(`Ticket page read for ${ticketId} failed (ok=${page.ok}, ${page.text.length} chars); falling back to the Support table.`)
      }

      // FALLBACK read: Support ticket table (unchanged).
      await this.browser.navigate(`https://supplier.meesho.com/panel/v3/new/experience/${slug}/support`)
      await this.waitForContent()
      let parsed = await this.readTicketRow(ticketId)
      if (!parsed) {
        const myTickets = await this.browser.evaluate<boolean>(`
          (() => {
            const target = Array.from(document.querySelectorAll('a, button')).find((el) => /my tickets/i.test(el.textContent || ''));
            if (target && target.getBoundingClientRect().width > 0) { target.click(); return true; }
            return false;
          })()
        `)
        if (myTickets) {
          await this.delay(2500)
          parsed = await this.readTicketRow(ticketId)
        }
      }
      const safeId = ticketId.replace(/[^0-9a-z]+/gi, "")
      const shot = path.join(this.workDir, `ticket-status-${safeId}.png`)
      await this.browser.captureScreenshot(shot)
      if (!parsed) {
        const postAuth = await this.browser.evaluate<{ href: string; text: string; hasPassword: boolean }>(`
          ({ href: window.location.href || '', text: (document.body && document.body.innerText) || '', hasPassword: Boolean(document.querySelector('input[type="password"], input[name="password"]')) })
        `).catch(() => ({ href: "", text: "", hasPassword: false }))
        if (!isPortalLoggedIn("Meesho", postAuth.href, postAuth.text, postAuth.hasPassword)) {
          return { supported: true, statusText: "", loginRequired: true, screenshotPath: shot, note: "Meesho session expired; sign in again to check ticket status." }
        }
        return { supported: true, statusText: "", screenshotPath: shot, note: `Ticket ${ticketId} was not found on the Meesho Support page.`, pageText }
      }

      let resolutionNote = `Ticket ${ticketId} read from the Meesho Support page.`
      let statusText = parsed.statusText
      let normalizedStatus: string | undefined = parsed.normalizedStatus

      let finalScreenshot = shot
      // If the ticket is rejected, open ticket details to extract the exact reason
      if (parsed.normalizedStatus === "rejected") {
        logger.info(`Ticket ${ticketId} is rejected. Opening ticket details to capture rejection reason...`)
        const openedDetail = await this.browser.evaluate<boolean>(`
          (() => {
            const tr = Array.from(document.querySelectorAll('tr')).find((row) => (row.innerText || '').includes(${JSON.stringify(ticketId)}));
            if (!tr) return false;
            const clickTarget = tr.querySelector('a, button, [role="button"]') || tr;
            if (typeof clickTarget.scrollIntoView === 'function') clickTarget.scrollIntoView({ block: 'center' });
            if (typeof clickTarget.click === 'function') clickTarget.click();
            return true;
          })()
        `).catch(() => false)

        if (openedDetail) {
          await this.delay(2000)
          const detailShot = path.join(this.workDir, `ticket-detail-${safeId}.png`)
          await this.browser.captureScreenshot(detailShot)
          finalScreenshot = detailShot
          const detailText = await this.browser.evaluate<string>(`
            (() => {
              const drawer = document.querySelector('[class*="drawer"], [class*="modal"], [role="dialog"], [class*="ticket-detail"], [class*="timeline"]') || document.body;
              return (drawer && drawer.innerText) || '';
            })()
          `).catch(() => "")

          const res = extractMeeshoResolution(detailText)
          if (res.rejectionReason) {
            statusText = `${parsed.statusText} | Reason: ${res.rejectionReason}`
            resolutionNote = `Rejected: ${res.rejectionReason}`
            logger.info(`Captured Meesho ticket rejection reason: ${res.rejectionReason}`)
          } else {
            resolutionNote = `Ticket ${ticketId} rejected on Meesho Support.`
          }
        }
      } else if (parsed.normalizedStatus === "approved" || parsed.normalizedStatus === "paid") {
        const rowText = parsed.statusText
        const res = extractMeeshoResolution(rowText)
        if (res.approvedAmount) {
          statusText = `${parsed.statusText} | Approved Amount: ₹${res.approvedAmount}`
          resolutionNote = `Claim approved for ₹${res.approvedAmount}.`
        }
      } else {
        const demand = analyzeMeeshoFollowUpResponse("", parsed.statusText)
        if (demand.needsSellerResponse) {
          statusText = `Action Required: Demanded ${demand.responseType} (${demand.demandText}) | ${parsed.statusText}`
          resolutionNote = `Action Required: Meesho demands ${demand.responseType} ("${demand.demandText}"). Seller response needed; ticket kept active.`
          normalizedStatus = "under_review"
        }
      }

      return {
        supported: true,
        statusText,
        normalizedStatus,
        screenshotPath: finalScreenshot,
        note: resolutionNote,
        pageText,
      }
    } catch (error) {
      return { supported: true, statusText: "", note: `Ticket read failed: ${error instanceof Error ? error.message : String(error)}`.slice(0, 300) }
    }
  }

  private async readTicketRow(ticketId: string): Promise<{ statusText: string; normalizedStatus?: string } | null> {
    return parseMeeshoTicketRow(await this.readTicketTableRows(), ticketId)
  }

  /**
   * Opens a ticket's deep link and scrapes its page text (primary read for
   * checkClaimStatus). Scoped selectors mirror the legacy meesho_tracker.py; the
   * LONGEST non-empty innerText wins (pickLongestTicketText). Never throws: a
   * navigation/extract failure resolves to ok:false so the caller falls back to
   * the Support table reader.
   */
  private async readTicketPage(ticketId: string, slug: string): Promise<{ ok: boolean; text: string; url: string }> {
    const url = `https://supplier.meesho.com/panel/v3/new/experience/${slug}/support/ticket/${encodeURIComponent(ticketId)}`
    try {
      await this.browser.navigate(url)
      await this.waitForContent()
      const texts = await this.browser.evaluate<string[]>(`
        (() => {
          const selectors = ["[class*='ticket']", "[class*='chat']", "[class*='message']", "[class*='reply']", "[class*='status']", "main", "#root", "body"]
          const seen = new Set()
          const out = []
          for (const selector of selectors) {
            for (const el of document.querySelectorAll(selector)) {
              if (seen.has(el)) continue
              seen.add(el)
              const text = (el.innerText || '').trim()
              if (text) out.push(text)
            }
          }
          return out
        })()
      `).catch(() => [] as string[])
      const text = pickLongestTicketText(texts || [])
      const chips = await this.browser.evaluate<string[]>(`
        Array.from(document.querySelectorAll("[class*='status'], [role='text']"))
          .filter((el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 })
          .map((el) => (el.textContent || '').trim())
          .filter((t) => t && t.length < 60)
          .slice(0, 10)
      `).catch(() => [] as string[])
      if (chips && chips.length) {
        logger.info(`Meesho ticket ${ticketId} status chips: ${chips.map((chip) => `"${chip}"`).join(", ")}`)
      }
      return { ok: text.length > 0, text, url }
    } catch (error) {
      logger.warn(`Meesho ticket page read failed for ${ticketId}: ${error instanceof Error ? error.message : String(error)}`)
      return { ok: false, text: "", url }
    }
  }

  /** Single-shot read of the Support ticket table rows for the ticket checks. */
  private async readTicketTableRows(): Promise<string[][]> {
    return (await this.browser.evaluate<string[][]>(`
      Array.from(document.querySelectorAll("tr")).map((tr) =>
        Array.from(tr.querySelectorAll('td, th')).map((cell) => (cell.textContent || '').trim()).filter(Boolean),
      ).filter((cells) => cells.length > 1)
    `)) || []
  }

  /** Bounded AI fallback: reads up to 25 interactive control labels (scrubbed of order/tracking/PII runs) and asks configured AI to pick a match. */
  private async tryAiControlFallback(step: string, targetDescription: string, selectorQuery: string): Promise<boolean> {
    try {
      const sanitizeLabel = (raw: string): string =>
        raw
          .replace(/[\w.+-]+@[\w.-]+\.[a-z]{2,}/gi, "[redacted]")
          .replace(/\b[a-z]{2,5}\d{6,}\b/gi, "[redacted]")
          .replace(/\b\d{6,}\b/g, "[redacted]")
          .trim()
          .slice(0, 80)

      const rawCandidates = await this.browser.evaluate<VisibleDomCandidate[]>(`
        (() => {
          const all = Array.from(document.querySelectorAll(${JSON.stringify(selectorQuery)}));
          return all
            .filter((el) => {
              const r = el.getBoundingClientRect();
              return r.width > 0 && r.height > 0 && el.childElementCount <= 2;
            })
            .slice(0, 25)
            .map((el, index) => {
              el.setAttribute('data-ai-cand', String(index));
              return {
                index,
                tag: el.tagName.toLowerCase(),
                id: el.id || '',
                name: el.getAttribute('name') || '',
                placeholder: el.getAttribute('placeholder') || '',
                text: (el.textContent || '').trim().replace(/\\s+/g, ' ').slice(0, 80),
                role: el.getAttribute('role') || '',
                type: el.getAttribute('type') || '',
              };
            });
        })()
      `).catch(() => [] as VisibleDomCandidate[])
      const candidates = rawCandidates.map((c) => ({ ...c, text: sanitizeLabel(c.text || "") }))
      if (!candidates.length) return false
      const pick = await proposeSelectorFallback({
        dir: agentDataDir(),
        step,
        targetDescription,
        candidates,
        claimId: this.job.claimId,
        marketplace: "Meesho",
      })
      if (!pick) return false
      logger.info(`[AI Selector Fallback] Clicking candidate #${pick.candidateIndex} for "${targetDescription}" (${pick.reason})`)
      const targetAttrSelector = `[data-ai-cand="${pick.candidateIndex}"]`
      return await this.browser.evaluate<boolean>(`
        (() => {
          const target = document.querySelector(${JSON.stringify(targetAttrSelector)});
          if (!target) return false;
          if (typeof target.scrollIntoView === 'function') target.scrollIntoView({ block: 'center' });
          if (typeof target.click === 'function') target.click();
          return true;
        })()
      `).catch(() => false)
    } catch {
      return false
    }
  }

  /**
   * Reads support ticket IDs and table rows from /support, switching briefly to the
   * "My Tickets" tab when the default Help view has no inline ticket table.
   */
  private async readSupportTicketsSnapshot(waitMs: number): Promise<{ ids: string[]; rows: string[][] }> {
    let ids = await this.readRecentTicketIds(Math.min(waitMs, 2500))
    let rows = await this.readTicketTableRows()
    if (!ids.length && !rows.length) {
      const switchedToMyTickets = await this.browser.evaluate<boolean>(`
        (() => {
          const target = Array.from(document.querySelectorAll('a, button, [role="tab"], div, span'))
            .find((el) => /^\\s*my tickets\\s*$/i.test(el.textContent || '') && el.getBoundingClientRect().width > 0);
          if (!target || typeof target.click !== 'function') return false;
          target.click();
          return true;
        })()
      `).catch(() => false)
      if (switchedToMyTickets) {
        ids = await this.readRecentTicketIds(waitMs)
        rows = await this.readTicketTableRows()
      }
    }
    return { ids, rows }
  }

  /** Reads the numeric ticket IDs in Meesho's "Recently raised tickets" table on the Support page. */
  private async readRecentTicketIds(timeoutMs: number): Promise<string[]> {
    const maxPolls = Math.max(1, Math.ceil(timeoutMs / 1000))
    for (let poll = 0; poll < maxPolls; poll++) {
      const ids = await this.browser.evaluate<string[]>(`
        Array.from(document.querySelectorAll('tr td'))
          .map((td) => (td.textContent || '').trim())
          .filter((text) => /^\\d{9,15}$/.test(text))
      `)
      if (ids && ids.length) return ids
      if (poll < maxPolls - 1) await this.delay(1000)
    }
    return []
  }
}
