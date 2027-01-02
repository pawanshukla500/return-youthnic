import path from "node:path"
import {
  BaseMarketplaceAutomation,
  type ClaimStatusCheckResult,
  type MarketplaceAutomationResult,
} from "./base-automation.js"
import { isPortalLoggedIn, READ_PORTAL_PAGE_SCRIPT } from "../portal-login.js"
import { logger } from "../logger.js"
import type { JobExecutionBundle } from "../agent-client.js"

/*
 * Amazon Seller Central India SAFE-T claims, built from the live pages read with the owner's sign-in on 2026-12-12
 * (nothing was submitted then). The wizard at /safet-claims/create-v2 is made of Katal web components whose parts sit
 * in open shadow roots: a script finds them there and clicks them, which the page accepts like a person's click.
 *   1. channel dropdown (Easy Ship/ Self Ship/ Seller Flex = SAFET)   2. Tracking ID / Order ID lookup, Check Eligibility
 *   3. item rows (tick, quantity up to Max Allowed)                    4. claim reason and sub-reason
 *   5. one photo box for every photo                                   6-7. summary, additional information, declaration,
 *                                                                           Submit SAFE-T Claim (not yet seen live)
 * Manage SAFE-T Claims (/safet-claims) lists filed claims with their SAFE-T Claim ID and state.
 */

export const SAFET_LIST_URL = "https://sellercentral.amazon.in/safet-claims"
export const SAFET_WIZARD_URL = "https://sellercentral.amazon.in/safet-claims/create-v2"

/**
 * Claim issue code → Amazon's live claim reason. A wrong item, and an RTO whose barcode or LPN did not match (owner,
 * 2026-12-14, like Flipkart's RTO rule), always files "Different item received"; the sub-reason of a damaged, used or
 * missing-part return is the one recorded on the claim (the job bundle's safeT). The other wrong and missing sub-reasons
 * each have their own code, picked by a person in Claims (server/amazon-safet.ts). Other codes wait for a person.
 */
export const AMAZON_SAFE_T_REASONS: Record<string, { reason: string; label: string; subReason?: string }> = {
  wrong_return: { reason: "NOCOT", subReason: "NOCOT-a", label: "I received different item/ empty box" },
  wrong_barcode_rto: { reason: "NOCOT", subReason: "NOCOT-a", label: "I received different item/ empty box" },
  empty_box: { reason: "NOCOT", subReason: "NOCOT-b", label: "I received different item/ empty box" },
  fake_product: { reason: "NOCOT", subReason: "NOCOT-c", label: "I received different item/ empty box" },
  damaged_return: { reason: "ADMGD", label: "I received damaged/ used item" },
  used_product: { reason: "ADMGD", label: "I received damaged/ used item" },
  missing_items: { reason: "MSNG", label: "I received item with missing parts/ accessories or incorrect quantity" },
  // One item of a multi-item return that was not in the parcel at all, or a claim a person marked "Main product missing".
  item_not_received: { reason: "MSNG", subReason: "MSNG-b", label: "I received item with missing parts/ accessories or incorrect quantity" },
  shortage_in_return: { reason: "MSNG", subReason: "MSNG-c", label: "I received item with missing parts/ accessories or incorrect quantity" },
}

/** The sub-reasons the desktop files, as Amazon labels them (live values, read on 2027-01-02; owner's document §3). */
export const AMAZON_SUB_REASONS: Record<string, string> = {
  "NOCOT-a": "Different item received",
  "NOCOT-b": "Empty box received",
  "NOCOT-c": "Fake/ replica/ counterfeit item received",
  "ADMGD-a": "Product heavily damaged",
  "ADMGD-b": "Product with minor damaged/dents/scratches",
  "ADMGD-c": "Only product packaging damaged",
  "ADMGD-d": "Item received with open seal",
  "ADMGD-e": "Mildly used product received",
  "ADMGD-f": "Heavily used product received",
  "MSNG-a": "Missing parts/ accessories/ components",
  "MSNG-b": "Main product missing",
  "MSNG-c": "Missing quantity",
}

type SafeT = NonNullable<JobExecutionBundle["claim"]["safeT"]>

/**
 * The sub-reason this claim files under, or why it cannot be filed yet: a damaged or used return needs one of the six
 * damage options and the observed condition; a missing-part return its parts, the INR amount and its basis.
 */
export function amazonSubReason(issueCode: string, safeT: SafeT | undefined): { subReason: string; problem: string } {
  const mapping = AMAZON_SAFE_T_REASONS[issueCode]
  if (!mapping) return { subReason: "", problem: "" }
  if (mapping.subReason) return { subReason: mapping.subReason, problem: "" }
  const sub = String(safeT?.subReason || "").trim()
  const missing: string[] = []
  if (!sub.startsWith(`${mapping.reason}-`) || !AMAZON_SUB_REASONS[sub]) missing.push(mapping.reason === "ADMGD" ? "the damage option" : "the SAFE-T sub-reason")
  if (mapping.reason === "ADMGD" && !String(safeT?.observedCondition || "").trim()) missing.push("the observed condition")
  if (mapping.reason === "MSNG") {
    if (!safeT?.missingParts?.length) missing.push("the missing parts with quantity")
    if (!(Number(safeT?.amount) > 0)) missing.push("the INR amount")
    if (!String(safeT?.amountBasis || "").trim()) missing.push("what the amount is based on")
  }
  return missing.length ? { subReason: "", problem: missing.join(", ") } : { subReason: sub, problem: "" }
}

/** Amazon's evidence slots, in upload order: what came back, then the label, then a serial number if one was taken. */
export const AMAZON_EVIDENCE_ORDER = ["return_contents", "return_package_with_shipping_label", "item_serial_number"] as const

/** SAFE-T takes no claim until Amazon has charged the buyer's refund to the seller (two wordings seen live). */
export const AMAZON_NOT_DEBITED = /Seller needs to be debited|not yet been charged a refund/i

/** The SAFE-T additional-information box takes at most this many characters (owner's document). */
export const AMAZON_DESCRIPTION_LIMIT = 1000

export const AMAZON_SIGN_OFF = "Regards,\nReturn Team VB EXPORT"

/** A statement, the shipped item's title (cut to fit Amazon's limit; the facts around it never are) and the photos. */
function withShippedItem(head: string, shippedItem: string): string {
  const shipped = shippedItem.replace(/\s+/g, " ").trim()
  const tail = ` The attached photos show the returned contents and the shipping label.\n${AMAZON_SIGN_OFF}`
  const room = AMAZON_DESCRIPTION_LIMIT - head.length - tail.length - " The item shipped was .".length
  const item = shipped ? ` The item shipped was ${shipped.length > room ? `${shipped.slice(0, Math.max(0, room - 1))}…` : shipped}.` : ""
  return `${head}${item}${tail}`
}

/** What the return showed, for each sub-reason that needs no further detail. */
const ITEM_FACTS: Record<string, string> = {
  "NOCOT-a": "contained a different item from the one shipped.",
  "NOCOT-b": "was an empty package: the item was not inside it.",
  "NOCOT-c": "contained a fake or counterfeit item, not the one shipped.",
  "MSNG-b": "did not include this item: it was not in the returned parcel.",
  "MSNG-c": "did not contain the full quantity that was shipped.",
}

/** The additional information for a wrong or missing item, from verified facts only; the AWB phrase is left out without one. */
export function amazonClaimText(input: { orderId: string; sku: string; awb: string; shippedItem: string; subReason?: string }): string {
  return withShippedItem(`The return for Amazon order ${input.orderId}${idsPhrase(input.sku, input.awb)} ${ITEM_FACTS[input.subReason || "NOCOT-a"]}`, input.shippedItem)
}

const idsPhrase = (sku: string, awb: string): string => {
  const ids = [sku && `SKU ${sku}`, awb && `AWB ${awb}`].filter(Boolean).join(", ")
  return ids ? ` (${ids})` : ""
}

const sentence = (text: string): string => text.replace(/\s+/g, " ").trim().replace(/[.\s]+$/, "")

/** The additional information for a damaged or used return (owner's document §6); the AWB phrase is left out without one. */
export function amazonDamageText(input: { orderId: string; sku: string; awb: string; condition: string; subReason: string }): string {
  return `The return for Amazon order ${input.orderId}${idsPhrase(input.sku, input.awb)} showed ${sentence(input.condition)}. The selected sub-reason is ${AMAZON_SUB_REASONS[input.subReason] || input.subReason}. The attached photos show the observed condition and shipping label.\n${AMAZON_SIGN_OFF}`
}

/** The additional information for a missing-part return (§6): each part with its quantity, amounts with two decimals. */
export function amazonMissingText(input: { orderId: string; sku: string; awb: string; parts: SafeT["missingParts"]; amount: string; basis: string }): string {
  const parts = input.parts
    .map((p) => `${sentence(p.part)} x${p.quantity}${Number(p.amount) > 0 ? ` (INR ${Number(p.amount).toFixed(2)})` : ""}`)
    .join(", ")
  return `The return for Amazon order ${input.orderId}${idsPhrase(input.sku, input.awb)} is missing ${parts}. We request INR ${Number(input.amount).toFixed(2)} for the missing components, based on ${sentence(input.basis)}. The attached photos show the contents received and the shipping label.\n${AMAZON_SIGN_OFF}`
}

export type SafeTListRow = { orderId: string; status: string; claimId: string; reason: string }

/** The claims on a Manage SAFE-T Claims page, read from its text ("Order ID: … <date> <status>", then labelled lines). */
export function parseSafeTList(text: string): SafeTListRow[] {
  const rows: SafeTListRow[] = []
  const blocks = String(text || "").split(/(?=Order ID:\s*\d{3}-\d{7}-\d{7})/)
  for (const block of blocks) {
    // "Order ID: <order>\t<claim date>\t<status>", then one labelled line per field.
    const head = block.match(/^Order ID:\s*(\d{3}-\d{7}-\d{7})[ \t]*[^\t\n]*?[ \t]+([A-Za-z][A-Za-z ]+?)\s*\n/)
    if (!head) continue
    const field = (label: string) => block.match(new RegExp(`${label}:[ \\t]*([^\\n]*)`))?.[1].trim() || ""
    rows.push({
      orderId: head[1],
      status: head[2].trim(),
      claimId: field("SAFE-T Claim ID").match(/^\d[\d-]*\d$/)?.[0] || "",
      reason: field("Reason"),
    })
  }
  return rows
}

/** Amazon's claim state as a ticket state the server knows ("Granted" → approved); "" when it is not one of them. */
export function normalizeSafeTStatus(status: string): string {
  const s = status.trim().toLowerCase()
  if (s === "granted") return "approved"
  if (s === "denied") return "rejected"
  if (s === "under investigation" || s === "awaiting seller response") return "under_review"
  return ""
}

// ---- page scripts (run in the page; each returns plain data) ----------------------------------------------------

const js = (value: unknown): string => JSON.stringify(value)

/** Picks `value` in the Katal dropdown matching `selector` (an option inside its shadow root); true once it shows it. */
export function katPickScript(selector: string, value: string): string {
  return `(() => {
    const dd = document.querySelector(${js(selector)});
    const option = dd && dd.shadowRoot && Array.from(dd.shadowRoot.querySelectorAll('kat-option')).find((o) => o.getAttribute('value') === ${js(value)});
    if (!option) return false;
    option.click();
    return true;
  })()`
}

/** The value a Katal dropdown shows now and the values it offers. */
export function katDropdownScript(selector: string): string {
  return `(() => {
    const dd = document.querySelector(${js(selector)});
    if (!dd) return null;
    return { value: String(dd.value || ''), options: Array.isArray(dd.options) ? dd.options.map((o) => String(o.value)) : [] };
  })()`
}

/** Presses the Katal button with this label when it is enabled: "clicked", "disabled" or "missing". */
export function katButtonScript(label: string): string {
  return `(() => {
    const b = Array.from(document.querySelectorAll('kat-button')).find((x) => x.getAttribute('label') === ${js(label)});
    if (!b) return 'missing';
    if (b.hasAttribute('disabled') && b.getAttribute('disabled') !== 'false') return 'disabled';
    b.click();
    return 'clicked';
  })()`
}

/** Chooses the lookup kind and types the value into the lookup box; returns what the page shows back. */
export function lookupScript(kind: "trackingId" | "orderId", value: string): string {
  return `(() => {
    const radio = document.querySelector('kat-radiobutton[value=' + ${js(js(kind))} + ']');
    if (!radio) return null;
    if (radio.checked !== true) radio.click();
    const box = document.querySelector('kat-input');
    const inner = box && box.shadowRoot && box.shadowRoot.querySelector('input');
    if (!inner) return null;
    inner.focus();
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(inner, ${js(value)});
    inner.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
    inner.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
    // Only the clicked radio's own property: the default Order ID radio can keep its checked attribute after the click.
    return { kind: radio.checked === true ? radio.getAttribute('value') : '', value: String(box.value || '') };
  })()`
}

export type SafeTItems = { orderId: string; rows: Array<{ title: string; eligible: boolean; max: number; note: string }>; alert: string }

/** The item step: the order Amazon found, each item row (title, eligible, Max Allowed, any refusal line) and alerts. */
export function itemsScript(): string {
  return `(() => {
    const link = document.querySelector('kat-link[href^="/orders-v3/order/"]');
    const alert = Array.from(document.querySelectorAll('kat-alert')).map((a) => [a.getAttribute('header'), a.getAttribute('description'), a.textContent].filter(Boolean).join(' ')).join(' | ').replace(/\\s+/g, ' ').trim();
    const boxes = Array.from(document.querySelectorAll('kat-checkbox.QuantityCheckbox'));
    if (!link && !boxes.length) return { orderId: '', rows: [], alert };
    const rows = boxes.map((box) => {
      let row = box.parentElement;
      while (row && row.parentElement && !row.querySelector('kat-input[type="number"]')) row = row.parentElement;
      const qty = row ? row.querySelector('kat-input[type="number"]') : null;
      const lines = ((row && row.innerText) || '').split('\\n').map((l) => l.trim()).filter(Boolean);
      const note = lines.find((l) => /eligible|debited|charged|already exists/i.test(l)) || '';
      const title = lines.find((l) => l.length > 15 && !/eligible|debited|charged|already exists|quantity|max allowed/i.test(l)) || '';
      return { title, eligible: !box.hasAttribute('disabled'), max: Number(qty ? qty.getAttribute('max') : 0) || 0, note };
    });
    return { orderId: link ? String(link.getAttribute('label') || '') : '', rows, alert };
  })()`
}

/** Ticks item row `index` and sets its quantity; returns whether it is ticked and the quantity it shows. */
export function tickItemScript(index: number, quantity: number): string {
  return `(() => {
    const box = document.querySelectorAll('kat-checkbox.QuantityCheckbox')[${index}];
    const tick = box && box.shadowRoot && box.shadowRoot.querySelector('[role="checkbox"]');
    if (!tick) return null;
    if (tick.getAttribute('aria-checked') !== 'true') tick.click();
    let row = box.parentElement;
    while (row && row.parentElement && !row.querySelector('kat-input[type="number"]')) row = row.parentElement;
    const qty = row && row.querySelector('kat-input[type="number"]');
    const inner = qty && qty.shadowRoot && qty.shadowRoot.querySelector('input');
    if (inner && String(qty.value) !== ${js(String(quantity))}) {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(inner, ${js(String(quantity))});
      inner.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
      inner.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
    }
    return { ticked: tick.getAttribute('aria-checked') === 'true' || box.checked === true, quantity: String(qty ? qty.value : '') };
  })()`
}

export const PHOTO_INPUT = 'div.ImageUploadView input[type="file"]'

/** Pictures attached in the photo step (any image in the upload box other than Amazon's sample). */
export function photoCountScript(): string {
  return `(() => {
    const input = document.querySelector(${js(PHOTO_INPUT)});
    if (!input) return -1;
    let box = input.closest('.ImageUploadView') || input.parentElement;
    while (box && box.parentElement && !/Photographs of product/i.test(box.innerText || '')) box = box.parentElement;
    const imgs = Array.from((box || document).querySelectorAll('img')).filter((img) => !/sample/i.test((img.getAttribute('alt') || '') + ' ' + (img.getAttribute('src') || '')) && !img.closest('a'));
    return imgs.length;
  })()`
}

/** The order number the wizard shows (a Katal link whose label is the order; its text is not in innerText). */
export const SHOWN_ORDER_SCRIPT = `(() => { const link = document.querySelector('kat-link[href^="/orders-v3/order/"]'); return link ? String(link.getAttribute('label') || '') : ''; })()`

/** Fills the additional-information box (a Katal text area or a plain one) and returns what it now holds. */
export function additionalInfoScript(text: string): string {
  return `(() => {
    const host = Array.from(document.querySelectorAll('kat-textarea')).find((t) => t.getBoundingClientRect().width > 0) || null;
    const area = host ? host.shadowRoot && host.shadowRoot.querySelector('textarea') : Array.from(document.querySelectorAll('textarea')).find((t) => t.getBoundingClientRect().width > 0);
    if (!area) return null;
    area.focus();
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(area, ${js(text)});
    area.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
    area.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
    return String(host ? host.value : area.value);
  })()`
}

/** Ticks the SAFE-T declaration ("I confirm that the above mentioned details are true…"); true once it is ticked. */
export function declarationScript(tick: boolean): string {
  return `(() => {
    const box = Array.from(document.querySelectorAll('kat-checkbox')).find((b) => /I confirm that the above mentioned details are true/i.test((b.getAttribute('label') || '') + ' ' + (b.textContent || '') + ' ' + ((b.parentElement && b.parentElement.textContent) || '')));
    const mark = box && box.shadowRoot && box.shadowRoot.querySelector('[role="checkbox"]');
    if (!mark) return null;
    if (${tick} && mark.getAttribute('aria-checked') !== 'true' && box.checked !== true) mark.click();
    return mark.getAttribute('aria-checked') === 'true' || box.checked === true;
  })()`
}

/** Sets the claims list to the last 90 days; true when it already was (nothing to wait for). */
export function listDaysScript(): string {
  return `(() => {
    const days = document.querySelector('#date-filter-value-dropdown');
    if (!days || days.value === '90') return true;
    days.value = '90';
    days.dispatchEvent(new Event('change', { bubbles: true }));
    return false;
  })()`
}

/** Searches the claims list for `query` (an Order ID or a SAFE-T Claim ID). */
export function listSearchScript(query: string): string {
  return `(() => {
    const box = document.querySelector('#list-claims-search-panel-input');
    const button = Array.from(document.querySelectorAll('.a-button')).find((b) => /^Search$/.test((b.innerText || b.textContent || '').trim()));
    if (!box || !button) return false;
    box.focus();
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(box, ${js(query)});
    box.dispatchEvent(new Event('input', { bubbles: true }));
    box.dispatchEvent(new Event('change', { bubbles: true }));
    (button.querySelector('input[type="submit"]') || button).click();
    return true;
  })()`
}

// ---- the filer ----------------------------------------------------------------------------------------------------

type Stop = MarketplaceAutomationResult

/** One SAFE-T claim to file: the whole one-item return, or one item of a multi-item return (`asin` set). */
type Wanted = { asin: string; sku: string; name: string; issueCode: string; quantity: number; claimId: string }
type Plan = Wanted & { reason: string; subReason: string; reasonLabel: string }
type Filing = {
  action: "prepare" | "submit"
  orderId: string
  awb: string
  photos: string[]
  /** SAFE-T Claim IDs of the order that are not the next one: a claim listed with another ID is the new one. */
  known: string[]
  /** Each claim names its item's ASIN, so a row of another lookup can be checked against it. */
  byAsin: boolean
  /** A person approved the prepared form: good for the one claim they saw, the next item's form waits for its own. */
  approved: boolean
}

/** Where a person records an item's SAFE-T Claim ID: the ticket box would mark the whole claim filed after one item. */
const ITEM_ID_PLACE = "under Items on this return in Claims → View details (not in the ticket box, which marks the whole claim filed)"

export class AmazonAutomation extends BaseMarketplaceAutomation {
  readonly marketplaceName = "Amazon"

  private manual(checkpoint: string, reason: string, screenshotPath?: string): Stop {
    return { success: false, stage: "manual_intervention_required", checkpoint, manualActionReason: reason, ...(screenshotPath && { screenshotPath }) }
  }

  private async shot(name: string): Promise<string> {
    const file = path.join(this.workDir, `${name}-amazon-${this.job.jobId}.png`)
    await this.browser.captureScreenshot(file).catch(() => "")
    return file
  }

  private async pageText(): Promise<string> {
    return this.browser.evaluate<string>(`(document.body && document.body.innerText) || ''`).catch(() => "")
  }

  private async signedIn(): Promise<boolean> {
    const page = await this.browser
      .evaluate<{ href: string; text: string; hasPassword: boolean; signedInChrome?: boolean } | null>(READ_PORTAL_PAGE_SCRIPT)
      .catch(() => null)
    return Boolean(page && isPortalLoggedIn("Amazon", page.href, page.text, page.hasPassword, page.signedInChrome))
  }

  /**
   * Amazon's sign-in or step-up page (/ap/…), a password box, or an Amazon page off Seller Central (a signed-out session is
   * sent to sell.amazon.*); a Seller Central page only slow to show its navigation is none of these.
   */
  private async signInShown(): Promise<boolean> {
    const page = await this.browser.evaluate<{ href: string; hasPassword: boolean } | null>(READ_PORTAL_PAGE_SCRIPT).catch(() => null)
    const href = String(page?.href || "").toLowerCase()
    return Boolean(page && (page.hasPassword || href.includes("/ap/") || (/\bamazon\./.test(href) && !href.includes("sellercentral.amazon."))))
  }

  /** Opens a page and waits for Seller Central's navigation; false when Amazon asks for a sign-in. */
  private async open(url: string): Promise<boolean> {
    await this.browser.navigate(url)
    for (let i = 0; i < 15; i++) {
      await this.delay(1000)
      if (await this.signedIn()) return true
    }
    return false
  }

  /** Waits until `script` returns something truthy (or `until` says so), checking every second. */
  private async waitFor<T>(script: string, seconds: number, until: (value: T) => boolean = (v) => Boolean(v)): Promise<T | null> {
    for (let i = 0; i < seconds; i++) {
      await this.delay(1000)
      const value = await this.browser.evaluate<T>(script).catch(() => null as T | null)
      if (value !== null && until(value)) return value
    }
    return null
  }

  /** This order's claims on Manage SAFE-T Claims (last 90 days), or null when the list could not be read. */
  private async listClaims(query: string): Promise<SafeTListRow[] | null> {
    if (!(await this.open(SAFET_LIST_URL))) return null
    if (!(await this.waitFor<boolean>(`Boolean(document.querySelector('#list-claims-search-panel-input'))`, 15))) return null
    // The day filter reloads the list; the search goes in after it settles (as read live).
    if (!(await this.browser.evaluate<boolean>(listDaysScript()).catch(() => true))) await this.delay(3000)
    if (!(await this.browser.evaluate<boolean>(listSearchScript(query)).catch(() => false))) return null
    // Only Amazon's own "no results" line, or rows that all belong to the search, end it: a list still loading shows no
    // rows, and reading that as "no claim" would file this one a second time.
    let last = ""
    for (let i = 0; i < 20; i++) {
      await this.delay(1000)
      const text = await this.pageText()
      const rows = parseSafeTList(text)
      const empty = /did not find any results/i.test(text)
      const settled = empty || (rows.length > 0 && rows.every((row) => row.orderId === query || row.claimId === query))
      if (settled && text === last) return empty ? [] : rows
      last = text
    }
    return null
  }

  private async press(label: string, seconds = 10): Promise<boolean> {
    for (let i = 0; i < seconds; i++) {
      if ((await this.browser.evaluate<string>(katButtonScript(label)).catch(() => "missing")) === "clicked") return true
      await this.delay(1000)
    }
    return false
  }

  /** The reason each wanted claim files under, or why one of them cannot be filed yet. */
  private plan(wanted: Wanted[]): { plans: Plan[] } | { stop: Stop } {
    const plans: Plan[] = []
    for (const item of wanted) {
      const mapping = AMAZON_SAFE_T_REASONS[item.issueCode]
      if (!mapping) {
        return { stop: this.manual(
          "reason_unmapped",
          `Claim issue "${item.issueCode || "missing"}" has no SAFE-T reason (wrong, damaged, used and missing-part returns are filed automatically). File it by hand.`,
        ) }
      }
      const { subReason, problem } = amazonSubReason(item.issueCode, this.job.claim.safeT)
      if (problem) {
        const where = mapping.reason === "MSNG"
          ? "record the missing parts on the bench scan and their prices under Admin → Missing-item sub-issues"
          : "choose the damage option and describe the condition on the phone's Amazon claim screen"
        return { stop: this.manual("safet_details_missing", `This ${item.issueCode.replace(/_/g, " ")} claim has no ${problem} recorded: ${where}, then send the claim again from the phone.`) }
      }
      plans.push({ ...item, reason: mapping.reason, subReason, reasonLabel: `${mapping.label} → ${AMAZON_SUB_REASONS[subReason]}` })
    }
    return { plans }
  }

  private loginStop(where: string): Stop {
    return {
      success: false,
      stage: "manual_intervention_required",
      loginRequired: true,
      checkpoint: "login_required",
      manualActionReason: `Amazon Seller Central asked for a sign-in (${where}). Sign in to Amazon in the Browsers tab and the claim continues automatically.`,
    }
  }

  // Before Submit only: "failed" is queued again with backoff; an approved run's lease reads any failure as after Submit.
  private retryLater(action: "prepare" | "submit", checkpoint: string, reason: string): Stop {
    return action === "submit"
      ? { ...this.manual(checkpoint, `${reason} Nothing was submitted; retry this claim.`), portalDown: true }
      : { success: false, stage: "failed", checkpoint, manualActionReason: `${reason} The claim is tried again shortly.`, portalDown: true }
  }

  async execute(action: "prepare" | "submit"): Promise<MarketplaceAutomationResult> {
    const claim = this.job.claim
    const orderId = String(claim.orderNumber || "").trim()
    const awb = String(claim.trackingId || "").trim()
    // A return of two or more items files one claim per item a person chose; SAFE-T takes one ASIN at a time.
    const items = claim.safeTItems
    if (items && !items.length) {
      return this.manual("safet_items_unchosen", `This return of order ${orderId} has two or more items. In Claims → View details, choose what happened to each one; the claim bot then files one SAFE-T claim per item.`)
    }
    const planned = this.plan(items ?? [{
      asin: "",
      sku: String(claim.sku || "").trim(),
      name: "",
      issueCode: String(claim.marketplaceIssueCode || "").trim(),
      quantity: Number(claim.affectedQuantity) || 1,
      claimId: "",
    }])
    if ("stop" in planned) return planned.stop
    if (!/^\d{3}-\d{7}-\d{7}$/.test(orderId)) {
      return this.manual("order_id_missing", `The claim has no Amazon Order ID ("${orderId || "blank"}"), so SAFE-T cannot be checked for it.`)
    }
    const photos = AMAZON_EVIDENCE_ORDER.flatMap((key) => this.evidenceFilesMap.get(key) || [])
    if (!(this.evidenceFilesMap.get("return_contents") || []).length || !(this.evidenceFilesMap.get("return_package_with_shipping_label") || []).length) {
      return this.manual("evidence_missing", "SAFE-T needs photos of the return contents and of the shipping label, and this claim's evidence is missing one of them.")
    }
    // 1. Filed already? A claim for this order on the list is recovered, never filed again.
    const before = await this.listClaims(orderId)
    if (before === null) {
      if (await this.signInShown()) return this.loginStop("Manage SAFE-T Claims")
      return this.retryLater(action, "safet_list_unreadable", "Manage SAFE-T Claims did not show its search results.")
    }
    // The list shows no AWB, so a listed claim cannot be tied to this return (two returns of one item, a Reclaim of a
    // denied claim): any claim on the order that is not recorded on this claim, or on a claim of another item of the
    // order (the server's list), stops for a person, who records the right SAFE-T Claim ID. Nothing is filed.
    const filed = planned.plans.map((item) => item.claimId).filter(Boolean)
    const others = claim.otherItemClaimIds ?? []
    const onOrder = before.filter((row) => row.orderId === orderId)
    const unknown = onOrder.filter((row) => !filed.includes(row.claimId) && !others.includes(row.claimId))
    if (unknown.length) {
      const listed = unknown.map((r) => `${r.claimId || "no ID"} (${r.reason || "no reason"}, ${r.status})`).join("; ")
      return this.manual("safet_claims_existing", `Manage SAFE-T Claims already lists ${unknown.length === 1 ? "a claim" : `${unknown.length} claims`} for order ${orderId}: ${listed}. If one is this return's, record its SAFE-T Claim ID ${items ? ITEM_ID_PLACE : "on the claim"}; nothing was filed.`)
    }
    // A recorded ID must be on Amazon and not denied: a mistyped one would leave its item unfiled, and a denied claim
    // (a Reclaim) is appealed, not filed again.
    for (const id of filed) {
      const row = onOrder.find((r) => r.claimId === id)
      if (!row) return this.manual("safet_claim_id_unknown", `Manage SAFE-T Claims shows no claim ${id} for order ${orderId}. Correct the SAFE-T Claim ID ${ITEM_ID_PLACE}; nothing was filed.`)
      if (normalizeSafeTStatus(row.status) === "rejected") {
        return this.manual("safet_claim_denied", `Amazon denied SAFE-T claim ${id} of order ${orderId}. Appeal it on Manage SAFE-T Claims; nothing was filed.`)
      }
    }

    const filing: Filing = { action, orderId, awb, photos, known: [...filed, ...others], byAsin: Boolean(items), approved: action === "submit" }
    let screenshotPath: string | undefined
    for (const item of planned.plans.filter((p) => !p.claimId)) {
      const result = await this.fileClaim(item, filing)
      if ("stop" in result) return result.stop
      filing.known.push(result.claimId)
      filed.push(result.claimId)
      filing.approved = false
      screenshotPath = result.screenshotPath
      // Recorded now, so a run that stops on the next item never files this one again.
      if (item.asin && !(await this.reportCheckpoint("safet_item_filed", `SAFE-T claim ${result.claimId} filed for ASIN ${item.asin}.`, { safetItem: { asin: item.asin, claimId: result.claimId } }))) {
        return this.manual("safet_item_not_recorded", `SAFE-T claim ${result.claimId} was filed for ASIN ${item.asin}, but the server did not record it. Enter it ${ITEM_ID_PLACE}, then retry.`, screenshotPath)
      }
    }
    return { success: true, stage: "completed", marketplaceClaimId: filed.join(", "), ...(screenshotPath && { screenshotPath }), checkpoint: "ticket_extracted" }
  }

  /** The wizard's first step, the fulfilment channel: null once the lookup can be used. */
  private async openWizard(action: "prepare" | "submit"): Promise<Stop | null> {
    // A slow page without the navigation falls through to the wizard wait below, which ends as a portal stop.
    if (!(await this.open(SAFET_WIZARD_URL)) && (await this.signInShown())) return this.loginStop("File a SAFE-T Claim")
    if (!(await this.waitFor<boolean>(`Boolean(document.querySelector('kat-dropdown.ClaimTypeDropdown'))`, 20))) {
      return this.retryLater(action, "safet_wizard_unreadable", "File a SAFE-T Claim did not open.")
    }
    await this.browser.evaluate(katPickScript("kat-dropdown.ClaimTypeDropdown", "SAFET")).catch(() => false)
    const channel = await this.waitFor<{ value: string } | null>(katDropdownScript("kat-dropdown.ClaimTypeDropdown"), 5, (v) => v?.value === "SAFET")
    if (!channel || !(await this.press("Next"))) return this.manual("channel_not_set", "SAFE-T's fulfilment channel (Easy Ship/ Self Ship/ Seller Flex) could not be chosen.", await this.shot("channel"))
    return null
  }

  /** The wizard up to the item step of this return: fulfilment channel, then the Tracking ID / Order ID lookup. */
  private async openItems(filing: Filing): Promise<{ items: SafeTItems } | { stop: Stop }> {
    const { action, orderId, awb } = filing
    // 2. The wizard.
    const closed = await this.openWizard(action)
    if (closed) return { stop: closed }

    // 3. Look up the return: Tracking ID first, the Order ID when Amazon finds nothing for the AWB, or (with an ASIN to
    // check the row against) when the AWB opens another order: two orders can ship back in one parcel.
    const lookups: Array<["trackingId" | "orderId", string]> = awb ? [["trackingId", awb], ["orderId", orderId]] : [["orderId", orderId]]
    let items: SafeTItems | null = null
    const tried: string[] = []
    for (const [kind, value] of lookups) {
      // A hit replaces the lookup, so the next one starts the wizard again.
      if (items?.orderId || items?.rows.length) {
        const stop = await this.openWizard(action)
        if (stop) return { stop }
      }
      if (!(await this.waitFor<boolean>(`Boolean(document.querySelector('kat-radiobutton[value="${kind}"]'))`, 15))) break
      // Re-run until the page shows it: the radio and the box take effect on the component's next update.
      const typed = await this.waitFor<{ kind: string; value: string } | null>(lookupScript(kind, value), 5, (t) => t?.kind === kind && t.value === value)
      if (!typed) return { stop: this.manual("lookup_not_typed", `SAFE-T's ${kind === "trackingId" ? "Tracking ID" : "Order ID"} box did not take ${value}.`, await this.shot("lookup")) }
      // The miss before an Order ID retry leaves its alert on the page: only a new answer counts.
      const priorAlert: string = items?.alert || ""
      if (!(await this.press("Check Eligibility"))) return { stop: this.manual("lookup_not_pressed", "SAFE-T's Check Eligibility button could not be pressed.", await this.shot("lookup")) }
      // The order number shows before the item rows, and a row before the reason it cannot be ticked (claim 1067 was
      // called "not eligible" from a page read in between). A last read settles for whatever shows after 20 seconds.
      items = await this.waitFor<SafeTItems>(itemsScript(), 20, (v) => Boolean(v && (v.rows.length ? v.rows.every((row) => row.eligible || row.note) : v.alert && v.alert !== priorAlert)))
        ?? await this.browser.evaluate<SafeTItems>(itemsScript()).catch(() => null)
      tried.push(`${kind === "trackingId" ? "Tracking ID" : "Order ID"} ${value}: ${items?.orderId ? `order ${items.orderId}` : items?.alert || "nothing found"}`)
      const found = Boolean(items?.orderId || items?.rows.length)
      if (found && (items?.orderId === orderId || !filing.byAsin)) break
      // Nothing found: back to the lookup for the Order ID (the page keeps the lookup open on a miss).
    }
    if (!items || (!items.orderId && !items.rows.length)) {
      return { stop: this.manual("return_not_found", `SAFE-T found no order for this return (${tried.join("; ") || "the lookup did not open"}).`, await this.shot("lookup")) }
    }
    if (items.orderId !== orderId) {
      return { stop: this.manual("order_mismatch", `SAFE-T's lookup opened order ${items.orderId || "(none shown)"}, not this claim's order ${orderId} (${tried.join("; ")}). Nothing was filed; check the return's AWB and Order ID.`, await this.shot("order-mismatch")) }
    }
    if (!items.rows.length && !items.alert) {
      return { stop: this.retryLater(action, "safet_items_unread", `SAFE-T showed order ${orderId} but none of its items.`) }
    }
    return { items }
  }

  /** Ticks one item row and moves to the reason step; returns the ASIN that step names, or why it could not. */
  private async pickRow(orderId: string, index: number, quantity: number): Promise<{ asin: string } | { stop: Stop }> {
    const ticked = await this.browser.evaluate<{ ticked: boolean; quantity: string } | null>(tickItemScript(index, quantity)).catch(() => null)
    if (!ticked?.ticked || ticked.quantity !== String(quantity) || !(await this.press("Next"))) {
      return { stop: this.manual("item_not_ticked", `SAFE-T's item for order ${orderId} could not be ticked with quantity ${quantity}.`, await this.shot("items")) }
    }
    if (!(await this.waitFor<boolean>(`Boolean(document.querySelector(${js("kat-dropdown.reasonDropdown")}))`, 20))) {
      return { stop: this.manual("reason_missing", "SAFE-T's claim reason did not appear after the item.", await this.shot("reason")) }
    }
    return { asin: (await this.pageText()).match(/File a SAFE-T Claim for (\w{10})\b/)?.[1] || "" }
  }

  /** Files one SAFE-T claim and reads its new ID, or says where it stopped. */
  private async fileClaim(plan: Plan, filing: Filing): Promise<{ claimId: string; screenshotPath: string } | { stop: Stop }> {
    const stop = (checkpoint: string, reason: string, screenshotPath?: string) => ({ stop: this.manual(checkpoint, reason, screenshotPath) })
    const claim = this.job.claim
    const { action, orderId, awb, photos } = filing
    let opened = await this.openItems(filing)
    if ("stop" in opened) return opened
    const items = opened.items

    // 4. The item: eligible, quantity within Max Allowed. Amazon not having charged the refund yet is a wait.
    const eligible = items.rows.map((row, index) => ({ ...row, index })).filter((row) => row.eligible)
    if (!eligible.length) {
      const notes = [...new Set(items.rows.map((row) => row.note).filter(Boolean))].join(" | ")
      // Rows show no ASIN, so on a multi-item order any row still waiting for its refund may be this item's.
      const waiting = (row: { note: string }) => AMAZON_NOT_DEBITED.test(row.note)
      if (plan.asin ? items.rows.some(waiting) : items.rows.length && items.rows.every(waiting)) {
        return { stop: { success: false, stage: "not_eligible", checkpoint: "awaiting_refund_debit", manualActionReason: `Amazon has not charged this refund to the seller yet, so SAFE-T takes no claim for order ${orderId} now ("${notes.slice(0, 200)}"). It is checked again later.` } }
      }
      return { stop: { success: false, stage: "not_eligible", checkpoint: "safet_not_eligible", manualActionReason: `SAFE-T says order ${orderId} is not eligible: "${(notes || items.alert || "no item can be ticked").slice(0, 300)}".`, screenshotPath: await this.shot("not-eligible") } }
    }
    if (!plan.asin && items.rows.length !== 1) {
      return stop("item_ambiguous", `Order ${orderId} has ${items.rows.length} items on SAFE-T and the claim does not say which one Amazon lists as its SKU ${plan.sku || "(none)"}. Tick the right item and file it by hand.`, await this.shot("items"))
    }
    // A missing-part claim counts parts, not units, and claims one unit.
    const wanted = plan.subReason === "MSNG-a" ? 1 : Math.max(1, Math.round(plan.quantity))
    // SAFE-T's rows show no ASIN: the reason step names it. Each row is tried until it names this item's.
    let row: (typeof eligible)[number] | undefined
    let asin = ""
    const seen: string[] = []
    for (const [attempt, candidate] of eligible.entries()) {
      if (attempt) {
        opened = await this.openItems(filing)
        if ("stop" in opened) return opened
      }
      const picked = await this.pickRow(orderId, candidate.index, candidate.max ? Math.min(wanted, candidate.max) : wanted)
      if ("stop" in picked) return picked
      if (!plan.asin || picked.asin === plan.asin) {
        row = candidate
        asin = picked.asin
        break
      }
      seen.push(picked.asin || "(no ASIN shown)")
    }
    if (!row) {
      const notes = [...new Set(items.rows.map((r) => r.note).filter(Boolean))].join(" | ")
      if (items.rows.some((r) => !r.eligible && AMAZON_NOT_DEBITED.test(r.note))) {
        return { stop: { success: false, stage: "not_eligible", checkpoint: "awaiting_refund_debit", manualActionReason: `Amazon has not charged the refund of ASIN ${plan.asin} of order ${orderId} to the seller yet ("${notes.slice(0, 200)}"). It is checked again later.` } }
      }
      return stop("item_not_found", `SAFE-T offers no eligible item with ASIN ${plan.asin} for order ${orderId} (it offered ${seen.join(", ")}${notes ? `; "${notes.slice(0, 200)}"` : ""}). File it by hand.`, await this.shot("items"))
    }
    // A missing-part claim claims its one unit only when SAFE-T shows Max Allowed 1 (an unreadable Max Allowed reads as
    // 0 and is not taken as one unit).
    if (plan.subReason === "MSNG-a" && row.max !== 1) {
      const allows = row.max > 1 ? `allows ${row.max} units` : "shows no Max Allowed"
      return stop("item_quantity_unclear", `Order ${orderId} ${allows} on SAFE-T and the claim records missing parts, not how many units they came from. Enter the quantity and file it by hand.`, await this.shot("items"))
    }
    if (row.max && wanted > row.max) {
      return stop("quantity_over_max", `The claim is for ${wanted} units but SAFE-T allows ${row.max} for order ${orderId}.`, await this.shot("items"))
    }
    const quantity = wanted
    const { subReason, reasonLabel } = plan

    // 5. Reason and sub-reason.
    const reasonDropdown = "kat-dropdown.reasonDropdown"
    const subDropdown = 'kat-dropdown[placeholder="Select Claim Sub-Reason"]'
    await this.browser.evaluate(katPickScript(reasonDropdown, plan.reason)).catch(() => false)
    const sub = await this.waitFor<{ value: string; options: string[] } | null>(katDropdownScript(subDropdown), 10, (v) => Boolean(v?.options.includes(subReason)))
    if (!sub) return stop("sub_reason_missing", `SAFE-T did not offer the sub-reason "${reasonLabel}".`, await this.shot("reason"))
    await this.browser.evaluate(katPickScript(subDropdown, subReason)).catch(() => false)
    const chosen = await this.waitFor<{ value: string } | null>(katDropdownScript(subDropdown), 5, (v) => v?.value === subReason)
    const reasonNow = await this.browser.evaluate<{ value: string } | null>(katDropdownScript(reasonDropdown)).catch(() => null)
    if (!chosen || reasonNow?.value !== plan.reason || !(await this.press("Next"))) {
      return stop("reason_not_set", `SAFE-T's reason could not be set to "${reasonLabel}".`, await this.shot("reason"))
    }
    await this.reportCheckpoint("reason_selected", `SAFE-T: order ${orderId}${asin ? `, ASIN ${asin}` : ""}, quantity ${quantity}, ${reasonLabel}.`)

    // 6. Photos, one at a time; each must show in the photo box before the next.
    if ((await this.waitFor<number>(photoCountScript(), 20, (n) => n >= 0)) === null) {
      return stop("photo_box_missing", "SAFE-T's photo step did not open.", await this.shot("photos"))
    }
    for (const [index, file] of photos.entries()) {
      const count = await this.browser.evaluate<number>(photoCountScript()).catch(() => -1)
      if (!(await this.uploadFiles(PHOTO_INPUT, [file]))) {
        return stop("photo_not_taken", `SAFE-T's photo box did not take photo ${index + 1} of ${photos.length} (${path.basename(file)}).`, await this.shot("photos"))
      }
      if ((await this.waitFor<number>(photoCountScript(), 120, (n) => n > count)) === null) {
        return stop("photo_not_shown", `Photo ${index + 1} of ${photos.length} (${path.basename(file)}) did not show in SAFE-T's photo box within 2 minutes. Nothing was submitted.`, await this.shot("photos"))
      }
      await this.reportCheckpoint("evidence_uploading", `SAFE-T: photo ${index + 1} of ${photos.length} shows on the form.`)
    }
    if (!(await this.press("Next", 20))) return stop("photos_next_disabled", "SAFE-T kept Next disabled after the photos were attached.", await this.shot("photos"))

    // 7. Summary: additional information, then the declaration and Submit.
    const sku = plan.sku
    const safeT = claim.safeT
    const shippedItem = row.title || plan.name
    const text =
      plan.reason === "ADMGD" && safeT ? amazonDamageText({ orderId, sku, awb, condition: safeT.observedCondition, subReason })
      : subReason === "MSNG-a" && safeT ? amazonMissingText({ orderId, sku, awb, parts: safeT.missingParts, amount: safeT.amount, basis: safeT.amountBasis })
      : amazonClaimText({ orderId, sku, awb, shippedItem, subReason })
    // Facts are never cut to fit: a text over Amazon's limit goes to a person.
    if (text.length > AMAZON_DESCRIPTION_LIMIT) {
      return stop("description_too_long", `The claim text is ${text.length} characters, over SAFE-T's ${AMAZON_DESCRIPTION_LIMIT}. Shorten the recorded details and file it by hand.`, await this.shot("summary"))
    }
    const filled = await this.waitFor<string>(additionalInfoScript(text), 20, (v) => typeof v === "string")
    if (filled !== text) return stop("description_not_filled", "SAFE-T's additional-information box did not take the claim text.", await this.shot("summary"))
    const summary = await this.pageText()
    const summaryOrder = await this.browser.evaluate<string>(SHOWN_ORDER_SCRIPT).catch(() => "")
    if (summaryOrder !== orderId && !summary.includes(orderId)) {
      return stop("summary_mismatch", `SAFE-T's summary shows order ${summaryOrder || "(none)"}, not ${orderId}. Nothing was submitted.`, await this.shot("summary"))
    }
    // The summary draws its declaration after the text box (claim 1177 was stopped by reading it once, too early).
    if ((await this.waitFor<boolean | null>(declarationScript(false), 15, (v) => v !== null)) === null) {
      return stop("declaration_missing", "SAFE-T's declaration box was not found on the summary.", await this.shot("summary"))
    }
    const prepared = await this.shot("prepared")
    await this.reportCheckpoint("details_filled", `SAFE-T claim filled for order ${orderId}: ${reasonLabel}, quantity ${quantity}, ${photos.length} photos.`)
    if (this.job.requireApprovalBeforeSubmit && !filing.approved) {
      logger.info(`Amazon SAFE-T claim prepared for Job #${this.job.jobId}. Awaiting operator review.`)
      return { stop: { success: true, stage: "prepared", screenshotPath: prepared, checkpoint: "details_filled" } }
    }
    if ((await this.browser.evaluate<boolean | null>(declarationScript(true)).catch(() => null)) !== true) {
      return stop("declaration_not_ticked", "SAFE-T's declaration could not be ticked. Nothing was submitted.", prepared)
    }
    // Recorded before the press: if this run stops after it, a person checks the list instead of a retry filing twice.
    // A refusal means the job is no longer this run's (resolved by hand, lease gone), approved or not: no record, no press.
    if (!(await this.reportCheckpoint("submitting_clicked", `Pressing Submit SAFE-T Claim for order ${orderId}; a retry must not file it again.`))) {
      return stop("submit_not_recorded", "The server did not confirm the submit step, so Submit SAFE-T Claim was not pressed. Retry this claim.", prepared)
    }
    if (!(await this.press("Submit SAFE-T Claim", 5))) return stop("submit_missing", "SAFE-T's Submit SAFE-T Claim button could not be pressed. Nothing was submitted.", prepared)

    // 8. Amazon's answer, then the new claim's SAFE-T Claim ID from the list (about 10 s later, up to three reads).
    const said = new Set<string>()
    for (let i = 0; i < 15; i++) {
      await this.delay(1000)
      const after = await this.pageText()
      for (const line of after.split("\n").map((l) => l.trim()).filter(Boolean)) if (!summary.includes(line)) said.add(line)
    }
    const answer = [...said].join(" | ").slice(0, 300)
    const confirmation = await this.shot("submitted")
    let claimId = ""
    for (let attempt = 0; attempt < 3 && !claimId; attempt++) {
      await this.delay(10_000)
      const rows = await this.listClaims(orderId)
      // The order had no other SAFE-T claim before this one (step 1), so an unrecorded claim listed for it now is this one.
      const fresh = (rows || []).filter((r) => r.orderId === orderId && r.claimId && !filing.known.includes(r.claimId))
      if (fresh.length === 1) claimId = fresh[0].claimId
      else if (fresh.length > 1) return stop("ticket_ambiguous", `After Submit, Manage SAFE-T Claims lists ${fresh.length} new claims for order ${orderId}. Record the new SAFE-T Claim ID ${plan.asin ? ITEM_ID_PLACE : "by hand"}.`, confirmation)
    }
    if (claimId) {
      await this.reportCheckpoint("ticket_extracted", `SAFE-T claim raised: ${claimId}${answer ? ` (Amazon showed: "${answer}")` : ""}`)
      return { claimId, screenshotPath: confirmation }
    }
    return stop(
      "ticket_id_missing",
      `Submit SAFE-T Claim was pressed for order ${orderId}${answer ? ` (Amazon showed: "${answer}")` : ""}, but Manage SAFE-T Claims shows no claim for it yet. Search the order there and record the SAFE-T Claim ID ${plan.asin ? ITEM_ID_PLACE : "on the claim"} before filing again; a retry looks there first.`,
      confirmation,
    )
  }

  /**
   * The claim's state on Manage SAFE-T Claims, searched by its SAFE-T Claim ID. A multi-item return's ticket holds one ID
   * per item ("ID1, ID2"): it stays open while any is open, and a granted one beside a denied one is left for a person.
   */
  async checkClaimStatus(marketplaceClaimId: string): Promise<ClaimStatusCheckResult> {
    const ticket = String(marketplaceClaimId || "").trim()
    const ids = ticket.split(",").map((id) => id.trim()).filter(Boolean)
    if (!ids.length || !ids.every((id) => /^\d[\d-]*\d$/.test(id))) return { supported: true, statusText: "", note: `"${ticket}" is not a SAFE-T Claim ID.` }
    const found: SafeTListRow[] = []
    for (const id of ids) {
      const rows = await this.listClaims(id)
      if (rows === null) {
        // Decided by the page, as when filing: a slow list on a signed-in session is not a sign-in.
        const signIn = await this.signInShown()
        return { supported: true, statusText: "", loginRequired: signIn, note: signIn ? "Amazon asked for a sign-in." : "Manage SAFE-T Claims did not show its search results." }
      }
      const row = rows.find((r) => r.claimId === id)
      if (!row) return { supported: true, statusText: "", note: `Manage SAFE-T Claims shows no claim ${id} in the last 90 days.` }
      found.push(row)
    }
    const note = `Order ${found[0].orderId}, ${found.map((r) => r.reason).join("; ")}`
    const states = found.map((r) => normalizeSafeTStatus(r.status))
    if (new Set(found.map((r) => r.status)).size === 1) {
      return { supported: true, statusText: found[0].status, ...(states[0] && { normalizedStatus: states[0] }), note }
    }
    const statusText = found.map((r) => `SAFE-T ${r.claimId}: ${r.status}`).join("; ")
    // Both final but different: "approved" beside the text's "Denied" reads as unclear on the server, so it stays open.
    const open = states.some((s) => s !== "approved" && s !== "rejected")
    return { supported: true, statusText, normalizedStatus: open ? "under_review" : "approved", note }
  }
}
