import { describe, it } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import type { JobExecutionBundle } from "./src/agent-client.js"
import type { SupplierBrowserApi } from "./src/browser-adapter.js"
import { MYNTRA_SPF_URL, MyntraAutomation } from "./src/marketplaces/myntra.js"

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
  doubleUpload?: boolean
  declarationStuck?: boolean
  relationship?: boolean
  listNeverSearches?: boolean
  slowList?: number
  unlisted?: boolean
  listedAfter?: number
  confirmation?: string
  wrongForm?: boolean
}

/** A fake Partner Portal that answers the filer's scripts the way the live SPF pages did on 2026-12-08. */
function fakePartnerPortal(tmpDir: string, opts: PortalOptions = {}) {
  type Form = { orderId: string; lineId: string; category: string; description: string; label: string[]; photos: string[]; video: string[]; declaration: boolean }
  const page = {
    url: "",
    relationship: Boolean(opts.relationship),
    listValue: "",
    listSearched: "",
    readsSinceSearch: 0,
    modal: false,
    modalsOpened: 0,
    modalValue: "",
    modalSearched: "",
    form: null as Form | null,
    formsOpened: 0,
    selectOpen: false,
    tagged: {} as Record<string, boolean>,
    submitted: false,
    searchesAfterSubmit: 0,
    submittedForm: null as Form | null,
    navigations: [] as string[],
  }
  const max: Record<string, number> = { label: 1, photos: 10, video: 1 }
  const claims = () => [
    OTHER,
    ...(opts.existing === "list" ? [{ ticket: EXISTING_TICKET, orderId: ORDER, lineId: LINE }] : []),
    ...(opts.otherLineClaim ? [{ ticket: "10000003", orderId: ORDER, lineId: "11000000457" }] : []),
    // A new claim can reach the list only from a later search after Submit (`listedAfter`).
    ...(page.submitted && !opts.unlisted && page.searchesAfterSubmit >= (opts.listedAfter || 0) ? [{ ticket: NEW_TICKET, orderId: ORDER, lineId: LINE }] : []),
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
    if (page.url === MYNTRA_SPF_URL && page.relationship) {
      return "OR/SOR/JIT\n\nPartner Portal\n\nPlease select a partner from admin page.\nSelect Relationship Type\nOR/SOR/JIT\n\nFBM/PPMP/MDirect\n\nDONE"
    }
    if (page.url === MYNTRA_SPF_URL) return listText()
    if (page.form) return formText(page.form)
    if (page.submitted) return `${chrome}${opts.confirmation ?? "SYN confirmation: SPF claim created successfully"}`
    return `${chrome}Business Growth Dashboard`
  }
  const ready = () => {
    const form = page.form
    return Boolean(form && form.category && form.description && form.label.length === 1 && form.photos.length >= 4 && form.declaration)
  }
  const want = (script: string) => JSON.parse(script.match(/const want = ("(?:[^"\\]|\\.)*")/)?.[1] || '""') as string

  const browser = {
    profileDirectory: tmpDir,
    async connectToPage() {},
    async send() { return {} },
    async navigate(url: string) {
      page.navigations.push(url)
      page.url = url
      page.modal = false
      page.form = null
      page.listSearched = ""
      page.modalSearched = ""
      page.readsSinceSearch = 0
      const id = url.match(/SPF\?type=new&id=(\d+)/)?.[1]
      if (id) {
        page.formsOpened++
        page.form = { orderId: ORDER, lineId: id === RETURN_ID ? LINE : "11000000400", category: "", description: "", label: [], photos: [], video: [], declaration: false }
      }
    },
    async evaluate(script: string) {
      if (script.includes("isPortalLoggedIn")) return true
      if (script.includes('input[type="password"]')) return false
      if (script.includes("my:relationship")) {
        page.relationship = false
        page.url = "https://partners.myntrainfo.com/Dashboard?tab=overview"
        return true
      }
      if (script.includes("fk:exact-value")) {
        const value = want(script)
        if (script.includes("aui-modal-modal")) return page.modal ? (page.modalValue = value) : ""
        if (script.includes("type here")) return page.form ? (page.form.description = value) : ""
        return page.url === MYNTRA_SPF_URL ? (page.listValue = value) : ""
      }
      if (script.includes("my:search-list")) {
        if (page.url !== MYNTRA_SPF_URL || page.modal) return false
        if (!opts.listNeverSearches) page.listSearched = page.listValue
        if (page.submitted) page.searchesAfterSubmit++
        page.readsSinceSearch = 0
        return true
      }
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
        return page.form[key as "label"].length
      }
      if (script.includes("my:declaration")) {
        if (!page.form) return false
        if (script.includes("if (true &&") && !opts.declarationStuck) page.form.declaration = true
        return page.form.declaration
      }
      if (script.includes("my:submit-ready")) return ready()
      if (script.includes("my:submit-press")) {
        if (!ready()) return false
        page.submitted = true
        page.submittedForm = page.form
        page.form = null
        page.url = "https://partners.myntrainfo.com/SPF?model=PPMP"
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
      if (label !== "Create New Claim" || page.url !== MYNTRA_SPF_URL || page.relationship) return false
      page.modalsOpened++
      return (page.modal = true)
    },
    // The live boxes take one file per input; each upload replaces its input with a new one (or none once full).
    async setFileInputFiles(selector: string, files: string[]) {
      const key = selector.match(/data-return-app-upload="(\w+)"/)?.[1] || ""
      if (!page.form || !page.tagged[key]) return false
      page.tagged[key] = false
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
    assert.equal(form.description, DESCRIPTION, "the claim text exactly, with Windows line breaks normalised")
    assert.deepEqual(form.label, ["SYN-label.jpg"])
    assert.deepEqual(form.photos, ["SYN-photo-1.jpg", "SYN-photo-2.jpg", "SYN-photo-3.jpg", "SYN-photo-4.jpg", "SYN-photo-5.jpg", "SYN-photo-6.jpg"])
    assert.deepEqual(form.video, ["SYN-unbox.mp4"])
    assert.equal(form.declaration, true)
    assert.equal(page.submitted, false)
    assert.deepEqual(checkpoints, ["portal_authenticated", "category_opened", "details_filled"])
  })

  it("submits for Myntra EJ and stores the new ticket read back from the SPF list, never an older one", async () => {
    const { result, page, checkpoints, myntra } = await run({}, makeJob("Myntra EJ", false), "submit")
    assert.equal(myntra.marketplaceName, "Myntra EJ")
    assert.equal(page.submitted, true)
    assert.equal(page.submittedForm?.description, DESCRIPTION)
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

  it("does not submit when the declaration cannot be ticked", async () => {
    const { result, page } = await run({ declarationStuck: true }, makeJob("Myntra EJ", false), "submit")
    assert.equal(result.checkpoint, "declaration_not_ticked")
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
      [{ marketplaceIssueCode: "missing_items" }, "issue_needs_details"],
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
})
