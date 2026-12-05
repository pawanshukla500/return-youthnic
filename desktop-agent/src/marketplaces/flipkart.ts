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
 * Flipkart SPF (Seller Protection Fund) issue reason mapping: the exact "Issue Type" wording of the live
 * "Raise New SPF Claim" form under Issue Area "Main Product" (read 2026-12-05).
 * Never invent an issue label: unmapped codes pause for manual review. `wrong_barcode_rto` has no type on the
 * received-packet form, so those claims go to a person.
 */
export const FLIPKART_SPF_ISSUE_LABELS: Record<string, string> = {
  wrong_return: "I received a wrong product",
  missing_items: "Product was missing from the received return",
  damaged_return: "I received a damaged product",
  used_product: "I received a used product",
}

export function resolveFlipkartIssueLabel(issueCode: string): string | null {
  return FLIPKART_SPF_ISSUE_LABELS[(issueCode || "").trim()] ?? null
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

/** Live "Raise New SPF Claim" form (Seller Hub, read 2026-12-05): every mapped issue type sits under this area. */
export const FLIPKART_SPF_ISSUE_AREA = "Main Product"
/** The form wants at least 3 evidence photos, keeps at most 5 (a 6th is dropped), and takes 1000 description characters. */
export const FLIPKART_MIN_PHOTOS = 3
export const FLIPKART_MAX_PHOTOS = 5
export const FLIPKART_DESCRIPTION_MAX = 1000

const SPF_SEARCH_INPUT = 'input[placeholder^="Search by Tracking ID"]'
const FIND_RETURN_INPUT = 'input[placeholder^="Eg. FM"]'
const DESCRIPTION_INPUT = 'textarea[placeholder^="Describe the specific issue"]'
const RETURN_RADIO = 'input[type="radio"][name="received-return-selection"]'

/** The Shipping Label (one image from the label slot) and up to 5 evidence photos from every other image slot. */
export function pickFlipkartEvidence(files: Map<string, string[]>): { label: string | null; photos: string[] } {
  const isImage = (file: string) => /\.(jpe?g|png|webp)$/i.test(file)
  const label = (files.get("reverse_waybill") || []).find(isImage) || null
  const photos = Array.from(files.entries())
    .filter(([key]) => key !== "reverse_waybill")
    .flatMap(([, list]) => list.filter(isImage))
    .slice(0, FLIPKART_MAX_PHOTOS)
  return { label, photos }
}

/** The claim's stored description (verbatim from the app), else a plain one; cut to the form's limit. */
export function buildFlipkartDescription(
  claim: { claimDescription: string; claimContent: string; orderNumber: string; trackingId: string },
  issueLabel: string,
): string {
  // A text box keeps "\n" only, so a description saved with Windows line breaks is normalised first.
  const text = (claim.claimDescription || claim.claimContent || "").replace(/\r\n?/g, "\n").trim() ||
    `Order ID: ${claim.orderNumber}\nTracking ID: ${claim.trackingId}\nIssue: ${issueLabel}\n\nPlease review the attached photos and approve the SPF claim.`
  // shortcut: a text over 1000 characters is cut at the limit; the app's templates fit, only a hand-edited one may not.
  return text.length > FLIPKART_DESCRIPTION_MAX ? text.slice(0, FLIPKART_DESCRIPTION_MAX).trimEnd() : text
}

/** How many return packets the panel's find box answered with; null while it has not answered. */
export function readFlipkartReturnSearch(text: string): number | null {
  const found = text.match(/(\d+)\s+Return Packets?\s+Found/i)
  if (found) return Number(found[1])
  return /no return packets?\s+found/i.test(text) ? 0 : null
}

/** The claim's product among the found return's cards (by Order Item ID, else the only card) and whether it is eligible. */
export function pickFlipkartReturnItem(
  cards: Array<{ text: string; disabled: boolean }>,
  itemId: string,
): { index: number; eligible: boolean } | null {
  const want = (itemId || "").replace(/\D/g, "")
  let index = want.length >= 9 ? cards.findIndex((card) => card.text.match(/\d+/g)?.includes(want)) : -1
  if (index < 0 && cards.length === 1) index = 0
  if (index < 0) return null
  const card = cards[index]
  const count = card.text.match(/(\d+)\s*\/\s*\d+\s+Eligible/i)
  return { index, eligible: !card.disabled && (!count || Number(count[1]) > 0) }
}

/**
 * The Claim ID (20-25 digits; Return IDs are 26, order and item IDs 18) on an SPF Claims list searched by tracking ID:
 * the one whose card or row names `itemId`, else the only one listed.
 */
export function findFlipkartClaimIdInList(text: string, itemId = ""): string | null {
  const hits = Array.from(text.matchAll(/(?<![\dA-Za-z])(\d{20,25})(?!\d)/g))
  const want = (itemId || "").replace(/\D/g, "")
  if (want.length >= 9) {
    for (let i = 0; i < hits.length; i++) {
      if (text.slice(hits[i].index, hits[i + 1]?.index ?? text.length).includes(want)) return hits[i][1]
    }
  }
  return hits.length === 1 ? hits[0][1] : null
}

/** The find and search boxes search on Enter (they have no button the page reacts to from a script). */
function pressEnterScript(selector: string): string {
  return `/*fk:press-enter*/(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return false;
    for (const type of ['keydown', 'keypress', 'keyup']) {
      el.dispatchEvent(new KeyboardEvent(type, { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, charCode: type === 'keypress' ? 13 : 0, bubbles: true, cancelable: true }));
    }
    return true;
  })()`
}

/** One step of a form dropdown (react-select): "open" its menu, "pick" an exact option, or read its "value". */
function selectScript(field: string, step: "open" | "pick" | "value", option = ""): string {
  const action = {
    value: `const value = box.querySelector('.Select-value-label, .Select-value'); return value ? (value.textContent || '').trim() : '';`,
    open: `const control = box.querySelector('.Select-control'); if (!control) return false; fire(control, ['mousedown']); return true;`,
    pick: `const pick = Array.from(box.querySelectorAll('.Select-option')).find((o) => (o.textContent || '').trim() === ${JSON.stringify(option)});
    if (!pick) return false; fire(pick, ['mousedown', 'mouseup', 'click']); return true;`,
  }[step]
  return `/*fk:select-${step}*/(() => {
    const label = Array.from(document.querySelectorAll('*')).find((e) => e.childElementCount === 0 && (e.textContent || '').trim() === ${JSON.stringify(field)});
    const box = label && label.parentElement;
    if (!box) return ${step === "value" ? "''" : "false"};
    const fire = (el, types) => types.forEach((type) => el.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, view: window, button: 0 })));
    ${action}
  })()`
}

/**
 * Tags the file box of the form section headed `title` as `key` and returns its picture count. With `keep`, it also
 * removes every picture after the first `keep`: this form adds one copy of the file per change event, and before 1.3.46
 * the desktop browser's upload fired three (seen live 2026-12-05). Uploads fire one now; the trim stays as a safety net.
 */
function uploadSectionScript(title: string, key: string, keep = -1): string {
  return `/*fk:upload-section*/(() => {
    const head = Array.from(document.querySelectorAll('*')).find((e) => e.childElementCount === 0 && (e.textContent || '').trim() === ${JSON.stringify(title)});
    let section = head && head.parentElement;
    while (section && !section.querySelector('input[type="file"]')) section = section.parentElement;
    if (!section) return -1;
    section.querySelector('input[type="file"]').setAttribute('data-return-app-upload', ${JSON.stringify(key)});
    const pictures = Array.from(section.querySelectorAll('img'));
    if (${keep} >= 0) {
      pictures.slice(${keep}).reverse().forEach((img) => {
        const remove = img.parentElement && img.parentElement.querySelector('[class*="RemoveBtn"]');
        if (remove) remove.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window }));
      });
    }
    return pictures.length;
  })()`
}

export class FlipkartAutomation extends BaseMarketplaceAutomation {
  readonly marketplaceName = "Flipkart"

  async execute(action: "prepare" | "submit"): Promise<MarketplaceAutomationResult> {
    const claim = this.job.claim
    const issueLabel = resolveFlipkartIssueLabel(claim.marketplaceIssueCode)
    if (!issueLabel) {
      return {
        success: false,
        stage: "manual_intervention_required",
        manualActionReason: `Claim issue "${claim.marketplaceIssueCode || "missing"}" has no verified Flipkart SPF category. An operator must review this claim manually.`,
      }
    }
    const trackingId = (claim.trackingId || "").trim()
    const evidence = pickFlipkartEvidence(this.evidenceFilesMap)
    if (!trackingId || !evidence.label || evidence.photos.length < FLIPKART_MIN_PHOTOS) {
      return {
        success: false,
        stage: "manual_intervention_required",
        checkpoint: "evidence_missing",
        manualActionReason: !trackingId
          ? "This claim has no tracking ID; Flipkart finds the return packet by it."
          : `Flipkart needs a Shipping Label photo and at least ${FLIPKART_MIN_PHOTOS} evidence photos; this claim has ${evidence.label ? 1 : 0} label and ${evidence.photos.length} evidence photos.`,
      }
    }

    const portalUrl = resolvePortalLoginUrl("Flipkart", fixFlipkartPortalUrl(this.job.portalUrl || FLIPKART_RETURNS_URL))
    logger.info(`Starting Flipkart SPF automation for Job #${this.job.jobId} (Tracking: ${trackingId}, Action: ${action})...`)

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
    const stop = async (checkpoint: string, reason: string, stage: "manual_intervention_required" | "not_eligible" = "manual_intervention_required"): Promise<MarketplaceAutomationResult> => {
      const shot = path.join(this.workDir, `${checkpoint}-flipkart-${this.job.jobId}.png`)
      await this.browser.captureScreenshot(shot)
      logger.warn(`Flipkart Job #${this.job.jobId}: ${reason}`)
      return { success: false, stage, screenshotPath: shot, checkpoint, manualActionReason: reason }
    }

    // Step 1: one SPF claim per return. A claim Flipkart already holds for this tracking ID is never raised again.
    const existingText = await this.searchSpfClaims(trackingId)
    const existing = readFlipkartSpfSearch(existingText)
    if (existing.found === "unreadable") {
      return stop("spf_page_unreadable", "The Flipkart SPF Claims page did not load its status counts. Retry this claim.")
    }
    if (existing.found !== "none") {
      const known = findFlipkartClaimIdInList(existingText, claim.subOrderId)
      return stop(
        "spf_claim_exists",
        `Flipkart already holds an SPF claim for tracking ID ${trackingId}${known ? ` (Claim ID ${known})` : ""}. Check it on the SPF Claims page and record its Claim ID here; it was not raised again.`,
      )
    }

    // Step 2: Raise New Claim → "Issue(s) with a received return packet", then find the return by its tracking ID.
    const opened = (await this.browser.clickByExactText("Raise New Claim")) &&
      (await this.delay(800), await this.browser.clickByExactText("Issue(s) with a received return packet")) &&
      (await this.waitForSelector(FIND_RETURN_INPUT, 8000))
    if (!opened) return stop("raise_claim_missing", "Flipkart's Raise New Claim panel did not open. Check the SPF Claims page in the open browser.")
    await this.humanType(FIND_RETURN_INPUT, trackingId)
    await this.delay(300)
    await this.browser.evaluate(pressEnterScript(FIND_RETURN_INPUT)).catch(() => false)
    let foundText = ""
    let packets: number | null = null
    for (let i = 0; i < 15 && packets === null; i++) {
      await this.delay(1000)
      foundText = await this.pageText()
      packets = readFlipkartReturnSearch(foundText)
    }
    // Only the claim panel (last on the page) speaks for this return; menus and Setu AI suggestions sit above it.
    const blocker = detectFlipkartEarlyBlocker(foundText.slice(Math.max(0, foundText.lastIndexOf("Raise New SPF Claim"))))
    if (packets === 0 || blocker) {
      return stop("not_eligible", `Not eligible on Flipkart SPF: ${blocker || `Flipkart found no return packet for tracking ID ${trackingId}.`}`, "not_eligible")
    }
    if (packets === null) return stop("return_search_unanswered", `Flipkart did not answer the return search for tracking ID ${trackingId}. Retry this claim.`)

    const cards = await this.browser.evaluate<Array<{ text: string; disabled: boolean }>>(`/*fk:return-cards*/Array.from(document.querySelectorAll(${JSON.stringify(RETURN_RADIO)})).map((r) => ({ text: ((r.closest('label') || (r.parentElement && r.parentElement.parentElement) || r).innerText || '').slice(0, 300), disabled: Boolean(r.disabled) }))`).catch(() => [])
    const item = pickFlipkartReturnItem(cards, claim.subOrderId)
    if (!item) return stop("return_item_unclear", `The return for ${trackingId} lists ${cards.length} products and none matches item ${claim.subOrderId || "(none)"}. Pick the product by hand.`)
    if (!item.eligible) return stop("not_eligible", `Not eligible on Flipkart SPF: the product in return ${trackingId} is not eligible for a claim.`, "not_eligible")
    await this.browser.evaluate(`/*fk:pick-return*/(() => { const r = document.querySelectorAll(${JSON.stringify(RETURN_RADIO)})[${item.index}]; if (r) r.click(); return Boolean(r && r.checked) })()`).catch(() => false)
    await this.delay(400)
    if (!(await this.browser.clickByExactText("Proceed to Raise Claim")) || !(await this.waitForSelector(DESCRIPTION_INPUT, 10000))) {
      return stop("claim_form_missing", "Flipkart's claim form did not open after Proceed to Raise Claim.")
    }
    await this.reportCheckpoint("category_opened", `Opened the Flipkart SPF claim form for ${trackingId}. Issue: ${issueLabel}`)

    // Step 3: issue area and type in the portal's exact wording; a type the form does not list goes to a person.
    for (const [field, option] of [["Issue Area of Affected Item", FLIPKART_SPF_ISSUE_AREA], ["Issue Type", issueLabel]]) {
      await this.browser.evaluate(selectScript(field, "open")).catch(() => false)
      await this.delay(500)
      await this.browser.evaluate(selectScript(field, "pick", option)).catch(() => false)
      await this.delay(500)
      const chosen = await this.browser.evaluate<string>(selectScript(field, "value")).catch(() => "")
      if (chosen !== option) return stop("issue_type_missing", `Flipkart's "${field}" list did not take "${option}". Choose it by hand.`)
    }

    // Step 4: description (verbatim from the app, cut to 1000), the label, then the evidence photos one at a time.
    const description = buildFlipkartDescription(claim, issueLabel)
    await this.humanType(DESCRIPTION_INPUT, description)
    const typed = await this.browser.evaluate<string>(`/*fk:description*/(document.querySelector(${JSON.stringify(DESCRIPTION_INPUT)}) || {}).value || ''`).catch(() => "")
    if (typed.replace(/\r\n/g, "\n") !== description) return stop("description_not_taken", "Flipkart's Issue Description box did not take the claim text.")
    if (!(await this.attach("Upload Shipping Label", "label", [evidence.label])) || !(await this.attach("Evidence of Issue", "evidence", evidence.photos))) {
      return stop("evidence_upload_failed", `${this.marketplaceName} did not take the evidence files. Attach them in the open browser, or retry this claim.`)
    }
    const ready = await this.browser.evaluate<boolean>(`/*fk:submit-ready*/(() => { const b = Array.from(document.querySelectorAll('button')).find((x) => (x.innerText || '').trim() === 'Submit Claim'); return Boolean(b && !b.disabled) })()`).catch(() => false)
    if (!ready) return stop("submit_disabled", "Flipkart's Submit Claim button stayed disabled after the form was filled. Check the form in the open browser.")
    await this.reportCheckpoint("details_filled", `Filled the Flipkart SPF claim: ${issueLabel}, 1 label and ${evidence.photos.length} evidence photos.`)

    // Step 5: Capture Prepared Screenshot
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

    // Step 6: Submission. The server records "submitting_clicked" before Submit is pressed: if this run stops
    // after the click, the claim goes to a person instead of being filed a second time. No record, no click.
    const preUrl = await this.browser.evaluate<string>(`window.location.href`).catch(() => "")
    const shownBefore = extractFlipkartIncidentId(preUrl, await this.pageText(), claim.orderNumber)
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
    await this.delay(4000)

    const confScreenshot = path.join(this.workDir, `submitted-flipkart-${this.job.jobId}.png`)
    await this.browser.captureScreenshot(confScreenshot)
    const postUrl = await this.browser.evaluate<string>(`window.location.href`).catch(() => "")
    const found = extractFlipkartIncidentId(postUrl, await this.pageText(), claim.orderNumber)
    // An ID that was already on the page before Submit belongs to an earlier claim.
    const fromPage = found && found !== shownBefore ? found : null
    // The SPF Claims list searched by this tracking ID (empty before Submit) names the new claim's Claim ID, which is
    // what the ticket follow-up searches by; the page's own message is the fallback.
    const listText = await this.searchSpfClaims(trackingId)
    const fromList = readFlipkartSpfSearch(listText).found === "one" ? findFlipkartClaimIdInList(listText, claim.subOrderId) : null
    const incidentId = fromList || fromPage

    if (incidentId) {
      logger.info(`Flipkart SPF claim successfully submitted! Claim ID: ${incidentId}`)
      await this.reportCheckpoint("ticket_extracted", `Claim raised: ${incidentId}`)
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
      manualActionReason: `Flipkart SPF claim was submitted for ${trackingId}, but its Claim ID could not be read. Search the tracking ID on the SPF Claims page and record the Claim ID.`,
    }
  }

  private async pageText(): Promise<string> {
    return this.browser.evaluate<string>(`document.body ? document.body.innerText : ''`).catch(() => "")
  }

  /** The SPF Claims page (Processing list) searched by tracking ID; returns its text once the search has settled. */
  private async searchSpfClaims(trackingId: string): Promise<string> {
    await this.browser.navigate(flipkartSpfClaimUrl(""))
    if (!(await this.waitForSelector(SPF_SEARCH_INPUT, 15000))) return ""
    // The whole account's counts, once loaded: a search result only counts when it differs from them.
    let unsearched = ""
    for (let i = 0; i < 15 && readFlipkartSpfSearch(unsearched).found === "unreadable"; i++) {
      await this.delay(1000)
      unsearched = await this.pageText()
    }
    await this.humanType(SPF_SEARCH_INPUT, trackingId)
    await this.delay(300)
    await this.browser.evaluate(pressEnterScript(SPF_SEARCH_INPUT)).catch(() => false)
    let last = ""
    for (let i = 0; i < 15; i++) {
      await this.delay(1000)
      const text = await this.pageText()
      const applied = await this.browser.evaluate<boolean>(`/*fk:search-applied*/decodeURIComponent(location.hash).includes(${JSON.stringify(trackingId)})`).catch(() => false)
      // Two equal reads after the search reached the URL and the counts changed: they are this tracking ID's counts.
      if (applied && text === last && text !== unsearched && readFlipkartSpfSearch(text).found !== "unreadable") return text
      last = text
    }
    // Same counts as the whole account (an account with no claims at all), or the page never settled.
    return last
  }

  /** Attaches files one at a time to a form section's file box; each must end as exactly one new picture. */
  private async attach(title: string, key: string, files: string[]): Promise<boolean> {
    const count = (keep?: number) => this.browser.evaluate<number>(uploadSectionScript(title, key, keep)).catch(() => -1)
    // Pictures appear as Flipkart's uploads finish, copies included: wait until the count moved off `from` and then
    // held still for 1.5 s (at most 15 s).
    const settle = async (from: number): Promise<number> => {
      let last = from
      for (let i = 0, still = 0; i < 30 && (last === from || still < 3); i++) {
        await this.delay(500)
        const now = await count()
        still = now === last ? still + 1 : 0
        last = now
      }
      return last
    }
    for (const file of files) {
      const before = await count()
      if (before < 0 || !(await this.uploadFiles(`input[type="file"][data-return-app-upload="${key}"]`, [file]))) return false
      let now = await settle(before)
      for (let tries = 0; now > before + 1 && tries < 3; tries++) {
        await count(before + 1)
        now = await settle(-1)
      }
      if (now !== before + 1) return false
    }
    return true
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
