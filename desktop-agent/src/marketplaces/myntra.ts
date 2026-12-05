import path from "node:path"
import fs from "node:fs"
import {
  BaseMarketplaceAutomation,
  type ClaimStatusCheckResult,
  type MarketplaceAutomationResult,
} from "./base-automation.js"
import { completePortalLogin, resolvePortalLoginUrl } from "../portal-login.js"
import { logger } from "../logger.js"

/**
 * Myntra SPF (Seller Protection Fund) issue reason mapping.
 * Verified categories for PPMP (VB Export) and Ethnic Junction.
 */
export const MYNTRA_SPF_ISSUE_LABELS: Record<string, string> = {
  wrong_return_other_seller: "Wrong Returns-Received other seller's product",
  wrong_return_own_product: "Wrong Returns-Received own product",
  damaged_return: "Damaged Returns",
  stained_product: "Stained Returns",
  damaged_packaging: "Box Damaged",
  shortage_in_return: "Shortage in Return",
  empty_box: "Empty Box",
  fake_product: "Fake Returns",
  missing_items: "Partial Return",
  used_product: "Used Returns",
  // Legacy aliases from the old 6-code set (must match Android mapDetectedIssueIndex).
  wrong_return: "Wrong Returns-Received other seller's product",
  wrong_barcode_rto: "Wrong Returns-Received other seller's product",
  non_barcode_rto: "Wrong Returns-Received other seller's product",
}

export function resolveMyntraIssueLabel(issueCode: string): string | null {
  return MYNTRA_SPF_ISSUE_LABELS[(issueCode || "").trim()] ?? null
}

export type MyntraUploadField = "label_image" | "outer_package" | "tag_loop" | "product_image" | "unboxing_video" | "attachment"

export function resolveMyntraUploadField(inputIdOrLabel: string): MyntraUploadField | null {
  const norm = (inputIdOrLabel || "").toLowerCase()
  if (!norm) return null
  // New SPF evidence identifiers.
  if (norm.includes("damaged_product_outer_packaging_video") || norm.includes("damaged") && norm.includes("video")) {
    return "unboxing_video"
  }
  if (norm.includes("shipping_label") || norm.includes("shipping label")) return "label_image"
  if (norm.includes("product_outer_packing") || norm.includes("outer packing")) return "outer_package"
  if (norm.includes("video") || norm.includes("unboxing") || norm.includes("opening")) {
    return "unboxing_video"
  }
  if (norm.includes("tag") || norm.includes("loop") || norm.includes("vms") || norm.includes("brand_tag")) {
    return "tag_loop"
  }
  if (norm.includes("label") || norm.includes("awb") || norm.includes("waybill") || norm.includes("shipping")) {
    return "label_image"
  }
  if (norm.includes("outer") || norm.includes("bag") || norm.includes("package") || norm.includes("packaging")) {
    return "outer_package"
  }
  if (norm.includes("product") || norm.includes("item") || norm.includes("sku")) {
    return "product_image"
  }
  if (norm.includes("attach") || norm.includes("proof") || norm.includes("document") || norm.includes("file")) {
    return "attachment"
  }
  return null
}

const MYNTRA_EARLY_BLOCKERS = [
  "spf claim already filed",
  "claim already raised",
  "already filed a claim",
  "return not delivered to seller",
  "in transit",
  "tat window expired",
  "claim window closed",
  "not eligible for spf",
]

export function detectMyntraEarlyBlocker(text: string): string | null {
  const raw = (text || "").trim()
  if (!raw) return null
  const lower = raw.toLowerCase()
  for (const phrase of MYNTRA_EARLY_BLOCKERS) {
    if (lower.includes(phrase)) {
      return raw.replace(/\s+/g, " ").slice(0, 400)
    }
  }
  return null
}

/**
 * Pure helper to extract Myntra Ticket / SPF Claim ID from confirmation text or URL.
 * Excludes known order number and AWB digits to prevent false matches.
 */
export function extractMyntraTicketId(url: string, text: string, orderNumber: string): string | null {
  const known = new Set<string>()
  for (const digits of String(orderNumber || "").match(/\d{8,16}/g) || []) {
    known.add(digits)
  }

  // Common Myntra patterns: MYN-SPF-123456, SPF-123456, TKT-12345678, or INC1234567
  const codeMatch =
    text.match(/\b(MYN[-_]?SPF[-_]?\d{6,14}|SPF[-_]?\d{6,14}|TKT[-_]?\d{6,14}|INC\d{6,14})\b/i) ||
    url.match(/\b(MYN[-_]?SPF[-_]?\d{6,14}|SPF[-_]?\d{6,14}|TKT[-_]?\d{6,14}|INC\d{6,14})\b/i)
  if (codeMatch && codeMatch[1]) {
    return codeMatch[1].toUpperCase()
  }

  // Explicit label: Ticket ID: 12345678 or Claim Number: 12345678
  const labelledMatch =
    text.match(/(?:ticket|claim|incident)\s*(?:id|number|#)?\s*[:\-#]\s*([A-Z0-9_\-]{6,25})/i) ||
    text.match(/(?:ticket|claim)\s+(?:id|number|#)\s+([A-Z0-9_\-]{6,25})/i)
  if (labelledMatch && labelledMatch[1]) {
    const candidate = labelledMatch[1].trim()
    if (/\d/.test(candidate) && !known.has(candidate)) return candidate
  }

  return null
}

/**
 * Pure parser for Myntra support/ticket table rows.
 */
export function parseMyntraTicketRow(
  rows: string[][],
  ticketId: string,
): { statusText: string; normalizedStatus?: string } | null {
  const wanted = (ticketId || "").trim().toLowerCase()
  if (!wanted || !Array.isArray(rows)) return null
  for (const cells of rows) {
    if (!Array.isArray(cells) || !cells.some((cell) => cell.toLowerCase().includes(wanted))) continue
    const statusText = cells.filter((cell) => !cell.toLowerCase().includes(wanted)).join(" | ")
    if (!statusText) return { statusText: ticketId }
    const lower = statusText.toLowerCase()
    let normalizedStatus: string | undefined
    if (/approved|accept|settled|refunded|paid|credit/.test(lower)) normalizedStatus = "approved"
    else if (/reject|denied|declined|cancelled|canceled/.test(lower)) normalizedStatus = "rejected"
    else if (/under review|investigat|in progress|open|pending/.test(lower)) normalizedStatus = "under_review"
    return normalizedStatus ? { statusText, normalizedStatus } : { statusText }
  }
  return null
}

/**
 * JavaScript click script for enabled Myntra Submit/Confirm button.
 */
export function myntraSubmitClickScript(): string {
  return `(() => {
    const candidates = Array.from(document.querySelectorAll('button, [role="button"], input[type="submit"]'));
    const match = candidates.find((el) => {
      const isInput = el instanceof HTMLInputElement;
      const text = (isInput ? el.value : (el.textContent || '')).trim().toLowerCase();
      const rect = el.getBoundingClientRect();
      const style = window.getComputedStyle ? window.getComputedStyle(el) : null;
      if (style && (style.visibility === 'hidden' || style.display === 'none')) return false;
      const visible = rect.width > 0 && rect.height > 0 && (el.offsetParent !== null || (style && style.position === 'fixed'));
      const disabled = Boolean(el.disabled || el.getAttribute('aria-disabled') === 'true');
      const isSubmitText = text === 'submit' || text === 'submit claim' || text === 'raise claim' || text === 'confirm' || text === 'file spf';
      return visible && !disabled && isSubmitText;
    });
    if (match) {
      match.scrollIntoView({ block: 'center' });
      match.click();
      return true;
    }
    return false;
  })()`
}

export class MyntraAutomation extends BaseMarketplaceAutomation {
  readonly marketplaceName: string

  constructor(
    browser: import("../browser-adapter.js").SupplierBrowserApi,
    job: import("../agent-client.js").JobExecutionBundle,
    evidenceFilesMap: Map<string, string[]> = new Map(),
    workDir: string = "",
  ) {
    super(browser, job, evidenceFilesMap, workDir)
    const isEj = (job.accountName || job.marketplace || "").toLowerCase().includes("ej")
    this.marketplaceName = isEj ? "Myntra EJ" : "Myntra VB"
  }

  async execute(action: "prepare" | "submit"): Promise<MarketplaceAutomationResult> {
    const issueLabel = resolveMyntraIssueLabel(this.job.claim.marketplaceIssueCode)
    if (!issueLabel) {
      return {
        success: false,
        stage: "manual_intervention_required",
        manualActionReason: `Claim issue "${this.job.claim.marketplaceIssueCode || "missing"}" has no verified Myntra portal category. An operator must review this claim manually.`,
      }
    }

    const defaultPortal = "https://partners.myntrainfo.com/returns"
    const portalUrl = resolvePortalLoginUrl(this.marketplaceName, this.job.portalUrl || defaultPortal)
    logger.info(`Starting ${this.marketplaceName} SPF automation for Job #${this.job.jobId} (Order: ${this.job.claim.orderNumber}, Action: ${action})...`)

    // Fill-only login through the shared flow: the saved ID and password are typed, a person clicks Log in, and the
    // held claim continues once the panel opens (same as Meesho).
    const hasSavedCreds = Boolean(this.job.credentials.username && this.job.credentials.password)
    const login = await completePortalLogin(this.browser, {
      marketplace: this.marketplaceName,
      portalUrl,
      username: this.job.credentials.username,
      password: this.job.credentials.password,
      failFastOnManualPrompt: true,
      waitMs: hasSavedCreds ? 25000 : 8000,
    })
    if (!login.ok) {
      const shot = path.join(this.workDir, `login-needed-myntra-${this.job.jobId}.png`)
      await this.browser.captureScreenshot(shot)
      return {
        success: false,
        stage: "manual_intervention_required",
        screenshotPath: shot,
        loginRequired: login.loginRequired !== false,
        checkpoint: "login_required",
        manualActionReason: login.message,
      }
    }

    await this.reportCheckpoint("portal_authenticated", `Signed in to ${this.marketplaceName} Partner Portal.`)

    // Step 2: Search for Return / Order
    logger.info(`Searching for Myntra return order ${this.job.claim.orderNumber}...`)
    const searchSelector = 'input[placeholder*="Order" i], input[placeholder*="Return" i], input[placeholder*="Tracking" i], input[type="search"]'
    const hasSearch = await this.waitForSelector(searchSelector, 10000)
    if (hasSearch) {
      await this.humanType(searchSelector, this.job.claim.orderNumber)
      await this.delay(1000)
      await this.browser.evaluate(`
        (() => {
          const inp = document.querySelector(${JSON.stringify(searchSelector)});
          if (inp) {
            inp.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
            inp.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', bubbles: true }));
          }
          const btn = Array.from(document.querySelectorAll('button')).find(b => /search|find/i.test(b.textContent || ''));
          if (btn) btn.click();
        })()
      `)
      await this.delay(2500)
    }

    // Step 3: Check eligibility / early blockers
    const pageText = await this.browser.evaluate<string>(`document.body ? document.body.innerText : ''`).catch(() => "")
    const blocker = detectMyntraEarlyBlocker(pageText)
    if (blocker) {
      const shot = path.join(this.workDir, `not-eligible-myntra-${this.job.jobId}.png`)
      await this.browser.captureScreenshot(shot)
      logger.warn(`Myntra says return is not eligible: ${blocker}`)
      return {
        success: false,
        stage: "not_eligible",
        screenshotPath: shot,
        manualActionReason: `Not eligible on Myntra SPF: ${blocker}`,
      }
    }

    // Step 4: Open SPF / Claim Form
    logger.info("Looking for 'Raise SPF Claim' / 'File Claim' button...")
    await this.browser.evaluate(`
      (() => {
        const triggers = Array.from(document.querySelectorAll('button, a, [role="button"]'))
          .filter(el => {
            const t = (el.textContent || '').trim().toLowerCase();
            return t.includes('raise spf') || t.includes('file claim') || t.includes('claim spf') || t.includes('apply spf');
          });
        const visible = triggers.find(el => el.getBoundingClientRect().width > 0);
        if (visible) visible.click();
      })()
    `).catch(() => false)
    await this.delay(2000)

    await this.reportCheckpoint("category_opened", `Opened Myntra SPF section. Reason: ${issueLabel}`)

    // Step 5: Fill description & details (include Tag Loop / VMS info)
    const tagInfo = this.job.claim.packetState ? `Tag Loop / Packet Condition: ${this.job.claim.packetState}` : "Tag Loop: Verified"
    const description = this.job.claim.claimDescription ||
      `Team,\n\nOrder ID: ${this.job.claim.orderNumber}\nReturn Tracking / AWB: ${this.job.claim.trackingId || "NA"}\n` +
      `Category: ${issueLabel}\n${tagInfo}\nReceived package has mismatched contents / condition. ` +
      `Please verify attached unboxing video and photos and approve SPF claim.\n\nRegards,\nReturn Team (${this.marketplaceName})`

    const descSelector = 'textarea, input[name*="description" i], input[placeholder*="remarks" i]'
    const hasDesc = await this.waitForSelector(descSelector, 5000)
    if (hasDesc) {
      await this.humanType(descSelector, description)
      await this.delay(500)
    }

    // Step 6: Evidence upload
    const allFiles = Array.from(this.evidenceFilesMap.values()).flat()
    const imageFiles = allFiles.filter((f) => /\.(jpe?g|png|webp)$/i.test(f))
    const videoFiles = allFiles.filter((f) => /\.(mp4|webm|mov)$/i.test(f))

    // Each file box gets its own marker, so a box known only by name (or not at all) is still addressed exactly.
    const fileInputs = await this.browser.evaluate<Array<{ key: string; selector: string }>>(`
      Array.from(document.querySelectorAll('input[type="file"]')).map((el, index) => {
        el.setAttribute('data-return-app-upload', String(index))
        return { key: el.id || el.name || 'file-input', selector: 'input[type="file"][data-return-app-upload="' + index + '"]' }
      })
    `).catch(() => [])

    if (fileInputs.length > 0 && allFiles.length > 0) {
      logger.info(`Attaching evidence to ${fileInputs.length} Myntra upload boxes...`)
      for (const input of fileInputs) {
        const field = resolveMyntraUploadField(input.key)
        const chosen = field === "unboxing_video"
          ? (this.evidenceFilesMap.get("damaged_product_outer_packaging_video") || this.evidenceFilesMap.get("unboxing_video") || videoFiles)
          : field === "tag_loop"
            ? (this.evidenceFilesMap.get("product_outer_packing") || this.evidenceFilesMap.get("product_images") || imageFiles)
            : field === "label_image"
              ? (this.evidenceFilesMap.get("shipping_label") || this.evidenceFilesMap.get("reverse_waybill") || imageFiles)
              : (this.evidenceFilesMap.get("product_outer_packing") || this.evidenceFilesMap.get("product_images") || imageFiles)

        if (chosen.length > 0) {
          if (!(await this.uploadFiles(input.selector, chosen))) {
            const uploadShot = path.join(this.workDir, `upload-failed-myntra-${this.job.jobId}.png`)
            await this.browser.captureScreenshot(uploadShot)
            return {
              success: false,
              stage: "manual_intervention_required",
              screenshotPath: uploadShot,
              checkpoint: "evidence_upload_failed",
              manualActionReason: `${this.marketplaceName} did not take the evidence files. Attach them in the open browser, or retry this claim.`,
            }
          }
          await this.delay(1000)
        }
      }
    }

    await this.reportCheckpoint("details_filled", `Filled ${this.marketplaceName} SPF details and evidence.`)

    // Step 7: Capture Prepared Screenshot
    const prepScreenshot = path.join(this.workDir, `prepared-myntra-${this.job.jobId}.png`)
    await this.browser.captureScreenshot(prepScreenshot)

    if (action === "prepare" && this.job.requireApprovalBeforeSubmit) {
      logger.info(`${this.marketplaceName} SPF claim prepared for Job #${this.job.jobId}. Awaiting operator review.`)
      return {
        success: true,
        stage: "prepared",
        screenshotPath: prepScreenshot,
        checkpoint: "details_filled",
      }
    }

    // Step 8: Submission. The server records "submitting_clicked" before Submit is pressed: if this run stops
    // after the click, the claim goes to a person instead of being filed a second time. No record, no click.
    const preUrl = await this.browser.evaluate<string>(`window.location.href`).catch(() => "")
    const preText = await this.browser.evaluate<string>(`document.body ? document.body.innerText : ''`).catch(() => "")
    const shownBefore = extractMyntraTicketId(preUrl, preText, this.job.claim.orderNumber)
    // An approved claim already holds the server's "submitting" lease, which the server sends to a person if the run
    // stops, so only an auto-submit run (no approval) must have this record before it may press Submit.
    const submitRecorded = await this.reportCheckpoint("submitting_clicked", `Pressing Submit on the ${this.marketplaceName} SPF form; a retry must not file it again.`)
    if (action !== "submit" && !submitRecorded) {
      return {
        success: false,
        stage: "manual_intervention_required",
        screenshotPath: prepScreenshot,
        checkpoint: "submit_not_recorded",
        manualActionReason: "The server did not confirm the submit step, so Submit was not pressed. Retry this claim.",
      }
    }
    logger.info(`Submitting ${this.marketplaceName} SPF claim (Job #${this.job.jobId})...`)
    const submitted = await this.browser.evaluate<boolean>(myntraSubmitClickScript()).catch(() => false)
    if (!submitted) {
      return {
        success: false,
        stage: "manual_intervention_required",
        screenshotPath: prepScreenshot,
        checkpoint: "submit_button_missing",
        manualActionReason: `${this.marketplaceName} showed no Submit button to press. Check the form in the open browser.`,
      }
    }
    await this.delay(3000)

    const confScreenshot = path.join(this.workDir, `submitted-myntra-${this.job.jobId}.png`)
    await this.browser.captureScreenshot(confScreenshot)

    const postUrl = await this.browser.evaluate<string>(`window.location.href`).catch(() => "")
    const postText = await this.browser.evaluate<string>(`document.body ? document.body.innerText : ''`).catch(() => "")
    const found = extractMyntraTicketId(postUrl, postText, this.job.claim.orderNumber)
    // An ID that was already on the page before Submit belongs to an earlier claim.
    const ticketId = found && found !== shownBefore ? found : null

    if (ticketId) {
      logger.info(`${this.marketplaceName} SPF claim successfully submitted! Ticket ID: ${ticketId}`)
      await this.reportCheckpoint("ticket_extracted", `Ticket raised: ${ticketId}`)
      return {
        success: true,
        stage: "completed",
        marketplaceClaimId: ticketId,
        screenshotPath: confScreenshot,
        checkpoint: "ticket_extracted",
      }
    }

    return {
      success: false,
      stage: "manual_intervention_required",
      screenshotPath: confScreenshot,
      checkpoint: "ticket_id_missing",
      manualActionReason: `${this.marketplaceName} SPF claim submitted or prepared, but Ticket ID could not be automatically confirmed. Please check the open browser to verify or complete.`,
    }
  }

  /** Reads one SPF ticket from its own page on the Partner Portal: the status sits right under "Ticket Number". */
  async checkClaimStatus(marketplaceClaimId: string): Promise<ClaimStatusCheckResult> {
    const ticket = (marketplaceClaimId || "").trim()
    if (!ticket) return { supported: true, statusText: "", note: "Empty Myntra ticket reference; nothing to read." }
    try {
      let text = await this.openTicketPage(ticket)
      // Signed in, an unknown ticket shows "No orders found"; only a page with neither means the session is gone.
      if (!text.includes("Ticket Number") && !/No orders found/i.test(text)) {
        const login = await completePortalLogin(this.browser, {
          marketplace: this.marketplaceName,
          portalUrl: resolvePortalLoginUrl(this.marketplaceName, this.job.portalUrl || "https://partners.myntrainfo.com/"),
          username: this.job.credentials?.username || "",
          password: this.job.credentials?.password || "",
          failFastOnManualPrompt: true,
          waitMs: 8000,
        })
        if (!login.ok) {
          return { supported: true, statusText: "", loginRequired: true, note: `${this.marketplaceName} session expired; sign in again to check ticket status.` }
        }
        text = await this.openTicketPage(ticket)
        if (!text.includes("Ticket Number") && !/No orders found/i.test(text)) {
          return { supported: true, statusText: "", loginRequired: true, note: `${this.marketplaceName} session expired; sign in again to check ticket status.` }
        }
      }
      const read = readMyntraSpfTicketStatus(text, ticket)
      if (!read.status) {
        return {
          supported: true,
          statusText: "",
          note: read.shown
            ? `${this.marketplaceName} ticket ${ticket} shows "${read.shown}" where its status should be; check it on the SPF page.`
            : `No SPF ticket ${ticket} on this ${this.marketplaceName} account.`,
        }
      }
      const shot = path.join(this.workDir, `spf-ticket-${ticket.replace(/[^0-9a-z]+/gi, "")}.png`)
      await this.browser.captureScreenshot(shot)
      return { supported: true, statusText: read.status, screenshotPath: shot, note: `Ticket ${ticket} read from its ${this.marketplaceName} SPF page.` }
    } catch (err) {
      return { supported: true, statusText: "", note: `${this.marketplaceName} ticket status check failed: ${err instanceof Error ? err.message : String(err)}` }
    }
  }

  /** Opens the ticket's page and waits (up to about 15 s) for its "Ticket Number" heading; returns the page text. */
  private async openTicketPage(ticket: string): Promise<string> {
    await this.browser.navigate(myntraSpfTicketUrl(ticket))
    let text = ""
    for (let i = 0; i < 15; i++) {
      await this.delay(1000)
      text = await this.browser.evaluate<string>(`document.body ? document.body.innerText : ''`).catch(() => "")
      if (readMyntraSpfTicketStatus(text, ticket).shown || /No orders found/i.test(text)) break
    }
    return text
  }
}

/** Status words on the Partner Portal's SPF page and its claim tracker (seen 2026-12-05). */
export const MYNTRA_SPF_STATUSES = [
  "In Review",
  "Rejected",
  "Approved",
  "Paid",
  "Awaiting Seller Response",
  "Awaiting Agent Response",
  "Dispute Opened",
] as const

export function myntraSpfTicketUrl(ticket: string): string {
  return `https://partners.myntrainfo.com/SPF?ticketId=${encodeURIComponent(ticket)}`
}

/** The line under "Ticket Number: <ticket>": a known status word, or what the page shows there instead. */
export function readMyntraSpfTicketStatus(text: string, ticket: string): { status: string | null; shown: string | null } {
  const escaped = ticket.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  const shown = text.match(new RegExp(`Ticket Number:\\s*${escaped}\\s*\\n\\s*([^\\n]+)`, "i"))?.[1]?.trim() || null
  if (!shown) return { status: null, shown: null }
  const status = MYNTRA_SPF_STATUSES.find((word) => word.toLowerCase() === shown.toLowerCase()) || null
  return { status, shown }
}
