import { describe, it } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import type { JobExecutionBundle } from "./src/agent-client.js"
import type { SupplierBrowserApi } from "./src/browser-adapter.js"
import type { ClaimStatusCheckResult } from "./src/marketplaces/base-automation.js"
import { MYNTRA_SPF_URL, MyntraAutomation, myntraSpfTicketUrl } from "./src/marketplaces/myntra.js"

// Numbers in the live formats (read 2026-12-08): 12-digit Order ID, 11-digit Order Line ID, 12-digit Return ID, 7-8 digit tickets.
const ORDER = "100000000123"
const LINE = "11000000456"
const RETURN_ID = "100000000789"
const NEW_TICKET = "10000001"
const EXISTING_TICKET = "10000002"
// Another order's claim on page 1 of the SPF list: an older ticket the filer must never take for this claim.
const OTHER = { ticket: "10000077", orderId: "100000000999", lineId: "11000000999" }
const CATEGORIES = [
  "Damaged Returns",
  "Stained Returns",
  "Box Damaged",
  "Shortage in Return",
  "Empty Box",
  "Fake Returns",
  "Partial Return",
  "Wrong Returns-Received other seller's product",
  "Wrong Returns-Received own product",
  "Used Returns",
]
const DESCRIPTION = "SYN-Team,\nWe received another seller's kurta against this return.\nRegards, SYN Return Team"

function makeEvidenceSet(rootDir: string, photos = 6, photoBytes = 512): Map<string, string[]> {
  const dir = fs.mkdtempSync(path.join(rootDir, "SYN-myntra-ev-"))
  const write = (name: string, bytes = 512) => {
    const file = path.join(dir, name)
    fs.writeFileSync(file, Buffer.alloc(bytes, 0x11))
    return file
  }
  return new Map([
    ["shipping_label", [write("SYN-label.jpg")]],
    ["product_outer_packing", Array.from({ length: photos }, (_, i) => write(`SYN-photo-${i + 1}.jpg`, photoBytes))],
    ["damaged_product_outer_packaging_video", [write("SYN-unbox.mp4", 1024)]],
  ])
}

function makeJob(accountName: "Myntra VB" | "Myntra EJ", requireApproval: boolean, overrides?: Partial<JobExecutionBundle["claim"]>): JobExecutionBundle {
  return {
    jobId: 701,
    claimId: 980,
    stage: "downloading_media",
    claimStatus: "ready_for_claim",
    marketplace: accountName,
    accountName,
    portalUrl: "https://partners.myntrainfo.com/",
    credentials: { username: "SYN-USER", password: "SYN-PASSWORD", authState: {} },
    automationMode: requireApproval ? "assisted" : "autonomous",
    requireApprovalBeforeSubmit: requireApproval,
    claim: {
      orderNumber: ORDER,
      subOrderId: LINE,
      trackingId: "SYN-SYN-MYER1",
      packetId: "SYN-PKT-MYN",
      sku: "SYN-KURTI-01",
      customerName: "SYN Customer",
      totalPrice: 422,
      packetState: "Intact",
      marketplaceIssueCode: "wrong_return",
      claimReason: "Wrong item received",
      claimTitle: "Wrong item return",
      claimDescription: DESCRIPTION.replace(/\n/g, "\r\n"),
      claimContent: "",
      remarks: "",
      returnType: "Customer Return",
      ...overrides,
    },
    evidenceFiles: [],
  }
}

type PortalOptions = {
  existing?: "list" | "search"
  otherLineClaim?: boolean
  notEligible?: boolean
  categories?: string[]
  uploadRefused?: "label" | "photos" | "video"
  /** The browser itself refuses the file for this box. */
  browserRejects?: "label" | "photos" | "video"
  /** An upload shows in its box only after this many reads (Myntra's storage is slow). */
  uploadLateReads?: number
  doubleUpload?: boolean
  declarationStuck?: boolean
  relationship?: boolean
  listNeverSearches?: boolean
  slowList?: number
  unlisted?: boolean
  listedAfter?: number
  confirmation?: string
  /** Submit opens no "Confirm Submission" box. */
  confirmMissing?: boolean
  /** Myntra answers the confirmed claim with "Failed to submit" and this reason. */
  refusal?: string
  /** The claim reaches the SPF list late, but the page opens the new ticket's own address. */
  redirectOnly?: boolean
  /** After the claim is confirmed, this many loads of the SPF list fail. */
  listLoadsFail?: number
  /** The Disputed Amount box keeps no value. */
  amountStuck?: boolean
  wrongForm?: boolean
  /** The login the portal's left menu shows; the job's saved login (SYN-USER) unless set. "" = no menu. */
  signedInAs?: string
  /** The left menu (with the login) renders only after this many reads. */
  menuLateReads?: number
  /** The claim box empties itself after this many typings (its start-up effect, live 2026-12-10). */
  boxWipes?: number
  /** The claim box answers the search with this error. */
  boxError?: string
  /** The ticket page asks for a Relationship Type first (fresh sign-in). */
  ticketRelationship?: boolean
  /** The SPF list page never shows its table (a portal outage, or an expired session's landing page). */
  spfListDown?: boolean
  /** Create New Claim opens no box. */
  createClaimMissing?: boolean
  /** Submit stays off; the form's own answer to why. */
  submitOff?: { button: "disabled"; empty: string[]; rejected: string[]; messages: string[] }
  /** The ticket page never shows the ticket: still loading inside the portal, the signed-out landing page, or a login form. */
  ticketPage?: "loading" | "landing" | "password"
}

/** A fake Partner Portal that answers the filer's scripts the way the live SPF pages did on 2026-12-08. */
function fakePartnerPortal(tmpDir: string, opts: PortalOptions = {}) {
  type Form = { orderId: string; lineId: string; category: string; description: string; amount: string; label: string[]; photos: string[]; video: string[]; declaration: boolean }
  const page = {
    url: "",
    relationship: Boolean(opts.relationship || opts.ticketRelationship),
    listValue: "",
    listSearched: "",
    readsSinceSearch: 0,
    modal: false,
    modalsOpened: 0,
    modalValue: "",
    modalTyped: 0,
    modalSearched: "",
    form: null as Form | null,
    formsOpened: 0,
    selectOpen: false,
    tagged: {} as Record<string, boolean>,
    submitted: false,
    searchesAfterSubmit: 0,
    submittedForm: null as Form | null,
    navigations: [] as string[],
    loginReads: 0,
    confirmOpen: false,
    confirmPresses: 0,
    listLoads: 0,
    refused: "",
    lateReads: 0,
  }
  const max: Record<string, number> = { label: 1, photos: 10, video: 1 }
  const claims = () => [
    OTHER,
    ...(opts.existing === "list" ? [{ ticket: EXISTING_TICKET, orderId: ORDER, lineId: LINE }] : []),
    ...(opts.otherLineClaim ? [{ ticket: "10000003", orderId: ORDER, lineId: "11000000457" }] : []),
    // A new claim can reach the list only from a later search after Submit (`listedAfter`).
    ...(page.submitted && !opts.unlisted && !opts.redirectOnly && page.searchesAfterSubmit >= (opts.listedAfter || 0) ? [{ ticket: NEW_TICKET, orderId: ORDER, lineId: LINE }] : []),
  ]
  // Page chrome around every page; its notice must never be read as this return's eligibility.
  const chrome = "FBM/PPMP/MDirect\n\nPartner Portal\n\nHome\nOrders & Returns\nPayments\nSupport\nSYN notice: claim window closed for OR/SOR/JIT partners\n\nSYN-user\n\n"
  const listHead = "Seller Protection Fund\nView Upload History\nDownload\nCreate New Claim\nPPMP\nSJIT\nOrder ID/ Return ID/ Ticket Number\nClaim Date Range\nIssue Category\nSearch\nAll Claims\nIn Review\nRejected\nApproved\nPaid\nAwaiting Seller Response\nAwaiting Agent Response\nAll Claims\n"
  const listRow = (c: { ticket: string; orderId: string; lineId: string }) =>
    `\n\nYouthnic\n\nSYN Kurti\n\nSeller SKU: SYN-SKU-1\n\n\t${c.ticket}\t${c.orderId}\t${c.lineId}\t100000000111\tWrong Returns-Received other seller's product\t02 Dec 2026\t03 Dec 2026\t\nIn Review`
  const listText = () => {
    const searched = page.listSearched && page.readsSinceSearch++ >= (opts.slowList || 0)
    const rows = searched ? claims().filter((c) => c.orderId === page.listSearched || c.ticket === page.listSearched) : claims()
    if (!rows.length) return `${chrome}${listHead}NO DATA FOUND`
    return `${chrome}${listHead}Style\tTicket Number\tOrder ID\tOrder Line ID\tReturn ID\tIssue Category\tCreated On\tUpdated On\tStatus\n${rows.map(listRow).join("")}`
  }
  const searchRows = () => {
    const ticketFor = (line: string) => claims().find((c) => c.orderId === ORDER && c.lineId === line)?.ticket ||
      (opts.existing === "search" && line === LINE ? EXISTING_TICKET : "---")
    const lines = [LINE, ...(opts.otherLineClaim ? ["11000000457"] : [])]
    return lines.map((line) => ({ line, ticket: ticketFor(line) }))
  }
  const modalText = () => {
    const base = "Create New SPF Claim\nSearch Style IDs/ Returns eligible for SPF\nBusiness Model\nPPMP\nSJIT\nOrder ID/ Return ID/ Tracking ID\nSearch\nFor delayed Return and Return not received, Please upload fileHere"
    if (!page.modalSearched) return base
    if (opts.boxError) return `${base}\n${opts.boxError}`
    if (opts.notEligible || page.modalSearched !== ORDER) {
      return `${base}\nError in fetching claim : No valid orders found /api/spf/fetchNewClaim?fetchAccio=true&id=${page.modalSearched}`
    }
    const rows = searchRows().map(({ line, ticket }) =>
      `\n\n\nYouthnic\n\nSYN Kurti\n\nSeller SKU: SYN-SKU-2\n\n\t${ticket}\t${ORDER}\t${line}\tSYN-MYEC1\t${RETURN_ID}\t27 Nov 2026, 10:51 AM\t${ticket === "---" ? "Apply Claim" : "View Claim"}`)
    return `${base}\nStyle\tTicket ID\tOrder Release ID\tOrder Line ID\tTracking Number\tReturn ID\tReturn Created Date\tAction${rows.join("")}`
  }
  const formText = (form: Form) =>
    `${chrome}New SPF Claim\nIssue Order ID/ Return ID/ Tracking ID\nYouthnic\nSYN Kurti\nSeller SKU\nSYN-SKU-2\nOrder Release Id:\n${form.orderId}\nReturn ID:\n${RETURN_ID}\nOrder Line ID:\n${form.lineId}\nReturn Created on:\n27 Nov 2026, 10:51 AM\nForward Tracking ID:\nSYN-MYEC1\nReturn Tracking ID:\nSYN-MYER1\nIssue Category *\nUpload photo proof of shipping label *\nUpload photo proof of product & outer packing. *\nUpload video proof of damaged product or outer packaging.\nAdditional Info *\nCancel\nSave Progress\nSubmit`
  const text = (): string => {
    if (page.url === myntraSpfTicketUrl(NEW_TICKET)) {
      if (opts.ticketPage === "landing") return "Myntra Partners\nLOGIN\nREGISTER\nSYN grow your business"
      if (opts.ticketPage) return `${chrome}SYN loading`
      if (page.relationship) return "OR/SOR/JIT\n\nPartner Portal\n\nSelect Relationship Type\nOR/SOR/JIT\n\nFBM/PPMP/MDirect\n\nDONE"
      return `${chrome}Seller Protection Fund\nTicket Number: ${NEW_TICKET}\nIn Review\nOrder ID: ${ORDER}`
    }
    if (page.url === MYNTRA_SPF_URL && page.relationship) {
      return "OR/SOR/JIT\n\nPartner Portal\n\nPlease select a partner from admin page.\nSelect Relationship Type\nOR/SOR/JIT\n\nFBM/PPMP/MDirect\n\nDONE"
    }
    if (page.url === MYNTRA_SPF_URL) return opts.spfListDown ? `${chrome}SYN loading` : listText()
    if (page.form) return formText(page.form) + (page.confirmOpen ? "\nConfirm Submission\nAre you sure you want to submit?" : "") + (page.refused ? `\nFailed to submit\n${page.refused}` : "")
    if (page.submitted) return `${chrome}${opts.confirmation ?? "SYN confirmation: SPF claim created successfully"}`
    return `${chrome}Business Growth Dashboard`
  }
  const ready = () => {
    const form = page.form
    return Boolean(form && form.category && form.description && form.label.length === 1 && form.photos.length >= 4 && form.declaration && (form.category !== "Partial Return" || form.amount))
  }
  const want = (script: string) => JSON.parse(script.match(/const want = ("(?:[^"\\]|\\.)*")/)?.[1] || '""') as string

  const browser = {
    profileDirectory: tmpDir,
    async connectToPage() {},
    async send() { return {} },
    async navigate(url: string) {
      page.navigations.push(url)
      if (url === MYNTRA_SPF_URL && page.confirmPresses && page.listLoads++ < (opts.listLoadsFail || 0)) throw new Error("SYN navigation timed out")
      page.url = url
      page.modal = false
      page.form = null
      page.listSearched = ""
      page.modalSearched = ""
      page.readsSinceSearch = 0
      const id = url.match(/SPF\?type=new&id=(\d+)/)?.[1]
      if (id) {
        page.formsOpened++
        page.form = { orderId: ORDER, lineId: id === RETURN_ID ? LINE : "11000000400", category: "", description: "", amount: "", label: [], photos: [], video: [], declaration: false }
      }
    },
    async evaluate(script: string) {
      if (script.includes("isPortalLoggedIn")) return true
      if (script.includes("signedInChrome")) return { href: page.url, text: text(), hasPassword: opts.ticketPage === "password" }
      if (script.includes("my:signed-in-login")) {
        page.loginReads++
        if (page.relationship || page.loginReads <= (opts.menuLateReads || 0)) return ""
        return opts.signedInAs ?? "SYN-USER"
      }
      if (script.includes('input[type="password"]')) return false
      if (script.includes("my:relationship")) {
        page.relationship = false
        page.url = "https://partners.myntrainfo.com/Dashboard?tab=overview"
        return true
      }
      if (script.includes("fk:exact-value")) {
        const value = want(script)
        if (script.includes("aui-modal-modal")) {
          if (!page.modal) return ""
          page.modalValue = page.modalTyped++ < (opts.boxWipes || 0) ? "" : value
          return value
        }
        if (script.includes("type here")) return page.form ? (page.form.description = value) : ""
        if (script.includes("Disputed Amount")) return page.form?.category === "Partial Return" && !opts.amountStuck ? (page.form.amount = value) : ""
        return page.url === MYNTRA_SPF_URL ? (page.listValue = value) : ""
      }
      if (script.includes("my:search-list")) {
        if (page.url !== MYNTRA_SPF_URL || page.modal) return false
        if (!opts.listNeverSearches) page.listSearched = page.listValue
        if (page.submitted) page.searchesAfterSubmit++
        page.readsSinceSearch = 0
        return true
      }
      // The live box keeps Search disabled while it holds no order.
      if (script.includes("my:search-modal")) return page.modal ? Boolean((page.modalSearched = page.modalValue)) : false
      if (script.includes("my:modal-text")) return page.modal ? modalText() : ""
      if (script.includes("my:apply-href")) {
        const row = page.modal && page.modalSearched === ORDER && !opts.notEligible ? searchRows().find((r) => script.includes(JSON.stringify(r.line))) : null
        return row && row.ticket === "---" ? `/SPF?type=new&id=${opts.wrongForm ? "100000000790" : RETURN_ID}` : ""
      }
      if (script.includes("Boolean(document.querySelector")) return script.includes("aui-modal-modal") ? page.modal : true
      if (script.includes("my:select-open")) return (page.selectOpen = Boolean(page.form))
      if (script.includes("my:select-pick")) {
        const option = (opts.categories || CATEGORIES).find((o) => script.includes(JSON.stringify(o)))
        if (page.form && page.selectOpen && option) page.form.category = option
        page.selectOpen = false
        return Boolean(option)
      }
      if (script.includes("my:select-value")) return page.form?.category || ""
      if (script.includes("my:upload-section")) {
        const key = script.includes("Upload photo proof of shipping label") ? "label" : script.includes("Upload video proof") ? "video" : "photos"
        if (!page.form) return -1
        page.tagged[key] = page.form[key as "label"].length < max[key]
        const shown = page.form[key as "label"].length
        // A slow upload: the newest file shows only after `uploadLateReads` reads since it was attached.
        if (opts.uploadLateReads && shown && page.lateReads < opts.uploadLateReads) {
          page.lateReads++
          return shown - 1
        }
        return shown
      }
      if (script.includes("my:upload-report")) return "SYN upload box text [https://syn.example/spf-claims/SYN_1]"
      if (script.includes("my:declaration")) {
        if (!page.form) return false
        if (script.includes("if (true &&") && !opts.declarationStuck) page.form.declaration = true
        return page.form.declaration
      }
      if (script.includes("my:field-value")) return script.includes("Disputed Amount") ? page.form?.amount || "" : page.form?.description || ""
      if (script.includes("my:submit-ready")) return !opts.submitOff && ready()
      if (script.includes("my:submit-blockers")) return opts.submitOff
      if (script.includes("my:submit-press")) {
        if (!ready()) return false
        page.confirmOpen = !opts.confirmMissing
        return true
      }
      if (script.includes("my:confirm-ready")) return page.confirmOpen
      if (script.includes("my:confirm-press")) {
        if (!page.confirmOpen) return false
        page.confirmOpen = false
        page.confirmPresses++
        if (opts.refusal) {
          page.refused = opts.refusal
          return true
        }
        page.submitted = true
        page.submittedForm = page.form
        page.form = null
        page.url = opts.unlisted || opts.confirmation ? "https://partners.myntrainfo.com/SPF?model=PPMP" : myntraSpfTicketUrl(NEW_TICKET)
        return true
      }
      if (script.includes("window.location.href")) return page.url
      if (script.includes("document.body")) return text()
      return false
    },
    async captureScreenshot(outputPath: string) {
      fs.writeFileSync(outputPath, Buffer.alloc(100))
      return outputPath
    },
    async detectCaptchaOrOtp() { return { challengeDetected: false } },
    async delay() {},
    async humanType() { return true },
    async humanClick() { return true },
    async clickByExactText(label: string) {
      if (label !== "Create New Claim" || page.url !== MYNTRA_SPF_URL || page.relationship || opts.createClaimMissing) return false
      page.modalsOpened++
      return (page.modal = true)
    },
    // The live boxes take one file per input; each upload replaces its input with a new one (or none once full).
    async setFileInputFiles(selector: string, files: string[]) {
      const key = selector.match(/data-return-app-upload="(\w+)"/)?.[1] || ""
      if (!page.form || !page.tagged[key] || opts.browserRejects === key) return false
      page.tagged[key] = false
      page.lateReads = 0
      if (opts.uploadRefused === key) return true
      for (const file of files) {
        page.form[key as "label"].push(path.basename(file))
        if (opts.doubleUpload) page.form[key as "label"].push(path.basename(file))
      }
      return true
    },
    async close() {},
  } as unknown as SupplierBrowserApi
  return { browser, page }
}

async function run(opts: PortalOptions, job: JobExecutionBundle, action: "prepare" | "submit", evidence?: (dir: string) => Map<string, string[]>, refuse?: string) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "SYN-myntra-flow-"))
  const { browser, page } = fakePartnerPortal(tmpDir, opts)
  const checkpoints: string[] = []
  const myntra = new MyntraAutomation(browser, job, (evidence || makeEvidenceSet)(tmpDir), tmpDir)
  myntra.setProgressReporter(async (checkpoint) => {
    if (checkpoint === refuse) throw new Error("SYN server refused the checkpoint")
    checkpoints.push(checkpoint)
  })
  try {
    const result = await myntra.execute(action)
    return { result, page, checkpoints, myntra }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
}

describe("MyntraAutomation on the live SPF claim flow", () => {
  it("fills the live form for Myntra VB and stops at prepared when the account needs approval", async () => {
    const { result, page, checkpoints, myntra } = await run({}, makeJob("Myntra VB", true), "prepare")
    assert.equal(myntra.marketplaceName, "Myntra VB")
    assert.equal(result.stage, "prepared")
    assert.ok(result.screenshotPath?.includes("prepared-myntra-701.png"))
    assert.ok(page.navigations.includes(`https://partners.myntrainfo.com/SPF?type=new&id=${RETURN_ID}`), "the form opens from the item's Apply Claim link")
    const form = page.form!
    assert.equal(form.category, "Wrong Returns-Received other seller's product")
    assert.match(form.description, new RegExp(`^Issue: Wrong Returns-Received other seller's product\\nOrder ID: ${ORDER}\\nOrder Line ID: ${LINE}\\n`), "the right ids, not the saved text's")
    assert.match(form.description, /Evidence attached: 1 shipping label photo, 6 product and outer packing photos and 1 video$/)
    assert.deepEqual(form.label, ["SYN-label.jpg"])
    assert.deepEqual(form.photos, ["SYN-photo-1.jpg", "SYN-photo-2.jpg", "SYN-photo-3.jpg", "SYN-photo-4.jpg", "SYN-photo-5.jpg", "SYN-photo-6.jpg"])
    assert.deepEqual(form.video, ["SYN-unbox.mp4"])
    assert.equal(form.declaration, true)
    assert.equal(page.submitted, false)
    assert.deepEqual(checkpoints, ["portal_authenticated", "category_opened", ...Array(8).fill("evidence_uploading"), "details_filled"])
  })

  it("submits for Myntra EJ and stores the new ticket read back from the SPF list, never an older one", async () => {
    const { result, page, checkpoints, myntra } = await run({}, makeJob("Myntra EJ", false), "submit")
    assert.equal(myntra.marketplaceName, "Myntra EJ")
    assert.equal(page.submitted, true)
    assert.match(page.submittedForm?.description || "", new RegExp(`Order ID: ${ORDER}\\nOrder Line ID: ${LINE}\\n`))
    assert.equal(result.stage, "completed")
    assert.equal(result.marketplaceClaimId, NEW_TICKET)
    assert.ok(checkpoints.indexOf("submitting_clicked") >= 0 && checkpoints.indexOf("submitting_clicked") < checkpoints.indexOf("ticket_extracted"))
  })

  it("records the ticket Myntra already holds for this item instead of raising a second claim", async () => {
    const { result, page } = await run({ existing: "list" }, makeJob("Myntra EJ", false), "submit")
    assert.equal(result.stage, "completed")
    assert.equal(result.checkpoint, "ticket_recovered")
    assert.equal(result.marketplaceClaimId, EXISTING_TICKET)
    assert.equal(page.modalsOpened, 0, "the SPF list's own row is enough: no claim box, no form")
    assert.equal(page.formsOpened, 0)
    assert.equal(page.submitted, false)
  })

  it("records a ticket that only the claim search shows (View Claim)", async () => {
    const { result, page } = await run({ existing: "search" }, makeJob("Myntra VB", false), "submit")
    assert.equal(result.checkpoint, "ticket_recovered")
    assert.equal(result.marketplaceClaimId, EXISTING_TICKET)
    assert.equal(page.formsOpened, 0)
  })

  it("an approval account's prepare run hands an existing ticket to a person (tickets are recorded from approved runs)", async () => {
    const { result, page } = await run({ existing: "list" }, makeJob("Myntra VB", true), "prepare")
    assert.equal(result.checkpoint, "spf_claim_exists")
    assert.match(String(result.manualActionReason), new RegExp(EXISTING_TICKET))
    assert.equal(page.submitted, false)
  })

  it("files this item when only another item of the same order has a claim", async () => {
    const { result } = await run({ otherLineClaim: true }, makeJob("Myntra EJ", false), "submit")
    assert.equal(result.stage, "completed")
    assert.equal(result.marketplaceClaimId, NEW_TICKET)
  })

  it("types the order again when the claim box empties itself just after it opens", async () => {
    const { result, page } = await run({ boxWipes: 2 }, makeJob("Myntra VB", false), "submit")
    assert.equal(result.stage, "completed")
    assert.equal(result.marketplaceClaimId, NEW_TICKET)
    assert.equal(page.modalTyped, 3, "typed until Search took it, then no more")
  })

  it("stops before any form when the claim box never takes the order, or answers with an error it quotes", async () => {
    const wiped = await run({ boxWipes: 99 }, makeJob("Myntra VB", false), "submit")
    assert.equal(wiped.result.checkpoint, "return_search_unanswered")
    assert.match(String(wiped.result.manualActionReason), /its Search button stayed off\. Nothing was filed\. Retry this claim\.$/)
    const failed = await run({ boxError: "SYN service unavailable" }, makeJob("Myntra VB", false), "submit")
    assert.equal(failed.result.checkpoint, "return_search_unanswered")
    assert.match(String(failed.result.manualActionReason), /\(Myntra showed: "SYN service unavailable"\)/)
    for (const { page } of [wiped, failed]) assert.deepEqual([page.formsOpened, page.submitted], [0, false])
  })

  it("marks a return the claim search does not offer (No valid orders found) not_eligible without opening a form", async () => {
    const { result, page } = await run({ notEligible: true }, makeJob("Myntra EJ", false), "submit")
    assert.equal(result.stage, "not_eligible")
    assert.match(String(result.manualActionReason), /No valid orders found/)
    assert.equal(page.formsOpened, 0)
  })

  it("picks FBM/PPMP/MDirect when a fresh sign-in asks for a Relationship Type, then files", async () => {
    const { result } = await run({ relationship: true }, makeJob("Myntra EJ", false), "submit")
    assert.equal(result.stage, "completed")
    assert.equal(result.marketplaceClaimId, NEW_TICKET)
  })

  it("waits for the SPF list to answer a slow search, and never files when it does not answer", async () => {
    const slow = await run({ slowList: 3 }, makeJob("Myntra EJ", false), "submit")
    assert.equal(slow.result.marketplaceClaimId, NEW_TICKET)
    const never = await run({ listNeverSearches: true }, makeJob("Myntra EJ", false), "submit")
    assert.equal(never.result.checkpoint, "spf_search_unsettled")
    assert.equal(never.page.formsOpened, 0)
    assert.equal(never.page.submitted, false)
  })

  it("sends the claim to a person when the Issue Category list lacks the mapped wording", async () => {
    const { result, page } = await run({ categories: CATEGORIES.filter((c) => !c.startsWith("Wrong Returns-Received other")) }, makeJob("Myntra EJ", false), "submit")
    assert.equal(result.checkpoint, "issue_type_missing")
    assert.equal(page.submitted, false)
  })

  it("stops when an upload box does not take a file, or shows it twice", async () => {
    for (const opts of [{ uploadRefused: "photos" as const }, { uploadRefused: "video" as const }, { doubleUpload: true }]) {
      const { result, page } = await run(opts, makeJob("Myntra EJ", false), "submit")
      assert.equal(result.checkpoint, "evidence_upload_failed", JSON.stringify(opts))
      assert.equal(page.submitted, false)
    }
  })

  it("says which box failed and what it showed, so the next stop explains itself", async () => {
    const { result } = await run({ uploadRefused: "photos" }, makeJob("Myntra VB", false), "submit")
    const rejected = await run({ browserRejects: "label" }, makeJob("Myntra VB", false), "submit")
    assert.match(rejected.result.manualActionReason || "", /label box: the browser did not take SYN-label\.jpg \(512 bytes\); it shows: SYN upload box text/)
    assert.match(result.manualActionReason || "", /did not take the evidence files \(photos box: 0 -> 0 uploads after SYN-photo-1\.jpg \(512 bytes\), expected 1; it shows: SYN upload box text \[https:\/\/syn\.example\/spf-claims\/SYN_1\]\)/)
  })

  it("waits for a photo that takes longer than 15 seconds to show (real phone photos, 2026-12-09)", async () => {
    const { result, page, checkpoints } = await run({ uploadLateReads: 40 }, makeJob("Myntra VB", false), "submit")
    assert.equal(result.stage, "completed", "40 reads (20 s) is inside the 2-minute wait")
    assert.equal(page.submittedForm?.photos.length, 6)
    // label + 6 photos + video: each one that shows renews the job lease.
    assert.equal(checkpoints.filter((c) => c === "evidence_uploading").length, 8)
  })

  it("stops when the uploads run past their 10-minute budget, so the job never outlives its lease", async (t) => {
    const realNow = Date.now.bind(Date)
    let reads = 0
    // Every upload-box read moves the clock 30 s: the budget ends partway through the photos.
    t.mock.method(Date, "now", () => realNow() + reads * 30_000)
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "SYN-myntra-budget-"))
    const { browser } = fakePartnerPortal(tmpDir, { uploadLateReads: 5 })
    const evaluate = browser.evaluate.bind(browser)
    browser.evaluate = (async (script: string) => {
      if (script.includes("my:upload-section")) reads++
      return evaluate(script)
    }) as typeof browser.evaluate
    try {
      const result = await new MyntraAutomation(browser, makeJob("Myntra VB", false), makeEvidenceSet(tmpDir), tmpDir).execute("submit")
      assert.equal(result.checkpoint, "evidence_upload_failed")
      assert.match(result.manualActionReason || "", /10-minute upload time ran out/)
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it("does not submit when the declaration cannot be ticked", async () => {
    const { result, page } = await run({ declarationStuck: true }, makeJob("Myntra EJ", false), "submit")
    assert.equal(result.checkpoint, "declaration_not_ticked")
    assert.equal(page.submitted, false)
  })

  it("says what keeps Submit off, without pressing anything or quoting an email or long number", async () => {
    const submitOff = { button: "disabled" as const, empty: ["Disputed Amount"], rejected: [], messages: ["SYN video could not be verified for syn@example.test 11000000456"] }
    const { result, page } = await run({ submitOff }, makeJob("Myntra EJ", false), "submit")
    assert.equal(result.checkpoint, "submit_disabled")
    assert.equal(result.stage, "manual_intervention_required")
    assert.ok(result.screenshotPath?.includes("submit_disabled-myntra-701.png"))
    assert.match(result.manualActionReason || "", /: empty: Disputed Amount; Myntra shows "SYN video could not be verified for <email> <number>" \(uploads showing: label 1, photos 6, video 1\)/)
    assert.equal(page.confirmOpen, false)
    assert.equal(page.submitted, false)
  })

  it("does not press Submit when the server did not record the submit step", async () => {
    const { result, page } = await run({}, makeJob("Myntra EJ", false), "prepare", undefined, "submitting_clicked")
    assert.equal(result.checkpoint, "submit_not_recorded")
    assert.equal(page.submitted, false)
  })

  it("stops without filling when the Apply Claim link opens another item's form", async () => {
    const { result, page } = await run({ wrongForm: true }, makeJob("Myntra EJ", false), "submit")
    assert.equal(result.checkpoint, "claim_form_missing")
    assert.equal(page.form?.category, "")
    assert.equal(page.submitted, false)
  })

  it("reads the new ticket when it reaches the SPF list only on a later search", async () => {
    const { result } = await run({ listedAfter: 3, confirmation: "SYN page with no ticket" }, makeJob("Myntra EJ", false), "submit")
    assert.equal(result.marketplaceClaimId, NEW_TICKET)
  })

  it("confirms Myntra's Confirm Submission box once, and a prepare run awaiting approval never opens it", async () => {
    const sent = await run({}, makeJob("Myntra VB", true), "submit")
    assert.equal(sent.result.stage, "completed")
    assert.equal(sent.page.confirmPresses, 1)
    const waiting = await run({}, makeJob("Myntra VB", true), "prepare")
    assert.equal(waiting.result.stage, "prepared")
    assert.equal(waiting.page.confirmOpen, false)
    assert.equal(waiting.page.confirmPresses, 0)
  })

  it("files nothing and records no submit when the confirmation box does not open (claim 824, 2026-12-10)", async () => {
    const { result, page, checkpoints } = await run({ confirmMissing: true }, makeJob("Myntra EJ", false), "submit")
    assert.equal(result.checkpoint, "submit_confirm_missing")
    assert.match(result.manualActionReason || "", /Nothing was submitted; retry this claim/)
    assert.equal(page.submitted, false)
    assert.equal(checkpoints.includes("submitting_clicked"), false)
  })

  it("quotes Myntra's own reason when it refuses the claim, never the form's small print", async () => {
    const { result, page } = await run({ refusal: "SYN order is past its claim date" }, makeJob("Myntra VB", true), "submit")
    assert.equal(result.checkpoint, "submit_refused")
    assert.match(result.manualActionReason || "", /Myntra showed: "Failed to submit \| SYN order is past its claim date"/)
    assert.equal(page.submitted, false)
  })

  it("takes the new ticket from the page Myntra opens when the SPF list is late or does not load", async () => {
    const late = await run({ redirectOnly: true }, makeJob("Myntra VB", true), "submit")
    assert.equal(late.result.marketplaceClaimId, NEW_TICKET)
    const down = await run({ redirectOnly: true, listLoadsFail: 99 }, makeJob("Myntra VB", true), "submit")
    assert.equal(down.result.marketplaceClaimId, NEW_TICKET, "a page that does not load never loses a raised ticket")
    const blip = await run({ listLoadsFail: 1 }, makeJob("Myntra VB", true), "submit")
    assert.equal(blip.result.marketplaceClaimId, NEW_TICKET)
    const unknown = await run({ unlisted: true, listLoadsFail: 99 }, makeJob("Myntra VB", true), "submit")
    assert.equal(unknown.result.checkpoint, "ticket_id_missing", "kept for a person, not a crash")
  })

  it("never records a ticket that Myntra names while refusing, and says when the list could not be read", async () => {
    const named = await run({ refusal: "SYN a claim is already open for this order. Ticket Number: 10000088" }, makeJob("Myntra EJ", false), "submit")
    assert.equal(named.result.checkpoint, "submit_refused")
    assert.equal(named.result.marketplaceClaimId, undefined)
    assert.match(named.result.manualActionReason || "", /10000088.*shows no ticket for it/)
    const unread = await run({ refusal: "SYN service unavailable", listLoadsFail: 99 }, makeJob("Myntra EJ", false), "submit")
    assert.match(unread.result.manualActionReason || "", /could not be read, so it is not known whether Myntra kept the claim/)
  })

  it("a retry after a Submit whose ticket never showed finds it by lookup and files nothing again", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "SYN-myntra-retry-"))
    const opts: PortalOptions = { unlisted: true }
    // One portal for both runs: the retry must find the first run's own claim.
    const { browser, page } = fakePartnerPortal(tmpDir, opts)
    const file = () => new MyntraAutomation(browser, makeJob("Myntra EJ", false), makeEvidenceSet(tmpDir), tmpDir).execute("submit")
    try {
      assert.equal((await file()).checkpoint, "ticket_id_missing")
      assert.equal(page.submitted, true)
      opts.unlisted = false
      const retry = await file()
      assert.equal(retry.checkpoint, "ticket_recovered")
      assert.equal(retry.marketplaceClaimId, NEW_TICKET)
      assert.equal(page.confirmPresses, 1, "the claim was sent once")
      assert.equal(page.formsOpened, 1, "and the retry opened no second form")
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it("files a Partial Return with the order line's Disputed Amount, for both accounts", async () => {
    for (const [account, amount, parts] of [["Myntra VB", "150", "SYN-Dupatta x1"], ["Myntra EJ", "350", "SYN-Top + Dupatta x1"], ["Myntra EJ", "700", "SYN-Top + Dupatta x2"]] as const) {
      const job = makeJob(account, false, { marketplaceIssueCode: "missing_items", partialReturn: { amount, parts, problem: "" } })
      const { result, page } = await run({}, job, "submit")
      assert.equal(result.stage, "completed", `${account} ${parts}: ${result.manualActionReason}`)
      assert.equal(page.submittedForm?.category, "Partial Return")
      assert.equal(page.submittedForm?.amount, amount)
      assert.ok(page.submittedForm?.description.includes(`Missing from the set: ${parts}\nDisputed amount: Rs ${amount}\n`))
    }
    const stuck = await run({ amountStuck: true }, makeJob("Myntra VB", false, { marketplaceIssueCode: "missing_items", partialReturn: { amount: "150", parts: "SYN-Dupatta x1", problem: "" } }), "submit")
    assert.equal(stuck.result.checkpoint, "disputed_amount_not_taken")
    assert.equal(stuck.page.submitted, false)
  })

  it("falls back to the ticket Myntra names after Submit, and asks a person when there is none", async () => {
    const named = await run({ unlisted: true, confirmation: "Claim raised successfully. Ticket Number: 10000009" }, makeJob("Myntra EJ", false), "submit")
    assert.equal(named.result.marketplaceClaimId, "10000009")
    const silent = await run({ unlisted: true }, makeJob("Myntra EJ", false), "submit")
    assert.equal(silent.page.submitted, true)
    assert.equal(silent.result.checkpoint, "ticket_id_missing")
    assert.match(String(silent.result.manualActionReason), /created successfully/, "Myntra's own words are kept for the person")
  })

  it("stops before opening the portal for claims the form cannot take from this job", async () => {
    const cases: Array<[Partial<JobExecutionBundle["claim"]>, string, ((dir: string) => Map<string, string[]>)?]> = [
      [{ marketplaceIssueCode: "wrong_return_own_product" }, "issue_needs_details"],
      [{ marketplaceIssueCode: "missing_items" }, "disputed_amount_missing"],
      [{ marketplaceIssueCode: "missing_items", partialReturn: { amount: "", parts: "SYN-Dupatta x1", problem: "SYN no amount is set for Dupatta." } }, "disputed_amount_missing"],
      [{ marketplaceIssueCode: "missing_items", partialReturn: { amount: "0", parts: "SYN-Dupatta x1", problem: "" } }, "disputed_amount_missing"],
      [{ marketplaceIssueCode: "SYN-unknown" }, "issue_type_unmapped"],
      [{ subOrderId: "SYN-1" }, "order_ids_unclear"],
      [{}, "evidence_missing", (dir) => makeEvidenceSet(dir, 3)],
      [{}, "evidence_too_large", (dir) => makeEvidenceSet(dir, 4, 3 * 1024 * 1024 + 1)],
    ]
    for (const [claim, checkpoint, evidence] of cases) {
      const { result, page } = await run({}, makeJob("Myntra EJ", false, claim), "submit", evidence)
      assert.equal(result.checkpoint, checkpoint, JSON.stringify(claim))
      assert.equal(page.navigations.length, 0, "the portal is not opened")
    }
  })

  it("never files in the other Myntra account: a window signed in to another login stops before any claim box opens", async () => {
    const { result, page } = await run({ signedInAs: "SYN-OTHER-ACCOUNT@example.test" }, makeJob("Myntra EJ", false), "submit")
    assert.equal(result.stage, "manual_intervention_required")
    assert.equal(result.checkpoint, "wrong_myntra_account")
    assert.equal(result.loginRequired, true, "the panel is held like an ended session, so its claims wait instead of going to manual one by one")
    assert.match(result.manualActionReason || "", /Myntra EJ window is signed in to another Myntra account \(SY…@example\.test\).*Nothing was filed/)
    assert.equal(page.modalsOpened, 0, "Create New Claim is never opened")
    assert.equal(page.formsOpened, 0)
    assert.equal(page.submitted, false)
  })

  it("stops when the signed-in login cannot be read, and files when it matches without case", async () => {
    const unread = await run({ signedInAs: "" }, makeJob("Myntra VB", false), "submit")
    assert.equal(unread.result.checkpoint, "wrong_myntra_account")
    assert.match(unread.result.manualActionReason || "", /Could not read which Myntra account the Myntra VB window is signed in to/)
    assert.equal(unread.result.loginRequired, undefined, "an unreadable page stops only this claim")
    assert.equal(unread.page.modalsOpened, 0)
    const matched = await run({ signedInAs: " syn-user " }, makeJob("Myntra VB", false), "submit")
    assert.equal(matched.result.stage, "completed")
    assert.equal(matched.result.marketplaceClaimId, NEW_TICKET)
  })

  it("waits a few seconds for the menu that shows the login before deciding", async () => {
    const late = await run({ menuLateReads: 3 }, makeJob("Myntra EJ", false), "submit")
    assert.equal(late.result.stage, "completed", "a menu that renders late is not a wrong account")
    const never = await run({ menuLateReads: 99 }, makeJob("Myntra EJ", false), "submit")
    assert.equal(never.result.checkpoint, "wrong_myntra_account")
    assert.equal(never.page.loginReads, 6, "read for about 5 seconds, then stopped")
  })

  it("a page that would not work before Submit is queued again on an unapproved run, and goes to a person on an approved one", async () => {
    const cases: Array<[PortalOptions, string, boolean]> = [
      [{ spfListDown: true }, "spf_page_unreadable", false],
      [{ listNeverSearches: true }, "spf_search_unsettled", true],
      [{ createClaimMissing: true }, "create_claim_missing", false],
      [{ boxWipes: 99 }, "return_search_unanswered", false],
      [{ uploadRefused: "photos" }, "evidence_upload_failed", false],
    ]
    for (const [opts, checkpoint, portalDown] of cases) {
      const auto = await run(opts, makeJob("Myntra VB", false), "prepare")
      assert.deepEqual([auto.result.checkpoint, auto.result.stage, auto.result.portalDown], [checkpoint, "failed", portalDown || undefined])
      assert.match(auto.result.manualActionReason || "", /The claim is tried again shortly\.$/, checkpoint)
      const approved = await run(opts, makeJob("Myntra VB", true), "submit")
      assert.deepEqual([approved.result.checkpoint, approved.result.stage, approved.result.portalDown], [checkpoint, "manual_intervention_required", portalDown || undefined])
      assert.match(approved.result.manualActionReason || "", /Retry this claim\.$/, checkpoint)
      for (const { page, checkpoints } of [auto, approved]) {
        assert.deepEqual([page.submitted, page.confirmPresses, checkpoints.includes("submitting_clicked")], [false, 0, false], checkpoint)
      }
    }
  })

  it("does not record a ticket another account's list shows for this order", async () => {
    const { result, page } = await run({ existing: "list", signedInAs: "SYN-OTHER-ACCOUNT@example.test" }, makeJob("Myntra VB", false), "submit")
    assert.equal(result.checkpoint, "wrong_myntra_account")
    assert.equal(result.marketplaceClaimId, undefined)
    assert.equal(page.submitted, false)
  })
})

describe("MyntraAutomation ticket status", () => {
  async function check(opts: PortalOptions, job = makeJob("Myntra VB", false)) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "SYN-myntra-ticket-"))
    const { browser, page } = fakePartnerPortal(tmpDir, opts)
    try {
      const result = await new MyntraAutomation(browser, job, new Map(), tmpDir).checkClaimStatus(NEW_TICKET)
      assert.ok(result.supported, "Myntra reads its own tickets")
      return { result: result as Extract<ClaimStatusCheckResult, { supported: true }>, page }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  }

  it("reads the status from the ticket's own page", async () => {
    const { result } = await check({})
    assert.equal(result.statusText, "In Review")
  })

  it("picks the Relationship Type a fresh sign-in asks for, then reads the ticket", async () => {
    const { result, page } = await check({ ticketRelationship: true })
    assert.equal(result.statusText, "In Review")
    assert.equal(result.loginRequired, undefined, "a fresh sign-in is not an expired session")
    assert.equal(page.navigations.filter((url) => url === myntraSpfTicketUrl(NEW_TICKET)).length, 2, "opened again after the choice")
  })

  it("reports no status when the window is signed in to the other Myntra account", async () => {
    const { result } = await check({ signedInAs: "SYN-OTHER-ACCOUNT@example.test" })
    assert.equal(result.statusText, "")
    assert.equal(result.loginRequired, true, "held like an ended session, never counted as a failed check")
    assert.match(result.note || "", /signed in to another Myntra account/)
  })

  it("a ticket page that does not load after a good sign-in is read again later; only a signed-out page holds the panel", async () => {
    const slow = await check({ ticketPage: "loading" })
    assert.equal(slow.result.statusText, "")
    assert.equal(slow.result.loginRequired, undefined, "a slow page is not an expired session")
    assert.equal(slow.result.note, `Myntra VB ticket ${NEW_TICKET} page did not load; checked again next time.`)
    for (const signedOut of ["landing", "password"] as const) {
      const { result } = await check({ ticketPage: signedOut })
      assert.equal(result.loginRequired, true, signedOut)
      assert.match(result.note || "", /Myntra VB session expired/, signedOut)
    }
  })

  it("still reads when the saved login is not known to this engine yet (read-only)", async () => {
    const job = makeJob("Myntra VB", false)
    job.credentials = { username: "", password: "", authState: {} }
    const { result } = await check({ signedInAs: "SYN-OTHER-ACCOUNT@example.test" }, job)
    assert.equal(result.statusText, "In Review")
  })
})
