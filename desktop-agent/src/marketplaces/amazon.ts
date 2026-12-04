import path from "node:path"
import {
  BaseMarketplaceAutomation,
  type ClaimStatusCheckResult,
  type MarketplaceAutomationResult,
} from "./base-automation.js"
import { isPortalLoggedIn, resolvePortalLoginUrl } from "../portal-login.js"
import { logger } from "../logger.js"

/**
 * Amazon SAFE-T (Safe-T) issue reason mapping.
 * Never invent an issue label: unmapped codes pause for manual review.
 */
export const AMAZON_SAFE_T_ISSUE_LABELS: Record<string, string> = {
  wrong_return: "Wrong / Different Item Returned",
  missing_items: "Missing Item / Empty Package",
  damaged_return: "Damaged / Defective Return",
  used_product: "Used / Unsellable Item Returned",
  wrong_barcode_rto: "Wrong Barcode / LPN Mismatch",
}

export function resolveAmazonIssueLabel(issueCode: string): string | null {
  return AMAZON_SAFE_T_ISSUE_LABELS[(issueCode || "").trim()] ?? null
}

/** Amazon SAFE-T photo categories, matching the portal form fields. */
export type AmazonSafeTUploadField =
  | "return_contents"
  | "return_package_with_shipping_label"
  | "item_serial_number"

/** Per-category upload limits on the SAFE-T form. */
export const AMAZON_SAFE_T_LIMITS: Record<AmazonSafeTUploadField, number> = {
  return_contents: 2,
  return_package_with_shipping_label: 2,
  item_serial_number: 1,
}

/**
 * Map an upload input's id/name/label to one of the three SAFE-T photo fields.
 * Returns null for anything unrecognized so the claim pauses rather than filing wrong evidence.
 */
export function resolveAmazonUploadField(inputIdOrLabel: string): AmazonSafeTUploadField | null {
  const norm = (inputIdOrLabel || "").toLowerCase()
  if (!norm) return null
  if (norm.includes("serial")) return "item_serial_number"
  if (norm.includes("shipping label") || norm.includes("returned package")) {
    return "return_package_with_shipping_label"
  }
  if (norm.includes("contents") || norm.includes("content")) return "return_contents"
  return null
}

const AMAZON_EARLY_BLOCKERS = [
  "already raised",
  "not eligible for safe-t",
  "claim window expired",
  "return not delivered",
  "in transit",
  "claim rejected previously",
]

export function detectAmazonEarlyBlocker(text: string): string | null {
  const raw = (text || "").trim()
  if (!raw) return null
  const lower = raw.toLowerCase()
  for (const phrase of AMAZON_EARLY_BLOCKERS) {
    if (lower.includes(phrase)) {
      return raw.replace(/\s+/g, " ").slice(0, 400)
    }
  }
  return null
}

/**
 * Pure helper to extract the SAFE-T Claim ID from confirmation text or URL.
 * Only labelled IDs are accepted; guesses are never filed as tickets.
 */
export function extractAmazonClaimId(url: string, text: string, orderNumber: string): string | null {
  const known = new Set<string>()
  for (const digits of String(orderNumber || "").match(/\d{9,16}/g) || []) {
    known.add(digits)
  }

  const labelled = /(?:safe-?t\s*)?(?:claim|case)[-_\s]*(?:id|number|#)?[-_\s#:=/]*((?:[A-Za-z]{2,}-)?\d[A-Za-z0-9_\-]{4,})/gi
  for (const source of [text, url]) {
    for (const match of source.matchAll(labelled)) {
      const candidate = (match[1] ?? "").trim()
      if (candidate && /\d/.test(candidate) && !known.has(candidate)) return candidate
    }
  }

  return null
}

/**
 * A post-submit Claim ID is only trusted when it is new: it must not already
 * appear in either the pre-submit page text or the pre-submit URL (a stale case
 * ID carried in the URL must never be filed as this claim's ticket).
 */
export function isFreshAmazonClaimId(candidate: string | null, preSubmitText: string, preSubmitUrl: string): boolean {
  if (!candidate) return false
  return !preSubmitText.includes(candidate) && !preSubmitUrl.includes(candidate)
}

/**
 * The claim is only trusted when the page under inspection names the job's
 * order. Empty order numbers never verify, so a blank search page can never
 * pass as the searched order.
 */
export function isAmazonOrderVerified(pageText: string, orderNumber: string): boolean {
  const order = (orderNumber || "").trim()
  if (!order) return false
  return (pageText || "").includes(order)
}

/**
 * A description entry is only trusted when the field actually holds the
 * intended text. Focusing alone (humanType returning true) never counts.
 */
export function isAmazonDescriptionVerified(fieldValue: string, expected: string): boolean {
  const actual = (fieldValue || "").trim()
  const want = (expected || "").trim()
  if (!actual || !want) return false
  return actual.includes(want)
}

/**
 * Description fields, tried in order. A comma list never prioritizes by
 * list order, so the caller probes each selector in sequence and the generic
 * textarea is only ever the last resort.
 */
export const AMAZON_DESCRIPTION_SELECTORS = [
  'textarea[name*="description" i]',
  'textarea[id*="description" i]',
  'textarea[placeholder*="description" i]',
  'input[name*="description" i]',
  'textarea[placeholder*="remarks" i]',
  'textarea[aria-label*="description" i]',
  'textarea',
]

/**
 * JavaScript that clicks a SAFE-T trigger bound to the searched order. Only
 * the trigger's closest row-like ancestor counts: wrappers such as tbody or
 * table can contain a sibling row naming the order, so a generic ancestor
 * walk could click another order's action. Nothing is clicked otherwise.
 */
export function amazonOrderBoundTriggerScript(orderNumber: string): string {
  return `(() => {
    const order = ${JSON.stringify(orderNumber)};
    const triggers = Array.from(document.querySelectorAll('button, a, [role="button"]')).filter((el) => {
      const t = (el.textContent || '').trim().toLowerCase();
      return t.includes('safe-t') || t.includes('safe t') || t.includes('raise claim') || t.includes('file claim') || t.includes('new claim');
    });
    for (const trigger of triggers) {
      if (trigger.getBoundingClientRect().width <= 0) continue;
      const row = trigger.closest('tr, li, article, [class*="row"], [class*="item"], [class*="card"]');
      if (!row) continue;
      if (!(row.textContent || '').includes(order)) continue;
      trigger.click();
      return true;
    }
    return false;
  })()`
}

/**
 * JavaScript returning the text of the opened form/dialog/modal, falling back
 * to the whole page only when no form-like element exists. Scoping to the
 * opened form stops a results list behind it from satisfying the order check.
 */
export function amazonFormTextScript(): string {
  return `(() => {
    const cands = Array.from(document.querySelectorAll('[role="dialog"], .modal, form, [class*="modal"], [class*="dialog"]'))
      .filter((el) => el.getBoundingClientRect().width > 0);
    if (cands.length > 0) {
      cands.sort((a, b) => (b.getBoundingClientRect().width * b.getBoundingClientRect().height) - (a.getBoundingClientRect().width * a.getBoundingClientRect().height));
      return cands[0].innerText || '';
    }
    return document.body ? document.body.innerText : '';
  })()`
}

/**
 * JavaScript click script for the enabled Amazon SAFE-T Submit/Confirm button.
 * The search is restricted to the verified form/dialog: the largest visible
 * dialog/modal/form must name the job order, and only buttons inside it are
 * clicked. Falls back to the document only when no form-like element exists
 * (full-page form), so a control behind an opened modal can never be hit.
 */
export function amazonSubmitClickScript(orderNumber: string): string {
  return `(() => {
    const order = ${JSON.stringify(orderNumber)};
    const scopeCands = Array.from(document.querySelectorAll('[role="dialog"], .modal, form, [class*="modal"], [class*="dialog"]'))
      .filter((el) => el.getBoundingClientRect().width > 0);
    let scope = document;
    if (scopeCands.length > 0) {
      scopeCands.sort((a, b) => (b.getBoundingClientRect().width * b.getBoundingClientRect().height) - (a.getBoundingClientRect().width * a.getBoundingClientRect().height));
      scope = scopeCands[0];
      if (!(scope.innerText || '').includes(order)) return false;
    } else if (!(document.body ? document.body.innerText : '').includes(order)) {
      return false;
    }
    const candidates = Array.from(scope.querySelectorAll('button, [role="button"], input[type="submit"]'));
    const match = candidates.find((el) => {
      const isInput = el instanceof HTMLInputElement;
      const text = (isInput ? el.value : (el.textContent || '')).trim().toLowerCase();
      const rect = el.getBoundingClientRect();
      const style = window.getComputedStyle ? window.getComputedStyle(el) : null;
      if (style && (style.visibility === 'hidden' || style.display === 'none')) return false;
      const visible = rect.width > 0 && rect.height > 0 && (el.offsetParent !== null || (style && style.position === 'fixed'));
      const disabled = Boolean(el.disabled || el.getAttribute('aria-disabled') === 'true');
      const isSubmitText = text === 'submit' || text === 'submit claim' || text === 'submit request' || text === 'create claim' || text === 'file claim' || text === 'confirm';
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

/**
 * JavaScript returning the value of the first visible, enabled description
 * field inside the opened SAFE-T form (or the document when no form-like
 * element exists), or null when no such field exists. Hidden fields never
 * satisfy this probe, so typing must land on the visible form.
 */
export function amazonDescriptionValueScript(selector: string): string {
  return `(() => {
    let scope = document;
    const scopeCands = Array.from(document.querySelectorAll('[role="dialog"], .modal, form, [class*="modal"], [class*="dialog"]'))
      .filter((el) => el.getBoundingClientRect().width > 0);
    if (scopeCands.length > 0) {
      scopeCands.sort((a, b) => (b.getBoundingClientRect().width * b.getBoundingClientRect().height) - (a.getBoundingClientRect().width * a.getBoundingClientRect().height));
      scope = scopeCands[0];
    }
    const els = Array.from(scope.querySelectorAll(${JSON.stringify(selector)}));
    for (const el of els) {
      if (el.disabled) continue;
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) continue;
      const style = window.getComputedStyle ? window.getComputedStyle(el) : null;
      if (style && (style.visibility === 'hidden' || style.display === 'none')) continue;
      return el.value || '';
    }
    return null;
  })()`
}

/**
 * JavaScript selecting the SAFE-T issue category inside the verified form.
 * Only visible selects in the largest visible dialog/modal/form (or the
 * document when none exists) are considered, and success requires the
 * chosen value to be set on that select.
 */
export function amazonIssueSelectScript(issueLabel: string): string {
  return `(() => {
    let scope = document;
    const scopeCands = Array.from(document.querySelectorAll('[role="dialog"], .modal, form, [class*="modal"], [class*="dialog"]'))
      .filter((el) => el.getBoundingClientRect().width > 0);
    if (scopeCands.length > 0) {
      scopeCands.sort((a, b) => (b.getBoundingClientRect().width * b.getBoundingClientRect().height) - (a.getBoundingClientRect().width * a.getBoundingClientRect().height));
      scope = scopeCands[0];
    }
    const selects = Array.from(scope.querySelectorAll('select')).filter((s) => {
      if (s.disabled) return false;
      const rect = s.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    });
    const sel = selects.find((s) =>
      Array.from(s.options || []).some((o) => o.text.toLowerCase().includes('damaged') || o.text.toLowerCase().includes('wrong') || o.text.toLowerCase().includes('missing'))
    );
    if (!sel) return false;
    const wanted = ${JSON.stringify(issueLabel.toLowerCase())};
    const matches = Array.from(sel.options || []).filter((o) => o.text.trim().toLowerCase().includes(wanted));
    if (matches.length !== 1) return false;
    sel.value = matches[0].value;
    sel.dispatchEvent(new Event('change', { bubbles: true }));
    return sel.value === matches[0].value && sel.value !== '';
  })()`
}

/**
 * JavaScript enumerating the file inputs inside the verified SAFE-T form
 * (largest visible dialog/modal/form, or the document when none exists).
 * Each enumerated input is tagged with its slot index so upload and
 * verification later address that exact element, never the first input
 * matching a global selector. Background forms must never contribute
 * evidence to the active claim.
 */
export function amazonFileInputsScript(): string {
  return `(() => {
    let scope = document;
    const scopeCands = Array.from(document.querySelectorAll('[role="dialog"], .modal, form, [class*="modal"], [class*="dialog"]'))
      .filter((el) => el.getBoundingClientRect().width > 0);
    if (scopeCands.length > 0) {
      scopeCands.sort((a, b) => (b.getBoundingClientRect().width * b.getBoundingClientRect().height) - (a.getBoundingClientRect().width * a.getBoundingClientRect().height));
      scope = scopeCands[0];
    }
    return Array.from(scope.querySelectorAll('input[type="file"]')).map((el, slot) => {
      el.setAttribute('data-amazon-slot', String(slot));
      return {
        slot,
        id: el.id || '',
        name: el.name || '',
        label: (el.getAttribute('aria-label') || el.placeholder || (el.closest('label') ? el.closest('label').textContent : '') || (el.parentElement ? el.parentElement.textContent : '') || '').trim().slice(0, 160),
      };
    });
  })()`
}

/** JavaScript returning how many files the given upload input actually holds. */
export function amazonAcceptedFilesScript(selector: string): string {
  return `(() => { const el = document.querySelector(${JSON.stringify(selector)}); return el && el.files ? el.files.length : 0; })()`
}

/**
 * JavaScript listing visible, enabled, still-empty required controls inside
 * the opened SAFE-T form (or the document when no form-like element exists):
 * required text inputs, textareas and selects that the bot does not fill
 * itself (description and issue selection are already filled by then, and
 * file inputs are handled as evidence). Any hit pauses for manual review.
 */
export function amazonRequiredFieldsScript(): string {
  return `(() => {
    let scope = document;
    const scopeCands = Array.from(document.querySelectorAll('[role="dialog"], .modal, form, [class*="modal"], [class*="dialog"]'))
      .filter((el) => el.getBoundingClientRect().width > 0);
    if (scopeCands.length > 0) {
      scopeCands.sort((a, b) => (b.getBoundingClientRect().width * b.getBoundingClientRect().height) - (a.getBoundingClientRect().width * a.getBoundingClientRect().height));
      scope = scopeCands[0];
    }
    const out = [];
    const els = Array.from(scope.querySelectorAll('input, textarea, select'));
    const radioGroups = new Map();
    for (const el of els) {
      const tag = el.tagName.toLowerCase();
      if (tag === 'input' && ['file', 'submit', 'button', 'hidden'].includes(el.type)) continue;
      const required = el.required || el.getAttribute('aria-required') === 'true';
      if (!required) continue;
      if (el.disabled) continue;
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) continue;
      const style = window.getComputedStyle ? window.getComputedStyle(el) : null;
      if (style && (style.visibility === 'hidden' || style.display === 'none')) continue;
      if (tag === 'input' && el.type === 'radio') {
        const key = el.name || el.id || 'radio';
        const group = radioGroups.get(key) || { checked: false, label: '' };
        if (el.checked) group.checked = true;
        if (!group.label) group.label = (el.getAttribute('aria-label') || el.name || el.id || 'radio').trim().slice(0, 80);
        radioGroups.set(key, group);
        continue;
      }
      if (tag === 'input' && el.type === 'checkbox') {
        if (el.checked) continue;
        const label = (el.getAttribute('aria-label') || el.name || el.id || 'checkbox').trim().slice(0, 80);
        out.push('checkbox:' + label);
        continue;
      }
      const value = (el.value || '').trim();
      if (value) continue;
      const label = (el.getAttribute('aria-label') || el.placeholder || el.name || el.id || tag).trim().slice(0, 80);
      out.push(tag + ':' + label);
    }
    for (const [key, group] of radioGroups) {
      if (!group.checked) out.push('radio:' + group.label);
    }
    return out;
  })()`
}

export class AmazonAutomation extends BaseMarketplaceAutomation {
  readonly marketplaceName = "Amazon"

  async execute(action: "prepare" | "submit"): Promise<MarketplaceAutomationResult> {
    const issueLabel = resolveAmazonIssueLabel(this.job.claim.marketplaceIssueCode)
    if (!issueLabel) {
      return {
        success: false,
        stage: "manual_intervention_required",
        manualActionReason: `Claim issue "${this.job.claim.marketplaceIssueCode || "missing"}" has no verified Amazon SAFE-T category. An operator must review this claim manually.`,
      }
    }

    const portalUrl = resolvePortalLoginUrl("Amazon", this.job.portalUrl || "https://sellercentral.amazon.in/")
    logger.info(`Starting Amazon SAFE-T automation for Job #${this.job.jobId} (Order: ${this.job.claim.orderNumber}, Action: ${action})...`)

    await this.browser.navigate(portalUrl)
    await this.delay(2000)

    // Check challenge (CAPTCHA / OTP)
    const challenge = await this.browser.detectCaptchaOrOtp()
    if (challenge.challengeDetected) {
      const shot = path.join(this.workDir, `challenge-amazon-${this.job.jobId}.png`)
      await this.browser.captureScreenshot(shot)
      return {
        success: false,
        stage: "manual_intervention_required",
        screenshotPath: shot,
        loginRequired: true,
        checkpoint: "login_required",
        manualActionReason: challenge.reason || "CAPTCHA or 2FA detected on Amazon Seller Central.",
      }
    }

    // Check session login state
    const currentUrl = await this.browser.evaluate<string>(`window.location.href`).catch(() => "")
    const bodyText = await this.browser.evaluate<string>(`document.body ? document.body.innerText : ''`).catch(() => "")
    const hasPassword = await this.browser.evaluate<boolean>(`Boolean(document.querySelector('input[type="password"]'))`).catch(() => false)
    const loggedIn = isPortalLoggedIn("Amazon", currentUrl, bodyText, hasPassword)

    if (!loggedIn) {
      if (this.job.credentials.username && this.job.credentials.password) {
        logger.info("Attempting auto-fill of Amazon seller credentials...")
        const userSelector = 'input[type="text"][name*="login" i], input[name="username" i], input[type="text"]'
        await this.humanType(userSelector, this.job.credentials.username)
        await this.humanType('input[type="password"]', this.job.credentials.password)
        await this.humanClick('button[type="submit"]')
        await this.delay(5000)
      } else {
        const shot = path.join(this.workDir, `login-needed-amazon-${this.job.jobId}.png`)
        await this.browser.captureScreenshot(shot)
        return {
          success: false,
          stage: "manual_intervention_required",
          screenshotPath: shot,
          loginRequired: true,
          checkpoint: "login_required",
          manualActionReason: "Please sign in to Amazon Seller Central in the open browser window.",
        }
      }
    }

    await this.reportCheckpoint("portal_authenticated", "Signed in to Amazon Seller Central.")

    // Step 2: Search the return order (required: never file against an unverified order)
    logger.info(`Searching for Amazon order ${this.job.claim.orderNumber}...`)
    const searchSelector = 'input[placeholder*="Order" i], input[placeholder*="Tracking" i], input[placeholder*="Return" i], input[type="search"]'
    const hasSearch = await this.waitForSelector(searchSelector, 10000)
    if (!hasSearch) {
      const shot = path.join(this.workDir, `search-missing-amazon-${this.job.jobId}.png`)
      await this.browser.captureScreenshot(shot)
      return {
        success: false,
        stage: "manual_intervention_required",
        screenshotPath: shot,
        checkpoint: "search_missing",
        manualActionReason: "Amazon order search was not found. Filing without verifying the order could target the wrong return; an operator must search it and run the job again.",
      }
    }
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
    const searchText = await this.browser.evaluate<string>(`document.body ? document.body.innerText : ''`).catch(() => "")
    if (!searchText.includes(this.job.claim.orderNumber)) {
      const shot = path.join(this.workDir, `order-unverified-amazon-${this.job.jobId}.png`)
      await this.browser.captureScreenshot(shot)
      return {
        success: false,
        stage: "manual_intervention_required",
        screenshotPath: shot,
        checkpoint: "order_unverified",
        manualActionReason: `Amazon order ${this.job.claim.orderNumber} was not found in the search results. The claim must never be filed against a different order; an operator must open it and run the job again.`,
      }
    }

    // Step 3: Check eligibility / early blockers
    const pageText = await this.browser.evaluate<string>(`document.body ? document.body.innerText : ''`).catch(() => "")
    const blocker = detectAmazonEarlyBlocker(pageText)
    if (blocker) {
      const shot = path.join(this.workDir, `not-eligible-amazon-${this.job.jobId}.png`)
      await this.browser.captureScreenshot(shot)
      logger.warn(`Amazon says return is not eligible: ${blocker}`)
      return {
        success: false,
        stage: "not_eligible",
        screenshotPath: shot,
        manualActionReason: `Not eligible on Amazon SAFE-T: ${blocker}`,
      }
    }

    // Step 4: Open the SAFE-T claim form (trigger bound to the searched order)
    logger.info("Looking for the SAFE-T claim form...")
    let safeTFormOpen = await this.browser.evaluate<boolean>(amazonOrderBoundTriggerScript(this.job.claim.orderNumber)).catch(() => false)

    if (safeTFormOpen) {
      await this.delay(2000)
      const formText = await this.browser.evaluate<string>(amazonFormTextScript()).catch(() => "")
      if (!isAmazonOrderVerified(formText, this.job.claim.orderNumber)) {
        const shot = path.join(this.workDir, `form-order-unverified-amazon-${this.job.jobId}.png`)
        await this.browser.captureScreenshot(shot)
        return {
          success: false,
          stage: "manual_intervention_required",
          screenshotPath: shot,
          checkpoint: "form_order_unverified",
          manualActionReason: `The opened Amazon form does not name order ${this.job.claim.orderNumber}. Filing could target a different return; an operator must open the correct order and run the job again.`,
        }
      }
    } else {
      const shot = path.join(this.workDir, `safe-t-form-missing-amazon-${this.job.jobId}.png`)
      await this.browser.captureScreenshot(shot)
      return {
        success: false,
        stage: "manual_intervention_required",
        screenshotPath: shot,
        checkpoint: "form_open_failed",
        manualActionReason: "Amazon SAFE-T claim form could not be opened automatically. Please open it in the browser and run the job again.",
      }
    }

    await this.reportCheckpoint("category_opened", `Opened Amazon SAFE-T claim section. Category: ${issueLabel}`)

    // Step 5: Fill description and select the issue category when the form offers one
    const description = this.job.claim.claimDescription || this.job.claim.claimContent ||
      `Team,\n\nOrder ID: ${this.job.claim.orderNumber}\nSKU: ${this.job.claim.sku || "NA"}\n` +
      `Issue: ${issueLabel}\nPlease approve SAFE-T reimbursement. ` +
      `Photographs: return contents, returned package with shipping label, and item serial number where applicable.\n\nRegards,\nReturn Team`

    let descSelector: string | null = null
    for (const sel of AMAZON_DESCRIPTION_SELECTORS) {
      const probe = await this.browser.evaluate<string | null>(amazonDescriptionValueScript(sel)).catch(() => null)
      if (probe !== null) {
        descSelector = sel
        break
      }
    }
    const descEntered = descSelector ? await this.humanType(descSelector, description) : false
    const descValue = descEntered && descSelector
      ? (await this.browser.evaluate<string | null>(amazonDescriptionValueScript(descSelector)).catch(() => null)) ?? ""
      : ""
    if (!descEntered || !isAmazonDescriptionVerified(descValue, description)) {
      const shot = path.join(this.workDir, `description-failed-amazon-${this.job.jobId}.png`)
      await this.browser.captureScreenshot(shot)
      return {
        success: false,
        stage: "manual_intervention_required",
        screenshotPath: shot,
        checkpoint: "description_failed",
        manualActionReason: "The Amazon SAFE-T description could not be entered automatically. The claim was not filed without its description; an operator must enter it and run the job again.",
      }
    }
    await this.delay(500)

    const issueSelected = await this.browser.evaluate<boolean>(amazonIssueSelectScript(issueLabel)).catch(() => false)
    if (!issueSelected) {
      const shot = path.join(this.workDir, `issue-select-amazon-${this.job.jobId}.png`)
      await this.browser.captureScreenshot(shot)
      return {
        success: false,
        stage: "manual_intervention_required",
        screenshotPath: shot,
        checkpoint: "issue_select_failed",
        manualActionReason: `Amazon SAFE-T issue category "${issueLabel}" could not be uniquely matched in the form. An operator must select it and run the job again.`,
      }
    }

    // Step 6: Upload the three categorized SAFE-T photographs (JPEG/JPG/PNG, max 2/2/1)
    const safeFiles = (field: AmazonSafeTUploadField) =>
      (this.evidenceFilesMap.get(field) || []).filter((f) => /\.(jpe?g|png)$/i.test(f))

    const fileInputs = await this.browser.evaluate<Array<{ slot: number; id: string; name: string; label: string }>>(amazonFileInputsScript()).catch(() => [])

    const attached = new Set<string>()
    if (fileInputs.length > 0) {
      logger.info(`Attaching SAFE-T evidence to ${fileInputs.length} Amazon upload boxes...`)
      for (const input of fileInputs) {
        const key = input.id || input.name || "file-input"
        const selector = `input[data-amazon-slot="${input.slot}"]`
        const field = resolveAmazonUploadField(`${input.id} ${input.name} ${input.label} ${key}`)
        if (!field) {
          const shot = path.join(this.workDir, `unknown-upload-amazon-${this.job.jobId}.png`)
          await this.browser.captureScreenshot(shot)
          return {
            success: false,
            stage: "manual_intervention_required",
            screenshotPath: shot,
            checkpoint: "upload_field_unknown",
            manualActionReason: `Amazon SAFE-T form shows an unrecognized file input ("${key}"). Evidence must not be filed into the wrong box; an operator must review this claim manually.`,
          }
        }
        const chosen = safeFiles(field).slice(0, AMAZON_SAFE_T_LIMITS[field])
        if (chosen.length > 0) {
          const ok = await this.uploadFiles(selector, chosen)
          const accepted = ok ? await this.browser.evaluate<number>(amazonAcceptedFilesScript(selector)).catch(() => 0) : 0
          if (accepted > 0) attached.add(field)
          await this.delay(1000)
        }
      }
    }

    const missingRequired = (["return_contents", "return_package_with_shipping_label"] as const).filter(
      (field) => !attached.has(field),
    )
    if (missingRequired.length > 0) {
      const shot = path.join(this.workDir, `evidence-missing-amazon-${this.job.jobId}.png`)
      await this.browser.captureScreenshot(shot)
      return {
        success: false,
        stage: "manual_intervention_required",
        screenshotPath: shot,
        checkpoint: "evidence_missing",
        manualActionReason: `Required SAFE-T photographs are missing (${missingRequired.join(", ")}). Upload them in the browser or recapture before filing.`,
      }
    }

    const unsupportedRequired = await this.browser.evaluate<string[]>(amazonRequiredFieldsScript()).catch(() => null)
    if (unsupportedRequired === null) {
      const shot = path.join(this.workDir, `required-inspect-failed-amazon-${this.job.jobId}.png`)
      await this.browser.captureScreenshot(shot)
      return {
        success: false,
        stage: "manual_intervention_required",
        screenshotPath: shot,
        checkpoint: "required_fields_uninspectable",
        manualActionReason: "The Amazon SAFE-T form's required fields could not be inspected automatically. The claim was not submitted; an operator must review it manually.",
      }
    }
    if (unsupportedRequired.length > 0) {
      const shot = path.join(this.workDir, `required-fields-amazon-${this.job.jobId}.png`)
      await this.browser.captureScreenshot(shot)
      return {
        success: false,
        stage: "manual_intervention_required",
        screenshotPath: shot,
        checkpoint: "required_fields_unsupported",
        manualActionReason: `Amazon SAFE-T form has required fields the bot does not fill (${unsupportedRequired.join(", ")}). The claim was not submitted; an operator must complete them and run the job again.`,
      }
    }

    await this.reportCheckpoint("details_filled", "Filled Amazon SAFE-T details and evidence.")

    // Step 7: Capture Prepared Screenshot
    const prepScreenshot = path.join(this.workDir, `prepared-amazon-${this.job.jobId}.png`)
    await this.browser.captureScreenshot(prepScreenshot)

    if (action === "prepare" && this.job.requireApprovalBeforeSubmit) {
      logger.info(`Amazon SAFE-T claim prepared for Job #${this.job.jobId}. Awaiting operator review.`)
      return {
        success: true,
        stage: "prepared",
        screenshotPath: prepScreenshot,
        checkpoint: "details_filled",
      }
    }

    // Step 8: Submission. The Claim ID is only trusted when it is new: it must not
    // already be present in the page text or the URL before this submission (a stale
    // case ID must never be filed as this claim's ticket).
    const preSubmitText = await this.browser.evaluate<string>(`document.body ? document.body.innerText : ''`).catch(() => null)
    const preSubmitUrl = await this.browser.evaluate<string>(`window.location.href`).catch(() => null)
    if (preSubmitText === null || preSubmitUrl === null) {
      const shot = path.join(this.workDir, `pre-submit-inspect-failed-amazon-${this.job.jobId}.png`)
      await this.browser.captureScreenshot(shot)
      return {
        success: false,
        stage: "manual_intervention_required",
        screenshotPath: shot,
        checkpoint: "pre_submit_uninspectable",
        manualActionReason: "The Amazon SAFE-T page could not be inspected before submission. The claim was not submitted; an operator must review it manually.",
      }
    }
    logger.info(`Submitting Amazon SAFE-T claim (Job #${this.job.jobId})...`)
    const submitted = await this.browser.evaluate<boolean>(amazonSubmitClickScript(this.job.claim.orderNumber)).catch(() => false)
    if (!submitted) {
      const shot = path.join(this.workDir, `submit-failed-amazon-${this.job.jobId}.png`)
      await this.browser.captureScreenshot(shot)
      return {
        success: false,
        stage: "manual_intervention_required",
        screenshotPath: shot,
        checkpoint: "submit_failed",
        manualActionReason: "Amazon SAFE-T submit control was not found or not enabled. The claim was not submitted; an operator must submit it in the browser.",
      }
    }
    await this.delay(3000)

    const confScreenshot = path.join(this.workDir, `submitted-amazon-${this.job.jobId}.png`)
    await this.browser.captureScreenshot(confScreenshot)

    const postUrl = await this.browser.evaluate<string>(`window.location.href`).catch(() => "")
    const postText = await this.browser.evaluate<string>(`document.body ? document.body.innerText : ''`).catch(() => "")
    const claimId = extractAmazonClaimId(postUrl, postText, this.job.claim.orderNumber)
    const isFreshClaimId = isFreshAmazonClaimId(claimId, preSubmitText, preSubmitUrl)

    if (claimId && isFreshClaimId) {
      logger.info(`Amazon SAFE-T claim successfully submitted! Claim ID: ${claimId}`)
      await this.reportCheckpoint("ticket_extracted", `SAFE-T claim raised: ${claimId}`)
      return {
        success: true,
        stage: "completed",
        marketplaceClaimId: claimId,
        screenshotPath: confScreenshot,
        checkpoint: "ticket_extracted",
      }
    }

    // If no verified Claim ID was extracted, require operator review to confirm
    return {
      success: false,
      stage: "manual_intervention_required",
      screenshotPath: confScreenshot,
      checkpoint: "ticket_id_missing",
      manualActionReason: claimId
        ? `A Claim ID (${claimId}) was visible before submission and could not be confirmed as new. Please verify the SAFE-T submission in the open browser window.`
        : "Amazon SAFE-T claim submitted or prepared, but the Claim ID could not be automatically confirmed. Please check the open browser window to verify or complete.",
    }
  }

  async checkClaimStatus(_marketplaceClaimId: string): Promise<ClaimStatusCheckResult> {
    return {
      supported: false,
      reason: `Automated ticket status check is not implemented for ${this.marketplaceName} yet (live verification pending).`,
    }
  }
}
