import path from "node:path"
import fs from "node:fs"
import {
  BaseMarketplaceAutomation,
  newPageLines,
  type ClaimStatusCheckResult,
  type MarketplaceAutomationResult,
} from "./base-automation.js"
import { completePortalLogin, isPortalLoggedIn, READ_PORTAL_PAGE_SCRIPT, resolvePortalLoginUrl } from "../portal-login.js"
import type { JobExecutionBundle } from "../agent-client.js"
import { logger } from "../logger.js"
import { panelKeyForMarketplace } from "../panel-queue.js"
import { exactValueScript } from "./flipkart.js"

/**
 * Myntra SPF (Seller Protection Fund) issue reason mapping: the exact "Issue Category" options of the live New SPF
 * Claim form, the same 10 for a customer return and an RTO (read 2026-12-08, docs/notes/myntra-spf-claim-flow.md).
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

/**
 * Categories whose form asks for a value the job does not carry (live 2026-12-08): "Wrong Returns-Received own
 * product" adds "Physical Recieved Sku *". A person files these.
 */
export const MYNTRA_LABELS_NEEDING_DETAILS: Record<string, string> = {
  "Wrong Returns-Received own product": "the SKU that was physically received (Physical Received Sku)",
}

/** "Partial Return" adds "Disputed Amount *", filled with the amount the server resolved for this order line. */
export const MYNTRA_PARTIAL_RETURN = "Partial Return"

/** Phrases in the Create New SPF Claim search's answer that rule a return out ("No valid orders found" seen live). */
const MYNTRA_EARLY_BLOCKERS = [
  "no valid orders found",
  "spf claim already filed",
  "claim already raised",
  "already filed a claim",
  "return not delivered to seller",
  "tat window expired",
  "claim window closed",
  "not eligible for spf",
]

/** The line of `text` (the claim search box's own text, never the whole page) that rules the return out, or null. */
export function detectMyntraEarlyBlocker(text: string): string | null {
  const line = (text || "").split("\n").find((l) => MYNTRA_EARLY_BLOCKERS.some((phrase) => l.toLowerCase().includes(phrase)))
  return line ? line.replace(/\s+/g, " ").trim().slice(0, 300) : null
}

/**
 * A 7-8 digit SPF Ticket Number named on a page ("Ticket Number: 10708346", as on the ticket page) that was not
 * already on the page before Submit (`before`), so an older ticket is never taken for the new one.
 */
export function extractMyntraTicketId(text: string, before = ""): string | null {
  for (const match of (text || "").matchAll(/ticket\s*(?:id|number|no\.?)?\s*[:#-]?\s*(\d{7,8})(?!\d)/gi)) {
    if (!before.includes(match[1])) return match[1]
  }
  return null
}

export const MYNTRA_SPF_URL = "https://partners.myntrainfo.com/SPF"
/** The form asks for at least 5 images: 1 shipping label plus at least 4 product photos (it keeps at most 10). */
export const MYNTRA_MIN_PHOTOS = 4
export const MYNTRA_MAX_PHOTOS = 10
/** The form's upload boxes: no id or name, so each is found by its heading; `mb` is the portal's size limit per file. */
export const MYNTRA_UPLOADS = {
  label: { title: "Upload photo proof of shipping label", mb: 5 },
  photos: { title: "Upload photo proof of product & outer packing", mb: 3 },
  video: { title: "Upload video proof of damaged product or outer packaging", mb: 200 },
} as const

// The SPF list's search box; the Create New SPF Claim box has the same placeholder inside `.aui-modal-modal`.
const LIST_SEARCH_INPUT = 'input[placeholder="Type"]'
const MODAL_SEARCH_INPUT = '.aui-modal-modal input[placeholder="Type"]'
const AMOUNT_INPUT = 'input[placeholder="Disputed Amount"]'
const DESCRIPTION_INPUT = 'textarea[placeholder="type here"]'
const MODAL_TEXT_SCRIPT = `/*my:modal-text*/(() => { const m = document.querySelector('.aui-modal-modal'); return m ? m.innerText : '' })()`

export type MyntraEvidence = { label: string | null; photos: string[]; video: string | null }

/** The shipping label (from the label slot), up to 10 product photos (every other image slot) and the video (its own slot first). */
export function pickMyntraEvidence(files: Map<string, string[]>): MyntraEvidence {
  const isImage = (file: string) => /\.(jpe?g|jfif|png|webp)$/i.test(file)
  const labelKeys = ["shipping_label", "reverse_waybill"]
  const label = labelKeys.flatMap((key) => files.get(key) || []).find(isImage) || null
  const photos = Array.from(files.entries())
    .filter(([key]) => !labelKeys.includes(key))
    .flatMap(([, list]) => list.filter(isImage))
    .slice(0, MYNTRA_MAX_PHOTOS)
  const video = files.get("damaged_product_outer_packaging_video")?.[0] ||
    Array.from(files.values()).flat().find((file) => /\.(mp4|m4v|webm|mov|3gp|mkv)$/i.test(file)) || null
  return { label, photos, video }
}

/**
 * All of a claim's uploads (label, photos, video) finish inside this: with the evidence download and sign-in it stays
 * under the 20-minute cycle watchdog. Each file that shows also renews the 15-minute job lease (evidence_uploading).
 */
export const MYNTRA_UPLOAD_BUDGET_MS = 10 * 60_000

/** Upload checks for the video (500 ms each): 2 minutes, or about 4 Mbit/s of upload for a larger file. */
export function myntraVideoWaitTries(bytes: number): number {
  return Math.max(240, Math.ceil(bytes / 250_000))
}

const fileSize = (file: string) => fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0

/** A file over its box's size limit (label 5 MB, photos 3 MB, video 200 MB), said for a person; null when all fit. */
export function myntraOversizeFile(
  evidence: MyntraEvidence,
  sizeOf = (file: string) => fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0,
): string | null {
  const files: Array<[string | null, number]> = [
    [evidence.label, MYNTRA_UPLOADS.label.mb],
    ...evidence.photos.map((photo): [string, number] => [photo, MYNTRA_UPLOADS.photos.mb]),
    [evidence.video, MYNTRA_UPLOADS.video.mb],
  ]
  for (const [file, mb] of files) {
    const size = file ? sizeOf(file) : 0
    if (file && size > mb * 1024 * 1024) {
      return `${path.basename(file)} is ${(size / 1024 / 1024).toFixed(1)} MB, and Myntra takes at most ${mb} MB in that box. Attach a smaller copy by hand.`
    }
  }
  return null
}

/**
 * Myntra's Additional Info, built only from what the job records, so it names the right Order ID and Order Line ID and
 * never states a fact nobody recorded (the saved claim text calls the Order Line ID "Order ID"). Left out on purpose:
 * claim.remarks, which is internal and collects the automation's own stop reasons, and claim.sku, which is the parcel's
 * first item and can be another order line's.
 */
export function buildMyntraDescription(
  claim: Pick<JobExecutionBundle["claim"], "orderNumber" | "subOrderId" | "trackingId" | "partialReturn">,
  issueLabel: string,
  evidence: Pick<MyntraEvidence, "photos" | "video">,
): string {
  const partial = issueLabel === MYNTRA_PARTIAL_RETURN ? claim.partialReturn : undefined
  const lines: Array<[string, string | undefined]> = [
    ["Issue", issueLabel],
    ["Missing from the set", partial?.parts],
    ["Disputed amount", partial && `Rs ${partial.amount}`],
    ["Order ID", claim.orderNumber],
    ["Order Line ID", claim.subOrderId],
    ["Return Tracking ID", claim.trackingId],
    ["Evidence attached", `1 shipping label photo, ${evidence.photos.length} product and outer packing photos${evidence.video ? " and 1 video" : ""}`],
  ]
  return lines.map(([name, value]) => [name, String(value || "").replace(/\s+/g, " ").trim()]).filter(([, value]) => value).map(([name, value]) => `${name}: ${value}`).join("\n")
}

export type MyntraClaimRow = { ticket: string | null; orderId: string; lineId: string; canApply: boolean }

/**
 * Claim rows in the page text of the SPF list or of the Create New SPF Claim search: Ticket Number (`---` when none),
 * the 12-digit Order ID and the 11-digit Order Line ID, tab-separated as the live tables read (2026-12-08).
 */
export function readMyntraClaimRows(text: string): MyntraClaimRow[] {
  return Array.from((text || "").matchAll(/(?:^|\t)(\d{7,8}|---)\t(\d{12})\t(\d{11})\t([^\n]*)/gm)).map((match) => ({
    ticket: match[1] === "---" ? null : match[1],
    orderId: match[2],
    lineId: match[3],
    canApply: /\tApply Claim\s*$/.test(match[4]),
  }))
}

export type MyntraSearch = { found: "none" } | { found: "rows"; rows: MyntraClaimRow[] }

/**
 * What a search by `orderId` shows: "none" (the list's NO DATA FOUND, the claim search's "No valid orders found"),
 * this order's rows, or null while the page still shows other orders (the search has not answered yet).
 */
export function readMyntraSearch(text: string, orderId: string): MyntraSearch | null {
  if (/NO DATA FOUND|No valid orders found/i.test(text || "")) return { found: "none" }
  const rows = readMyntraClaimRows(text)
  return rows.length && rows.every((row) => row.orderId === orderId) ? { found: "rows", rows } : null
}

/** The return an open New SPF Claim form is for: its "Order Release Id:" and "Order Line ID:" lines. */
export function readMyntraFormReturn(text: string): { orderId: string; lineId: string } {
  return {
    orderId: (text || "").match(/Order Release Id:\s*(\d+)/i)?.[1] || "",
    lineId: (text || "").match(/Order Line ID:\s*(\d+)/i)?.[1] || "",
  }
}

/**
 * Picks FBM/PPMP/MDirect on the "Select Relationship Type" box a fresh sign-in shows, then Done (live 2026-12-08:
 * with OR/SOR/JIT the SPF page has no claims). The button's text is "Done", shown in capitals by CSS (live
 * 2026-12-09), so it is matched without case. True when the box is not there or the choice was made.
 */
export const RELATIONSHIP_SCRIPT = `/*my:relationship*/(() => {
    if (!/Select Relationship Type/.test(document.body ? document.body.innerText : '')) return true;
    const own = (radio) => { let box = radio; while (box.parentElement && box.parentElement.querySelectorAll('input[type="radio"]').length === 1) box = box.parentElement; return box };
    const radio = Array.from(document.querySelectorAll('input[type="radio"]')).find((r) => (own(r).textContent || '').includes('FBM/PPMP/MDirect'));
    if (!radio) return false;
    if (!radio.checked) radio.click();
    const done = Array.from(document.querySelectorAll('button')).find((b) => /^done$/i.test((b.textContent || '').trim()));
    if (!radio.checked || !done || done.disabled) return false;
    done.click();
    return true;
  })()`

/** Presses the Search button of the SPF list (`inModal` false) or of the Create New SPF Claim box. */
export function myntraSearchClickScript(inModal: boolean): string {
  return `/*my:search-${inModal ? "modal" : "list"}*/(() => {
    const button = Array.from(document.querySelectorAll('button')).find((el) => (el.textContent || '').trim() === 'Search' && Boolean(el.closest('.aui-modal-modal')) === ${inModal});
    if (!button || button.disabled) return false;
    button.click();
    return true;
  })()`
}

/** The Apply Claim link of the claim search's row for this Order Line ID ('' when there is none). */
export function applyClaimHrefScript(lineId: string): string {
  return `/*my:apply-href*/(() => {
    const link = Array.from(document.querySelectorAll('.aui-modal-modal a')).find((a) => (a.textContent || '').trim() === 'Apply Claim' && ((a.closest('tr') || a.parentElement || a).textContent || '').includes(${JSON.stringify(lineId)}));
    return link ? link.getAttribute('href') || '' : '';
  })()`
}

/**
 * One step of the form's Issue Category list (Myntra's own select, not react-select): "open" it, "pick" an exact
 * option, or read its "value". It opens on a mousedown; a page without focus (the desktop's background view) also
 * gets the combobox's focus event, the same fix as Flipkart's selectScript.
 */
export function myntraSelectScript(step: "open" | "pick" | "value", option = ""): string {
  const action = {
    value: `return shown.value || '';`,
    open: `fire(control, ['mousedown', 'mouseup', 'click']);
    if (!list() || !list().querySelector('[role="option"]')) {
      combo.focus();
      combo.dispatchEvent(new FocusEvent('focus'));
      combo.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
    }
    return true;`,
    pick: `const item = list() && Array.from(list().querySelectorAll('[role="option"]')).find((o) => (o.textContent || '').trim() === ${JSON.stringify(option)});
    if (!item) return false; fire(item, ['mousedown', 'mouseup', 'click']); return true;`,
  }[step]
  return `/*my:select-${step}*/(() => {
    const shown = document.querySelector('input[placeholder="Issue Category"]');
    const control = shown && shown.closest('.aui-input-select-control');
    const combo = control && control.querySelector('input[role="combobox"]');
    if (!combo) return ${step === "value" ? "''" : "false"};
    const list = () => document.getElementById(combo.getAttribute('aria-controls') || '');
    const fire = (el, types) => types.forEach((type) => el.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, view: window, button: 0 })));
    ${action}
  })()`
}

/**
 * Tags the file box under the form heading `title` as `key` and returns how many uploads that section shows (-1: no
 * such section). An upload's box reads "0%" to "100%" and becomes an `imageBox` with a remove button only once
 * Myntra's storage has the file, photo or video (live 2026-12-10). Those boxes are counted, never the picture's
 * address: a page nobody sees can keep a blank placeholder there. Each upload's box is replaced by a new one (the
 * first box in the section; none once full), so this runs before every file.
 */
export function myntraUploadSectionScript(title: string, key: string): string {
  return `/*my:upload-section*/(() => {
    const head = Array.from(document.querySelectorAll('span')).filter((e) => (e.textContent || '').replace(/\\s+/g, ' ').trim().startsWith(${JSON.stringify(title)})).sort((a, b) => a.textContent.length - b.textContent.length)[0];
    let section = head;
    while (section && !section.querySelector('[class*="uploadBox"]')) section = section.parentElement;
    if (!section) return -1;
    const box = section.querySelector('input[type="file"]');
    if (box) box.setAttribute('data-return-app-upload', ${JSON.stringify(key)});
    return section.querySelectorAll('[class*="module-css-imageBox"]').length;
  })()`
}

/**
 * What an upload section shows, for a stop reason: its text squashed to 200 characters and up to 3 picture addresses,
 * each cut at "?" (no storage token is kept) and to 80 characters.
 */
export function myntraUploadReportScript(title: string): string {
  return `/*my:upload-report*/(() => {
    const head = Array.from(document.querySelectorAll('span')).filter((e) => (e.textContent || '').replace(/\\s+/g, ' ').trim().startsWith(${JSON.stringify(title)})).sort((a, b) => a.textContent.length - b.textContent.length)[0];
    let section = head;
    while (section && !section.querySelector('[class*="uploadBox"]')) section = section.parentElement;
    if (!section) return '';
    const text = (section.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 200);
    const srcs = Array.from(section.querySelectorAll('img, video, source')).map((m) => (m.getAttribute('src') || '').split('?')[0].slice(0, 80)).filter(Boolean).slice(0, 3);
    return srcs.length ? text + ' [' + srcs.join(', ') + ']' : text;
  })()`
}

/** The declaration under the form ("I confirm that the information & evidences ... is true"): ticks it when asked, returns whether it is ticked. */
export function declarationScript(tick: boolean): string {
  return `/*my:declaration*/(() => {
    const box = Array.from(document.querySelectorAll('[class*="checkBox"]')).find((e) => (e.textContent || '').includes('I confirm that the information'));
    const all = document.querySelectorAll('input[type="checkbox"]');
    const input = (box && box.querySelector('input[type="checkbox"]')) || (all.length === 1 ? all[0] : null);
    if (!input) return false;
    if (${tick} && !input.checked) input.click();
    return Boolean(input.checked);
  })()`
}

/** The form's own Submit (button#btn, text exactly "Submit", enabled): "ready" checks it, "press" also clicks it. */
export function myntraSubmitScript(press: boolean): string {
  return `/*my:submit-${press ? "press" : "ready"}*/(() => {
    const button = document.getElementById('btn');
    if (!button || (button.textContent || '').trim() !== 'Submit' || button.disabled || button.getAttribute('aria-disabled') === 'true') return false;
    ${press ? "button.scrollIntoView({ block: 'center' }); button.click();" : ""}
    return true;
  })()`
}

/**
 * Submit only opens Myntra's "Confirm Submission" box ("Are you sure you want to submit?"); the claim is sent by that
 * box's own Submit (read from the page's code 2026-12-10, after claim 824's first Submit filed nothing). Whether the
 * box is ready, or presses it.
 */
export function myntraConfirmSubmitScript(press: boolean): string {
  return `/*my:confirm-${press ? "press" : "ready"}*/(() => {
    const box = Array.from(document.querySelectorAll('.aui-modal-modal')).find((m) => (m.textContent || '').includes('Confirm Submission'));
    const button = box && Array.from(box.querySelectorAll('button')).find((b) => b.id !== 'btn' && (b.textContent || '').trim() === 'Submit' && !b.disabled);
    if (!button) return false;
    ${press ? "button.click();" : ""}
    return true;
  })()`
}

/** What the form says while Submit is off. */
export type MyntraSubmitBlockers = { button: "missing" | "disabled" | "enabled" | `labelled ${string}`; empty: string[]; rejected: string[]; messages: string[] }

/** Reads why Submit is off: the button, the visible fields left empty or rejected, and error or warning text. Presses nothing. */
export function myntraSubmitBlockersScript(): string {
  return `/*my:submit-blockers*/(() => {
    const clean = (s) => (s || '').replace(/\\s+/g, ' ').trim();
    const shown = (e) => typeof e.checkVisibility !== 'function' || e.checkVisibility();
    const name = (e) => clean(e.getAttribute('placeholder') || e.getAttribute('aria-label') || (e.closest('label') || {}).textContent || e.getAttribute('name') || e.type).slice(0, 60);
    const fields = Array.from(document.querySelectorAll('input, textarea, select'))
      .filter((e) => !['file', 'hidden', 'radio'].includes(e.type) && e.getAttribute('role') !== 'combobox' && shown(e));
    const messages = Array.from(document.querySelectorAll('[role="alert"], [class*="rror"], [class*="nvalid"], [class*="arning"]'))
      .filter(shown).map((e) => clean(e.textContent).slice(0, 120)).filter(Boolean);
    const button = document.getElementById('btn');
    return {
      // The same tests as myntraSubmitScript: "enabled" means the filer could press it now.
      button: !button ? 'missing' : button.disabled || button.getAttribute('aria-disabled') === 'true' ? 'disabled'
        : clean(button.textContent) === 'Submit' ? 'enabled' : 'labelled "' + clean(button.textContent).slice(0, 40) + '"',
      empty: fields.filter((e) => (e.type === 'checkbox' ? !e.checked : !e.value)).map(name).slice(0, 6),
      rejected: fields.filter((e) => e.getAttribute('aria-invalid') === 'true').map(name).slice(0, 6),
      messages: Array.from(new Set(messages)).slice(0, 4),
    };
  })()`
}

/** Lines that read like a complaint, for a message the form shows outside an error box. */
const MYNTRA_COMPLAINT = /requir|please|invalid|mandatory|must|should|cannot|can't|not allowed|at least|exceed|fail|error|already|unable|not eligible|expired|closed/i

/** The detail of a `submit_disabled` stop: what is empty, rejected or said, with emails and long numbers masked. */
export function describeMyntraBlockers(read: MyntraSubmitBlockers | null, newLines: string[]): string {
  const said = [...new Set([...(read?.messages || []), ...newLines.filter((line) => MYNTRA_COMPLAINT.test(line))])].slice(0, 4)
  const detail = [
    read?.button === "enabled" ? "the button is enabled now, so it was only slow"
      : read?.button === "missing" ? "the button is gone" : read && read.button !== "disabled" ? `the button is ${read.button}` : "",
    read?.empty.length ? `empty: ${read.empty.join(", ")}` : "",
    read?.rejected.length ? `rejected: ${read.rejected.join(", ")}` : "",
    said.length ? `Myntra shows "${said.join(" | ")}"` : "",
  ].filter(Boolean).join("; ") || (read ? "it names no empty field and shows no error" : "the form could not be read")
  return detail.replace(/[\w.+-]+@[\w-]+(\.[\w-]+)+/g, "<email>").replace(/\d{7,}/g, "<number>").slice(0, 350)
}

/**
 * The login the Partner Portal shows in its left menu (live 2026-12-09 on the SPF list and the dashboard, once the
 * Relationship Type is chosen); "" when the menu is not there. Myntra VB and EJ share the portal and differ only here.
 */
export const MYNTRA_SIGNED_IN_LOGIN_SCRIPT = `/*my:signed-in-login*/(() => { const e = document.querySelector('[class*="Leftnav-module-css-profileEmail"]'); return e ? (e.textContent || '').trim() : '' })()`

const maskLogin = (login: string) => login.trim().replace(/^(.{2})[^@]*(@.*)?$/, (_all, head: string, domain?: string) => `${head}…${domain || ""}`)

/**
 * Why the portal's signed-in login is not this account's saved login, said for a person; null when they match.
 * Compared without case or surrounding spaces. A missing saved login or an unreadable page is a reason too: a claim
 * is never filed in an account that was not confirmed.
 */
export function myntraAccountMismatch(marketplace: string, pageLogin: string, savedLogin: string): string | null {
  const shown = pageLogin.trim().toLowerCase()
  const expected = savedLogin.trim().toLowerCase()
  if (!expected) return `There is no saved ${marketplace} login to check the signed-in Myntra account against. Save it under Admin → Marketplace accounts.`
  if (!shown) return `Could not read which Myntra account the ${marketplace} window is signed in to (the Partner Portal menu did not show it).`
  if (shown === expected) return null
  return `The ${marketplace} window is signed in to another Myntra account (${maskLogin(pageLogin)}), not the ${marketplace} login (${maskLogin(savedLogin)}). Sign out there and sign in with the ${marketplace} login (Show saved login).`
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
    // The same input that picks the panel, profile and partition (the server's marketplace name), never a free-text account name.
    this.marketplaceName = panelKeyForMarketplace(job.marketplace || job.accountName || "") === "myntra_ej" ? "Myntra EJ" : "Myntra VB"
  }

  async execute(action: "prepare" | "submit"): Promise<MarketplaceAutomationResult> {
    const claim = this.job.claim
    const manual = (checkpoint: string, reason: string): MarketplaceAutomationResult => ({ success: false, stage: "manual_intervention_required", checkpoint, manualActionReason: reason })
    const issueLabel = resolveMyntraIssueLabel(claim.marketplaceIssueCode)
    if (!issueLabel) {
      return manual("issue_type_unmapped", `Claim issue "${claim.marketplaceIssueCode || "missing"}" has no verified Myntra portal category. An operator must review this claim manually.`)
    }
    const needs = MYNTRA_LABELS_NEEDING_DETAILS[issueLabel]
    if (needs) return manual("issue_needs_details", `Myntra's "${issueLabel}" claim asks for ${needs}, which this claim does not carry. File it by hand.`)
    const amount = issueLabel === MYNTRA_PARTIAL_RETURN ? (claim.partialReturn?.amount || "").trim() : ""
    if (issueLabel === MYNTRA_PARTIAL_RETURN && !(/^\d+(\.\d{1,2})?$/.test(amount) && Number(amount) > 0)) {
      return manual("disputed_amount_missing", `Myntra's "Partial Return" claim needs a Disputed Amount: ${claim.partialReturn?.problem || "the server sent none for this order line."} File it by hand, or fix this and retry.`)
    }
    const orderId = (claim.orderNumber || "").trim()
    const lineId = (claim.subOrderId || "").trim()
    if (!/^\d{12}$/.test(orderId) || !/^\d{11}$/.test(lineId)) {
      return manual("order_ids_unclear", `Myntra finds a return by its 12-digit Order ID and 11-digit Order Line ID; this claim has "${orderId}" and "${lineId}". File it by hand.`)
    }
    const evidence = pickMyntraEvidence(this.evidenceFilesMap)
    if (!evidence.label || evidence.photos.length < MYNTRA_MIN_PHOTOS) {
      return manual("evidence_missing", `Myntra needs a Shipping Label photo and at least ${MYNTRA_MIN_PHOTOS} product photos (5 images in all); this claim has ${evidence.label ? 1 : 0} label and ${evidence.photos.length} product photos.`)
    }
    const oversize = myntraOversizeFile(evidence)
    if (oversize) return manual("evidence_too_large", oversize)

    const portalUrl = resolvePortalLoginUrl(this.marketplaceName, this.job.portalUrl || "https://partners.myntrainfo.com/")
    logger.info(`Starting ${this.marketplaceName} SPF automation for Job #${this.job.jobId} (Order: ${orderId}, item ${lineId}, Action: ${action})...`)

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
    // Before Submit only: "failed" is queued again with backoff; an approved run's lease reads any failure as after Submit.
    const retryLater = async (checkpoint: string, reason: string, portalDown = false): Promise<MarketplaceAutomationResult> => ({
      ...(action === "submit"
        ? await this.stop(checkpoint, reason.replace("The claim is tried again shortly.", "Retry this claim."))
        : { ...(await this.stop(checkpoint, reason)), stage: "failed" as const }),
      ...(portalDown && { portalDown }),
    })

    // Step 1: one SPF claim per order line. A ticket Myntra already holds for this item is recorded, never raised again.
    const listed = await this.searchSpfList(orderId)
    if (listed === "no_page") {
      return retryLater("spf_page_unreadable", "The Myntra SPF list did not open. If the portal asks for a Relationship Type, pick FBM/PPMP/MDirect. The claim is tried again shortly.")
    }
    // VB and EJ share the portal: nothing is recorded or filed unless the window is signed in to this account's login.
    const savedLogin = this.job.credentials.username || ""
    const shownLogin = await this.signedInLogin()
    const wrongAccount = myntraAccountMismatch(this.marketplaceName, shownLogin, savedLogin)
    if (wrongAccount) {
      // A definite other login holds the panel like an ended session: its claims wait and go again once the right
      // login shows. A missing or unreadable login stops only this claim, so a page change cannot loop the panel.
      if (shownLogin && savedLogin) {
        return { ...(await this.stop("wrong_myntra_account", `${wrongAccount} Nothing was filed; this panel's claims wait until it is.`)), loginRequired: true }
      }
      return this.stop("wrong_myntra_account", `${wrongAccount} Nothing was filed; retry this claim once it is fixed.`)
    }
    if (!listed) return retryLater("spf_search_unsettled", `Myntra's SPF search for order ${orderId} did not settle, so it is not known whether a claim exists. The claim is tried again shortly.`, true)
    const held = listed.found === "rows" ? listed.rows.find((row) => row.lineId === lineId)?.ticket : null
    if (held) return this.recordExisting(held, action, "the SPF list")

    // Step 2: Create New Claim, search the order, and open the Apply Claim form of this item.
    if (!(await this.browser.clickByExactText("Create New Claim")) || !(await this.waitForSelector(MODAL_SEARCH_INPUT, 8000))) {
      return retryLater("create_claim_missing", "Myntra's Create New SPF Claim box did not open. The claim is tried again shortly.")
    }
    const emptyBox = await this.browser.evaluate<string>(MODAL_TEXT_SCRIPT).catch(() => "")
    // The box empties itself just after it opens (its own start-up step, live 2026-12-10). An order typed before that is
    // wiped and Search stays off, so it is typed again until Search takes the press.
    let searched = false
    for (let i = 0; i < 10 && !searched; i++) {
      await this.browser.evaluate(exactValueScript(MODAL_SEARCH_INPUT, orderId)).catch(() => "")
      await this.delay(300)
      searched = await this.browser.evaluate<boolean>(myntraSearchClickScript(true)).catch(() => false)
    }
    let modalText = ""
    let found: MyntraSearch | null = null
    for (let i = 0; i < 15 && searched && !found; i++) {
      await this.delay(1000)
      modalText = await this.browser.evaluate<string>(MODAL_TEXT_SCRIPT).catch(() => "")
      found = readMyntraSearch(modalText, orderId)
    }
    if (!found) {
      const showed = newPageLines(emptyBox, modalText).join(" | ").slice(0, 300)
      const why = !searched ? ": its Search button stayed off" : showed ? ` (Myntra showed: "${showed}")` : ""
      return retryLater("return_search_unanswered", `Myntra did not answer the claim search for order ${orderId}${why}. Nothing was filed. The claim is tried again shortly.`)
    }
    const row = found.found === "rows" ? found.rows.find((r) => r.lineId === lineId) : undefined
    if (row?.ticket) return this.recordExisting(row.ticket, action, "the Create New SPF Claim search")
    const blocker = detectMyntraEarlyBlocker(modalText)
    if (found.found === "none" || blocker || (row && !row.canApply)) {
      return this.stop("not_eligible", `Not eligible on Myntra SPF: ${blocker || `Myntra lists no claimable return for order ${orderId}, item ${lineId}.`}`, "not_eligible")
    }
    if (!row) {
      return this.stop("return_item_unclear", `Myntra's claim search for order ${orderId} lists ${found.rows.length} items and none is item ${lineId}. Pick it by hand.`)
    }
    const href = await this.browser.evaluate<string>(applyClaimHrefScript(lineId)).catch(() => "")
    if (!/^\/SPF\?type=new&id=\d+$/.test(href)) {
      return this.stop("apply_claim_missing", `Myntra's Apply Claim link for item ${lineId} was not found. Check the Create New SPF Claim box in the open browser.`)
    }
    await this.browser.navigate(new URL(href, MYNTRA_SPF_URL).toString())
    let formText = ""
    for (let i = 0; i < 15 && !readMyntraFormReturn(formText).lineId; i++) {
      await this.delay(1000)
      formText = await this.pageText()
    }
    const form = readMyntraFormReturn(formText)
    if (form.orderId !== orderId || form.lineId !== lineId) {
      return this.stop("claim_form_missing", form.lineId
        ? `Myntra opened the claim form for order ${form.orderId}, item ${form.lineId}, not ${orderId}, ${lineId}. Nothing was filled.`
        : "Myntra's New SPF Claim form did not open.")
    }
    await this.reportCheckpoint("category_opened", `Opened the ${this.marketplaceName} SPF claim form for order ${orderId}, item ${lineId}. Issue: ${issueLabel}.`)

    // Step 3: Issue Category in the portal's exact wording, read back.
    await this.browser.evaluate(myntraSelectScript("open")).catch(() => false)
    await this.delay(500)
    await this.browser.evaluate(myntraSelectScript("pick", issueLabel)).catch(() => false)
    await this.delay(500)
    if ((await this.browser.evaluate<string>(myntraSelectScript("value")).catch(() => "")) !== issueLabel) {
      return this.stop("issue_type_missing", `Myntra's Issue Category list did not take "${issueLabel}". Choose it by hand.`)
    }

    if (amount && (await this.browser.evaluate<string>(exactValueScript(AMOUNT_INPUT, amount)).catch(() => "")) !== amount) {
      return this.stop("disputed_amount_not_taken", `Myntra's Disputed Amount box did not take ${amount}. Fill it by hand.`)
    }

    // Step 4: the description (set exactly and read back), the label, the photos one at a time, the video, the declaration.
    const description = buildMyntraDescription(claim, issueLabel, evidence)
    const typed = await this.browser.evaluate<string>(exactValueScript(DESCRIPTION_INPUT, description)).catch(() => "")
    if (typed.replace(/\r\n/g, "\n") !== description) return this.stop("description_not_taken", "Myntra's Additional Info box did not take the claim text.")
    const deadline = Date.now() + MYNTRA_UPLOAD_BUDGET_MS
    const notTaken = (await this.attach(MYNTRA_UPLOADS.label.title, "label", [evidence.label], deadline)) ||
      (await this.attach(MYNTRA_UPLOADS.photos.title, "photos", evidence.photos, deadline)) ||
      // A video can take a while to reach Myntra's storage: 2 minutes, or longer for a large one (about 4 Mbit/s).
      (evidence.video ? await this.attach(MYNTRA_UPLOADS.video.title, "video", [evidence.video], deadline, myntraVideoWaitTries(fileSize(evidence.video))) : "")
    if (notTaken) return retryLater("evidence_upload_failed", `${this.marketplaceName} did not take the evidence files (${notTaken}). The claim is tried again shortly.`)
    await this.browser.evaluate(declarationScript(true)).catch(() => false)
    await this.delay(300)
    if (!(await this.browser.evaluate<boolean>(declarationScript(false)).catch(() => false))) {
      return this.stop("declaration_not_ticked", "Myntra's declaration (\"I confirm that the information & evidences ... is true\") could not be ticked. Check the form in the open browser.")
    }
    // The uploads redraw the form, so what will be submitted is read once more, whole.
    const value = (selector: string) => this.browser.evaluate<string>(`/*my:field-value*/(() => { const e = document.querySelector(${JSON.stringify(selector)}); return e ? e.value : '' })()`).catch(() => "")
    if ((await this.browser.evaluate<string>(myntraSelectScript("value")).catch(() => "")) !== issueLabel ||
      (amount && (await value(AMOUNT_INPUT)) !== amount) || (await value(DESCRIPTION_INPUT)).replace(/\r\n/g, "\n") !== description) {
      return this.stop("form_changed", "Myntra's form no longer shows the category, amount or text this claim filled in. Nothing was submitted; retry this claim.")
    }
    if (!(await this.browser.evaluate<boolean>(myntraSubmitScript(false)).catch(() => false))) {
      return this.stop("submit_disabled", `Myntra's Submit button stayed disabled after the form was filled: ${await this.submitBlockers(formText)}. Check the form in the open browser.`)
    }
    await this.reportCheckpoint("details_filled", `Filled the ${this.marketplaceName} SPF claim: ${issueLabel}${amount ? ` (Disputed Amount ${amount})` : ""}, 1 label, ${evidence.photos.length} photos${evidence.video ? " and the video" : ""}.`)

    const prepScreenshot = path.join(this.workDir, `prepared-myntra-${this.job.jobId}.png`)
    await this.browser.captureScreenshot(prepScreenshot)
    if (action === "prepare" && this.job.requireApprovalBeforeSubmit) {
      logger.info(`${this.marketplaceName} SPF claim prepared for Job #${this.job.jobId}. Awaiting operator review.`)
      return { success: true, stage: "prepared", screenshotPath: prepScreenshot, checkpoint: "details_filled" }
    }

    // Step 5: Submission. Submit opens Myntra's confirmation box, which files nothing by itself.
    const notSubmitted = (checkpoint: string, reason: string) => this.stop(checkpoint, `${reason} Nothing was submitted; retry this claim.`)
    if (!(await this.browser.evaluate<boolean>(myntraSubmitScript(true)).catch(() => false))) {
      return notSubmitted("submit_button_missing", `${this.marketplaceName} showed no Submit button to press.`)
    }
    let confirmReady = false
    for (let i = 0; i < 10 && !confirmReady; i++) {
      await this.delay(500)
      confirmReady = await this.browser.evaluate<boolean>(myntraConfirmSubmitScript(false)).catch(() => false)
    }
    if (!confirmReady) return notSubmitted("submit_confirm_missing", `${this.marketplaceName}'s "Confirm Submission" box did not open.`)
    const before = await this.pageText()
    // The server records "submitting_clicked" before the claim is sent: if this run stops after it, the claim goes to a
    // person instead of being filed a second time. No record, no press. An approved claim already holds the server's
    // "submitting" lease, which the server sends to a person if the run stops, so only an auto-submit run needs it.
    const submitRecorded = await this.reportCheckpoint("submitting_clicked", `Pressing Submit on the ${this.marketplaceName} SPF form; a retry must not file it again.`)
    if (action !== "submit" && !submitRecorded) {
      return { ...manual("submit_not_recorded", "The server did not confirm the submit step, so Submit was not pressed. Retry this claim."), screenshotPath: prepScreenshot }
    }
    logger.info(`Submitting ${this.marketplaceName} SPF claim (Job #${this.job.jobId})...`)
    // false: the box was gone. A read that failed may still have pressed it, so only Myntra's list can tell.
    if ((await this.browser.evaluate<boolean>(myntraConfirmSubmitScript(true)).catch(() => null)) === false) {
      return notSubmitted("submit_confirm_missing", `${this.marketplaceName}'s "Confirm Submission" box closed before it was confirmed.`)
    }

    // Myntra says "Claim submitted successfully, redirecting..." and 5 s later opens /SPF?ticketId=<the new ticket>, or
    // shows "Failed to submit" with its reason. What it added to the page is kept for the record.
    const said = new Set<string>()
    let urlTicket = ""
    let refused = false
    for (let i = 0; i < 60 && !urlTicket && !refused; i++) {
      await this.delay(1000)
      urlTicket = (await this.browser.evaluate<string>(`window.location.href`).catch(() => "")).match(/[?&]ticketId=(\d{7,8})(?!\d)/)?.[1] || ""
      const text = await this.pageText()
      if (!urlTicket) for (const line of newPageLines(before, text)) said.add(line)
      refused = /Failed to submit/i.test(text)
    }
    // In the job log at once: a run that stops while reading the list must not lose the ticket Myntra opened.
    if (urlTicket) await this.reportCheckpoint("ticket_extracted", `Myntra opened ticket ${urlTicket} after Submit; reading it back from the SPF list.`)
    const quote = [...said].filter((line) => !/^Submitting/i.test(line)).join(" | ").slice(0, 300)
    const confScreenshot = path.join(this.workDir, `submitted-myntra-${this.job.jobId}.png`)
    await this.browser.captureScreenshot(confScreenshot)

    // The list had no row for this item before Submit, so the row it shows now is the new claim: up to three reads,
    // 10 s apart (one after a refusal, in case Myntra kept the claim anyway). The redirect's ticket is the fallback.
    let ticket: string | null = null
    let listRead = false
    for (let attempt = 0; attempt < (refused ? 1 : 3) && !ticket; attempt++) {
      if (attempt) await this.delay(10000)
      // A page that does not load is one failed read here, never the end of the run: the claim may be filed.
      const after = await this.searchSpfList(orderId).catch(() => "no_page" as const)
      if (!after || after === "no_page") continue
      listRead = true
      ticket = after.found === "rows" ? after.rows.find((r) => r.lineId === lineId)?.ticket || null : null
    }
    // A ticket named in a refusal is another claim's: this item's own would be on the list.
    ticket = ticket || urlTicket || (refused ? null : extractMyntraTicketId([...said].join("\n"), before))
    const showed = quote ? ` (Myntra showed: "${quote}")` : ""
    if (ticket) {
      logger.info(`${this.marketplaceName} SPF claim submitted. Ticket Number: ${ticket}`)
      await this.reportCheckpoint("ticket_extracted", `Ticket raised: ${ticket}${showed}`)
      return { success: true, stage: "completed", marketplaceClaimId: ticket, screenshotPath: confScreenshot, checkpoint: "ticket_extracted" }
    }
    const item = `order ${orderId}, item ${lineId}`
    return {
      ...(refused
        ? manual("submit_refused", `Myntra refused the claim for ${item}${showed}${listRead
          ? ", and its SPF list shows no ticket for it. Fix what Myntra names, then retry."
          : ", and its SPF list could not be read, so it is not known whether Myntra kept the claim. Search the order on the SPF page before filing it by hand; a retry looks there first."}`)
        : manual("ticket_id_missing", `Submit was confirmed for ${item}, but its Ticket Number was not found on the SPF list${showed}. Search the order on the SPF page and record the ticket before filing it again; a retry looks there first.`)),
      screenshotPath: confScreenshot,
    }
  }

  /** Read-only: why Submit is off, and how many uploads each box shows. `opened` is the page text before the form was filled. */
  private async submitBlockers(opened: string): Promise<string> {
    const read = await this.browser.evaluate<MyntraSubmitBlockers>(myntraSubmitBlockersScript()).catch(() => null)
    const detail = describeMyntraBlockers(read && typeof read === "object" ? read : null, newPageLines(opened, await this.pageText()))
    const uploads: string[] = []
    for (const [key, { title }] of Object.entries(MYNTRA_UPLOADS)) {
      uploads.push(`${key} ${await this.browser.evaluate<number>(myntraUploadSectionScript(title, key)).catch(() => -1)}`)
    }
    return `${detail} (uploads showing: ${uploads.join(", ")})`
  }

  private async pageText(): Promise<string> {
    return this.browser.evaluate<string>(`document.body ? document.body.innerText : ''`).catch(() => "")
  }

  /** The portal's signed-in login, read again for up to `waitMs` while the left menu has not rendered yet. */
  private async signedInLogin(waitMs = 5000): Promise<string> {
    for (let waited = 0; ; waited += 1000) {
      const login = (await this.browser.evaluate<string>(MYNTRA_SIGNED_IN_LOGIN_SCRIPT).catch(() => "")) || ""
      if (login || waited >= waitMs) return login
      await this.delay(1000)
    }
  }

  private async stop(
    checkpoint: string,
    reason: string,
    stage: "manual_intervention_required" | "not_eligible" = "manual_intervention_required",
  ): Promise<MarketplaceAutomationResult> {
    const shot = path.join(this.workDir, `${checkpoint}-myntra-${this.job.jobId}.png`)
    await this.browser.captureScreenshot(shot)
    logger.warn(`${this.marketplaceName} Job #${this.job.jobId}: ${reason}`)
    return { success: false, stage, screenshotPath: shot, checkpoint, manualActionReason: reason }
  }

  /** A ticket Myntra already holds for this item (an earlier run that could not report back, or one raised by hand). */
  private async recordExisting(ticket: string, action: "prepare" | "submit", where: string): Promise<MarketplaceAutomationResult> {
    const item = `order ${this.job.claim.orderNumber}, item ${this.job.claim.subOrderId}`
    // An account that needs approval records a ticket only from an approved (submitting) run.
    if (action === "prepare" && this.job.requireApprovalBeforeSubmit) {
      return this.stop("spf_claim_exists", `Myntra already holds SPF ticket ${ticket} for ${item}. Approve this job to record it, or record the ticket by hand; it will not be raised again.`)
    }
    const shot = path.join(this.workDir, `recovered-myntra-${this.job.jobId}.png`)
    await this.browser.captureScreenshot(shot)
    logger.info(`${this.marketplaceName} Job #${this.job.jobId}: ${item} already has SPF ticket ${ticket}; recorded, not raised again.`)
    await this.reportCheckpoint("ticket_extracted", `Ticket ${ticket} was already on ${where}; recorded without raising a second claim.`)
    return { success: true, stage: "completed", marketplaceClaimId: ticket, screenshotPath: shot, checkpoint: "ticket_recovered" }
  }

  /**
   * Opens the SPF list, choosing FBM/PPMP/MDirect when a fresh sign-in asks; true once its table (or NO DATA FOUND)
   * shows.
   */
  private async openSpfList(): Promise<boolean> {
    for (let attempt = 0; attempt < 2; attempt++) {
      await this.browser.navigate(MYNTRA_SPF_URL)
      for (let i = 0; i < 15; i++) {
        await this.delay(1000)
        const text = await this.pageText()
        if (/Select Relationship Type/.test(text)) {
          if (attempt || !(await this.browser.evaluate<boolean>(RELATIONSHIP_SCRIPT).catch(() => false))) return false
          await this.delay(3000)
          break
        }
        if (text.includes("Create New Claim") && /Ticket Number\tOrder ID|NO DATA FOUND/.test(text)) return true
      }
    }
    return false
  }

  /**
   * The SPF list searched by Order ID once the search has answered for it (two equal reads): "no_page" when the list
   * is not there, null when the search never answered, so no caller reads the whole account's list as this order's.
   */
  private async searchSpfList(orderId: string): Promise<MyntraSearch | "no_page" | null> {
    if (!(await this.openSpfList())) return "no_page"
    await this.browser.evaluate(exactValueScript(LIST_SEARCH_INPUT, orderId)).catch(() => "")
    await this.delay(300)
    if (!(await this.browser.evaluate<boolean>(myntraSearchClickScript(false)).catch(() => false))) return null
    let last = ""
    for (let i = 0; i < 15; i++) {
      await this.delay(1000)
      const text = await this.pageText()
      const search = readMyntraSearch(text, orderId)
      if (search && text === last) return search
      last = text
    }
    return null
  }

  /** Attaches files one at a time to a form section; each must end as exactly one more upload in that section. */
  /**
   * Attaches files one at a time to a form section; each must end as exactly one more upload in that section. "" when
   * every file went in, else what went wrong and what the box showed, for the stop reason. A phone photo must reach
   * Myntra's storage before its picture shows, so each file gets 2 minutes (a good upload ends on its first two
   * matching reads; the first live photos did not show within 15 s, 2026-12-09).
   */
  private async attach(title: string, key: string, files: string[], deadline: number, waitTries = 240): Promise<string> {
    const count = () => this.browser.evaluate<number>(myntraUploadSectionScript(title, key)).catch(() => -1)
    const shows = async () => (await this.browser.evaluate<string>(myntraUploadReportScript(title)).catch(() => "")) || "nothing readable"
    for (const [index, file] of files.entries()) {
      const name = `${path.basename(file)} (${fileSize(file)} bytes)`
      const before = await count()
      if (before < 0) return `${key} box not found on the form`
      if (!(await this.uploadFiles(`input[type="file"][data-return-app-upload="${key}"]`, [file]))) return `${key} box: the browser did not take ${name}; it shows: ${await shows()}`
      // The picture shows once Myntra's storage has the file: wait for one more, the same on two reads.
      let now = before
      let last = -2
      for (let i = 0; i < waitTries && Date.now() < deadline && !(now === before + 1 && now === last); i++) {
        await this.delay(500)
        last = now
        now = await count()
      }
      if (now !== before + 1) {
        const late = Date.now() >= deadline ? ` (the ${MYNTRA_UPLOAD_BUDGET_MS / 60_000}-minute upload time ran out)` : ""
        return `${key} box: ${before} -> ${now} uploads after ${name}, expected ${before + 1}${late}; it shows: ${await shows()}`
      }
      // Renews the job lease (15 minutes from each report) while a slow claim's files go up one by one.
      await this.reportCheckpoint("evidence_uploading", `${this.marketplaceName}: ${key} ${index + 1} of ${files.length} shows on the form.`)
    }
    return ""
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
          // The sign-in just answered ok: only the landing page or a password box (not a slow page) means it ended.
          const page = await this.browser.evaluate<{ href: string; text: string; hasPassword: boolean } | null>(READ_PORTAL_PAGE_SCRIPT).catch(() => null)
          if (page && !isPortalLoggedIn(this.marketplaceName, page.href, page.text, page.hasPassword)) {
            return { supported: true, statusText: "", loginRequired: true, note: `${this.marketplaceName} session expired; sign in again to check ticket status.` }
          }
          return { supported: true, statusText: "", note: `${this.marketplaceName} ticket ${ticket} page did not load; checked again next time.` }
        }
      }
      // Read-only, so only a definite other-account reading stops it (an older page without the menu still reads).
      const saved = this.job.credentials?.username || ""
      const shownLogin = saved ? await this.signedInLogin(0) : ""
      if (shownLogin) {
        const wrongAccount = myntraAccountMismatch(this.marketplaceName, shownLogin, saved)
        // Held like an ended session (not counted as a failed check), and resumed once the right login shows.
        if (wrongAccount) return { supported: true, statusText: "", loginRequired: true, note: wrongAccount }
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

  /**
   * Opens the ticket's page and waits (up to about 15 s) for its "Ticket Number" heading; returns the page text. A
   * fresh sign-in asks for the Relationship Type first: it is picked once and the ticket opened again.
   */
  private async openTicketPage(ticket: string): Promise<string> {
    let text = ""
    for (let attempt = 0; attempt < 2; attempt++) {
      await this.browser.navigate(myntraSpfTicketUrl(ticket))
      let picked = false
      for (let i = 0; i < 15 && !picked; i++) {
        await this.delay(1000)
        text = await this.pageText()
        if (readMyntraSpfTicketStatus(text, ticket).shown || /No orders found/i.test(text)) return text
        if (!attempt && /Select Relationship Type/.test(text)) {
          if (!(await this.browser.evaluate<boolean>(RELATIONSHIP_SCRIPT).catch(() => false))) return text
          await this.delay(3000)
          picked = true
        }
      }
      if (!picked) return text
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
