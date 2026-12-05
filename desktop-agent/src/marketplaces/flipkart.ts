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
 * Flipkart SPF (Seller Protection Fund) issue reason mapping.
 * Never invent an issue label: unmapped codes pause for manual review.
 */
export const FLIPKART_SPF_ISSUE_LABELS: Record<string, string> = {
  wrong_return: "I received a wrong product",
  missing_items: "Product was missing from the received return",
  damaged_return: "I received a damaged product",
  used_product: "Used / Old Product Received",
  wrong_barcode_rto: "Wrong Item in RTO / Courier Label Tampered",
}

export function resolveFlipkartIssueLabel(issueCode: string): string | null {
  return FLIPKART_SPF_ISSUE_LABELS[(issueCode || "").trim()] ?? null
}

export type FlipkartUploadField = "label_image" | "outer_box" | "product_image" | "unboxing_video" | "attachment"

export function resolveFlipkartUploadField(inputIdOrLabel: string): FlipkartUploadField | null {
  const norm = (inputIdOrLabel || "").toLowerCase()
  if (!norm) return null
  if (norm.includes("video") || norm.includes("unboxing") || norm.includes("opening")) {
    return "unboxing_video"
  }
  if (norm.includes("label") || norm.includes("awb") || norm.includes("waybill") || norm.includes("shipping")) {
    return "label_image"
  }
  if (norm.includes("outer") || norm.includes("box") || norm.includes("package") || norm.includes("packaging")) {
    return "outer_box"
  }
  if (norm.includes("product") || norm.includes("item") || norm.includes("sku")) {
    return "product_image"
  }
  if (norm.includes("attach") || norm.includes("proof") || norm.includes("document") || norm.includes("file")) {
    return "attachment"
  }
  return null
}

const FLIPKART_EARLY_BLOCKERS = [
  "spf claim already raised",
  "already raised an spf claim",
  "not eligible for spf",
  "claim window expired",
  "return not delivered",
  "in transit",
  "delivered more than 14 days ago",
  "claim rejected previously",
]

export function detectFlipkartEarlyBlocker(text: string): string | null {
  const raw = (text || "").trim()
  if (!raw) return null
  const lower = raw.toLowerCase()
  for (const phrase of FLIPKART_EARLY_BLOCKERS) {
    if (lower.includes(phrase)) {
      return raw.replace(/\s+/g, " ").slice(0, 400)
    }
  }
  return null
}

/**
 * Pure helper to extract Flipkart Incident ID / SPF Claim ID from confirmation text or URL.
 * Excludes known order number and AWB digits to prevent false matches.
 */
export function extractFlipkartIncidentId(url: string, text: string, orderNumber: string): string | null {
  const known = new Set<string>()
  for (const digits of String(orderNumber || "").match(/\d{9,16}/g) || []) {
    known.add(digits)
  }

  // The SPF Claim ID (a 23-digit number, e.g. "Claim ID 20261203200447640461157") is what the SPF Claims page
  // searches by, so the ticket follow-up can read it; it wins over the Incident ID in Flipkart's message.
  const claimIdMatch = text.match(/claim\s*id\s*[:\-#]?\s*(\d{20,25})(?!\d)/i)
  if (claimIdMatch && claimIdMatch[1] && !known.has(claimIdMatch[1])) return claimIdMatch[1]

  // Incident IDs: "IN" + 19-20 digits on the live portal (IN26120320044849411718); older short forms still match.
  const incidentMatch = text.match(/\b(IN\d{8,22}|SPF[-_]?\d{6,14})\b/i) || url.match(/\b(IN\d{8,22}|SPF[-_]?\d{6,14})\b/i)
  if (incidentMatch && incidentMatch[1]) {
    return incidentMatch[1].toUpperCase()
  }

  // Labelled incident / claim / ticket numbers e.g. "Ticket: 98765432101", "Incident ID: 123456789", "Ticket # 456789"
  const labelledMatch =
    text.match(/(?:incident|claim|ticket)\s*(?:id|number|#)?\s*[:\-#]\s*([A-Z0-9_\-]{6,25})/i) ||
    text.match(/(?:incident|ticket)\s+(?:id|number|#)\s+([A-Z0-9_\-]{6,25})/i)
  if (labelledMatch && labelledMatch[1]) {
    const candidate = labelledMatch[1].trim()
    if (/\d/.test(candidate) && !known.has(candidate)) return candidate
  }

  return null
}

/**
 * Pure parser for Flipkart support/ticket table rows.
 */
export function parseFlipkartTicketRow(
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
    if (/approved|accept|settled|refunded|paid/.test(lower)) normalizedStatus = "approved"
    else if (/reject|denied|declined|cancelled|canceled/.test(lower)) normalizedStatus = "rejected"
    else if (/under review|investigat|in progress|open|pending/.test(lower)) normalizedStatus = "under_review"
    return normalizedStatus ? { statusText, normalizedStatus } : { statusText }
  }
  return null
}

/**
 * JavaScript click script for the enabled Flipkart Submit/Confirm button.
 * Uses exact text or valid CSS selectors without invalid pseudo-classes.
 */
export function flipkartSubmitClickScript(): string {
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
      const isSubmitText = text === 'submit' || text === 'submit claim' || text === 'raise claim' || text === 'apply spf' || text === 'confirm';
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

export class FlipkartAutomation extends BaseMarketplaceAutomation {
  readonly marketplaceName = "Flipkart"

  async execute(action: "prepare" | "submit"): Promise<MarketplaceAutomationResult> {
    const issueLabel = resolveFlipkartIssueLabel(this.job.claim.marketplaceIssueCode)
    if (!issueLabel) {
      return {
        success: false,
        stage: "manual_intervention_required",
        manualActionReason: `Claim issue "${this.job.claim.marketplaceIssueCode || "missing"}" has no verified Flipkart SPF category. An operator must review this claim manually.`,
      }
    }

    const portalUrl = resolvePortalLoginUrl("Flipkart", fixFlipkartPortalUrl(this.job.portalUrl || FLIPKART_RETURNS_URL))
    logger.info(`Starting Flipkart SPF automation for Job #${this.job.jobId} (Order: ${this.job.claim.orderNumber}, Action: ${action})...`)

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
      const shot = path.join(this.workDir, `login-needed-flipkart-${this.job.jobId}.png`)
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

    await this.reportCheckpoint("portal_authenticated", "Signed in to Flipkart Seller Hub.")

    // Step 2: Navigate to Returns Dashboard & search order
    logger.info(`Searching for return order ${this.job.claim.orderNumber}...`)
    const searchSelector = 'input[placeholder*="Order" i], input[placeholder*="Tracking" i], input[placeholder*="Return" i], input[type="search"]'
    const hasSearch = await this.waitForSelector(searchSelector, 10000)
    if (hasSearch) {
      await this.humanType(searchSelector, this.job.claim.orderNumber)
      await this.delay(1000)
      // Press Enter or click search button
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
    const blocker = detectFlipkartEarlyBlocker(pageText)
    if (blocker) {
      const shot = path.join(this.workDir, `not-eligible-flipkart-${this.job.jobId}.png`)
      await this.browser.captureScreenshot(shot)
      logger.warn(`Flipkart says return is not eligible: ${blocker}`)
      return {
        success: false,
        stage: "not_eligible",
        screenshotPath: shot,
        manualActionReason: `Not eligible on Flipkart SPF: ${blocker}`,
      }
    }

    // Step 4: Click "Raise SPF Claim" / "Apply SPF" / "File Claim"
    logger.info("Looking for 'Raise SPF Claim' button...")
    let spfFormOpen = await this.browser.evaluate<boolean>(`
      (() => {
        const triggers = Array.from(document.querySelectorAll('button, a, [role="button"]'))
          .filter(el => {
            const t = (el.textContent || '').trim().toLowerCase();
            return t.includes('raise spf') || t.includes('apply spf') || t.includes('file claim') || t.includes('claim spf');
          });
        const visible = triggers.find(el => el.getBoundingClientRect().width > 0);
        if (visible) {
          visible.click();
          return true;
        }
        return false;
      })()
    `).catch(() => false)

    if (spfFormOpen) {
      await this.delay(2000)
    }

    await this.reportCheckpoint("category_opened", `Opened Flipkart SPF claim section. Category: ${issueLabel}`)

    // Step 5: Fill description and select reason
    const description = this.job.claim.claimDescription ||
      `Team,\n\nOrder ID: ${this.job.claim.orderNumber}\nAWB: ${this.job.claim.trackingId || "NA"}\n` +
      `Issue: ${issueLabel}\nPackage received in damaged/tampered condition with mismatched contents. ` +
      `Please approve SPF claim compensation.\n\nRegards,\nReturn Team`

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
      logger.info(`Attaching evidence to ${fileInputs.length} Flipkart upload boxes...`)
      for (const input of fileInputs) {
        const field = resolveFlipkartUploadField(input.key)
        const chosen = field === "unboxing_video"
          ? (this.evidenceFilesMap.get("unboxing_video") || videoFiles)
          : field === "label_image"
            ? (this.evidenceFilesMap.get("reverse_waybill") || imageFiles)
            : (this.evidenceFilesMap.get("product_images") || imageFiles)

        if (chosen.length > 0) {
          if (!(await this.uploadFiles(input.selector, chosen))) {
            const uploadShot = path.join(this.workDir, `upload-failed-flipkart-${this.job.jobId}.png`)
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

    await this.reportCheckpoint("details_filled", "Filled Flipkart SPF claim details and evidence.")

    // Step 7: Capture Prepared Screenshot
    const prepScreenshot = path.join(this.workDir, `prepared-flipkart-${this.job.jobId}.png`)
    await this.browser.captureScreenshot(prepScreenshot)

    if (action === "prepare" && this.job.requireApprovalBeforeSubmit) {
      logger.info(`Flipkart SPF claim prepared for Job #${this.job.jobId}. Awaiting operator review.`)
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
    const shownBefore = extractFlipkartIncidentId(preUrl, preText, this.job.claim.orderNumber)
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
    const submitted = await this.browser.evaluate<boolean>(flipkartSubmitClickScript()).catch(() => false)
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

    const confScreenshot = path.join(this.workDir, `submitted-flipkart-${this.job.jobId}.png`)
    await this.browser.captureScreenshot(confScreenshot)

    const postUrl = await this.browser.evaluate<string>(`window.location.href`).catch(() => "")
    const postText = await this.browser.evaluate<string>(`document.body ? document.body.innerText : ''`).catch(() => "")
    const found = extractFlipkartIncidentId(postUrl, postText, this.job.claim.orderNumber)
    // An ID that was already on the page before Submit belongs to an earlier claim.
    const incidentId = found && found !== shownBefore ? found : null

    if (incidentId) {
      logger.info(`Flipkart SPF claim successfully submitted! Incident ID: ${incidentId}`)
      await this.reportCheckpoint("ticket_extracted", `Incident raised: ${incidentId}`)
      return {
        success: true,
        stage: "completed",
        marketplaceClaimId: incidentId,
        screenshotPath: confScreenshot,
        checkpoint: "ticket_extracted",
      }
    }

    // If no verified ticket ID was extracted, require operator review to confirm
    return {
      success: false,
      stage: "manual_intervention_required",
      screenshotPath: confScreenshot,
      checkpoint: "ticket_id_missing",
      manualActionReason: "Flipkart SPF claim submitted or prepared, but Incident ID could not be automatically confirmed. Please check the open browser window to verify or complete.",
    }
  }

  /**
   * Reads one SPF claim on the SPF Claims page. A search by claim ID puts it in exactly one status bucket (the
   * bucket's own words are the status); an approved or not-approved claim's details panel adds the amount or
   * Flipkart's reason.
   */
  async checkClaimStatus(marketplaceClaimId: string): Promise<ClaimStatusCheckResult> {
    const claimId = (marketplaceClaimId || "").trim()
    if (!claimId) return { supported: true, statusText: "", note: "Empty Flipkart claim reference; nothing to read." }
    try {
      // The Seller Hub is one page app: until the search for this claim has run, the cards show the previous claim's
      // or the whole account's counts. A reading counts only with this claim on the page, or with every count at 0.
      const searched = (t: string) => {
        const search = readFlipkartSpfSearch(t)
        return search.found === "none" || (search.found !== "unreadable" && t.includes(claimId))
      }
      let text = await this.openSpfPage(flipkartSpfClaimUrl(claimId), searched)
      if (readFlipkartSpfSearch(text).found === "unreadable") {
        const login = await completePortalLogin(this.browser, {
          marketplace: "Flipkart",
          portalUrl: resolvePortalLoginUrl("Flipkart", fixFlipkartPortalUrl(this.job.portalUrl || FLIPKART_RETURNS_URL)),
          username: this.job.credentials?.username || "",
          password: this.job.credentials?.password || "",
          failFastOnManualPrompt: true,
          waitMs: 8000,
        })
        if (!login.ok) {
          return { supported: true, statusText: "", loginRequired: true, note: "Flipkart session expired; sign in again to check claim status." }
        }
        text = await this.openSpfPage(flipkartSpfClaimUrl(claimId), searched)
        if (readFlipkartSpfSearch(text).found === "unreadable") {
          return { supported: true, statusText: "", loginRequired: true, note: "Flipkart session expired; sign in again to check claim status." }
        }
      }
      if (!searched(text)) {
        return { supported: true, statusText: "", note: `The Flipkart SPF Claims page did not show claim ${claimId}; check it there.` }
      }
      const search = readFlipkartSpfSearch(text)
      if (search.found === "unreadable") {
        return { supported: true, statusText: "", note: "The Flipkart SPF Claims page did not load its status counts." }
      }
      if (search.found === "none") {
        return { supported: true, statusText: "", note: `No SPF claim matches ${claimId} on this Flipkart account.` }
      }
      if (search.found === "many") {
        return { supported: true, statusText: "", note: `${claimId} matches more than one SPF claim; check it on the SPF Claims page.` }
      }
      const shot = path.join(this.workDir, `spf-claim-${claimId.replace(/[^0-9a-z]+/gi, "")}.png`)
      if (search.found === "auto_approved") {
        await this.browser.captureScreenshot(shot)
        return { supported: true, statusText: "Auto approved", screenshotPath: shot, note: `Claim ${claimId} is in Flipkart's auto-approved (FBF) list.` }
      }
      if (search.found !== "one") return { supported: true, statusText: "", note: `Claim ${claimId} could not be read on the SPF Claims page.` }
      const bucket = search.bucket
      let statusText = bucket.label
      let note = `Claim ${claimId} read from the Flipkart SPF Claims page.`
      if (bucket.status === "AUTO_CLOSE") {
        // Flipkart closed it because nobody answered; the reason wording is what the server's rules read as final.
        statusText = `${bucket.label} | Reason: closed without a seller response`
      }
      if (bucket.status === "APPROVED" || bucket.status === "REJECTED") {
        const details = readFlipkartSpfDetails(
          await this.openSpfPage(flipkartSpfClaimUrl(claimId, bucket.status, true), (t) => t.includes("Claim Details") && t.includes(claimId)),
        )
        if (bucket.status === "APPROVED") {
          note = [details.approvedAmount && `Final Approved Amount: ${details.approvedAmount}`, details.approvalReason && `Approval Reason: ${details.approvalReason}`]
            .filter(Boolean)
            .join(" · ") || note
        } else if (details.latestMessage) {
          statusText = `${bucket.label} | Reason: ${details.latestMessage}`
          note = `Rejected: ${details.latestMessage}`
        }
      }
      await this.browser.captureScreenshot(shot)
      return { supported: true, statusText, screenshotPath: shot, note }
    } catch (err) {
      return { supported: true, statusText: "", note: `Flipkart claim status check failed: ${err instanceof Error ? err.message : String(err)}` }
    }
  }

  /** Opens a Seller Hub page and waits (up to about 15 s) until its text satisfies `ready`; returns the text. */
  private async openSpfPage(url: string, ready: (text: string) => boolean): Promise<string> {
    await this.browser.navigate(url)
    let text = ""
    for (let i = 0; i < 15; i++) {
      await this.delay(1000)
      text = await this.browser.evaluate<string>(`document.body ? document.body.innerText : ''`).catch(() => "")
      if (ready(text)) break
    }
    return text
  }
}

/** The live Seller Hub pages (seen 2026-12-05). "#dashboard/returns-v2", saved on older logins, is a 404. */
export const FLIPKART_RETURNS_URL = "https://seller.flipkart.com/index.html#dashboard/returnsV2"
export const FLIPKART_SPF_URL = "https://seller.flipkart.com/index.html#dashboard/payments/spf"

export function fixFlipkartPortalUrl(url: string): string {
  return url.replace("#dashboard/returns-v2", "#dashboard/returnsV2")
}

/** The SPF Claims status cards, in page order, with the page's own filter value for each. */
export const FLIPKART_SPF_BUCKETS: ReadonlyArray<{ label: string; status: string }> = [
  { label: "Awaiting your Response", status: "SELLER_PENDING" },
  { label: "Processing", status: "PROCESSING" },
  { label: "Approved", status: "APPROVED" },
  { label: "Closed for No Response", status: "AUTO_CLOSE" },
  { label: "Not Approved", status: "REJECTED" },
]

/** The SPF Claims page searched for one claim; `openDetails` also opens that claim's details panel. */
export function flipkartSpfClaimUrl(claimId: string, status = "PROCESSING", openDetails = false): string {
  const query = {
    claim: { claim_id: openDetails ? claimId : "" },
    filter: { search: claimId, searchOption: "", status },
    pagination: { page_size: 10, starting_page: 1 },
    createClaim: { type: "", value: "" },
    searchClaim: { open: false, searchMode: false, searchText: "" },
    claimsRefresh: false,
  }
  return `${FLIPKART_SPF_URL}?query=${encodeURIComponent(JSON.stringify(query))}`
}

export type FlipkartSpfSearch =
  | { found: "unreadable" | "none" | "many" | "auto_approved" }
  | { found: "one"; bucket: { label: string; status: string } }

/** Reads the status cards ("1\nApproved") after a claim search; only a page showing all five counts is read. */
export function readFlipkartSpfSearch(text: string): FlipkartSpfSearch {
  const counts: Array<{ label: string; status: string; count: number }> = []
  for (const bucket of FLIPKART_SPF_BUCKETS) {
    const match = text.match(new RegExp(`(?:^|\\n)\\s*(\\d+)\\s*\\n\\s*${bucket.label}\\s*(?=\\n|$)`, "i"))
    if (!match) return { found: "unreadable" }
    counts.push({ ...bucket, count: Number(match[1]) })
  }
  const held = counts.filter((bucket) => bucket.count > 0)
  if (held.length === 1 && held[0].count === 1) return { found: "one", bucket: { label: held[0].label, status: held[0].status } }
  if (held.length > 0) return { found: "many" }
  const autoApproved = Number(text.match(/Auto approved\s*\((\d+)\)/i)?.[1] || 0)
  return autoApproved > 0 ? { found: "auto_approved" } : { found: "none" }
}

/** The claim details panel: final approved amount, approval reason, and Flipkart's latest message (its reason). */
export function readFlipkartSpfDetails(text: string): { approvedAmount: string; approvalReason: string; latestMessage: string } {
  const approvedAmount = (text.match(/Final Approved Amount:\s*(₹\s*[\d,]+(?:\.\d+)?)/i)?.[1] || "").replace(/\s+/g, "")
  const approvalReason = (text.match(/Approval Reason:\s*\n?\s*([^\n]+)/i)?.[1] || "").trim()
  const greeting = Math.max(text.lastIndexOf("Dear Seller"), text.lastIndexOf("Dear Sir/Ma'am"))
  const latestMessage = greeting >= 0
    ? text.slice(greeting).replace(/^Dear (?:Seller|Sir\/Ma'am),?/i, "").replace(/\s+/g, " ").trim().slice(0, 300)
    : ""
  return { approvedAmount, approvalReason, latestMessage }
}
