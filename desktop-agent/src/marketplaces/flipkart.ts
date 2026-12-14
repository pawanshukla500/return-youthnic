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
 * Never invent an issue label: unmapped codes pause for manual review. The received-packet form has no wrong-barcode
 * type, so `wrong_barcode_rto` files as a wrong product (owner decision 2026-12-08). `missing_items` here is the whole
 * product missing; a set missing some parts files as FLIPKART_COMPONENT_MISSING_LABEL (see resolveFlipkartIssueLabel).
 */
export const FLIPKART_SPF_ISSUE_LABELS: Record<string, string> = {
  wrong_return: "I received a wrong product",
  wrong_barcode_rto: "I received a wrong product",
  missing_items: "Product was missing from the received return",
  damaged_return: "I received a damaged product",
  used_product: "I received a used product",
}

/** The live Main Product type for a set that came back without some of its parts (Top, Bottom, Dupatta...), read 2026-12-05. */
export const FLIPKART_COMPONENT_MISSING_LABEL = "One of the components was missing from product"

/**
 * The missing parts of a missing-items claim: the bench scan's list when the server sends it, else the
 * "The following components are missing: Top, Dupatta." line of the app's Flipkart template.
 */
export function flipkartMissingComponents(claim: { missingComponents?: string[]; claimDescription?: string; claimContent?: string }): string[] {
  const listed = (claim.missingComponents || []).map((name) => String(name || "").trim()).filter(Boolean)
  if (listed.length) return [...new Set(listed)]
  const line = `${claim.claimDescription || ""}\n${claim.claimContent || ""}`.match(/components are missing:\s*([^\n.]+)/i)?.[1] || ""
  // "components" is the template's placeholder when nobody picked a part.
  return [...new Set(line.split(/\s*(?:,|\+|&|\band\b)\s*/i).map((name) => name.trim()).filter((name) => name && !/^components?$/i.test(name)))]
}

/**
 * The form's Issue Type for a claim. A missing-items claim needs its parts: "Complete Product" alone is a whole
 * missing product, any other parts are a missing component, and no parts (or a mix with "Complete Product") is
 * left to a person.
 */
export function resolveFlipkartIssueLabel(issueCode: string, missingComponents: string[] = []): string | null {
  const code = (issueCode || "").trim()
  if (code !== "missing_items") return FLIPKART_SPF_ISSUE_LABELS[code] ?? null
  const whole = missingComponents.filter((name) => /^complete(\s+product)?$/i.test(name.trim())).length
  if (!missingComponents.length || (whole && whole !== missingComponents.length)) return null
  return whole ? FLIPKART_SPF_ISSUE_LABELS.missing_items : FLIPKART_COMPONENT_MISSING_LABEL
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
 * The Incident IDs named in a claim's conversation: Flipkart's first message, posted the minute the claim is made, says
 * "Incident ID: IN26120816571815658955" ("IN" + exactly 20 digits, read live 2026-12-08); a later message may be all the
 * panel shows ("...Your Incident ID IN26120812532588356078 Claim Has Not Been Approved"). This, not the 20-25 digit
 * Claim ID, is the claim's ticket ID (owner decision 2026-12-08).
 */
export function findFlipkartIncidentIds(detailsText: string): string[] {
  return Array.from((detailsText || "").matchAll(/\bIncident\s+ID\s*[:\-]?\s*(IN\d{20})(?![0-9A-Za-z])/gi), (m) => m[1].toUpperCase())
}

/**
 * Whether an Incident ID belongs to a Claim ID by time: Flipkart posts the incident under a second after the claim, so its
 * YYMMDDHHMM (digits 1-10) is the Claim ID's digits 3-12 or the next minute. A guard only; it never builds an ID.
 * Same rule as the server's flipkartIncidentMatchesClaimId (server/claim-follow-up-service.ts).
 */
export function flipkartIncidentMatchesClaimId(incidentId: string, claimId: string): boolean {
  const claimMinute = claimId.trim().slice(2, 12)
  const incidentMinute = incidentId.trim().toUpperCase().slice(2, 12)
  const [yy, mo, dd, hh, mi] = (claimMinute.match(/\d\d/g) ?? []).map(Number)
  const next = new Date(Date.UTC(2000 + yy, mo - 1, dd, hh, mi + 1))
  const nextMinute = [next.getUTCFullYear() % 100, next.getUTCMonth() + 1, next.getUTCDate(), next.getUTCHours(), next.getUTCMinutes()]
    .map((n) => String(n).padStart(2, "0"))
    .join("")
  return incidentMinute === claimMinute || incidentMinute === nextMinute
}

/**
 * The claim's Order Item ID, or "" when the job carries the order number in its place (the server sends the order number
 * when the scan has no item), so a claim panel's Order Item ID is never compared with an order number.
 */
export function flipkartOrderItemId(claim?: { subOrderId?: string; orderNumber?: string }): string {
  const id = (claim?.subOrderId || "").trim()
  return /^OD/i.test(id) || id === (claim?.orderNumber || "").trim() ? "" : id
}

/**
 * The Incident ID on the open "Claim Details" panel, only when the panel is this claim's: its Claim ID is `claimId`,
 * when the item is known its Order Item ID is `itemId`, and exactly one Incident ID in it was posted in this claim's
 * minute. A newer message naming another incident, or the previous claim's conversation still on screen, never gives
 * its ID to this claim.
 */
/** The open "Claim Details" panel's text (its last occurrence on the page) when it is this Claim ID's, else "". */
export function flipkartClaimPanel(pageText: string, claimId: string): string {
  const at = (pageText || "").lastIndexOf("Claim Details")
  if (at < 0 || !claimId) return ""
  const panel = pageText.slice(at)
  return panel.match(/Claim ID\s*:?\s*(\d{20,25})(?!\d)/i)?.[1] === claimId ? panel : ""
}

export function readFlipkartPanelIncidentId(pageText: string, claimId: string, itemId = ""): string | null {
  const panel = flipkartClaimPanel(pageText, claimId)
  if (!panel) return null
  const want = (itemId || "").replace(/\D/g, "")
  if (want.length >= 9 && panel.match(/Order Item ID\s*:?\s*(\d+)/i)?.[1] !== want) return null
  const ids = Array.from(new Set(findFlipkartIncidentIds(panel).filter((id) => flipkartIncidentMatchesClaimId(id, claimId))))
  return ids.length === 1 ? ids[0] : null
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
/**
 * The form wants at least 3 evidence photos, keeps at most 5 (a 6th is dropped), and takes 1000 description characters.
 * Our own rule (and the app's capture floor) is 4 photos, so a claim is never filed on the portal's bare minimum.
 */
export const FLIPKART_MIN_PHOTOS = 4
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

/**
 * The claim's product among the found return's cards (by Order Item ID, else the only card), whether it is eligible,
 * and how many units Flipkart lets a claim cover ("1/1 Eligible"; null when the card shows no count).
 */
export function pickFlipkartReturnItem(
  cards: Array<{ text: string; disabled: boolean }>,
  itemId: string,
): { index: number; eligible: boolean; eligibleQty: number | null } | null {
  const want = (itemId || "").replace(/\D/g, "")
  let index = want.length >= 9 ? cards.findIndex((card) => card.text.match(/\d+/g)?.includes(want)) : -1
  if (index < 0 && cards.length === 1) index = 0
  if (index < 0) return null
  const card = cards[index]
  const count = card.text.match(/(\d+)\s*\/\s*\d+\s+Eligible/i)
  const eligibleQty = count ? Number(count[1]) : null
  return { index, eligible: !card.disabled && eligibleQty !== 0, eligibleQty }
}

/**
 * The Claim ID (20-25 digits; Return IDs are 26, order and item IDs 18) on an SPF Claims list searched by tracking ID:
 * the one whose card or row names `itemId`, else (unless `strict`) the only one listed.
 */
export function findFlipkartClaimIdInList(text: string, itemId = "", strict = false): string | null {
  const hits = Array.from(text.matchAll(/(?<![\dA-Za-z])(\d{20,25})(?!\d)/g))
  const want = (itemId || "").replace(/\D/g, "")
  if (want.length >= 9) {
    for (let i = 0; i < hits.length; i++) {
      if (text.slice(hits[i].index, hits[i + 1]?.index ?? text.length).includes(want)) return hits[i][1]
    }
  }
  return !strict && hits.length === 1 ? hits[0][1] : null
}

/** The units to claim: the bench scan's affected quantity (1 when not recorded); null when Flipkart allows fewer. */
export function flipkartClaimQuantity(affected: number | undefined, eligibleQty: number | null): number | null {
  const want = Number.isInteger(affected) && (affected as number) > 0 ? (affected as number) : 1
  return eligibleQty !== null && want > eligibleQty ? null : want
}

/**
 * Whether Flipkart's OBD Remarks for an OBD-checked issue are blank ("no issue recorded at Open Box Delivery"). The
 * claim is filed anyway (owner, 2026-12-09: a capture marked "no issue" by mistake must still be filed) and the job
 * log says so. Servers before 1.3.47 send no OBD fields, and a scan the OBD rule does not cover says "not_applicable".
 */
export function flipkartObdBlank(claim: { obdRemarks?: string; obdCheck?: string }): boolean {
  return claim.obdCheck !== undefined && claim.obdCheck !== "not_applicable" && !String(claim.obdRemarks || "").trim()
}

/** One line for the "3 Safety Verifications" Flipkart shows on the form (Open Box Delivery, Flyer ID, One Time Code). */
export function describeFlipkartSafetyChecks(checks: Array<{ name: string; status: string; reason: string }>): string {
  return checks.map((check) => `${check.name}: ${check.status || "not shown"}${check.reason ? ` (${check.reason})` : ""}`).join("; ")
}

/**
 * The find and search boxes search on Enter (they have no button the page reacts to from a script). The box is first set
 * to exactly `want`: the desktop browser also types with real keystrokes, and one arriving late can leave an extra
 * character, which searches for a tracking ID that does not exist (four eligible returns ruled out on 2026-12-08).
 */
export function pressEnterScript(selector: string, want: string): string {
  return `/*fk:press-enter*/(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return false;
    const want = ${JSON.stringify(want)};
    if (el.value !== want) {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, want);
      el.dispatchEvent(new Event('input', { bubbles: true }));
    }
    for (const type of ['keydown', 'keypress', 'keyup']) {
      el.dispatchEvent(new KeyboardEvent(type, { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, charCode: type === 'keypress' ? 13 : 0, bubbles: true, cancelable: true }));
    }
    return el.value === want;
  })()`
}

/**
 * Sets a text box (input or textarea) to exactly `want` and returns what it then holds. A late real keystroke from the
 * desktop browser can add a character after typing (claim 817's description, 2026-12-08).
 */
export function exactValueScript(selector: string, want: string): string {
  return `/*fk:exact-value*/(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return '';
    const want = ${JSON.stringify(want)};
    if (el.value !== want) {
      const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, want);
      el.dispatchEvent(new Event('input', { bubbles: true }));
    }
    return el.value;
  })()`
}

/**
 * One step of a form dropdown (react-select): "open" its menu, "pick" an exact option, or read its "value". The list
 * opens on its input's focus event, which a page without focus (the desktop's background view) never fires, so "open"
 * sends it when the mousedown left the list closed (seen on the warehouse PC and reproduced 2026-12-08).
 */
export function selectScript(field: string, step: "open" | "pick" | "value", option = ""): string {
  const action = {
    value: `const value = box.querySelector('.Select-value-label, .Select-value'); return value ? (value.textContent || '').trim() : '';`,
    open: `const control = box.querySelector('.Select-control'); if (!control) return false; fire(control, ['mousedown']);
    const input = box.querySelector('.Select-input input') || box.querySelector('input:not([type="hidden"])');
    if (input && !box.querySelector('.Select-option')) {
      input.focus();
      input.dispatchEvent(new FocusEvent('focus'));
      input.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
    }
    return true;`,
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

/**
 * Reads the form's "3 Safety Verifications" (read-only: Flipkart's own Open Box Delivery, Flyer ID and One Time Code
 * results). Each pill opens a box with "Verification Successful/Failed" and, on a failure, the reason; the box is
 * closed again. Seen live 2026-12-05.
 */
export const SAFETY_CHECKS_SCRIPT = `/*fk:safety*/(async () => {
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const box = document.querySelector('#safety-verifications');
    if (!box) return [];
    const header = box.querySelector('[data-testid="accordion-header"]');
    if (header && header.getAttribute('aria-expanded') !== 'true') { header.click(); await wait(400); }
    const heads = () => Array.from(document.querySelectorAll('*')).filter((e) => e.childElementCount === 0 && /^Verification /.test((e.textContent || '').trim()) && e.offsetParent !== null);
    const out = [];
    for (const pill of Array.from(box.querySelectorAll('[class*="SmallPillContainer"]'))) {
      const text = (pill.textContent || '').trim();
      const name = ['Open Box Delivery', 'Flyer ID', 'One Time Code'].find((n) => text.includes(n)) || text;
      pill.click();
      let head = [];
      for (let i = 0; i < 10 && !head.length; i++) { await wait(200); head = heads(); }
      if (!head.length) { out.push({ name, status: '', reason: '' }); continue; }
      let root = head[0];
      for (let i = 0; i < 12 && root.parentElement && !/Reason|Expected|Detected|Image/i.test(root.innerText || ''); i++) root = root.parentElement;
      const reason = ((root.innerText || '').match(/Reason for Failure:\\s*([^\\n]+)/i) || [])[1] || '';
      out.push({ name, status: (head[0].textContent || '').trim(), reason: reason.trim().slice(0, 160) });
      let close = head[0];
      for (let i = 0; i < 8 && close && !close.querySelector('button'); i++) close = close.parentElement;
      if (close) close.querySelector('button').click();
      for (let i = 0; i < 10 && heads().length; i++) await wait(200);
    }
    return out;
  })()`

/**
 * Closes a "Raise New SPF Claim" panel left open by an earlier run; true once none is open. A page change does not close
 * it, and while it is open it keeps the keyboard focus, so the SPF search typed into its description (seen live 2026-12-07).
 */
export const CLOSE_CLAIM_PANEL_SCRIPT = `/*fk:close-panel*/(() => {
    const title = Array.from(document.querySelectorAll('*')).find((e) => e.childElementCount === 0 && (e.textContent || '').trim() === 'Raise New SPF Claim' && e.offsetParent !== null);
    if (!title) return true;
    const header = title.closest('[class*="HeaderArea"]');
    const close = document.querySelector('[data-testid$="claim-drawer-button"]') || (header && header.querySelector('button'));
    if (close) close.click();
    return false;
  })()`

/** Whether the SPF page's URL carries exactly this search (seen live 2026-12-08); a longer, mistyped one contains it. */
export function spfSearchAppliedScript(search: string): string {
  return `/*fk:search-applied*/(() => {
    try { return JSON.parse(decodeURIComponent(location.hash.split('?query=')[1] || '{}')).filter.search === ${JSON.stringify(search)} } catch (e) { return false }
  })()`
}

/** The "Quantity Affected" stepper: `step` 0 reads the number, +1/-1 presses + or - first (no-op when disabled). */
export function quantityScript(step: 0 | 1 | -1): string {
  return `/*fk:quantity*/(() => {
    const inc = document.querySelector('[data-testid="received-return-qty-increment"]');
    const dec = document.querySelector('[data-testid="received-return-qty-decrement"]');
    const button = ${step} > 0 ? inc : ${step} < 0 ? dec : null;
    if (button && !button.disabled) button.click();
    const box = inc && inc.previousElementSibling;
    const value = box ? Number((box.textContent || '').trim()) : NaN;
    return Number.isFinite(value) ? value : -1;
  })()`
}

export class FlipkartAutomation extends BaseMarketplaceAutomation {
  readonly marketplaceName = "Flipkart"

  async execute(action: "prepare" | "submit"): Promise<MarketplaceAutomationResult> {
    const claim = this.job.claim
    const components = claim.marketplaceIssueCode === "missing_items" ? flipkartMissingComponents(claim) : []
    const issueLabel = resolveFlipkartIssueLabel(claim.marketplaceIssueCode, components)
    if (!issueLabel) {
      return {
        success: false,
        stage: "manual_intervention_required",
        checkpoint: "issue_type_unmapped",
        manualActionReason: claim.marketplaceIssueCode === "missing_items"
          ? `This missing-items claim ${components.length ? `lists "${components.join(", ")}", which mixes a whole product with parts` : "does not say which parts are missing (Top, Bottom, Dupatta or Complete Product)"}. Choose Flipkart's issue type by hand.`
          : `Claim issue "${claim.marketplaceIssueCode || "missing"}" has no verified Flipkart SPF category. An operator must review this claim manually.`,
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
    const loginInput = {
      marketplace: this.marketplaceName,
      portalUrl,
      username: this.job.credentials.username,
      password: this.job.credentials.password,
      failFastOnManualPrompt: true,
    }
    const loginStop = async (message: string): Promise<MarketplaceAutomationResult> => {
      const shot = path.join(this.workDir, `login-needed-flipkart-${this.job.jobId}.png`)
      await this.browser.captureScreenshot(shot)
      return {
        success: false,
        stage: "manual_intervention_required",
        screenshotPath: shot,
        loginRequired: true,
        checkpoint: "login_required",
        manualActionReason: message,
      }
    }
    const login = await completePortalLogin(this.browser, { ...loginInput, waitMs: hasSavedCreds ? 25000 : 8000 })
    if (!login.ok) return loginStop(login.message)

    await this.reportCheckpoint("portal_authenticated", "Signed in to Flipkart Seller Hub.")
    const stop = async (checkpoint: string, reason: string, stage: "manual_intervention_required" | "not_eligible" = "manual_intervention_required"): Promise<MarketplaceAutomationResult> => {
      const shot = path.join(this.workDir, `${checkpoint}-flipkart-${this.job.jobId}.png`)
      await this.browser.captureScreenshot(shot)
      logger.warn(`Flipkart Job #${this.job.jobId}: ${reason}`)
      return { success: false, stage, screenshotPath: shot, checkpoint, manualActionReason: reason }
    }
    // A portal hiccup before Submit: "failed" makes the server queue the job again with backoff until its attempts run
    // out (never once submitting_clicked is recorded, which the server checks too). An approved run holds the
    // submitting lease, where the server reads any failure as "after Submit", so it stops for a person instead.
    // portalDown: Seller Hub's page itself would not work, so the panel waits before its next claim; one bad hour on
    // Flipkart then no longer spends every claim's attempts within minutes (two claims on 2026-12-11).
    const retryLater = async (checkpoint: string, reason: string, portalDown = false): Promise<MarketplaceAutomationResult> => ({
      ...(action === "submit"
        ? await stop(checkpoint, reason.replace("The claim is tried again shortly.", "Retry this claim."))
        : { ...(await stop(checkpoint, reason)), stage: "failed" as const }),
      ...(portalDown && { portalDown }),
    })
    if (!(await this.closeClaimPanel())) {
      return retryLater("claim_panel_stuck", "A Raise New SPF Claim panel from an earlier claim would not close. The claim is tried again shortly.", true)
    }
    // A claim that is on Flipkart is recorded by its Incident ID, never its Claim ID; without one it goes to a person.
    const recordFiled = async (claimId: string, status: string, checkpoint: string, screenshotPath?: string): Promise<MarketplaceAutomationResult> => {
      const incidentId = await this.readIncidentId(claimId, status)
      if (!incidentId) {
        return stop(
          "incident_id_missing",
          `Flipkart SPF claim ${claimId} (Claim ID) for tracking ID ${trackingId} is filed, but its Incident ID (IN + 20 digits, in the claim's conversation) could not be read. Retry this claim (a retry will not file it again: the claim is found by its tracking ID first), or record the Incident ID by hand.`,
        )
      }
      logger.info(`Flipkart Job #${this.job.jobId}: Flipkart Claim ID ${claimId}, Incident ID ${incidentId}.`)
      await this.reportCheckpoint("ticket_extracted", `Flipkart Claim ID ${claimId}, Incident ID ${incidentId}.`)
      const shot = screenshotPath || path.join(this.workDir, `recovered-flipkart-${this.job.jobId}.png`)
      if (!screenshotPath) await this.browser.captureScreenshot(shot)
      return { success: true, stage: "completed", marketplaceClaimId: incidentId, notes: `Flipkart Claim ID ${claimId}`, screenshotPath: shot, checkpoint }
    }

    // Step 1: one SPF claim per return. A claim Flipkart already holds for this tracking ID is never raised again.
    const existingText = await this.searchSpfClaims(trackingId)
    if (existingText === null) {
      return retryLater("spf_search_unsettled", `Flipkart's SPF Claims search for tracking ID ${trackingId} did not settle, so it is not known whether a claim exists. The claim is tried again shortly.`, true)
    }
    const existing = readFlipkartSpfSearch(existingText)
    if (existing.found === "unreadable") {
      // An unreadable SPF page is most often a session that ended: sign in again (or hold for a person) before retrying.
      // A page that will not even answer the login check is a portal that is down too, not a crashed claim.
      const relogin = await completePortalLogin(this.browser, { ...loginInput, waitMs: 8000 }).catch(() => null)
      if (relogin && !relogin.ok) return loginStop(relogin.message)
      return retryLater("spf_page_unreadable", "The Flipkart SPF Claims page did not load its status counts. The claim is tried again shortly.", true)
    }
    if (existing.found !== "none") {
      // A claim for this very item (an earlier run that filed it but could not report back, or one raised by hand) is
      // recorded here instead of being raised again. Its row sits in its own status list, so that list is read.
      let listText = existingText
      if (existing.found === "one" && existing.bucket.status !== "PROCESSING") {
        listText = await this.openSpfPage(flipkartSpfClaimUrl(trackingId, existing.bucket.status), (t) => /\d{20,25}/.test(t))
      }
      const recovered = existing.found === "one" ? findFlipkartClaimIdInList(listText, claim.subOrderId, true) : null
      // An account that needs approval records a ticket only from an approved (submitting) run, so a prepare run
      // hands the found Claim ID to a person instead.
      if (recovered && action === "prepare" && this.job.requireApprovalBeforeSubmit) {
        return stop("spf_claim_exists", `Flipkart already holds SPF claim ${recovered} for item ${claim.subOrderId} (tracking ID ${trackingId}). Approve this job to record it, or record its Incident ID (in the claim's conversation) by hand; it will not be raised again.`)
      }
      if (recovered) {
        logger.info(`Flipkart Job #${this.job.jobId}: tracking ID ${trackingId} already has SPF claim ${recovered} for item ${claim.subOrderId}; recorded, not raised again.`)
        return recordFiled(recovered, existing.found === "one" ? existing.bucket.status : "PROCESSING", "ticket_recovered")
      }
      const known = findFlipkartClaimIdInList(listText, claim.subOrderId)
      return stop(
        "spf_claim_exists",
        `Flipkart already holds an SPF claim for tracking ID ${trackingId}${known ? ` (Claim ID ${known})` : ""} that could not be matched to item ${claim.subOrderId || "(none)"}. Check it on the SPF Claims page and record its Incident ID (in the claim's conversation) here; it was not raised again.`,
      )
    }

    // Step 2: Raise New Claim → "Issue(s) with a received return packet", then find the return by its tracking ID.
    const opened = (await this.browser.clickByExactText("Raise New Claim")) &&
      (await this.delay(800), await this.browser.clickByExactText("Issue(s) with a received return packet")) &&
      (await this.waitForSelector(FIND_RETURN_INPUT, 8000))
    if (!opened) return stop("raise_claim_missing", "Flipkart's Raise New Claim panel did not open. Check the SPF Claims page in the open browser.")
    await this.humanType(FIND_RETURN_INPUT, trackingId)
    // An answer of "no return packet" is asked twice more before the claim is ruled not eligible.
    let foundText = ""
    let packets: number | null = null
    for (let attempt = 0; attempt < 3 && (attempt === 0 || packets === 0); attempt++) {
      await this.delay(attempt ? 3000 : 300)
      await this.browser.evaluate(pressEnterScript(FIND_RETURN_INPUT, trackingId)).catch(() => false)
      packets = null
      for (let i = 0; i < 15 && packets === null; i++) {
        await this.delay(1000)
        foundText = await this.pageText()
        packets = readFlipkartReturnSearch(foundText)
      }
    }
    // Only the claim panel (last on the page) speaks for this return; menus and Setu AI suggestions sit above it.
    const blocker = detectFlipkartEarlyBlocker(foundText.slice(Math.max(0, foundText.lastIndexOf("Raise New SPF Claim"))))
    if (packets === 0 || blocker) {
      return stop("not_eligible", `Not eligible on Flipkart SPF: ${blocker || `Flipkart found no return packet for tracking ID ${trackingId}.`}`, "not_eligible")
    }
    if (packets === null) return retryLater("return_search_unanswered", `Flipkart did not answer the return search for tracking ID ${trackingId}. The claim is tried again shortly.`)

    const cards = await this.browser.evaluate<Array<{ text: string; disabled: boolean }>>(`/*fk:return-cards*/Array.from(document.querySelectorAll(${JSON.stringify(RETURN_RADIO)})).map((r) => ({ text: ((r.closest('label') || (r.parentElement && r.parentElement.parentElement) || r).innerText || '').slice(0, 300), disabled: Boolean(r.disabled) }))`).catch(() => [])
    const item = pickFlipkartReturnItem(cards, claim.subOrderId)
    if (!item) return stop("return_item_unclear", `The return for ${trackingId} lists ${cards.length} products and none matches item ${claim.subOrderId || "(none)"}. Pick the product by hand.`)
    if (!item.eligible) return stop("not_eligible", `Not eligible on Flipkart SPF: the product in return ${trackingId} is not eligible for a claim.`, "not_eligible")
    const quantity = flipkartClaimQuantity(claim.affectedQuantity, item.eligibleQty)
    if (quantity === null) {
      return stop("quantity_not_eligible", `The scan records ${claim.affectedQuantity} affected units of item ${claim.subOrderId}, but Flipkart allows a claim for ${item.eligibleQty}. Check the quantity by hand.`)
    }
    await this.browser.evaluate(`/*fk:pick-return*/(() => { const r = document.querySelectorAll(${JSON.stringify(RETURN_RADIO)})[${item.index}]; if (r) r.click(); return Boolean(r && r.checked) })()`).catch(() => false)
    await this.delay(400)
    if (!(await this.browser.clickByExactText("Proceed to Raise Claim")) || !(await this.waitForSelector(DESCRIPTION_INPUT, 10000))) {
      return stop("claim_form_missing", "Flipkart's claim form did not open after Proceed to Raise Claim.")
    }
    // Flipkart's own checks (OBD, flyer, OTC) are read-only on the form; they are recorded with the claim's progress.
    // The section loads after the form opens (empty on every warehouse run 2026-12-08), so it is read up to three times.
    let safety: Array<{ name: string; status: string; reason: string }> = []
    for (let i = 0; i < 3 && !(Array.isArray(safety) && safety.length); i++) {
      if (i) await this.delay(1500)
      safety = await this.browser.evaluate<Array<{ name: string; status: string; reason: string }>>(SAFETY_CHECKS_SCRIPT).catch(() => [])
    }
    const safetyNote = Array.isArray(safety) && safety.length ? ` Safety verifications: ${describeFlipkartSafetyChecks(safety)}.` : ""
    const obdNote = flipkartObdBlank(claim)
      ? " OBD Remarks are blank in Flipkart's file (no issue recorded at Open Box Delivery); filed anyway, Flipkart may reject it as OBD issue not marked."
      : ""
    await this.reportCheckpoint("category_opened", `Opened the Flipkart SPF claim form for ${trackingId}. Issue: ${issueLabel}.${safetyNote}${obdNote}`)

    // Step 3: issue area and type in the portal's exact wording; a type the form does not list goes to a person.
    for (const [field, option] of [["Issue Area of Affected Item", FLIPKART_SPF_ISSUE_AREA], ["Issue Type", issueLabel]]) {
      await this.browser.evaluate(selectScript(field, "open")).catch(() => false)
      await this.delay(500)
      await this.browser.evaluate(selectScript(field, "pick", option)).catch(() => false)
      await this.delay(500)
      const chosen = await this.browser.evaluate<string>(selectScript(field, "value")).catch(() => "")
      if (chosen !== option) return stop("issue_type_missing", `Flipkart's "${field}" list did not take "${option}". Choose it by hand.`)
    }

    // Quantity Affected starts at 1 and is capped by the eligible count; step it to the scan's quantity and read it back.
    let shownQty = await this.browser.evaluate<number>(quantityScript(0)).catch(() => -1)
    for (let i = 0; i < 20 && shownQty > 0 && shownQty !== quantity; i++) {
      await this.browser.evaluate(quantityScript(shownQty < quantity ? 1 : -1)).catch(() => -1)
      await this.delay(250)
      shownQty = await this.browser.evaluate<number>(quantityScript(0)).catch(() => -1)
    }
    if (shownQty !== quantity) return stop("quantity_not_taken", `Flipkart's Quantity Affected shows ${shownQty < 0 ? "nothing" : shownQty}, not ${quantity}. Set it by hand.`)

    // Step 4: description (verbatim from the app, cut to 1000), the label, then the evidence photos one at a time.
    const description = buildFlipkartDescription(claim, issueLabel)
    await this.humanType(DESCRIPTION_INPUT, description)
    // Let a late keystroke land, then set the exact text and read it back.
    await this.delay(300)
    const typed = await this.browser.evaluate<string>(exactValueScript(DESCRIPTION_INPUT, description)).catch(() => "")
    if (typed.replace(/\r\n/g, "\n") !== description) return stop("description_not_taken", "Flipkart's Issue Description box did not take the claim text.")
    if (!(await this.attach("Upload Shipping Label", "label", [evidence.label])) || !(await this.attach("Evidence of Issue", "evidence", evidence.photos))) {
      return retryLater("evidence_upload_failed", `${this.marketplaceName} did not take the evidence files. The claim is tried again shortly.`)
    }
    const ready = await this.browser.evaluate<boolean>(`/*fk:submit-ready*/(() => { const b = Array.from(document.querySelectorAll('button')).find((x) => (x.innerText || '').trim() === 'Submit Claim'); return Boolean(b && !b.disabled) })()`).catch(() => false)
    if (!ready) return stop("submit_disabled", "Flipkart's Submit Claim button stayed disabled after the form was filled. Check the form in the open browser.")
    await this.reportCheckpoint("details_filled", `Filled the Flipkart SPF claim: ${issueLabel}, quantity ${quantity}, 1 label and ${evidence.photos.length} evidence photos.`)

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
    // The live panel answers a filed claim with "Claim Submitted Successfully" and no ID (seen 2026-12-07).
    const confirmed = /claim submitted successfully/i.test(await this.pageText())
    // The SPF Claims list searched by this tracking ID (empty before Submit) names the new claim's Claim ID; its details
    // panel then gives the Incident ID. A new claim can take a few seconds to reach the list, so it is read up to three times.
    let fromList: string | null = null
    for (let attempt = 0; attempt < 3 && !fromList; attempt++) {
      if (attempt) await this.delay(10000)
      const listText = await this.searchSpfClaims(trackingId)
      fromList = listText && readFlipkartSpfSearch(listText).found === "one" ? findFlipkartClaimIdInList(listText, claim.subOrderId) : null
    }
    // The searched list shows the Processing bucket's rows only, where a new claim lands.
    if (fromList) return recordFiled(fromList, "PROCESSING", "ticket_extracted", confScreenshot)

    // If no verified ticket ID was extracted, require operator review to confirm
    return {
      success: false,
      stage: "manual_intervention_required",
      screenshotPath: confScreenshot,
      checkpoint: "ticket_id_missing",
      manualActionReason: confirmed
        ? `Flipkart confirmed the SPF claim for ${trackingId} ("Claim Submitted Successfully"), but it was not found on the SPF Claims list. Search the tracking ID there and record the Incident ID from the claim's conversation.`
        : `Submit was pressed for ${trackingId}, but Flipkart showed no confirmation and the claim was not found on the SPF Claims list. Check the SPF Claims page before filing it again.`,
    }
  }

  private async pageText(): Promise<string> {
    return this.browser.evaluate<string>(`document.body ? document.body.innerText : ''`).catch(() => "")
  }

  /**
   * The SPF Claims page (Processing list) searched by tracking ID: its text once the search has settled on it, "" when
   * the page or its search box is not there, and null when the search never settled, so no caller reads another
   * search's counts as this tracking ID's.
   */
  private async searchSpfClaims(trackingId: string): Promise<string | null> {
    await this.browser.navigate(flipkartSpfClaimUrl(""))
    if (!(await this.waitForSelector(SPF_SEARCH_INPUT, 15000))) {
      // Seller Hub is one page: opening it again only changes the address, so a page stuck mid-load stays stuck until
      // it is reloaded (the SPF page had no search box for an hour on 2026-12-11).
      await this.browser.evaluate("location.reload()").catch(() => undefined)
      if (!(await this.waitForSelector(SPF_SEARCH_INPUT, 15000))) return ""
    }
    // Never type the search while a claim panel holds the focus: it would land in that claim's description.
    if (!(await this.closeClaimPanel())) return ""
    // The whole account's counts, once loaded: a search result only counts when it differs from them.
    let unsearched = ""
    for (let i = 0; i < 15 && readFlipkartSpfSearch(unsearched).found === "unreadable"; i++) {
      await this.delay(1000)
      unsearched = await this.pageText()
    }
    await this.humanType(SPF_SEARCH_INPUT, trackingId)
    await this.delay(300)
    await this.browser.evaluate(pressEnterScript(SPF_SEARCH_INPUT, trackingId)).catch(() => false)
    let last = ""
    for (let i = 0; i < 15; i++) {
      await this.delay(1000)
      const text = await this.pageText()
      const applied = await this.browser.evaluate<boolean>(spfSearchAppliedScript(trackingId)).catch(() => false)
      // Two equal reads after the search reached the URL: they are this tracking ID's counts once they differ from the
      // whole account's, or when both say "no claims" (an account with none at all).
      const search = readFlipkartSpfSearch(text)
      if (applied && text === last && search.found !== "unreadable" && (text !== unsearched || search.found === "none")) return text
      last = text
    }
    return null
  }

  /** Closes a leftover claim panel, waiting up to about 5 s; false when it stays open. */
  private async closeClaimPanel(): Promise<boolean> {
    for (let i = 0; i < 6; i++) {
      if (await this.browser.evaluate<boolean>(CLOSE_CLAIM_PANEL_SCRIPT).catch(() => false)) return true
      await this.delay(800)
    }
    return false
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
   * bucket's own words are the status); the claim's details panel gives its Incident ID (returned as `incidentId`, so a
   * ticket recorded as the Claim ID is corrected) and, when approved or not approved, the amount or Flipkart's reason.
   * The search finds a Claim ID or a tracking ID but never an "IN…" Incident ID (checked live 2026-12-07), so a ticket
   * recorded as an Incident ID is read by its claim's tracking ID when the server sent one.
   */
  async checkClaimStatus(marketplaceClaimId: string): Promise<ClaimStatusCheckResult> {
    const claimId = (marketplaceClaimId || "").trim()
    if (!claimId) return { supported: true, statusText: "", note: "Empty Flipkart claim reference; nothing to read." }
    const trackingId = (this.job.claim?.trackingId || "").trim()
    const byTracking = !/^\d{20,25}$/.test(claimId) && Boolean(trackingId)
    try {
      // The Seller Hub is one page app: until the search for this claim has run, the cards show the previous claim's
      // or the whole account's counts. A reading counts only with this claim on the page, or with every count at 0.
      const searched = (t: string) => {
        const search = readFlipkartSpfSearch(t)
        return search.found === "none" || (search.found !== "unreadable" && t.includes(claimId))
      }
      const read = (): Promise<string | null> => byTracking ? this.searchSpfClaims(trackingId) : this.openSpfPage(flipkartSpfClaimUrl(claimId), searched)
      const unsettled: ClaimStatusCheckResult = { supported: true, statusText: "", note: `Flipkart's SPF Claims search for tracking ID ${trackingId} (ticket ${claimId}) did not settle; the next check tries again.` }
      let text = await read()
      if (text === null) return unsettled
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
        text = await read()
        if (text === null) return unsettled
        // Signed in yet unreadable is a page that did not load, not an expiry ("session expired" holds the panel).
        if (readFlipkartSpfSearch(text).found === "unreadable") {
          return { supported: true, statusText: "", note: "Seller Hub is signed in, but the Flipkart SPF Claims page did not load its status counts; the next check tries again." }
        }
      }
      if (!byTracking && !searched(text)) {
        return { supported: true, statusText: "", note: `The Flipkart SPF Claims page did not show claim ${claimId}; check it there.` }
      }
      const search = readFlipkartSpfSearch(text)
      if (search.found === "unreadable") {
        return { supported: true, statusText: "", note: "The Flipkart SPF Claims page did not load its status counts." }
      }
      const searchedFor = byTracking ? `tracking ID ${trackingId} (ticket ${claimId})` : claimId
      if (search.found === "none") {
        return { supported: true, statusText: "", note: `No SPF claim matches ${searchedFor} on this Flipkart account.` }
      }
      if (search.found === "many") {
        return { supported: true, statusText: "", note: `${searchedFor} matches more than one SPF claim; check it on the SPF Claims page.` }
      }
      const shot = path.join(this.workDir, `spf-claim-${claimId.replace(/[^0-9a-z]+/gi, "")}.png`)
      if (search.found === "auto_approved") {
        await this.browser.captureScreenshot(shot)
        return { supported: true, statusText: "Auto approved", screenshotPath: shot, note: `Claim ${claimId} is in Flipkart's auto-approved (FBF) list.` }
      }
      if (search.found !== "one") return { supported: true, statusText: "", note: `Claim ${claimId} could not be read on the SPF Claims page.` }
      const bucket = search.bucket
      const itemId = flipkartOrderItemId(this.job.claim)
      // The details panel opens by Claim ID: the ticket itself, or the one listed for this item under the tracking ID.
      const detailsId = !byTracking ? claimId : findFlipkartClaimIdInList(
        bucket.status === "PROCESSING" ? text : await this.openSpfPage(flipkartSpfClaimUrl(trackingId, bucket.status), (t) => /\d{20,25}/.test(t)),
        itemId,
      )
      let statusText = bucket.label
      let note = byTracking
        ? `Ticket ${claimId} read from the Flipkart SPF Claims page by tracking ID ${trackingId}${detailsId ? ` (Claim ID ${detailsId})` : ""}.`
        : `Claim ${claimId} read from the Flipkart SPF Claims page.`
      if (bucket.status === "AUTO_CLOSE") {
        // Flipkart closed it because nobody answered; the reason wording is what the server's rules read as final.
        statusText = `${bucket.label} | Reason: closed without a seller response`
      }
      // Every bucket's details panel is opened for the claim's Incident ID (its ticket ID); approved and not-approved
      // panels also give the amount or Flipkart's reason.
      let incidentId: string | undefined
      // True once this claim's own panel was open: only then does a missing Incident ID mean Flipkart shows none.
      let incidentChecked = false
      if (detailsId) {
        const panelText = await this.openSpfPage(flipkartSpfClaimUrl(detailsId, bucket.status, true), (t) => readFlipkartPanelIncidentId(t, detailsId, itemId) !== null)
        incidentId = readFlipkartPanelIncidentId(panelText, detailsId, itemId) || undefined
        incidentChecked = flipkartClaimPanel(panelText, detailsId) !== ""
        const details = readFlipkartSpfDetails(panelText)
        if (bucket.status === "APPROVED") {
          note = [details.approvedAmount && `Final Approved Amount: ${details.approvedAmount}`, details.approvalReason && `Approval Reason: ${details.approvalReason}`]
            .filter(Boolean)
            .join(" · ") || note
        } else if (bucket.status === "REJECTED" && details.latestMessage) {
          statusText = `${bucket.label} | Reason: ${details.latestMessage}`
          note = `Rejected: ${details.latestMessage}`
        }
      }
      await this.browser.captureScreenshot(shot)
      return { supported: true, statusText, screenshotPath: shot, note, ...(incidentId ? { incidentId } : {}), ...(incidentChecked ? { incidentChecked } : {}) }
    } catch (err) {
      return { supported: true, statusText: "", note: `Flipkart claim status check failed: ${err instanceof Error ? err.message : String(err)}` }
    }
  }

  /**
   * Opens one claim's details panel (by its Claim ID, in its status bucket) and reads the Incident ID from this claim's
   * panel only (see readFlipkartPanelIncidentId). Read up to INCIDENT_ID_READS times; null when never shown.
   */
  private async readIncidentId(claimId: string, status: string): Promise<string | null> {
    const itemId = flipkartOrderItemId(this.job.claim)
    const read = (text: string) => readFlipkartPanelIncidentId(text, claimId, itemId)
    for (let attempt = 0; attempt < INCIDENT_ID_READS; attempt++) {
      if (attempt) {
        await this.delay(INCIDENT_ID_READ_GAP_MS)
        // The hash-routed Seller Hub does not fetch again for the same address, so the list is opened between reads.
        await this.openSpfPage(flipkartSpfClaimUrl(claimId, status), (t) => t.includes(claimId))
      }
      const incidentId = read(await this.openSpfPage(flipkartSpfClaimUrl(claimId, status, true), (t) => read(t) !== null))
      if (incidentId) return incidentId
    }
    return null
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

// A new claim's Incident ID can take about a minute to show (claims 1120 and 1121 stopped without it right after Submit).
const INCIDENT_ID_READS = 5
const INCIDENT_ID_READ_GAP_MS = 30_000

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
