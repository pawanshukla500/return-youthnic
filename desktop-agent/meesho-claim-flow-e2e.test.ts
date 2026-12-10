// End-to-end automated flow test for the Meesho desktop claim pipeline:
//   1. Initial interactive login -> persistent session marker & cookies survive simulated restart.
//   2. Full-auto filing (action: "prepare", requireApprovalBeforeSubmit: false) fills every field,
//      uploads captured image & video evidence, submits the claim, and extracts Ticket ID
//      both from inline confirmation and the post-submit My Tickets search for the sub order.
//   3. Expired session -> fast failure with loginRequired: true -> clears stale session marker &
//      sets panel reloginRequired -> user re-logs in -> clears hold, requeues paused job, and
//      completes with Ticket ID recorded against the server.
// Synthetic SYN- data only; no real DB or external browser binary required.

import assert from "node:assert/strict"
import child_process from "node:child_process"
import fs from "node:fs"
import http from "node:http"
import os from "node:os"
import path from "node:path"
import { after, describe, it } from "node:test"
import { Window } from "happy-dom"
import type { JobExecutionBundle } from "./src/agent-client.ts"
import { resolveBrowserAdapterKind, type SupplierBrowserApi } from "./src/browser-adapter.ts"
import { MEESHO_AFTER_SUBMIT_SCRIPT, MeeshoAutomation, meeshoFilingDescription, meeshoTicketSearchScript } from "./src/marketplaces/meesho.ts"
import { newPageLines } from "./src/marketplaces/base-automation.ts"
import {
  clearPanelHold,
  getPanelStatuses,
  markPanelResult,
  marketplacesToSkip,
  resetPanelRuntime,
} from "./src/panel-queue.ts"
import { completePortalLogin, requeueMarketplaceJobs } from "./src/portal-login.ts"
import { clearOperatorSession } from "./src/operator-session.ts"
import { clearSessionMarker, readSessionSavedAt, supplierSessionDir, writeSessionMarker } from "./src/supplier-session.ts"

const SLUG = "syn-seller-slug"

type SimulatedFormState = {
  authenticated: boolean
  route: string
  subOrderId: string
  awb: string
  packetId: string
  packetState: string
  callbackNumber: string
  flyerId: string
  description: string
  uploadedByInputId: Record<string, string[]>
  /** My Tickets: every ticket on the account, newest first. Submit puts the new ticket first. */
  tickets: SynTicket[]
  /** How the My Tickets search answers (default "applies"). */
  ticketsPage?: TicketsPageMode
  /** After Submit the My Tickets search stops taking effect. */
  searchBreaksAfterSubmit?: boolean
  /** Post-submit searches that do not list the new ticket yet. */
  ticketListedAfterSearches?: number
  /** Tickets Meesho lists for this sub order after Submit besides the new one. */
  extraTicketsAfterSubmit?: SynTicket[]
  /** After Submit the page is the ticket list, naming other sub orders' tickets, instead of a confirmation. */
  listAfterSubmit?: boolean
  /** That list is cards, not a table (no <td>). */
  listAsCards?: boolean
  /** The page text Meesho shows after Submit when it shows no ticket (e.g. a refusal). */
  pageAfterSubmit?: string
  /** The page text just before Submit (the form under the panel's header and side menu). */
  pageBeforeSubmit?: string
  /** Meesho keeps the claim form open after Submit. */
  formOpenAfterSubmit?: boolean
  /** Short messages the form shows after Submit. */
  formErrors?: string[]
  /** Text of the page's toast, dialog or alert regions after Submit. */
  alertsAfterSubmit?: string
  /** Page reads after the first one after Submit fail (the evaluate throws). */
  pageReadFailsAfterFirst?: boolean
  pageReads?: number
  /** Every sub order the bot searched My Tickets for. */
  searches?: string[]
  /** waitedMs at each of those searches. */
  searchedAt?: number[]
  ticketAfterSubmit: string
  showTicketInline: boolean
  formSubmitted: boolean
  /** Every page the bot reached, in order. */
  routes?: string[]
  /** Set when the bot clicked the "Reduce RTO and returns" side link (job 794's failure). */
  promoClicked?: boolean
  /** Labels whose click does nothing this run (a page hiccup). */
  deadClicks?: string[]
  /** Upload boxes that never show the uploaded file (a portal hiccup). */
  noAck?: string[]
  /** What the create form's Issue box shows instead of the issue its page id belongs to. */
  issueShown?: string
  /** The State of the packet dropdown does not take the choice. */
  packetRefused?: boolean
  /** The form shows no file-upload boxes. */
  noUploadBoxes?: boolean
  /** Meesho's own error text next to every upload box. */
  ackError?: string
  /** The Description box does not take the typed text. */
  descriptionRefused?: boolean
  /** Submit stays disabled, with these messages from Meesho on the form. */
  submitDisabled?: boolean
  fieldErrors?: string[]
  /** Milliseconds the bot has waited; with Date.now mocked, its timed waits pass instantly. */
  waitedMs?: number
}

const RETURNS_HOME = `https://supplier.meesho.com/panel/v3/new/experience/${SLUG}/support/1`
const PROMO_URL = `https://supplier.meesho.com/panel/v3/new/services/${SLUG}/ipp/reduce-rto-and-returns`
// The live Returns/RTO & Exchange page, read 2026-12-08: one flat list of issue buttons, no Customer/Courier/RTO tabs.
// Ids 1, 2 and 139 are the live ones; the others are synthetic.
const LIVE_ISSUES: Array<[string, number]> = [
  ["I have received wrong return", 1],
  ["Item/s are missing in my return", 2],
  ["I have received damaged return", 91],
  ["I have not received my Return/RTO shipment", 92],
  ["I have received used product as return", 93],
  ["I have received a wrong barcoded package in RTO", 139],
  ["I have received an RTO in a non-barcoded package", 94],
  ["Other Returns/RTO and Exchange related issue", 95],
]
const TICKETS_URL = `https://supplier.meesho.com/panel/v3/new/experience/${SLUG}/support/tickets/1`
/** A ticket on My Tickets. Its row shows no sub order; only Meesho's search ties it to one. */
type SynTicket = { ticketId: string; subOrderId: string; issue: string; status?: string; update?: string }
/** Another sub order's ticket already on the account. */
const OTHER_TICKET: SynTicket = { ticketId: "91111111101", subOrderId: "SYN-SUB-0999_1", issue: "I have received wrong return" }
/** A newer ticket of another sub order that a list revalidating under the chip shows first. */
const NEWER_OTHER_TICKET: SynTicket = { ticketId: "91111111103", subOrderId: "SYN-SUB-0998_1", issue: "I have received wrong return" }

/**
 * How My Tickets answers a search: "applies" as live (a chip, then the table filtered to the exact sub order or "No
 * Results"); "no-chip" filters as you type but takes no search; "chip-only" shows the chip and never filters;
 * "no-results-flash" shows "No Results" while the filtered table loads; "late-list" shows no table until the search is
 * typed, then the unfiltered one. Slow as a network round trip: "slow-filter" keeps the unfiltered table 1.2 s under
 * the chip; "revalidate" also re-renders it with NEWER_OTHER_TICKET first; "slow-list" renders the list 0.8 s after the
 * search box; "initial-flash" shows "No Results", then renders the list in two passes (its first ticket at 0.3 s, all
 * at 0.7 s), and filters 1.2 s after Enter.
 */
type TicketsPageMode = "applies" | "no-chip" | "chip-only" | "no-results-flash" | "late-list" | "slow-filter" | "revalidate" | "slow-list" | "initial-flash"
const FILTER_MS: Partial<Record<TicketsPageMode, number>> = { "no-results-flash": 700, "slow-filter": 1200, revalidate: 1200, "initial-flash": 1200 }

/**
 * Meesho's My Tickets page as read live 2026-12-08 (tour popup, search box, live columns), running a filer script on it.
 * Page timers are capped at 1 ms so the script's 500 ms polls pass at once; the slow modes need real time.
 */
function myTicketsPage(tickets: SynTicket[], mode: TicketsPageMode = "applies"): (script: string) => Promise<unknown> {
  const slow = mode in FILTER_MS || mode === "slow-list"
  const window = new Window(slow ? {} : { settings: { timer: { maxTimeout: 1 } } })
  const document = window.document
  document.body.innerHTML = '<div role="dialog"><p>Introducing update trackers</p><button>Skip</button></div><main><div class="SYN-search" data-has-chips="false"><input type="search" placeholder="Search by Sub Order ID or Ticket ID"></div><div class="SYN-list"></div></main>'
  const bar = document.querySelector(".SYN-search")!
  const list = document.querySelector(".SYN-list")!
  const box = document.querySelector('input[type="search"]') as unknown as { value: string; addEventListener(type: string, listener: (event: { key?: string }) => void): void }
  const render = (shown: SynTicket[]) => {
    list.innerHTML = shown.length
      ? `<table><thead><tr><th>Created On</th><th>Ticket ID</th><th>Issue</th><th>Last Update</th><th>Status</th><th>Actions</th></tr></thead><tbody>${shown
        .map((t) => `<tr><td>4 Dec'26 | 07:20 PM</td><td>${t.ticketId}</td><td>${t.issue}</td><td>${t.update || "SYN update on your concern ... View More"}</td><td>${t.status || "Issue Raised"}</td><td>Reply</td></tr>`)
        .join("")}</tbody></table>`
      : "<div>No Results</div>"
  }
  if (mode === "initial-flash") {
    render([])
    window.setTimeout(() => render(tickets.slice(0, 1)), 300)
  }
  if (mode === "slow-list" || mode === "initial-flash") window.setTimeout(() => render(tickets), mode === "slow-list" ? 800 : 700)
  else if (mode !== "late-list") render(tickets)
  if (mode === "no-chip") box.addEventListener("input", () => render(tickets.filter((t) => t.subOrderId.startsWith(box.value))))
  box.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" || mode === "no-chip") return
    const term = box.value
    bar.setAttribute("data-has-chips", "true")
    bar.insertAdjacentHTML("beforeend", `<span>${term}</span>`)
    if (mode === "chip-only") return
    if (mode === "late-list") return render(tickets)
    if (mode === "no-results-flash") render([])
    if (mode === "revalidate") render([NEWER_OTHER_TICKET, ...tickets])
    window.setTimeout(() => render(tickets.filter((t) => t.subOrderId === term || t.ticketId === term)), FILTER_MS[mode] || 0)
  })
  // returnByValue: the page's result reaches the bot as plain JSON.
  return async (script) => JSON.parse(JSON.stringify(await (window as unknown as { eval(code: string): unknown }).eval(script)))
}

const CUSTOMER_FORM_INPUTS = ["barcode_image_link_6", "product_image_link_7", "product_reverse_way_bill_link_8", "product_openingvideo_link_9", "attachments_12"]
const RTO_FORM_INPUTS = ["product_image_link_6", "product_reverse_way_bill_link_7", "product_openingvideo_link_8", "attachments_10"]

/** Clickable texts on a page. The side menu comes first in the DOM, so a partial "RTO" match lands on its promo link. */
function liveTargets(route: string): Array<{ text: string; go: string }> {
  const side = [{ text: "Reduce RTO and returns", go: PROMO_URL }]
  if (route === RETURNS_HOME) return [...side, ...LIVE_ISSUES.map(([text, id]) => ({ text, go: `${RETURNS_HOME}/${id}` }))]
  if (/\/support\/1\/\d+$/.test(route)) return [...side, { text: "Raise a Ticket", go: `${route}/create` }]
  return side
}

function createStatefulMeeshoBrowser(state: SimulatedFormState, sessionDir: string): SupplierBrowserApi {
  const go = (url: string) => {
    state.route = url
    state.routes?.push(url)
  }
  // Mirrors the adapters: exact compares the whole trimmed text, includes is a substring match (native clickVisibleLabel).
  const click = (text: string, exact: boolean): boolean => {
    const want = text.trim().toLowerCase()
    const target = liveTargets(state.route).find((t) => (exact ? t.text.toLowerCase() === want : t.text.toLowerCase().includes(want)))
    if (!target) return false
    if (target.go === PROMO_URL) state.promoClicked = true
    if (!state.deadClicks?.includes(target.text)) go(target.go)
    return true
  }
  return {
    profileDirectory: sessionDir,
    async connectToPage() {},
    async send() { return {} },
    async navigate(url: string) {
      go(url)
      if (url.includes("/root/login") && state.authenticated) {
        state.route = `https://supplier.meesho.com/panel/v3/new/growth/${SLUG}/home`
      }
    },
    async evaluate<T>(script: string): Promise<T> {
      // My Tickets search for the claim's sub order, run against the live-shaped page
      if (script.startsWith("/*ms:ticket-search*/")) {
        state.searches?.push(JSON.parse(script.match(/const want = (".*?");/)?.[1] || '""'))
        state.searchedAt?.push(state.waitedMs || 0)
        if (state.route !== TICKETS_URL) return { applied: false, rows: [] } as unknown as T
        let shown = state.tickets
        if (state.formSubmitted && (state.ticketListedAfterSearches || 0) > 0) {
          state.ticketListedAfterSearches = (state.ticketListedAfterSearches || 0) - 1
          shown = shown.filter((t) => t.ticketId !== state.ticketAfterSubmit)
        }
        return (await myTicketsPage(shown, state.formSubmitted && state.searchBreaksAfterSubmit ? "no-chip" : state.ticketsPage)(script)) as T
      }

      // A live page always has text (its header and menu); "" stands for a read that failed.
      if (script.startsWith("/*ms:page-text*/")) return (state.pageBeforeSubmit ?? "SYN-header\nSYN-menu") as unknown as T

      // Login check
      if (script.includes("isPortalLoggedIn")) {
        const logged = state.authenticated && !state.route.includes("/login")
        return logged as unknown as T
      }
      if (script.includes("#loginbutton")) return (!state.authenticated && state.route.includes("/login")) as unknown as T
      if (script.includes('input[type="password"]')) return (!state.authenticated) as unknown as T

      // Current URL
      if (script.trim() === "window.location.href") return state.route as unknown as T

      // waitForContent
      if (script.includes("text.length > 40")) return state.authenticated as unknown as T

      // Issue page check: "Raise a Ticket" shows only on an issue page
      if (script.includes("=== 'Raise a Ticket'")) return /\/support\/1\/\d+$/.test(state.route) as unknown as T

      // Form open check
      if (script.includes("Sub Order") && script.includes("Boolean(")) {
        return (state.route.endsWith("/create") && (!state.formSubmitted || Boolean(state.formOpenAfterSubmit))) as unknown as T
      }

      // Packet / AWB / Flyer field checks
      if (script.includes("Packet") && script.includes("Boolean(")) return true as unknown as T
      if (script.includes("AWB") && script.includes("Boolean(")) return true as unknown as T
      if (script.includes("flyer") && script.includes("Boolean(")) return true as unknown as T

      // Callback number
      if (script.includes("callback")) {
        const m = script.match(/"(9\d{9})"/)
        if (m?.[1]) state.callbackNumber = m[1]
        return Boolean(m?.[1]) as unknown as T
      }

      // Meesho's messages on a form whose Submit stays disabled
      if (script.includes("is required/i")) return (state.fieldErrors || []) as unknown as T

      // Early blockers & ineligible checks
      if (script.includes("not eligible") || script.includes("document.querySelectorAll('body *')")) {
        return (script.includes("body *") ? [] : "") as unknown as T
      }

      // The create form's Issue box names the issue its /support/1/<id> page belongs to
      if (script.includes("issue\\b")) {
        if (state.issueShown !== undefined) return state.issueShown as unknown as T
        const id = Number(state.route.match(/\/support\/1\/(\d+)\/create$/)?.[1])
        return (LIVE_ISSUES.find(([, n]) => n === id)?.[0] || "") as unknown as T
      }

      // State of the packet dropdown
      if (script.includes("state of the packet")) {
        const m = script.match(/wanted\s*=\s*"([^"]+)"/)
        if (m?.[1] && !state.packetRefused) state.packetState = m[1]
        return !state.packetRefused as unknown as T
      }

      // Evidence upload inputs: the RTO form (/support/1/139) has no Barcode Image box
      if (script.includes('input[type="file"]') && script.includes(".map((el) => el.id)")) {
        if (state.noUploadBoxes) return [] as unknown as T
        return (state.route.includes("/support/1/139/") ? RTO_FORM_INPUTS : CUSTOMER_FORM_INPUTS) as unknown as T
      }

      // Upload ack check
      if (script.includes("input gone after upload")) {
        const m = script.match(/#([a-z0-9_]+)/i)
        const id = m?.[1] || ""
        const count = state.uploadedByInputId[id]?.length || 0
        return { files: count, ack: count > 0 && !state.noAck?.includes(id) && !state.ackError, error: state.ackError || "" } as unknown as T
      }

      // Description textarea marker
      if (script.includes("return-claim-description")) return true as unknown as T

      // Submit disabled check (submitDisabledJs)
      if (script.includes("return text === 'Submit';")) return Boolean(state.submitDisabled) as unknown as T

      // Confirmation poll ({ href, text, cells })
      if (script.includes("href: window.location.href")) {
        if (state.formSubmitted && state.listAfterSubmit) {
          // The ticket list: other sub orders' tickets, each named in its Last Update cell as live rows can be.
          const others = state.tickets.filter((t) => t.subOrderId !== state.subOrderId)
          const rows = others.map((t) => `4 Dec'26 | 07:20 PM\t${t.ticketId}\t${t.issue}\tSYN claim ${t.ticketId} escalated View More\tIssue Raised\tReply`)
          return { href: state.route, text: ["My Tickets", "Created On\tTicket ID\tIssue\tLast Update\tStatus\tActions", ...rows].join("\n"), cells: state.listAsCards ? 0 : others.length * 6 } as unknown as T
        }
        if (state.formSubmitted && state.showTicketInline) {
          return {
            href: `https://supplier.meesho.com/panel/v3/new/experience/${SLUG}/support/ticket/${state.ticketAfterSubmit}`,
            text: `Ticket ID: ${state.ticketAfterSubmit} created successfully`,
          } as unknown as T
        }
        if (state.formSubmitted && state.pageReadFailsAfterFirst && (state.pageReads = (state.pageReads || 0) + 1) > 1) {
          throw new Error("SYN evaluate failed")
        }
        return { href: state.route, text: state.formSubmitted ? state.pageAfterSubmit || "" : "", alerts: state.formSubmitted ? state.alertsAfterSubmit || "" : "" } as unknown as T
      }

      // Form validation error scan
      if (script.includes("el.childElementCount === 0") && script.includes("slice(0, 8)")) {
        return (state.formErrors || []) as unknown as T
      }

      return false as unknown as T
    },
    async humanClick(selector: string) {
      if (selector.includes("submit")) {
        state.formSubmitted = true
        // Meesho lists the new ticket (and any raised beside it) first on My Tickets, under the create page's issue.
        const issue = LIVE_ISSUES.find(([, id]) => state.route.endsWith(`/support/1/${id}/create`))?.[0] || ""
        // An empty ticketAfterSubmit is a Submit Meesho refused: no ticket is created.
        const created = state.ticketAfterSubmit ? [{ ticketId: state.ticketAfterSubmit, subOrderId: state.subOrderId, issue }] : []
        state.tickets = [...(state.extraTicketsAfterSubmit || []), ...created, ...state.tickets]
        if (state.listAfterSubmit) go(TICKETS_URL)
      }
      return true
    },
    async humanType(selector: string, text: string) {
      if (selector.includes("Sub Order")) state.subOrderId = text
      else if (selector.includes("AWB")) state.awb = text
      else if (selector.includes("Packet")) state.packetId = text
      else if (selector.includes("flyer")) state.flyerId = text
      else if (selector.includes("description")) {
        if (state.descriptionRefused) return false
        state.description = text
      }
      return true
    },
    async clickVisibleLabel(text: string) { return click(text, false) },
    async clickByTextIncludes(text: string) { return click(text, false) },
    async clickByExactText(text: string) { return click(text, true) },
    async clickLabelInDom(text: string) {
      return { clicked: click(text, false), href: "" }
    },
    async uploadViaChooser() { return false },
    async setFileInputFiles(selector: string, files: string[]) {
      const id = selector.replace(/^#/, "")
      state.uploadedByInputId[id] = files
      return true
    },
    async detectCaptchaOrOtp() {
      return { challengeDetected: false }
    },
    async captureScreenshot(outputPath: string) {
      fs.mkdirSync(path.dirname(outputPath), { recursive: true })
      fs.writeFileSync(outputPath, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
      return outputPath
    },
    async delay(ms = 0) {
      state.waitedMs = (state.waitedMs || 0) + ms
    },
    async showForManualStep() {},
    async close() {},
  }
}

function makeTempEvidence(): { dir: string; filesMap: Map<string, string[]> } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "SYN-meesho-e2e-"))
  const mk = (name: string) => {
    const file = path.join(dir, name)
    fs.writeFileSync(file, Buffer.from(`SYN-EVIDENCE-${name}`))
    return file
  }
  const filesMap = new Map<string, string[]>([
    ["barcode_image", [mk("SYN-barcode.jpg")]],
    ["product_images", [mk("SYN-product.jpg")]],
    ["reverse_waybill", [mk("SYN-waybill.jpg")]],
    ["unboxing_video", [mk("SYN-video.mp4")]],
  ])
  return { dir, filesMap }
}

/** A signed-in seller on the live page structure, before the claim runs. */
function liveState(ticketAfterSubmit: string, extra: Partial<SimulatedFormState> = {}): SimulatedFormState {
  return {
    authenticated: true,
    route: `https://supplier.meesho.com/panel/v3/new/growth/${SLUG}/home`,
    subOrderId: "",
    awb: "",
    packetId: "",
    packetState: "",
    callbackNumber: "",
    flyerId: "",
    description: "",
    uploadedByInputId: {},
    tickets: [OTHER_TICKET],
    ticketAfterSubmit,
    showTicketInline: true,
    formSubmitted: false,
    routes: [],
    searches: [],
    searchedAt: [],
    promoClicked: false,
    ...extra,
  }
}

function makeBundle(overrides: Partial<JobExecutionBundle> = {}): JobExecutionBundle {
  return {
    jobId: 101,
    claimId: 501,
    stage: "downloading_media",
    claimStatus: "ready_for_claim",
    marketplace: "Meesho",
    accountName: "Meesho",
    portalUrl: "https://supplier.meesho.com/panel/v3/new/root/login",
    credentials: { username: "", password: "", authState: {} },
    automationMode: "autonomous",
    requireApprovalBeforeSubmit: false,
    claim: {
      orderNumber: "SYN-ORD-1001",
      subOrderId: "SYN-SUB-1001_1",
      trackingId: "SYN-AWB-778899",
      packetId: "SYN-PKT-55",
      sku: "SYN-SKU-01",
      customerName: "SYN Customer",
      totalPrice: 499,
      packetState: "Tampered",
      marketplaceIssueCode: "wrong_return",
      claimReason: "Wrong product returned",
      claimTitle: "SYN Wrong return",
      claimDescription: "SYN customer returned wrong item; packet tampered.",
      claimContent: "",
      remarks: "",
      returnType: "Customer Return",
    },
    evidenceFiles: [],
    ...overrides,
  }
}

describe("Meesho end-to-end claim automation flow", () => {
  const tempDirs: string[] = []
  const envKeys = ["MEESHOID", "MEESHO_ID", "MEESHO_USERNAME", "MEESHO_PWD", "MEESHO_PASSWORD", "MEESHO_PASS"] as const
  const savedEnv: Record<string, string | undefined> = {}
  for (const k of envKeys) {
    savedEnv[k] = process.env[k]
    delete process.env[k]
  }

  after(() => {
    resetPanelRuntime()
    clearOperatorSession()
    for (const k of envKeys) {
      if (savedEnv[k] !== undefined) process.env[k] = savedEnv[k]
      else delete process.env[k]
    }
    for (const d of tempDirs) fs.rmSync(d, { recursive: true, force: true })
  })

  it("login persists across restart -> full-auto claim fills all fields, uploads evidence, submits and reads Ticket ID (both confirmation & post-submit My Tickets search)", async () => {
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "SYN-meesho-appdata-"))
    tempDirs.push(userDataDir)
    const sessionDir = supplierSessionDir(userDataDir, "Meesho", resolveBrowserAdapterKind())
    resetPanelRuntime()

    // 1. User logs in manually once
    const simState: SimulatedFormState = {
      authenticated: false,
      route: "https://supplier.meesho.com/panel/v3/new/root/login",
      subOrderId: "",
      awb: "",
      packetId: "",
      packetState: "",
      callbackNumber: "",
      flyerId: "",
      description: "",
      uploadedByInputId: {},
      tickets: [OTHER_TICKET],
      ticketAfterSubmit: "98765432109",
      showTicketInline: true,
      formSubmitted: false,
    }
    const browser = createStatefulMeeshoBrowser(simState, sessionDir)
    // Simulate user completing interactive login shortly after portal opens
    simState.authenticated = true
    simState.route = `https://supplier.meesho.com/panel/v3/new/growth/${SLUG}/home`

    const loginRes = await completePortalLogin(browser, {
      marketplace: "Meesho",
      portalUrl: "https://supplier.meesho.com/panel/v3/new/root/login",
      username: "",
      password: "",
      sessionDir,
      waitMs: 5000,
    })
    assert.equal(loginRes.ok, true)
    assert.ok(readSessionSavedAt(sessionDir), "session marker written after login")

    // 2. Simulated restart: reset runtime memory, verify saved session still detected
    resetPanelRuntime()
    const meeshoPanelAfterRestart = getPanelStatuses(userDataDir).find((p) => p.key === "meesho")
    assert.ok(meeshoPanelAfterRestart?.sessionSavedAt, "session marker survives restart")
    assert.equal(meeshoPanelAfterRestart?.reloginRequired, false)

    // 3. Auto-filing after evidence capture (requireApprovalBeforeSubmit: false -> prepare falls through to Submit!)
    const ev = makeTempEvidence()
    tempDirs.push(ev.dir)
    const automation = new MeeshoAutomation(browser, makeBundle(), ev.filesMap, ev.dir)
    const submitResult = await automation.execute("prepare")

    assert.equal(submitResult.success, true)
    assert.equal(submitResult.stage, "completed")
    assert.equal(submitResult.marketplaceClaimId, "98765432109")
    assert.equal(simState.subOrderId, "SYN-SUB-1001_1")
    assert.equal(simState.awb, "SYN-AWB-778899")
    assert.equal(simState.packetId, "SYN-PKT-55")
    assert.equal(simState.packetState, "Tampered")
    assert.equal(simState.flyerId, "SYN-PKT-55")
    assert.equal(simState.description, meeshoFilingDescription(makeBundle().claim, "Tampered"))
    assert.equal(Object.keys(simState.uploadedByInputId).length, 4, "all 4 evidence boxes uploaded")

    // 4. Meesho closes the form silently: the post-submit My Tickets search for the sub order finds the new ticket
    const zeroPriorState: SimulatedFormState = {
      ...simState,
      route: "https://supplier.meesho.com/panel/v3/new/root/login",
      tickets: [OTHER_TICKET],
      ticketAfterSubmit: "98765432110",
      showTicketInline: false,
      formSubmitted: false,
      uploadedByInputId: {},
    }
    const zeroBrowser = createStatefulMeeshoBrowser(zeroPriorState, sessionDir)
    const fallbackRes = await new MeeshoAutomation(
      zeroBrowser,
      makeBundle({ jobId: 102, claimId: 502 }),
      ev.filesMap,
      ev.dir,
    ).execute("prepare")
    assert.equal(fallbackRes.success, true, fallbackRes.manualActionReason)
    assert.equal(fallbackRes.stage, "completed")
    assert.equal(fallbackRes.marketplaceClaimId, "98765432110", "captures the ticket ID when the confirmation shows none")
  })

  it("files an RTO wrong-barcode claim through /support/1/139 by its exact label, never the Reduce RTO promo link, with an Unknown packet filed as Tampered", async () => {
    const ev = makeTempEvidence()
    tempDirs.push(ev.dir)
    ev.filesMap.delete("barcode_image")
    const state = liveState("98765432139")
    const bundle = makeBundle({ jobId: 103, claimId: 503 })
    // No return type: the issue code alone decides the page.
    bundle.claim = { ...bundle.claim, marketplaceIssueCode: "wrong_barcode_rto", returnType: "", packetState: "Unknown", sku: "" }
    const result = await new MeeshoAutomation(createStatefulMeeshoBrowser(state, ev.dir), bundle, ev.filesMap, ev.dir).execute("prepare")
    assert.equal(result.stage, "completed", result.manualActionReason)
    assert.equal(result.marketplaceClaimId, "98765432139")
    assert.equal(state.promoClicked, false, "the Reduce RTO and returns side link must never be clicked")
    assert.ok(state.routes?.includes(`${RETURNS_HOME}/139/create`), state.routes?.join(" > "))
    assert.deepEqual(Object.keys(state.uploadedByInputId).sort(), ["product_image_link_6", "product_openingvideo_link_8", "product_reverse_way_bill_link_7"])
    assert.equal(state.packetState, "Tampered")
    // Tampered was the filing default, not an observation, so the description does not state it.
    assert.equal(state.description, meeshoFilingDescription(bundle.claim, ""))
    assert.doesNotMatch(state.description, /State of the packet|customer/i)
    assert.ok(state.description.length > 0 && state.description.length <= 1000)
  })

  it("opens customer wrong-return and missing-items claims at /support/1/1 and /support/1/2 and fills the customer upload boxes", async () => {
    for (const [code, id] of [["wrong_return", 1], ["missing_items", 2]] as const) {
      const ev = makeTempEvidence()
      tempDirs.push(ev.dir)
      const state = liveState(`9876543210${id}`)
      const bundle = makeBundle({ jobId: 110 + id, claimId: 510 + id })
      bundle.claim = { ...bundle.claim, marketplaceIssueCode: code, returnType: "", missingComponents: code === "missing_items" ? ["SYN-Dupatta"] : undefined }
      const result = await new MeeshoAutomation(createStatefulMeeshoBrowser(state, ev.dir), bundle, ev.filesMap, ev.dir).execute("prepare")
      assert.equal(result.stage, "completed", `${code}: ${result.manualActionReason}`)
      assert.equal(result.marketplaceClaimId, `9876543210${id}`)
      assert.equal(state.promoClicked, false)
      assert.ok(state.routes?.includes(`${RETURNS_HOME}/${id}/create`), `${code}: ${state.routes?.join(" > ")}`)
      assert.deepEqual(Object.keys(state.uploadedByInputId).sort(), ["barcode_image_link_6", "product_image_link_7", "product_openingvideo_link_9", "product_reverse_way_bill_link_8"])
      assert.equal(state.description, meeshoFilingDescription(bundle.claim, "Tampered"))
    }
  })

  it("opens each owner-named issue at its direct /support/1/<id> address when the exact-label click does not react", async () => {
    for (const [code, label, id] of [
      ["wrong_return", "I have received wrong return", 1],
      ["missing_items", "Item/s are missing in my return", 2],
      ["wrong_barcode_rto", "I have received a wrong barcoded package in RTO", 139],
    ] as const) {
      const ev = makeTempEvidence()
      tempDirs.push(ev.dir)
      const state = liveState("98765432140", { deadClicks: [label] })
      const bundle = makeBundle({ jobId: 104, claimId: 504 })
      bundle.claim = { ...bundle.claim, marketplaceIssueCode: code }
      const result = await new MeeshoAutomation(createStatefulMeeshoBrowser(state, ev.dir), bundle, ev.filesMap, ev.dir).execute("prepare")
      assert.equal(result.stage, "completed", `${code}: ${result.manualActionReason}`)
      assert.equal(state.promoClicked, false)
      assert.ok(state.routes?.includes(`${RETURNS_HOME}/${id}`) && state.routes?.includes(`${RETURNS_HOME}/${id}/create`), `${code}: ${state.routes?.join(" > ")}`)
    }
  })

  it("never files under another issue: a create form whose Issue box names a different issue stops for a person before anything is typed", async () => {
    const ev = makeTempEvidence()
    tempDirs.push(ev.dir)
    // Meesho renumbered its pages: the wrong-return click does not react and /support/1/1 now holds missing items.
    const state = liveState("98765432143", { deadClicks: ["I have received wrong return"], issueShown: "Item/s are missing in my return" })
    const result = await new MeeshoAutomation(createStatefulMeeshoBrowser(state, ev.dir), makeBundle({ jobId: 122 }), ev.filesMap, ev.dir).execute("prepare")
    assert.equal(result.stage, "manual_intervention_required")
    assert.equal(result.checkpoint, "issue_mismatch")
    assert.match(result.manualActionReason || "", /"Item\/s are missing in my return", not "I have received wrong return"/)
    assert.equal(state.subOrderId, "", "nothing is typed into the form")
    assert.deepEqual(state.uploadedByInputId, {})
    assert.equal(state.formSubmitted, false)
  })

  it("retries pre-Submit hiccups: a prepare run returns failed so the server queues it again, an approved submit run stops for a person, a bad evidence file always does", async () => {
    const hiccups: Array<[string, Partial<SimulatedFormState>, Partial<JobExecutionBundle["claim"]>?]> = [
      // Job 794's checkpoint: an issue with no direct page id whose exact-label click does not react.
      ["category_open_failed", { deadClicks: ["I have received damaged return"] }, { marketplaceIssueCode: "damaged_return" }],
      ["raise_ticket_form_missing", { deadClicks: ["Raise a Ticket"] }],
      ["issue_unconfirmed", { issueShown: "" }],
      ["packet_state_unselected", { packetRefused: true }],
      ["upload_boxes_missing", { noUploadBoxes: true }],
      ["evidence_upload_unverified", { noAck: ["product_reverse_way_bill_link_8"] }],
      // Meesho's own upload message is retried: the files already passed the local size and format checks.
      ["evidence_upload_unverified", { ackError: "SYN upload failed, please try again" }],
      ["description_not_taken", { descriptionRefused: true }],
    ]
    for (const [checkpoint, extra, claim] of hiccups) {
      for (const action of ["prepare", "submit"] as const) {
        const ev = makeTempEvidence()
        tempDirs.push(ev.dir)
        const state = liveState("98765432141", extra)
        const bundle = makeBundle({ jobId: 120 })
        bundle.claim = { ...bundle.claim, ...claim }
        const result = await new MeeshoAutomation(createStatefulMeeshoBrowser(state, ev.dir), bundle, ev.filesMap, ev.dir).execute(action)
        assert.equal(result.success, false)
        assert.equal(result.checkpoint, checkpoint, `${checkpoint} on ${action}: ${result.manualActionReason}`)
        assert.equal(result.stage, action === "prepare" ? "failed" : "manual_intervention_required", `${checkpoint} on ${action}`)
        assert.doesNotMatch(result.manualActionReason || "", /tried again shortly/, "the queued stage shows the retry; the reason must not promise one")
        assert.equal(state.formSubmitted, false, "nothing is submitted")
      }
    }
    // Retrying cannot fix a missing or unacceptable evidence file, so it goes to a person even on a prepare run.
    const badFiles: Array<[RegExp, (filesMap: Map<string, string[]>, dir: string) => void]> = [
      [/no evidence file mapped/, (filesMap) => { filesMap.delete("reverse_waybill") }],
      [/must be \.mp4/, (filesMap, dir) => {
        const mov = path.join(dir, "SYN-video.mov")
        fs.writeFileSync(mov, Buffer.from("SYN-EVIDENCE-mov"))
        filesMap.set("unboxing_video", [mov])
      }],
      [/file missing on disk/, (filesMap) => { fs.rmSync(filesMap.get("product_images")![0]) }],
    ]
    for (const [reason, spoil] of badFiles) {
      const ev = makeTempEvidence()
      tempDirs.push(ev.dir)
      spoil(ev.filesMap, ev.dir)
      const state = liveState("98765432142")
      const result = await new MeeshoAutomation(createStatefulMeeshoBrowser(state, ev.dir), makeBundle({ jobId: 121 }), ev.filesMap, ev.dir).execute("prepare")
      assert.equal(result.stage, "manual_intervention_required", String(reason))
      assert.match(result.manualActionReason || "", reason)
      assert.equal(state.formSubmitted, false)
    }
  })

  it("a claim with no Sub Order ID, AWB or Packet ID goes to a person before the portal opens, because Meesho's search and form need them", async () => {
    // A bare order number (the server's fallback) is no sub order: Meesho's search answers "No Results" for it.
    const bareOrder = /no Sub Order ID with its item number \(SYN-ORD-1001 has none\)/
    for (const [claim, missing] of [[{ packetId: "" }, /no Packet ID/], [{ trackingId: "  " }, /no AWB/], [{ subOrderId: "", orderNumber: " " }, /no Sub Order ID,/], [{ subOrderId: "", orderNumber: "SYN-ORD-1001" }, bareOrder], [{ subOrderId: "SYN-ORD-1001" }, bareOrder]] as const) {
      const ev = makeTempEvidence()
      tempDirs.push(ev.dir)
      const state = liveState("98765432144")
      const bundle = makeBundle({ jobId: 123 })
      bundle.claim = { ...bundle.claim, ...claim }
      const result = await new MeeshoAutomation(createStatefulMeeshoBrowser(state, ev.dir), bundle, ev.filesMap, ev.dir).execute("prepare")
      assert.equal(result.stage, "manual_intervention_required")
      assert.equal(result.checkpoint, "claim_ids_missing")
      assert.match(result.manualActionReason || "", missing)
      assert.deepEqual(state.routes, [], "the portal is never opened")
    }
  })

  it("does not press Submit when the server did not record the submit step", async () => {
    const ev = makeTempEvidence()
    tempDirs.push(ev.dir)
    const state = liveState("98765432145")
    // Auto-submit account (no approval): the prepare run continues to Submit, so it needs the server's record first.
    const meesho = new MeeshoAutomation(createStatefulMeeshoBrowser(state, ev.dir), makeBundle({ jobId: 124 }), ev.filesMap, ev.dir)
    meesho.setProgressReporter(async (checkpoint) => {
      if (checkpoint === "submitting_clicked") throw new Error("SYN progress POST failed")
    })
    const result = await meesho.execute("prepare")
    assert.equal(result.stage, "failed")
    assert.equal(result.checkpoint, "submit_not_recorded")
    assert.equal(state.formSubmitted, false, "Submit must not be pressed without the server's record")
  })

  it("Submit left disabled: retried when Meesho says nothing, a person or not-eligible when Meesho names the problem", async (t) => {
    const realNow = Date.now.bind(Date)
    let state = liveState("98765432146")
    // The bot waits up to 20 s for Submit to enable; every fake wait moves the clock so the test does not.
    t.mock.method(Date, "now", () => realNow() + (state.waitedMs || 0))
    const cases: Array<[Partial<SimulatedFormState>, "prepare" | "submit", string, string | undefined]> = [
      [{ submitDisabled: true }, "prepare", "failed", "submit_disabled"],
      [{ submitDisabled: true }, "submit", "manual_intervention_required", "submit_disabled"],
      [{ submitDisabled: true, fieldErrors: ["SYN Packet ID is invalid"] }, "prepare", "manual_intervention_required", undefined],
      [{ submitDisabled: true, fieldErrors: ["SYN Ticket already exists for this sub order"] }, "prepare", "not_eligible", undefined],
      // Only an answer to Submit rejects a claim by itself: before Submit the same words still go to a person.
      [{ submitDisabled: true, fieldErrors: ["As Per Meesho's Packaging policy, SYN orders are not eligible for Claims"] }, "prepare", "not_eligible", undefined],
    ]
    for (const [extra, action, stage, checkpoint] of cases) {
      const ev = makeTempEvidence()
      tempDirs.push(ev.dir)
      state = liveState("98765432146", extra)
      const result = await new MeeshoAutomation(createStatefulMeeshoBrowser(state, ev.dir), makeBundle({ jobId: 125 }), ev.filesMap, ev.dir).execute(action)
      assert.equal(result.stage, stage, `${JSON.stringify(extra)} on ${action}: ${result.manualActionReason}`)
      assert.equal(result.checkpoint, checkpoint)
      assert.ok((state.waitedMs || 0) >= 20000, "the bot waited its full 20 s for Submit")
      assert.equal(state.formSubmitted, false)
    }
  })

  it("searches My Tickets for the exact sub order before filing: none files the claim and the post-submit search stores the new ticket; a confirmation naming the ticket needs no second search", async (t) => {
    const realNow = Date.now.bind(Date)
    let state = liveState("")
    // The confirmation is read for 16 s; every fake wait moves the clock so the test does not wait.
    t.mock.method(Date, "now", () => realNow() + (state.waitedMs || 0))
    const cases: Array<[Partial<SimulatedFormState>, number]> = [
      [{ showTicketInline: false }, 2],
      // Meesho lists the new ticket only on the third post-submit search, 5 s apart.
      [{ showTicketInline: false, ticketListedAfterSearches: 2 }, 4],
      [{}, 1],
    ]
    for (const [extra, searches] of cases) {
      const ev = makeTempEvidence()
      tempDirs.push(ev.dir)
      state = liveState("900000000201", extra)
      const result = await new MeeshoAutomation(createStatefulMeeshoBrowser(state, ev.dir), makeBundle({ jobId: 130 }), ev.filesMap, ev.dir).execute("prepare")
      assert.equal(result.stage, "completed", `${JSON.stringify(extra)}: ${result.manualActionReason}`)
      assert.equal(result.checkpoint, "ticket_extracted")
      assert.equal(result.marketplaceClaimId, "900000000201")
      assert.deepEqual(state.searches, Array(searches).fill("SYN-SUB-1001_1"), JSON.stringify(extra))
      assert.ok(state.routes!.indexOf(TICKETS_URL) < state.routes!.indexOf(`${RETURNS_HOME}/1/create`), "My Tickets is searched before the form opens")
      const at = state.searchedAt!
      for (let i = 2; i < at.length; i++) assert.ok(at[i] - at[i - 1] >= 5000, `post-Submit searches 5 s apart: ${at.join(", ")}`)
    }
  })

  it("records this sub order's ticket under the claim's issue (the newest, any letter case) instead of filing again; an approval account's prepare run asks for approval", async () => {
    const mine = (ticketId: string, issue: string): SynTicket => ({ ticketId, subOrderId: "SYN-SUB-1001_1", issue })
    const tickets = [mine("900000000302", "I have received Wrong Return"), mine("900000000301", "I have received wrong return"), OTHER_TICKET]
    for (const [requireApprovalBeforeSubmit, action] of [[false, "prepare"], [true, "submit"], [true, "prepare"]] as const) {
      const ev = makeTempEvidence()
      tempDirs.push(ev.dir)
      const state = liveState("900000000309", { tickets })
      const result = await new MeeshoAutomation(createStatefulMeeshoBrowser(state, ev.dir), makeBundle({ jobId: 131, requireApprovalBeforeSubmit }), ev.filesMap, ev.dir).execute(action)
      if (requireApprovalBeforeSubmit && action === "prepare") {
        assert.equal(result.stage, "manual_intervention_required")
        assert.equal(result.checkpoint, "duplicate_ticket_found")
        assert.match(result.manualActionReason || "", /already shows ticket 900000000302 for sub order SYN-SUB-1001_1\. Approve this job/)
      } else {
        assert.equal(result.stage, "completed", `${action}: ${result.manualActionReason}`)
        assert.equal(result.checkpoint, "ticket_recovered")
        assert.equal(result.marketplaceClaimId, "900000000302")
      }
      assert.equal(state.formSubmitted, false, "nothing is filed")
      assert.ok(!state.routes!.some((route) => route.endsWith("/create")), "the claim form never opens")
    }
  })

  it("stops for a person when this sub order already has a ticket under another issue, naming it, and files nothing", async () => {
    const ev = makeTempEvidence()
    tempDirs.push(ev.dir)
    const state = liveState("900000000409", { tickets: [{ ticketId: "900000000401", subOrderId: "SYN-SUB-1001_1", issue: "Item/s are missing in my return" }, OTHER_TICKET] })
    const result = await new MeeshoAutomation(createStatefulMeeshoBrowser(state, ev.dir), makeBundle({ jobId: 132 }), ev.filesMap, ev.dir).execute("prepare")
    assert.equal(result.stage, "manual_intervention_required")
    assert.equal(result.checkpoint, "duplicate_ticket_found")
    assert.equal(result.manualActionReason, "Meesho already has ticket 900000000401 (issue Item/s are missing in my return) for sub order SYN-SUB-1001_1; check it before filing this claim.")
    assert.equal(result.marketplaceClaimId, undefined)
    assert.equal(state.formSubmitted, false)
    assert.ok(!state.routes!.some((route) => route.endsWith("/create")), "the claim form never opens")
  })

  it("a My Tickets search that does not take effect is never read as no ticket: failed on prepare, a person on an approved run, nothing filed", async () => {
    for (const action of ["prepare", "submit"] as const) {
      const ev = makeTempEvidence()
      tempDirs.push(ev.dir)
      // The table filters as the sub order is typed, but Meesho takes no search (no chip), with the tour popup up.
      const state = liveState("900000000509", { ticketsPage: "no-chip" })
      const result = await new MeeshoAutomation(createStatefulMeeshoBrowser(state, ev.dir), makeBundle({ jobId: 133 }), ev.filesMap, ev.dir).execute(action)
      assert.equal(result.checkpoint, "ticket_search_unsettled", `${action}: ${result.manualActionReason}`)
      assert.equal(result.stage, action === "prepare" ? "failed" : "manual_intervention_required")
      assert.match(result.manualActionReason || "", /search for sub order SYN-SUB-1001_1 did not take effect \(search_chip_missing on \S+, 0 rows listed, page: "/, "the reason names why and where")
      assert.deepEqual(state.searches, ["SYN-SUB-1001_1", "SYN-SUB-1001_1"], "searched twice")
      assert.equal(state.routes!.filter((route) => route === TICKETS_URL).length, 2, "My Tickets is loaded afresh for each try")
      assert.equal(state.formSubmitted, false)
      assert.ok(!state.routes!.some((route) => route.endsWith("/create")), "the claim form never opens")
    }
  })

  it("after Submit: two new tickets under this issue are refused, naming both; a new ticket under another issue is not this claim's", async (t) => {
    const realNow = Date.now.bind(Date)
    let state = liveState("")
    t.mock.method(Date, "now", () => realNow() + (state.waitedMs || 0))
    const cases: Array<[SynTicket, string | undefined]> = [
      [{ ticketId: "900000000602", subOrderId: "SYN-SUB-1001_1", issue: "I have received wrong return" }, undefined],
      [{ ticketId: "900000000603", subOrderId: "SYN-SUB-1001_1", issue: "Item/s are missing in my return" }, "900000000601"],
    ]
    for (const [beside, stored] of cases) {
      const ev = makeTempEvidence()
      tempDirs.push(ev.dir)
      state = liveState("900000000601", { showTicketInline: false, extraTicketsAfterSubmit: [beside] })
      const result = await new MeeshoAutomation(createStatefulMeeshoBrowser(state, ev.dir), makeBundle({ jobId: 134 }), ev.filesMap, ev.dir).execute("prepare")
      assert.equal(state.formSubmitted, true)
      assert.equal(result.marketplaceClaimId, stored, beside.issue)
      if (stored) {
        assert.equal(result.stage, "completed")
        continue
      }
      assert.equal(result.stage, "manual_intervention_required")
      assert.equal(result.checkpoint, "ticket_id_missing")
      assert.match(result.manualActionReason || "", /2 new tickets \(900000000602, 900000000601\) for sub order SYN-SUB-1001_1/)
    }
  })

  it("a Reclaim files a new ticket beside this sub order's earlier one and stores only the new one", async (t) => {
    const realNow = Date.now.bind(Date)
    let state = liveState("")
    t.mock.method(Date, "now", () => realNow() + (state.waitedMs || 0))
    const ev = makeTempEvidence()
    tempDirs.push(ev.dir)
    const earlier: SynTicket = { ticketId: "900000001001", subOrderId: "SYN-SUB-1001_1", issue: "I have received wrong return", status: "Closed" }
    state = liveState("900000001009", { showTicketInline: false, tickets: [earlier, OTHER_TICKET] })
    const result = await new MeeshoAutomation(createStatefulMeeshoBrowser(state, ev.dir), makeBundle({ jobId: 136, claimStatus: "reclaim" }), ev.filesMap, ev.dir).execute("prepare")
    assert.equal(state.formSubmitted, true, result.manualActionReason)
    assert.equal(result.stage, "completed", result.manualActionReason)
    assert.equal(result.checkpoint, "ticket_extracted")
    assert.equal(result.marketplaceClaimId, "900000001009", "the earlier ticket is never stored for the Reclaim")
  })

  it("when Submit raises no ticket, the stop names what Meesho showed after Submit, and the claim is not re-queued", async (t) => {
    const realNow = Date.now.bind(Date)
    const ev = makeTempEvidence()
    tempDirs.push(ev.dir)
    // Seen live 2026-12-09: three RTO claims closed the form after Submit with no ticket on My Tickets.
    const state = liveState("", { showTicketInline: false, pageAfterSubmit: "SYN Packet ID does not match this RTO shipment. Please check and raise again." })
    t.mock.method(Date, "now", () => realNow() + (state.waitedMs || 0))
    const result = await new MeeshoAutomation(createStatefulMeeshoBrowser(state, ev.dir), makeBundle({ jobId: 136 }), ev.filesMap, ev.dir).execute("prepare")
    assert.equal(result.stage, "manual_intervention_required", "never failed (re-queued) after Submit")
    assert.equal(result.checkpoint, "ticket_id_missing")
    assert.match(result.manualActionReason || "", /Meesho showed after Submit: "SYN Packet ID does not match this RTO shipment/)

    // A later page read that fails keeps the refusal an earlier read caught.
    const ev2 = makeTempEvidence()
    tempDirs.push(ev2.dir)
    const flaky = liveState("", { showTicketInline: false, pageAfterSubmit: "SYN Packet ID does not match this RTO shipment.", pageReadFailsAfterFirst: true })
    t.mock.method(Date, "now", () => realNow() + (flaky.waitedMs || 0))
    const kept = await new MeeshoAutomation(createStatefulMeeshoBrowser(flaky, ev2.dir), makeBundle({ jobId: 137 }), ev2.filesMap, ev2.dir).execute("prepare")
    assert.ok((flaky.pageReads || 0) > 1, "the later reads failed")
    assert.match(kept.manualActionReason || "", /Meesho showed after Submit: "SYN Packet ID does not match this RTO shipment\."/)
  })

  // Meesho's own words after Submit, read live 2026-12-10 (claims 1069-1074).
  const RTO_POLICY = "As per the updated RTO Claims Policy (effective December 2022), RTO claims can only be raised for orders shipped in genuine barcoded packages where both the AWB and packet barcode have been successfully scanned."
  const PACKAGING_POLICY = "As Per Meesho's Packaging policy, orders returned by users, not scanned and shipped in barcoded packaging sold by Meesho recommended vendors, are not eligible for Wrong/Damaged/Missing/Used Claims. Please check."
  const runRefused = async (t: { mock: typeof import("node:test").mock }, extra: Partial<SimulatedFormState>, jobId: number, bundle: Partial<JobExecutionBundle> = {}) => {
    const realNow = Date.now.bind(Date)
    const ev = makeTempEvidence()
    tempDirs.push(ev.dir)
    const state = liveState("", { showTicketInline: false, formOpenAfterSubmit: true, ...extra })
    t.mock.method(Date, "now", () => realNow() + (state.waitedMs || 0))
    const result = await new MeeshoAutomation(createStatefulMeeshoBrowser(state, ev.dir), makeBundle({ jobId, ...bundle }), ev.filesMap, ev.dir).execute("prepare")
    return { result, state }
  }

  it("a claim Meesho refuses under its packaging policy is reported refused, after My Tickets shows no ticket for it", async (t) => {
    for (const [i, text] of [RTO_POLICY, PACKAGING_POLICY].entries()) {
      const { result, state } = await runRefused(t, { pageAfterSubmit: text }, 150 + i)
      assert.equal(result.stage, "not_eligible", result.manualActionReason)
      assert.equal(result.checkpoint, "refused_by_policy")
      assert.match(result.manualActionReason || "", /^Meesho refused this claim: "As per .*" My Tickets shows no ticket for sub order SYN-/i)
      assert.ok((state.searches?.length || 0) > 1, "My Tickets is searched again though the form stayed open")
    }
  })

  it("never calls a claim refused while a ticket may exist: a new one is recorded, an unread list or any other ticket goes to a person", async (t) => {
    const filed = await runRefused(t, { pageAfterSubmit: RTO_POLICY, ticketAfterSubmit: "900000001077" }, 152)
    assert.equal(filed.result.stage, "completed", filed.result.manualActionReason)
    assert.equal(filed.result.marketplaceClaimId, "900000001077")
    const unread = await runRefused(t, { pageAfterSubmit: RTO_POLICY, searchBreaksAfterSubmit: true }, 153)
    assert.equal(unread.result.stage, "manual_intervention_required")
    assert.match(unread.result.manualActionReason || "", /^Meesho refused this claim: .*My Tickets search did not take effect .*otherwise retry this claim/)
    const other = await runRefused(t, { pageAfterSubmit: RTO_POLICY, extraTicketsAfterSubmit: [{ ticketId: "900000001078", subOrderId: "SYN-SUB-1001_1", issue: "Other Returns/RTO and Exchange related issue" }] }, 154)
    assert.equal(other.result.stage, "manual_intervention_required")
    assert.match(other.result.manualActionReason || "", /900000001078/)
    // A Reclaim keeps its earlier ticket on My Tickets, which may still be open: a person decides.
    const reclaim = await runRefused(t, { pageAfterSubmit: RTO_POLICY, tickets: [{ ticketId: "900000001079", subOrderId: "SYN-SUB-1001_1", issue: "I have received wrong return" }, OTHER_TICKET] }, 156, { claimStatus: "reclaim" })
    assert.equal(reclaim.result.stage, "manual_intervention_required")
    assert.match(reclaim.result.manualActionReason || "", /ticket 900000001079 \(issue I have received wrong return, Issue Raised\)/)
    const vanished = await runRefused(t, { pageAfterSubmit: RTO_POLICY, tickets: [{ ticketId: "900000001079", subOrderId: "SYN-SUB-1001_1", issue: "I have received wrong return" }, OTHER_TICKET], ticketAfterSubmit: "900000001079", ticketListedAfterSearches: 9 }, 157, { claimStatus: "reclaim" })
    assert.equal(vanished.result.stage, "manual_intervention_required", "seen before Submit, missing after it")
    assert.match(vanished.result.manualActionReason || "", /900000001079/)
  })

  it("only a refusal on the open form is final: every other answer after Submit goes to a person", async (t) => {
    const cases: Array<[string, Partial<SimulatedFormState>, string, RegExp]> = [
      ["the form closed, so the page may quote the policy beside an accepted claim", { pageAfterSubmit: RTO_POLICY, formOpenAfterSubmit: false, ticketAfterSubmit: "900000001080", ticketListedAfterSearches: 9 }, "ticket_id_missing", /RTO Claims Policy/],
      ["a field error a person can correct", { pageAfterSubmit: RTO_POLICY, formErrors: ["SYN Packet ID is invalid. Please check"] }, "submit_form_errors", /SYN Packet ID is invalid.*RTO Claims Policy/],
      ["a field error that comes later, with the policy", { pageAfterSubmit: `SYN Packet ID does not match this shipment.\n${RTO_POLICY}` }, "ticket_id_missing", /does not match this shipment.*RTO Claims Policy/],
      ["the page before Submit was not read, so nothing is known to be new", { pageBeforeSubmit: "", alertsAfterSubmit: RTO_POLICY }, "ticket_id_missing", /RTO Claims Policy/],
      ["a line that only names the RTO policy", { pageAfterSubmit: "SYN Read the updated RTO Claims Policy before raising a claim." }, "ticket_id_missing", /Read the updated/],
      ["a line that only names the packaging policy", { pageAfterSubmit: "SYN Read Meesho's Packaging policy before raising a claim." }, "ticket_id_missing", /Read Meesho/],
      ["another answer", { pageAfterSubmit: "SYN Packet ID does not match this RTO shipment." }, "ticket_id_missing", /does not match/],
    ]
    for (const [i, [name, extra, checkpoint, reason]] of cases.entries()) {
      const { result } = await runRefused(t, extra, 160 + i)
      assert.equal(result.stage, "manual_intervention_required", name)
      assert.equal(result.checkpoint, checkpoint, name)
      assert.match(result.manualActionReason || "", reason, name)
    }
  })

  it("quotes only what Meesho added after Submit, never the panel's header and side menu", async (t) => {
    // Live 2026-12-09 (claim 1058): the old capture was the first 240 characters of the page, i.e. the header and menu.
    const chrome = "SYN-tulipprints\nNotices (1)\nSupport\nHome\nManage Business\nOrders"
    const realNow = Date.now.bind(Date)
    for (const formOpenAfterSubmit of [false, true]) {
      const ev = makeTempEvidence()
      tempDirs.push(ev.dir)
      const state = liveState("", {
        showTicketInline: false,
        formOpenAfterSubmit,
        pageBeforeSubmit: `${chrome}\nSub Order ID*\nPacket ID*\nSubmit`,
        pageAfterSubmit: `${chrome}\n${formOpenAfterSubmit ? "Sub Order ID*\nPacket ID*\nSubmit\n" : ""}SYN-RTO claims need a scanned packet barcode.`,
      })
      t.mock.method(Date, "now", () => realNow() + (state.waitedMs || 0))
      const result = await new MeeshoAutomation(createStatefulMeeshoBrowser(state, ev.dir), makeBundle({ jobId: 138 }), ev.filesMap, ev.dir).execute("prepare")
      assert.equal(result.checkpoint, "ticket_id_missing")
      assert.match(result.manualActionReason || "", /Meesho showed after Submit: "SYN-RTO claims need a scanned packet barcode\."$/)
      assert.doesNotMatch(result.manualActionReason || "", /Notices|Manage Business/)
      if (formOpenAfterSubmit) {
        assert.match(result.manualActionReason || "", /kept the claim form open after Submit and raised no ticket, so My Tickets was not searched/)
        assert.equal(state.searches?.length, 1, "only the search before Submit ran")
      }
    }
  })

  it("quotes Meesho's toast first when the page it moves to after Submit fills the quote", async (t) => {
    const chrome = "SYN-tulipprints\nNotices (1)\nSupport\nHome\nManage Business\nOrders"
    const help = Array.from({ length: 8 }, (_, i) => `SYN-help line ${i} about wrongly barcoded RTO parcels and how to raise them`).join("\n")
    const toast = "SYN-RTO claims need a scanned packet barcode."
    const realNow = Date.now.bind(Date)
    const ev = makeTempEvidence()
    tempDirs.push(ev.dir)
    const state = liveState("", {
      showTicketInline: false,
      pageBeforeSubmit: `${chrome}\nSub Order ID*\nPacket ID*\nSubmit`,
      pageAfterSubmit: `${chrome}\n${help}\n${toast}`,
      alertsAfterSubmit: toast,
    })
    t.mock.method(Date, "now", () => realNow() + (state.waitedMs || 0))
    const result = await new MeeshoAutomation(createStatefulMeeshoBrowser(state, ev.dir), makeBundle({ jobId: 139 }), ev.filesMap, ev.dir).execute("prepare")
    assert.equal(result.checkpoint, "ticket_id_missing")
    assert.match(result.manualActionReason || "", /Meesho showed after Submit: "SYN-RTO claims need a scanned packet barcode\. \| SYN-help line 0/)
  })

  it("reads Meesho's toast as the only new line on a live-shaped page (happy-dom)", () => {
    const window = new Window()
    const document = window.document
    const chrome = '<div class="SYN-hdr"><div>SYN-tulipprints</div><div>Notices (1)</div><div>Support</div></div><div class="SYN-side"><div>Home</div><div>Manage Business</div><div>Orders</div></div>'
    document.body.innerHTML = `${chrome}<div class="SYN-page"><form><div>Packet ID*</div><input><div><button>Submit</button></div></form></div>`
    const before = document.body.innerText
    assert.deepEqual(newPageLines(before, document.body.innerText), [], "nothing new before Meesho answers")
    document.querySelector("form")!.remove()
    document.body.insertAdjacentHTML("beforeend", '<div class="MuiSnackbar-root" role="alert"><svg></svg><div>SYN-RTO claims need a scanned packet barcode.</div></div>')
    assert.deepEqual(newPageLines(before, document.body.innerText), ["SYN-RTO claims need a scanned packet barcode."])
    assert.equal(newPageLines("", "x".repeat(500))[0].length, 200, "each line is bounded")
  })

  it("quotes only Meesho's alert when the page could not be read before Submit, never the header and menu", async (t) => {
    const realNow = Date.now.bind(Date)
    const ev = makeTempEvidence()
    tempDirs.push(ev.dir)
    const state = liveState("", {
      showTicketInline: false,
      pageBeforeSubmit: "",
      pageAfterSubmit: "SYN-tulipprints\nNotices (1)\nHome\nSYN-RTO claims need a scanned packet barcode.",
      alertsAfterSubmit: "SYN-RTO claims need a scanned packet barcode.",
    })
    t.mock.method(Date, "now", () => realNow() + (state.waitedMs || 0))
    const result = await new MeeshoAutomation(createStatefulMeeshoBrowser(state, ev.dir), makeBundle({ jobId: 140 }), ev.filesMap, ev.dir).execute("prepare")
    assert.match(result.manualActionReason || "", /Meesho showed after Submit: "SYN-RTO claims need a scanned packet barcode\."/)
    assert.equal((result.manualActionReason || "").includes("tulipprints"), false)
  })

  it("the after-Submit read is valid JavaScript on a real page and returns every alert and dialog, one per line", () => {
    const window = new Window({ url: "https://supplier.meesho.com/panel/v3/new/experience/SYN/support/1/139/create" })
    window.document.body.innerHTML = `<p>SYN page</p><div role="alert">SYN-RTO claims need a scanned packet barcode.</div>
      <div role="dialog">SYN-dialog text</div><table><tr><td>SYN-a</td><td>SYN-b</td></tr></table>`
    const read = (window as unknown as { eval(code: string): { href: string; text: string; cells: number; alerts: string } }).eval(MEESHO_AFTER_SUBMIT_SCRIPT)
    assert.equal(read.alerts, "SYN-RTO claims need a scanned packet barcode.\nSYN-dialog text")
    assert.equal(read.cells, 2)
    assert.match(read.href, /\/support\/1\/139\/create$/)
    assert.match(read.text, /SYN page/)
  })

  it("never takes a ticket ID from a ticket list shown after Submit, which names other sub orders' tickets, as a table or as cards", async (t) => {
    const realNow = Date.now.bind(Date)
    let state = liveState("")
    t.mock.method(Date, "now", () => realNow() + (state.waitedMs || 0))
    // The search then finds the new ticket; when the search also stops working, a person checks (never "failed" after Submit).
    // Cards have no <td>, so their text is read: a ticket listed before Submit is still never taken.
    for (const [extra, stage] of [[{}, "completed"], [{ listAsCards: true }, "completed"], [{ searchBreaksAfterSubmit: true }, "manual_intervention_required"]] as const) {
      const ev = makeTempEvidence()
      tempDirs.push(ev.dir)
      state = liveState("900000000701", { showTicketInline: false, listAfterSubmit: true, ...extra })
      const result = await new MeeshoAutomation(createStatefulMeeshoBrowser(state, ev.dir), makeBundle({ jobId: 135 }), ev.filesMap, ev.dir).execute("prepare")
      assert.equal(result.stage, stage, result.manualActionReason)
      assert.equal(result.marketplaceClaimId, stage === "completed" ? "900000000701" : undefined, `the list's ticket ${OTHER_TICKET.ticketId} is never taken`)
      if (stage !== "completed") {
        assert.equal(result.checkpoint, "ticket_id_missing")
        // My Tickets was never read, which is not "no new ticket": the person is told so, and not to file again.
        assert.match(result.manualActionReason || "", /search did not take effect \(search_chip_missing on .*\), so the new ticket was not read\..*do not file it again/)
      }
    }
  })

  it("expired session stops cleanly with reloginRequired, prompts user, then re-login clears hold, requeues and completes claim", async () => {
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "SYN-meesho-relogin-"))
    const prevAgentDataDir = process.env.AGENT_DATA_DIR
    const prevBackendUrl = process.env.BACKEND_URL
    const prevAgentUuid = process.env.AGENT_UUID
    const prevAgentKey = process.env.AGENT_API_KEY
    tempDirs.push(userDataDir)
    resetPanelRuntime()
    clearOperatorSession()

    const sessionDir = supplierSessionDir(userDataDir, "Meesho", "external")
    writeSessionMarker(sessionDir, "Meesho")

    // Stub backend tracking paused -> queued -> completed
    let jobStage = "manual_intervention_required"
    let retriedAfterSubmit = 0
    let savedTicket = ""
    const server = http.createServer((req, res) => {
      let body = ""
      req.on("data", (c) => { body += c })
      req.on("end", () => {
        const url = new URL(req.url || "/", "http://stub")
        const send = (code: number, obj: unknown) => {
          res.writeHead(code, { "Content-Type": "application/json", Connection: "close" })
          res.end(JSON.stringify(obj))
        }
        if (url.pathname === "/api/auth/login") {
          return send(200, { token: "SYN-OP-TOK", user: { name: "SYN Op", email: "syn@example.com", role: "Admin" } })
        }
        if (url.pathname === "/api/automation/agent/jobs") {
          return send(200, {
            rows: [
              { id: 701, jobId: 701, marketplace: "Meesho", stage: jobStage, checkpoint: "login_required" },
              // Stopped after Submit (ticket ID not read): it may already be filed, so it is never re-queued.
              { id: 702, jobId: 702, marketplace: "Meesho", stage: "manual_intervention_required", checkpoint: "ticket_id_missing" },
            ],
            total: 2,
          })
        }
        if (url.pathname === "/api/automation/jobs/702/retry" && req.method === "POST") {
          retriedAfterSubmit += 1
          return send(200, { ok: true })
        }
        if (url.pathname === "/api/automation/jobs/701/retry" && req.method === "POST") {
          jobStage = "queued"
          return send(200, { ok: true })
        }
        if (url.pathname === "/api/automation/jobs/701/complete" && req.method === "POST") {
          const parsed = JSON.parse(body || "{}") as { marketplaceClaimId?: string }
          savedTicket = String(parsed.marketplaceClaimId || "")
          jobStage = "completed"
          return send(200, { ok: true })
        }
        return send(404, { error: "not stubbed" })
      })
    })
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()))
    const addr = server.address()
    const port = typeof addr === "object" && addr ? addr.port : 0

    try {
      process.env.AGENT_DATA_DIR = userDataDir
      process.env.BACKEND_URL = `http://127.0.0.1:${port}`
      process.env.AGENT_UUID = "SYN-UUID-701"
      process.env.AGENT_API_KEY = "SYN-KEY-701"

      // Authenticate operator session on the stub backend
      const { loginOperator } = await import("./src/operator-session.ts")
      await loginOperator("syn@example.com", "SYN-Pass-1")

      // 1. Session expires while running Meesho job -> returns loginRequired: true cleanly
      const expiredState: SimulatedFormState = {
        authenticated: false,
        route: "https://supplier.meesho.com/panel/v3/new/root/login",
        subOrderId: "",
        awb: "",
        packetId: "",
        packetState: "",
        callbackNumber: "",
        flyerId: "",
        description: "",
        uploadedByInputId: {},
        tickets: [OTHER_TICKET],
        ticketAfterSubmit: "98765432199",
        showTicketInline: true,
        formSubmitted: false,
      }
      const ev = makeTempEvidence()
      tempDirs.push(ev.dir)
      const browser = createStatefulMeeshoBrowser(expiredState, sessionDir)

      const origNow = Date.now
      let tick = 50_000
      Date.now = () => {
        tick += 2000
        return tick
      }
      let pausedResult
      try {
        pausedResult = await new MeeshoAutomation(browser, makeBundle({ jobId: 701 }), ev.filesMap, ev.dir).execute("prepare")
      } finally {
        Date.now = origNow
      }

      assert.equal(pausedResult.success, false)
      assert.equal(pausedResult.stage, "manual_intervention_required")
      assert.equal(pausedResult.loginRequired, true)

      // Engine clears marker & parks panel with reloginRequired
      clearSessionMarker(sessionDir)
      markPanelResult("meesho", "manual_action", pausedResult.manualActionReason, { loginRequired: true })
      assert.equal(readSessionSavedAt(sessionDir), null, "expired marker is cleared")
      assert.ok(marketplacesToSkip().includes("Meesho"), "Meesho is held until operator logs in")
      assert.equal(getPanelStatuses(userDataDir).find((p) => p.key === "meesho")?.reloginRequired, true)

      // 2. Operator finishes logging in inside the app browser -> cookies saved, hold cleared, job requeued & completed
      expiredState.authenticated = true
      expiredState.route = `https://supplier.meesho.com/panel/v3/new/growth/${SLUG}/home`
      const reloginRes = await completePortalLogin(browser, {
        marketplace: "Meesho",
        portalUrl: "https://supplier.meesho.com/panel/v3/new/root/login",
        username: "",
        password: "",
        sessionDir,
        waitMs: 5000,
      })
      assert.equal(reloginRes.ok, true)
      assert.ok(readSessionSavedAt(sessionDir), "fresh session saved on disk")

      clearPanelHold("meesho")
      const requeued = await requeueMarketplaceJobs("Meesho")
      assert.equal(requeued, 1, "paused job moved back into queue")
      assert.equal(retriedAfterSubmit, 0, "a job that stopped after Submit is never re-queued by a login")
      assert.equal(jobStage, "queued")
      assert.equal(getPanelStatuses(userDataDir).find((p) => p.key === "meesho")?.reloginRequired, false)

      // Resumed cycle files and captures the Ticket ID
      const resumedResult = await new MeeshoAutomation(
        browser,
        makeBundle({ jobId: 701 }),
        ev.filesMap,
        ev.dir,
      ).execute("prepare")
      assert.equal(resumedResult.success, true)
      assert.equal(resumedResult.stage, "completed")
      assert.equal(resumedResult.marketplaceClaimId, "98765432199")

      // Report ticket back to backend like engine does
      const completeRes = await fetch(`http://127.0.0.1:${port}/api/automation/jobs/701/complete`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ marketplaceClaimId: resumedResult.marketplaceClaimId }),
      })
      assert.equal(completeRes.status, 200)
      assert.equal(savedTicket, "98765432199")
      assert.equal(jobStage, "completed")
    } finally {
      server.close()
      if (prevAgentDataDir !== undefined) process.env.AGENT_DATA_DIR = prevAgentDataDir
      else delete process.env.AGENT_DATA_DIR
      if (prevBackendUrl !== undefined) process.env.BACKEND_URL = prevBackendUrl
      else delete process.env.BACKEND_URL
      if (prevAgentUuid !== undefined) process.env.AGENT_UUID = prevAgentUuid
      else delete process.env.AGENT_UUID
      if (prevAgentKey !== undefined) process.env.AGENT_API_KEY = prevAgentKey
      else delete process.env.AGENT_API_KEY
    }
  })

  it("real desktop-app-server preserves Meesho session across full engine process restart and exposes check-login route", async () => {
    const agentDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "SYN-meesho-restart-"))
    tempDirs.push(agentDataDir)
    const userDataDir = path.join(agentDataDir, "browser-profiles")
    const sessionDir = supplierSessionDir(userDataDir, "Meesho", "external")
    writeSessionMarker(sessionDir, "Meesho")

    const stub = http.createServer((req, res) => {
      let body = ""
      req.on("data", (c) => { body += c })
      req.on("end", () => {
        const url = new URL(req.url || "/", "http://stub")
        const send = (code: number, obj: unknown) => {
          res.writeHead(code, { "Content-Type": "application/json", Connection: "close" })
          res.end(JSON.stringify(obj))
        }
        if (url.pathname === "/api/auth/login") {
          return send(200, { token: "SYN-TOK", user: { name: "SYN Op", email: "syn@example.com", role: "Admin" } })
        }
        if (url.pathname === "/api/auth/me") {
          return send(200, { user: { name: "SYN Op", email: "syn@example.com", role: "Admin" } })
        }
        if (url.pathname === "/api/automation/agent/register") {
          return send(200, { agentId: 11, apiKey: "SYN-KEY", authorized: true })
        }
        if (url.pathname === "/api/automation/agent/poll") {
          return send(200, { hasJob: false, job: null })
        }
        return send(200, { ok: true, rows: [], total: 0 })
      })
    })
    await new Promise<void>((resolve) => stub.listen(0, "127.0.0.1", () => resolve()))
    const stubPort = (stub.address() as { port: number }).port

    const nextPort = async (): Promise<number> => new Promise((resolve) => {
      const p = http.createServer()
      p.listen(0, "127.0.0.1", () => {
        const port = (p.address() as { port: number }).port
        p.close(() => resolve(port))
      })
    })

    const bootEngine = async (enginePort: number) => {
      const boot = path.join(process.cwd(), "desktop-agent", "test-helpers", "engine-boot.ts")
      const tsx = path.join(process.cwd(), "node_modules", "tsx", "dist", "cli.mjs")
      const child = child_process.spawn(process.execPath, [tsx, boot], {
        env: {
          ...process.env,
          AGENT_DATA_DIR: agentDataDir,
          BACKEND_URL: `http://127.0.0.1:${stubPort}`,
          ENGINE_PORT: String(enginePort),
          POLL_INTERVAL_MS: "3600000",
          FOLLOWUP_INTERVAL_MS: "3600000",
        },
        // Wait on ENGINE_READY so resumeClaimBotIfSignedIn() finishes before tests call authenticated routes.
        stdio: ["ignore", "pipe", "pipe"],
      })
      let logs = ""
      let readyPrinted = false
      const appendLog = (chunk: Buffer) => {
        logs = (logs + chunk.toString("utf8")).slice(-8192)
        if (logs.includes("ENGINE_READY")) readyPrinted = true
      }
      child.stdout?.on("data", appendLog)
      child.stderr?.on("data", appendLog)
      const base = `http://127.0.0.1:${enginePort}`
      const deadline = Date.now() + 30000
      while (Date.now() < deadline) {
        if (child.exitCode !== null) {
          throw new Error(`Engine exited early (${child.exitCode}): ${logs}`)
        }
        if (readyPrinted) {
          try {
            const r = await fetch(`${base}/api/status`)
            if (r.ok) return { child, base }
          } catch {}
        }
        await new Promise((r) => setTimeout(r, 150))
      }
      child.kill()
      throw new Error(`Engine boot timed out: ${logs}`)
    }

    const stopChild = async (proc: child_process.ChildProcess | null): Promise<void> => {
      if (!proc || proc.exitCode !== null) return
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          proc.kill("SIGKILL")
          resolve()
        }, 5000)
        proc.once("exit", () => {
          clearTimeout(timer)
          resolve()
        })
        proc.kill()
      })
    }

    let child1: child_process.ChildProcess | null = null
    let child2: child_process.ChildProcess | null = null
    try {
      // Boot 1: sign in as operator and configure userDataDir; session marker sits in userDataDir
      const port1 = await nextPort()
      const inst1 = await bootEngine(port1)
      child1 = inst1.child
      const login1 = await fetch(`${inst1.base}/api/operator/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "syn@example.com", password: "SYN-Pass-1" }),
      })
      assert.equal(login1.status, 200)
      const panelsBeforeRes = await fetch(`${inst1.base}/api/panels`)
      const panelsBefore = (await panelsBeforeRes.json()) as {
        panels?: Array<{ key: string; sessionSavedAt: string | null; reloginRequired: boolean }>
      }
      assert.equal(panelsBeforeRes.status, 200, JSON.stringify(panelsBefore))
      const m1 = panelsBefore.panels?.find((p) => p.key === "meesho")
      assert.ok(m1?.sessionSavedAt, "sessionSavedAt present before restart")
      assert.equal(m1?.reloginRequired, false)

      // Kill engine 1 cleanly before starting engine 2 on the same AGENT_DATA_DIR
      await stopChild(child1)
      child1 = null

      // Boot 2: new process on same AGENT_DATA_DIR & userDataDir
      const port2 = await nextPort()
      const inst2 = await bootEngine(port2)
      child2 = inst2.child
      const panelsAfterRes = await fetch(`${inst2.base}/api/panels`)
      const panelsAfter = (await panelsAfterRes.json()) as {
        panels?: Array<{ key: string; sessionSavedAt: string | null; reloginRequired: boolean }>
      }
      assert.equal(panelsAfterRes.status, 200, JSON.stringify(panelsAfter))
      const m2 = panelsAfter.panels?.find((p) => p.key === "meesho")
      assert.equal(m2?.sessionSavedAt, m1?.sessionSavedAt, "saved Meesho session survives engine restart")

      // Verify /api/panels/meesho/check-login endpoint responds cleanly when signed in
      const checkRes = await fetch(`${inst2.base}/api/panels/meesho/check-login`, { method: "POST" })
      assert.equal(checkRes.status, 200)
      const checkData = (await checkRes.json()) as { ok: boolean; loggedIn: boolean; panels: unknown[] }
      assert.equal(checkData.ok, true)
      assert.ok(Array.isArray(checkData.panels))
    } finally {
      await stopChild(child1)
      await stopChild(child2)
      stub.close()
    }
  })
})

describe("Meesho My Tickets search script", () => {
  const sub = "SYN-SUB-2001_1"
  const mine: SynTicket = { ticketId: "900000000801", subOrderId: sub, issue: "Item/s are missing in my return", status: "Closed" }
  const row = { ticketId: "900000000801", issue: "Item/s are missing in my return", status: "Closed" }
  const search = async (tickets: SynTicket[], mode?: TicketsPageMode) => myTicketsPage(tickets, mode)(meeshoTicketSearchScript(sub))
  const seen = [OTHER_TICKET.ticketId, mine.ticketId]

  it("reads Ticket ID, Issue and Status by column once the chip names the sub order and the table has changed", async () => {
    assert.deepEqual(await search([OTHER_TICKET, mine]), { applied: true, rows: [row], seen })
  })

  it("reads a ticket whose Last Update says no results as a row, never as No Results", async () => {
    const said = { ...mine, update: "SYN courier check: no results found for this AWB. View More" }
    assert.deepEqual(await search([OTHER_TICKET, said]), { applied: true, rows: [row], seen })
  })

  it("reads No Results as applied with no rows, on an account with tickets or with none", async () => {
    assert.deepEqual(await search([OTHER_TICKET]), { applied: true, rows: [], seen: [OTHER_TICKET.ticketId] })
    assert.deepEqual(await search([]), { applied: true, rows: [], seen: [] })
  })

  it("answers only once the list shrinks to this sub order: a slow search, a list revalidating under the chip, a list that loads late or after a No Results flash", async () => {
    const modes = ["slow-filter", "revalidate", "slow-list", "initial-flash"] as const
    const results = await Promise.all(modes.flatMap((mode) => [search([OTHER_TICKET, mine], mode), search([OTHER_TICKET], mode)]))
    modes.forEach((mode, i) => {
      assert.deepEqual(results[2 * i], { applied: true, rows: [row], seen }, `${mode}: this sub order's ticket`)
      assert.deepEqual(results[2 * i + 1], { applied: true, rows: [], seen: [OTHER_TICKET.ticketId] }, `${mode}: none`)
    })
  })

  it("never reads a search that did not take effect as no ticket, and says why for the job log", async () => {
    const missed = async (tickets: SynTicket[], mode?: TicketsPageMode) => {
      const result = (await search(tickets, mode)) as { applied: boolean; rows: unknown[]; why?: string; at?: string; sample?: string }
      assert.equal(result.applied, false, mode)
      assert.deepEqual(result.rows, [], mode)
      assert.ok(typeof result.at === "string" && typeof result.sample === "string", `${mode}: where and what the page showed`)
      return result.why
    }
    const expected = { "no-chip": "search_chip_missing", "chip-only": "list_not_filtered", "late-list": "list_not_loaded" } as const
    for (const mode of Object.keys(expected) as Array<keyof typeof expected>) {
      assert.equal(await missed([OTHER_TICKET, mine], mode), expected[mode], mode)
      assert.equal(await missed([OTHER_TICKET], mode), expected[mode], mode)
    }
    // The documented shortcut: when every listed ticket is this sub order's, the filtered table cannot be told apart.
    assert.equal(await missed([mine]), "list_not_filtered")
  })

  it("says no_search_box when My Tickets has no search box", async () => {
    const window = new Window({ settings: { timer: { maxTimeout: 1 } } })
    window.document.body.innerHTML = "<main><p>SYN page without the ticket search</p></main>"
    const result = JSON.parse(JSON.stringify(await (window as unknown as { eval(code: string): unknown }).eval(meeshoTicketSearchScript(sub)))) as { applied: boolean; why?: string; sample?: string }
    assert.equal(result.applied, false)
    assert.equal(result.why, "no_search_box")
    assert.match(result.sample || "", /SYN page without the ticket search/)
  })

  it("waits out a No Results flash while the filtered table loads", async () => {
    assert.deepEqual(await search([OTHER_TICKET, mine], "no-results-flash"), { applied: true, rows: [row], seen })
  })
})
