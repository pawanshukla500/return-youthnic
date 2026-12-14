import { after, describe, it } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import type { JobExecutionBundle } from "./src/agent-client.js"
import type { SupplierBrowserApi } from "./src/browser-adapter.js"
import { Window } from "happy-dom"
import { exactValueScript, FlipkartAutomation, flipkartSpfClaimUrl, pressEnterScript, selectScript, spfSearchAppliedScript } from "./src/marketplaces/flipkart.js"
import { manualStopTaskTitle } from "./src/job-progress.js"

// Every temp folder a case makes is removed once the file's tests end.
const tempDirs: string[] = []
const tempDir = (prefix: string): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}
after(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true })
})

const ITEM_ID = "338582940046707100"
const TRACKING = "SYN-FMPR0965034498"
const NEW_CLAIM_ID = "20261205101500123456789"
// The ticket ID: Flipkart's first message on the claim says "Incident ID: IN" + 20 digits (live 2026-12-08).
const INCIDENT_ID = "IN26120510150012345678"
const MAIN_PRODUCT_TYPES = [
  "One of the components was missing from product",
  "I received a damaged product",
  "Product was missing from the received return",
  "I received a wrong product",
  "I received a used product",
]

function makeEvidenceSet(rootDir: string, photos = 6): Map<string, string[]> {
  const dir = fs.mkdtempSync(path.join(rootDir, "SYN-flipkart-ev-"))
  const write = (name: string) => {
    const file = path.join(dir, name)
    fs.writeFileSync(file, Buffer.alloc(512, 0x11))
    return file
  }
  return new Map([
    ["product_images", Array.from({ length: photos }, (_, i) => write(`SYN-item-${i + 1}.jpg`))],
    ["reverse_waybill", [write("SYN-waybill.jpg")]],
  ])
}

function makeBundle(overrides?: Partial<JobExecutionBundle["claim"]>, requireApproval = true): JobExecutionBundle {
  return {
    jobId: 501,
    claimId: 901,
    stage: "downloading_media",
    claimStatus: "ready_for_claim",
    marketplace: "Flipkart",
    accountName: "Flipkart",
    portalUrl: "https://seller.flipkart.com/index.html#dashboard/returns-v2",
    credentials: { username: "SYN-USER", password: "SYN-PASSWORD", authState: {} },
    automationMode: "assisted",
    requireApprovalBeforeSubmit: requireApproval,
    claim: {
      orderNumber: "SYN-OD338582940046707100",
      subOrderId: ITEM_ID,
      trackingId: "SYN-FMPR0965034498",
      packetId: "SYN-PKT-FLIP",
      sku: "SYN-SKU-01",
      customerName: "SYN Customer",
      totalPrice: 1299,
      packetState: "Intact",
      marketplaceIssueCode: "wrong_return",
      claimReason: "Wrong item received",
      claimTitle: "Wrong item return",
      claimDescription: "SYN-Team, we received an incorrect product against this return.",
      claimContent: "",
      remarks: "",
      returnType: "Customer Return",
      ...overrides,
    },
    evidenceFiles: [],
  }
}

/** A fake Seller Hub that answers the bot's scripts the way the live SPF Claims page and claim panel did on 2026-12-05. */
type ExistingClaim = { status?: string; itemId?: string }
const BUCKET_INDEX: Record<string, number> = { SELLER_PENDING: 0, PROCESSING: 1, APPROVED: 2, AUTO_CLOSE: 3, REJECTED: 4 }

function fakeSellerHub(
  tmpDir: string,
  opts: { existingClaim?: boolean | ExistingClaim; eligible?: boolean; eligibleQty?: number; types?: string[]; slowCounts?: number; safety?: boolean; stuckPanel?: boolean; unlisted?: boolean; noConfirmation?: boolean; searchNeverApplies?: boolean; slowSafety?: boolean; lateKeystroke?: boolean; firstFindEmpty?: boolean; spfMissing?: boolean; spfMissingUntilReload?: boolean; hangAfterReload?: boolean; reloginThrows?: boolean; sessionEnds?: boolean; noIncident?: boolean; incidentOnFreshOpen?: number; noCounts?: boolean; panelClaimId?: string; panelItemId?: string } = {},
) {
  const page = {
    searched: "",
    reloads: 0,
    findValue: "",
    finds: 0,
    drawer: false,
    packetFound: false,
    picked: false,
    form: false,
    values: {} as Record<string, string>,
    description: "",
    uploads: { label: [] as string[], evidence: [] as string[] },
    submitted: false,
    submittedDescription: "",
    success: false,
    raiseClicks: 0,
    readsSinceSearch: 0,
    listStatus: "PROCESSING",
    detailsId: "",
    detailsOpened: 0,
    quantity: 1,
    safetyRead: false,
    safetyReads: 0,
    elapsedMs: 0,
    formOpenedAtMs: 0,
    loginChecks: 0,
    visits: [] as string[],
    freshPanelOpens: 0,
  }
  const eligibleQty = opts.eligible === false ? 0 : opts.eligibleQty ?? 1
  const existing: ExistingClaim | null = opts.existingClaim ? { status: "PROCESSING", itemId: ITEM_ID, ...(opts.existingClaim === true ? {} : opts.existingClaim) } : null
  const claimOnFlipkart = (): ExistingClaim | null => existing || (page.submitted && !opts.unlisted ? { status: "PROCESSING", itemId: ITEM_ID } : null)
  const counts = (held: ExistingClaim | null) =>
    ["Awaiting your Response", "Processing", "Approved", "Closed for No Response", "Not Approved"]
      .map((label, index) => `${held && BUCKET_INDEX[held.status || "PROCESSING"] === index ? 1 : 0}\n${label}\n`)
      .join("")
  // Menus and Setu AI suggestions come first on the live page, the claim panel last.
  const chrome = "Orders\nPayments\nSetu AI\nWhich orders are in transit?\n"
  const text = (): string => {
    if (page.drawer && page.success) return `${chrome}Raise New SPF Claim\nClaim Submitted Successfully\nRaise a New Claim`
    if (page.drawer && page.findValue && !page.packetFound && !page.form) return `${chrome}Raise New SPF Claim\nNo Return Packets Found`
    if (page.drawer && page.packetFound && !page.form) {
      return `${chrome}Raise New SPF Claim\n1 Return Packet Found\nTracking ID:\nSYN-FMPR0965034498\nSelect an affected product\nSYN Kurta Set\nItem ID: ${ITEM_ID}\n${eligibleQty}/${Math.max(eligibleQty, 1)} Eligible\nProceed to Raise Claim`
    }
    if (page.drawer) return `${chrome}Raise New SPF Claim\nFind Return with Tracking ID / Order ID / Item ID`
    if (opts.noCounts) return `${chrome}SPF Claims\n`
    const unsearched = "SPF Claims\n3\nAwaiting your Response\n20\nProcessing\n0\nApproved\n0\nClosed for No Response\n0\nNot Approved\n"
    if (!page.searched || page.readsSinceSearch++ < (opts.slowCounts || 0)) return unsearched
    // Flipkart answers for exactly the searched text (the tracking ID or the Claim ID): a mistyped one has no claims.
    const held = page.searched === TRACKING || page.searched === NEW_CLAIM_ID ? claimOnFlipkart() : null
    // The list under the cards shows only the selected status bucket's rows.
    const row = held && held.status === page.listStatus
      ? `Product Details:\nSYN Set\nClaim ID:\n${NEW_CLAIM_ID}\nStatus:\nIn Processing\nItem ID:\n${held.itemId}`
      : "No requests available"
    // The Claim Details panel (opened by the URL's claim_id) ends with the conversation, Flipkart's message first.
    const panel = held && page.detailsId === NEW_CLAIM_ID
      ? `\nClaim Details\nIn Processing\nSYN Set\nClaim ID\n${opts.panelClaimId || NEW_CLAIM_ID}\nOrder Item ID\n${opts.panelItemId || held.itemId}\nConversations\nDear Seller,\n${opts.noIncident || page.freshPanelOpens < (opts.incidentOnFreshOpen || 0) ? "" : `Incident ID: ${INCIDENT_ID}\n`}We have received your claim.`
      : ""
    return `SPF Claims\n${counts(held)}${row}${panel}`
  }
  const browser = {
    profileDirectory: tmpDir,
    async connectToPage() {},
    async send() { return {} },
    async navigate(url: string) {
      // The login check after a reload meets a page that will not load (CDP: the page's context is gone mid-load).
      if (opts.reloginThrows && page.reloads > 0) throw new Error("Execution context was destroyed.")
      // The SPF page carries its search and status filter in the URL query.
      const query = JSON.parse(decodeURIComponent(String(url).split("?query=")[1] || "%7B%7D"))
      page.searched = query.filter?.search || ""
      page.listStatus = query.filter?.status || "PROCESSING"
      page.detailsId = query.claim?.claim_id || ""
      if (page.detailsId) page.detailsOpened++
      // Hash routing: opening the address already shown fetches nothing, so only a panel opened from elsewhere is fresh.
      if (page.detailsId && url !== page.visits.at(-1)) page.freshPanelOpens++
      page.visits.push(url)
      page.readsSinceSearch = 0
      // Like the live Seller Hub: a page change leaves an open claim panel (and its form) open.
    },
    async evaluate(script: string) {
      if (script.includes("location.reload()")) return Boolean(++page.reloads)
      // A reloaded page that never finishes loading: every page read times out (Electron waits for the load).
      if (opts.hangAfterReload && page.reloads > 0) throw new Error("Page evaluate timed out after 20s.")
      // sessionEnds: signed in for the first check only, as when the session ends during a claim.
      if (script.includes("isPortalLoggedIn")) return !opts.sessionEnds || page.loginChecks++ === 0
      if (script.includes('input[type="password"]')) return false
      if (script.includes("fk:search-applied")) return Boolean(page.searched) && !opts.searchNeverApplies
      if (script.includes("fk:close-panel")) {
        if (!page.drawer) return true
        // The panel's Close button throws its form away.
        if (!opts.stuckPanel) Object.assign(page, { drawer: false, packetFound: false, picked: false, form: false, success: false, values: {}, description: "", uploads: { label: [], evidence: [] } })
        return false
      }
      if (script.includes("fk:press-enter")) {
        // The script sets the box to exactly what it was asked to search before pressing Enter.
        const want = JSON.parse(script.match(/const want = ("[^"]*")/)?.[1] || '""')
        if (!page.drawer) page.searched = want
        else {
          page.findValue = want
          page.finds++
          page.packetFound = want === TRACKING && !(opts.firstFindEmpty && page.finds === 1)
        }
        return true
      }
      if (script.includes("fk:return-cards")) {
        return [{ text: `SYN Kurta Set\nItem ID: ${ITEM_ID}\n${eligibleQty}/${Math.max(eligibleQty, 1)} Eligible`, disabled: false }]
      }
      if (script.includes("fk:pick-return")) return (page.picked = true)
      if (script.includes("fk:select-open")) return page.form
      if (script.includes("fk:select-pick")) {
        const field = script.includes("Issue Area of Affected Item") ? "area" : "type"
        const list = field === "area" ? ["Main Product", "Packaging"] : opts.types || MAIN_PRODUCT_TYPES
        const option = list.find((o) => script.includes(JSON.stringify(o)))
        if (option) page.values[field] = option
        return Boolean(option)
      }
      if (script.includes("fk:select-value")) return page.values[script.includes("Issue Area of Affected Item") ? "area" : "type"] || ""
      if (script.includes("fk:exact-value")) {
        // The script sets the box to exactly the claim text, then the page shows what it holds.
        page.description = JSON.parse(script.match(/const want = ("(?:[^"\\]|\\.)*")/)?.[1] || '""')
        return page.description
      }
      if (script.includes("fk:safety")) {
        page.safetyRead = true
        // The live section is missing until about 3 s after the form opens (first reads on the warehouse PC were empty).
        page.safetyReads++
        if (opts.slowSafety && page.elapsedMs - page.formOpenedAtMs < 3000) return []
        return opts.safety === false ? [] : [
          { name: "Open Box Delivery", status: "Verification Failed", reason: "Item is different from what is shown in product images." },
          { name: "Flyer ID", status: "Verification Successful", reason: "" },
        ]
      }
      if (script.includes("fk:quantity")) {
        // The live stepper: + and - are disabled at the eligible count and at 1.
        if (/const button = 1 > 0/.test(script) && page.quantity < eligibleQty) page.quantity++
        if (/const button = -1 > 0/.test(script) && page.quantity > 1) page.quantity--
        return page.form ? page.quantity : -1
      }
      if (script.includes("fk:upload-section")) {
        const list = page.uploads[script.includes("Upload Shipping Label") ? "label" : "evidence"]
        const shown = list.length
        const keep = Number(script.match(/if \((-?\d+) >= 0\)/)?.[1] ?? -1)
        if (keep >= 0) list.splice(keep)
        return shown
      }
      if (script.includes("fk:submit-ready")) return page.uploads.label.length === 1 && page.uploads.evidence.length >= 3 && Boolean(page.description)
      if (script.includes("isSubmitText")) {
        // Live 2026-12-07: the panel stays open and says "Claim Submitted Successfully", with no Claim ID.
        page.submitted = true
        page.submittedDescription = page.description
        page.form = false
        page.success = !opts.noConfirmation
        page.drawer = page.success
        return true
      }
      if (script.includes("Boolean(document.querySelector")) {
        // The SPF search box stays in the page behind an open panel, as on the live page.
        if (script.includes("Search by Tracking ID")) return !opts.spfMissing && (!opts.spfMissingUntilReload || page.reloads > 0)
        if (script.includes("Eg. FM")) return page.drawer
        if (script.includes("Describe the specific issue")) return page.form
        return true
      }
      if (script.includes("window.location.href")) return "https://seller.flipkart.com/index.html#dashboard/payments/spf"
      if (script.includes("document.body")) return text()
      return false
    },
    async captureScreenshot(outputPath: string) {
      fs.writeFileSync(outputPath, Buffer.alloc(100))
      return outputPath
    },
    async detectCaptchaOrOtp() { return { challengeDetected: false } },
    async delay(ms = 0) { page.elapsedMs += ms },
    async humanType(selector: string, value: string) {
      // A late real keystroke from the desktop browser can leave one extra character in a typed box (2026-12-08).
      const typed = opts.lateKeystroke ? value + value.slice(-1) : value
      // An open claim panel keeps the focus, so text meant for the SPF search lands in its description.
      if (selector.includes("Search by Tracking ID") && page.form) page.description += value
      else if (selector.includes("Search by Tracking ID")) page.searched = typed
      if (selector.includes("Eg. FM")) page.findValue = typed
      if (selector.includes("Describe the specific issue")) page.description = typed
      return true
    },
    async humanClick() { return true },
    async clickByExactText(label: string) {
      if (label === "Raise New Claim") return Boolean(++page.raiseClicks)
      if (label === "Issue(s) with a received return packet") return (page.drawer = page.raiseClicks > 0)
      if (label === "Proceed to Raise Claim") {
        page.formOpenedAtMs = page.elapsedMs
        return (page.form = page.picked)
      }
      return false
    },
    // Like the live form under the desktop browser's upload: three copies per file, the label box holds 1, evidence 5.
    async setFileInputFiles(selector: string, files: string[]) {
      const key = selector.includes('"label"') ? "label" : "evidence"
      for (let copy = 0; copy < 3; copy++) {
        for (const file of files) if (page.uploads[key].length < (key === "label" ? 1 : 5)) page.uploads[key].push(path.basename(file))
      }
      return true
    },
    async close() {},
  } as unknown as SupplierBrowserApi
  return { browser, page }
}

describe("FlipkartAutomation execution flow (live Raise New SPF Claim form)", () => {
  it("fills the live form and stops at prepared when the account needs approval", async () => {
    const tmpDir = tempDir("SYN-fk-test-")
    const { browser, page } = fakeSellerHub(tmpDir)
    const checkpoints: string[] = []
    const fk = new FlipkartAutomation(browser, makeBundle({}, true), makeEvidenceSet(tmpDir), tmpDir)
    fk.setProgressReporter(async (chk) => { checkpoints.push(chk) })

    const result = await fk.execute("prepare")
    assert.equal(result.stage, "prepared")
    assert.equal(result.success, true)
    assert.ok(result.screenshotPath?.includes("prepared-flipkart-501.png"))
    assert.deepEqual(page.values, { area: "Main Product", type: "I received a wrong product" })
    assert.equal(page.description, "SYN-Team, we received an incorrect product against this return.")
    assert.deepEqual(page.uploads.label, ["SYN-waybill.jpg"])
    assert.deepEqual(
      page.uploads.evidence,
      ["SYN-item-1.jpg", "SYN-item-2.jpg", "SYN-item-3.jpg", "SYN-item-4.jpg", "SYN-item-5.jpg"],
      "each photo once (the extra copies are removed), at most 5",
    )
    assert.equal(page.submitted, false)
    assert.deepEqual(checkpoints, ["portal_authenticated", "category_opened", "details_filled"])
  })

  it("submits and stores the new claim's Incident ID from its details panel, never its Claim ID", async () => {
    const tmpDir = tempDir("SYN-fk-submit-")
    const { browser, page } = fakeSellerHub(tmpDir)
    const checkpoints: string[] = []
    const messages: string[] = []
    const fk = new FlipkartAutomation(browser, makeBundle({}, false), makeEvidenceSet(tmpDir), tmpDir)
    fk.setProgressReporter(async (chk, message) => { checkpoints.push(chk); messages.push(`${chk}: ${message}`) })

    const result = await fk.execute("submit")
    assert.equal(page.submitted, true)
    assert.equal(result.stage, "completed")
    assert.equal(result.marketplaceClaimId, INCIDENT_ID)
    assert.equal(result.notes, `Flipkart Claim ID ${NEW_CLAIM_ID}`, "the Claim ID is kept as information only")
    assert.equal(page.listStatus, "PROCESSING", "a new claim's panel is opened in the Processing bucket")
    assert.ok(messages.includes(`ticket_extracted: Flipkart Claim ID ${NEW_CLAIM_ID}, Incident ID ${INCIDENT_ID}.`))
    assert.ok(checkpoints.indexOf("submitting_clicked") < checkpoints.indexOf("ticket_extracted"))
  })

  it("stops for a person, naming the filed Claim ID, when the new claim's Incident ID cannot be read", async () => {
    const tmpDir = tempDir("SYN-fk-noincident-")
    const { browser, page } = fakeSellerHub(tmpDir, { noIncident: true })
    const result = await new FlipkartAutomation(browser, makeBundle({}, false), makeEvidenceSet(tmpDir), tmpDir).execute("submit")
    assert.equal(page.submitted, true, "the claim is on Flipkart")
    assert.equal(result.stage, "manual_intervention_required")
    assert.equal(result.checkpoint, "incident_id_missing")
    assert.equal(result.marketplaceClaimId, undefined, "the Claim ID is never stored as the ticket")
    assert.ok(result.manualActionReason?.includes(NEW_CLAIM_ID))
    assert.ok(result.manualActionReason?.includes(TRACKING))
    assert.match(String(result.manualActionReason), /is filed.*will not file it again/)
    assert.equal(page.detailsOpened, 5, "the panel is read five times before giving up")

    // A retry finds the filed claim by its tracking ID and records its Incident ID once Flipkart shows it.
    const retry = await new FlipkartAutomation(fakeSellerHub(tmpDir, { existingClaim: true }).browser, makeBundle({}, false), makeEvidenceSet(tmpDir), tmpDir).execute("submit")
    assert.equal(retry.checkpoint, "ticket_recovered")
    assert.equal(retry.marketplaceClaimId, INCIDENT_ID)
  })

  it("opens the claim's list between Incident ID reads, so a panel that shows the ID late is read afresh", async () => {
    // Live: claims 1120 and 1121 stopped incident_id_missing right after Submit; a later Retry read the ID.
    const tmpDir = tempDir("SYN-fk-lateincident-")
    const { browser, page } = fakeSellerHub(tmpDir, { incidentOnFreshOpen: 3 })
    const result = await new FlipkartAutomation(browser, makeBundle({}, false), makeEvidenceSet(tmpDir), tmpDir).execute("submit")
    assert.equal(result.stage, "completed")
    assert.equal(result.checkpoint, "ticket_extracted")
    assert.equal(result.marketplaceClaimId, INCIDENT_ID, "the Incident ID is the stored ticket")
    assert.equal(page.raiseClicks, 1, "the claim is raised once, never again")
    const details = flipkartSpfClaimUrl(NEW_CLAIM_ID, "PROCESSING", true)
    const reads = page.visits.flatMap((url, i) => (url === details ? [i] : []))
    assert.equal(reads.length, 3)
    for (let n = 1; n < reads.length; n++) {
      assert.ok(page.visits.slice(reads[n - 1] + 1, reads[n]).includes(flipkartSpfClaimUrl(NEW_CLAIM_ID, "PROCESSING")), `the claim's list is opened before read ${n + 1}`)
    }
  })

  it("never takes the Incident ID from a details panel of another Claim ID or another Order Item ID", async () => {
    for (const opts of [{ panelClaimId: "20261205101500123456700" }, { panelItemId: "338582940046707199" }]) {
      for (const existingClaim of [false, true]) {
        const tmpDir = tempDir("SYN-fk-otherpanel-")
        const { browser, page } = fakeSellerHub(tmpDir, { ...opts, existingClaim })
        const result = await new FlipkartAutomation(browser, makeBundle({}, false), makeEvidenceSet(tmpDir), tmpDir).execute("submit")
        const label = `${JSON.stringify(opts)} existing=${existingClaim}`
        assert.equal(result.checkpoint, "incident_id_missing", label)
        assert.equal(result.marketplaceClaimId, undefined, label)
        assert.equal(page.submitted, !existingClaim, label)
      }
    }
  })

  it("records the Incident ID when the job's item ID is the order number (the server's fallback when the scan has no item)", async () => {
    const tmpDir = tempDir("SYN-fk-orderitem-")
    const { browser, page } = fakeSellerHub(tmpDir)
    const result = await new FlipkartAutomation(browser, makeBundle({ subOrderId: "OD438500000000000001" }, false), makeEvidenceSet(tmpDir), tmpDir).execute("submit")
    assert.equal(page.submitted, true)
    assert.equal(result.stage, "completed")
    assert.equal(result.checkpoint, "ticket_extracted")
    assert.equal(result.marketplaceClaimId, INCIDENT_ID)
  })

  it("closes the claim panel an earlier run left open before searching, then files a clean claim", async () => {
    // Seen live 2026-12-07: a prepare run's open panel survived the next run's page change and took its search text.
    const tmpDir = tempDir("SYN-fk-stale-")
    const { browser, page } = fakeSellerHub(tmpDir)
    const evidence = makeEvidenceSet(tmpDir)
    assert.equal((await new FlipkartAutomation(browser, makeBundle({}, true), evidence, tmpDir).execute("prepare")).stage, "prepared")
    assert.equal(page.form, true, "the prepared form stays open, as on the live page")

    const result = await new FlipkartAutomation(browser, makeBundle({}, false), evidence, tmpDir).execute("submit")
    assert.equal(result.stage, "completed")
    assert.equal(result.marketplaceClaimId, INCIDENT_ID)
    assert.equal(page.submittedDescription, "SYN-Team, we received an incorrect product against this return.", "the tracking ID never lands in the description")
  })

  it("tells a confirmed Submit from an unconfirmed one when the new claim never reaches the list", async () => {
    for (const confirmed of [true, false]) {
      const tmpDir = tempDir("SYN-fk-unlisted-")
      const { browser, page } = fakeSellerHub(tmpDir, { unlisted: true, noConfirmation: !confirmed })
      const result = await new FlipkartAutomation(browser, makeBundle({}, false), makeEvidenceSet(tmpDir), tmpDir).execute("submit")
      assert.equal(page.submitted, true)
      assert.equal(result.checkpoint, "ticket_id_missing")
      assert.match(String(result.manualActionReason), confirmed ? /Claim Submitted Successfully/ : /no confirmation/)
    }
  })

  it("never decides 'no claim yet' from an SPF search that did not settle on the tracking ID, and tries again later", async () => {
    const tmpDir = tempDir("SYN-fk-unsettled-")
    const { browser, page } = fakeSellerHub(tmpDir, { searchNeverApplies: true })
    // An auto-submit account's run is leased as a prepare run, which files through to Submit.
    const result = await new FlipkartAutomation(browser, makeBundle({}, false), makeEvidenceSet(tmpDir), tmpDir).execute("prepare")
    assert.equal(result.checkpoint, "spf_search_unsettled")
    assert.equal(result.stage, "failed", "the server queues it again with backoff")
    assert.equal(page.raiseClicks, 0, "no claim is started")
    assert.equal(page.submitted, false)

    // An approved run holds the submitting lease, where the server reads a failure as "after Submit": it stops for a person.
    const approved = await new FlipkartAutomation(fakeSellerHub(tmpDir, { searchNeverApplies: true }).browser, makeBundle({}, true), makeEvidenceSet(tmpDir), tmpDir).execute("submit")
    assert.equal(approved.checkpoint, "spf_search_unsettled")
    assert.equal(approved.stage, "manual_intervention_required")
    assert.match(String(approved.manualActionReason), /Retry this claim\.$/)
    assert.equal(approved.portalDown, true, "the panel still waits before its next claim")
  })

  it("re-checks the login when the SPF page is unreadable: signed out waits for a login, signed in tries again later", async () => {
    for (const sessionEnds of [true, false]) {
      const tmpDir = tempDir("SYN-fk-unreadable-")
      const { browser, page } = fakeSellerHub(tmpDir, { spfMissing: true, sessionEnds })
      const result = await new FlipkartAutomation(browser, makeBundle({}, false), makeEvidenceSet(tmpDir), tmpDir).execute("prepare")
      assert.equal(result.checkpoint, sessionEnds ? "login_required" : "spf_page_unreadable")
      assert.equal(result.stage, sessionEnds ? "manual_intervention_required" : "failed")
      assert.equal(result.loginRequired, sessionEnds ? true : undefined)
      assert.equal(result.portalDown, sessionEnds ? undefined : true, "the panel waits before its next claim")
      assert.equal(page.reloads, 1, "the page is reloaded once before giving up")
      assert.equal(page.raiseClicks, 0, "no claim is started")
    }
  })

  it("a reloaded SPF page that never finishes loading still ends as a portal that is down, not a crashed claim", async () => {
    const tmpDir = tempDir("SYN-fk-hang-")
    const { browser, page } = fakeSellerHub(tmpDir, { spfMissing: true, hangAfterReload: true })
    const result = await new FlipkartAutomation(browser, makeBundle({}, false), makeEvidenceSet(tmpDir), tmpDir).execute("prepare")
    assert.deepEqual([result.stage, result.checkpoint, result.portalDown], ["failed", "spf_page_unreadable", true])
    assert.equal(page.raiseClicks, 0)
  })

  it("a login check that fails on a page that will not load ends as a portal that is down, not a crashed claim", async () => {
    const tmpDir = tempDir("SYN-fk-relogin-throws-")
    const { browser, page } = fakeSellerHub(tmpDir, { spfMissing: true, reloginThrows: true })
    const result = await new FlipkartAutomation(browser, makeBundle({}, false), makeEvidenceSet(tmpDir), tmpDir).execute("prepare")
    assert.deepEqual([result.stage, result.checkpoint, result.portalDown], ["failed", "spf_page_unreadable", true])
    assert.equal(page.raiseClicks, 0)
  })

  it("reloads an SPF page that is stuck without its search box, then files the claim", async () => {
    const tmpDir = tempDir("SYN-fk-reload-")
    const { browser, page } = fakeSellerHub(tmpDir, { spfMissingUntilReload: true })
    const result = await new FlipkartAutomation(browser, makeBundle({}, false), makeEvidenceSet(tmpDir), tmpDir).execute("submit")
    assert.equal(page.reloads, 1)
    assert.equal(result.stage, "completed")
    assert.equal(result.marketplaceClaimId, INCIDENT_ID)
  })

  it("a late keystroke in the SPF search never hides a claim Flipkart already holds", async () => {
    // Without the exact search value the search finds no claim, and the item would be filed a second time.
    const tmpDir = tempDir("SYN-fk-late-spf-")
    const { browser, page } = fakeSellerHub(tmpDir, { existingClaim: true, lateKeystroke: true })
    const result = await new FlipkartAutomation(browser, makeBundle({}, false), makeEvidenceSet(tmpDir), tmpDir).execute("submit")
    assert.equal(result.checkpoint, "ticket_recovered")
    assert.equal(result.marketplaceClaimId, INCIDENT_ID)
    assert.equal(page.raiseClicks, 0, "no second claim is started")
  })

  it("a late keystroke in the return search never rules an eligible return out", async () => {
    const tmpDir = tempDir("SYN-fk-late-find-")
    const { browser, page } = fakeSellerHub(tmpDir, { lateKeystroke: true })
    const result = await new FlipkartAutomation(browser, makeBundle({}, false), makeEvidenceSet(tmpDir), tmpDir).execute("submit")
    assert.equal(result.stage, "completed")
    assert.equal(result.marketplaceClaimId, INCIDENT_ID)
    assert.equal(page.findValue, TRACKING)
  })

  it("asks again when the return search first answers 'no return packet', and files the return", async () => {
    const tmpDir = tempDir("SYN-fk-find-again-")
    const { browser, page } = fakeSellerHub(tmpDir, { firstFindEmpty: true })
    const result = await new FlipkartAutomation(browser, makeBundle({}, false), makeEvidenceSet(tmpDir), tmpDir).execute("submit")
    assert.equal(result.stage, "completed")
    assert.equal(page.finds, 2)
  })

  it("still rules a return Flipkart cannot find not eligible, after asking three times", async () => {
    const tmpDir = tempDir("SYN-fk-no-packet-")
    const { browser, page } = fakeSellerHub(tmpDir)
    const result = await new FlipkartAutomation(browser, makeBundle({ trackingId: "SYN-FMPR0000000000" }, false), makeEvidenceSet(tmpDir), tmpDir).execute("submit")
    assert.equal(result.stage, "not_eligible")
    assert.equal(page.finds, 3)
    assert.equal(page.submitted, false)
  })

  it("tries again later when an earlier claim panel will not close, and types nothing", async () => {
    const tmpDir = tempDir("SYN-fk-stuck-")
    const { browser, page } = fakeSellerHub(tmpDir, { stuckPanel: true })
    Object.assign(page, { drawer: true, packetFound: true, picked: true, form: true, description: "SYN-earlier claim" })
    const result = await new FlipkartAutomation(browser, makeBundle({}, false), makeEvidenceSet(tmpDir), tmpDir).execute("prepare")
    assert.equal(result.checkpoint, "claim_panel_stuck")
    assert.equal(result.stage, "failed")
    assert.equal(page.submitted, false)
    assert.equal(page.description, "SYN-earlier claim")
  })

  it("does not press Submit when the server did not record the submit step", async () => {
    const tmpDir = tempDir("SYN-fk-norecord-")
    const { browser, page } = fakeSellerHub(tmpDir)
    // Auto-submit account (no approval): the prepare run continues to Submit, so it needs the server's record first.
    const fk = new FlipkartAutomation(browser, makeBundle({}, false), makeEvidenceSet(tmpDir), tmpDir)
    fk.setProgressReporter(async (chk) => {
      if (chk === "submitting_clicked") throw new Error("SYN progress POST failed")
    })
    const result = await fk.execute("prepare")
    assert.equal(result.checkpoint, "submit_not_recorded")
    assert.equal(page.submitted, false, "Submit must not be pressed without the server's record")
  })

  it("an approved claim (submitting lease) is still submitted when the server refuses the checkpoint", async () => {
    // The real server answers 409 to any progress report with stage "submitting"; the lease itself protects the claim.
    const tmpDir = tempDir("SYN-fk-approved-")
    const { browser, page } = fakeSellerHub(tmpDir)
    const fk = new FlipkartAutomation(browser, makeBundle({}, true), makeEvidenceSet(tmpDir), tmpDir)
    fk.setProgressReporter(async () => {
      throw new Error("HTTP 409: The submitting state is granted only by the queue lease")
    })
    const result = await fk.execute("submit")
    assert.equal(page.submitted, true)
    assert.equal(result.stage, "completed")
    assert.equal(result.marketplaceClaimId, INCIDENT_ID)
  })

  it("records the Incident ID of the claim Flipkart already holds for this item instead of raising a second claim", async () => {
    // An earlier run filed it and lost contact before reporting, or a person raised it by hand.
    const tmpDir = tempDir("SYN-fk-dup-")
    const { browser, page } = fakeSellerHub(tmpDir, { existingClaim: true })
    const checkpoints: string[] = []
    const fk = new FlipkartAutomation(browser, makeBundle({}, false), makeEvidenceSet(tmpDir), tmpDir)
    fk.setProgressReporter(async (chk) => { checkpoints.push(chk) })
    const result = await fk.execute("submit")
    assert.equal(result.stage, "completed")
    assert.equal(result.checkpoint, "ticket_recovered")
    assert.equal(result.marketplaceClaimId, INCIDENT_ID)
    assert.equal(page.raiseClicks, 0, "the claim panel is never opened")
    assert.equal(page.submitted, false)
    assert.ok(!checkpoints.includes("submitting_clicked"))
  })

  it("reads an existing claim's ID from its own status list and its Incident ID from that bucket (an approved claim is not on Processing)", async () => {
    const tmpDir = tempDir("SYN-fk-dup-appr-")
    const { browser, page } = fakeSellerHub(tmpDir, { existingClaim: { status: "APPROVED" } })
    const result = await new FlipkartAutomation(browser, makeBundle({}, false), makeEvidenceSet(tmpDir), tmpDir).execute("submit")
    assert.equal(result.marketplaceClaimId, INCIDENT_ID)
    assert.equal(page.listStatus, "APPROVED")
    assert.equal(page.submitted, false)
  })

  it("stops for a person when the tracking ID's existing claim is for another item", async () => {
    const tmpDir = tempDir("SYN-fk-dup-other-")
    const { browser, page } = fakeSellerHub(tmpDir, { existingClaim: { itemId: "SYN-439999999999999999" } })
    const result = await new FlipkartAutomation(browser, makeBundle({}, false), makeEvidenceSet(tmpDir), tmpDir).execute("submit")
    assert.equal(result.stage, "manual_intervention_required")
    assert.equal(result.checkpoint, "spf_claim_exists")
    assert.equal(page.raiseClicks, 0)
    assert.equal(page.submitted, false)
  })

  it("an approval account's prepare run hands an existing Claim ID to a person (the server records tickets only from approved runs)", async () => {
    const tmpDir = tempDir("SYN-fk-dup-prep-")
    const { browser } = fakeSellerHub(tmpDir, { existingClaim: true })
    const result = await new FlipkartAutomation(browser, makeBundle({}, true), makeEvidenceSet(tmpDir), tmpDir).execute("prepare")
    assert.equal(result.stage, "manual_intervention_required")
    assert.equal(result.checkpoint, "spf_claim_exists")
    assert.ok(result.manualActionReason?.includes(NEW_CLAIM_ID))
  })

  it("marks a product Flipkart shows as not eligible (0/1) not_eligible and moves on", async () => {
    const tmpDir = tempDir("SYN-fk-inelig-")
    const { browser, page } = fakeSellerHub(tmpDir, { eligible: false })
    const result = await new FlipkartAutomation(browser, makeBundle({}, false), makeEvidenceSet(tmpDir), tmpDir).execute("submit")
    assert.equal(result.stage, "not_eligible")
    assert.equal(page.submitted, false)
  })

  it("sends the claim to a person when the form's Issue Type list lacks the mapped wording", async () => {
    const tmpDir = tempDir("SYN-fk-type-")
    const { browser, page } = fakeSellerHub(tmpDir, { types: ["I received a damaged product"] })
    const result = await new FlipkartAutomation(browser, makeBundle({}, false), makeEvidenceSet(tmpDir), tmpDir).execute("submit")
    assert.equal(result.checkpoint, "issue_type_missing")
    assert.equal(page.submitted, false)
  })

  it("waits for the counts to change when Flipkart answers the tracking search slowly", async () => {
    const tmpDir = tempDir("SYN-fk-slow-")
    const { browser } = fakeSellerHub(tmpDir, { slowCounts: 4 })
    const result = await new FlipkartAutomation(browser, makeBundle({}, true), makeEvidenceSet(tmpDir), tmpDir).execute("prepare")
    assert.equal(result.stage, "prepared", "the whole account's counts are never read as an existing claim")
  })

  it("stops before opening the portal when the claim has fewer than 4 evidence photos", async () => {
    const tmpDir = tempDir("SYN-fk-few-")
    const { browser } = fakeSellerHub(tmpDir)
    let navigated = false
    browser.navigate = async () => { navigated = true }
    const result = await new FlipkartAutomation(browser, makeBundle({}, false), makeEvidenceSet(tmpDir, 3), tmpDir).execute("submit")
    assert.equal(result.checkpoint, "evidence_missing")
    assert.equal(navigated, false)
  })

  it("files a set missing some parts as a missing component, and a whole missing product as missing", async () => {
    for (const [components, expected] of [
      [["Bottom"], "One of the components was missing from product"],
      [["Top", "Dupatta"], "One of the components was missing from product"],
      [["Complete Product"], "Product was missing from the received return"],
    ] as const) {
      const tmpDir = tempDir("SYN-fk-missing-")
      const { browser, page } = fakeSellerHub(tmpDir)
      const bundle = makeBundle({ marketplaceIssueCode: "missing_items", missingComponents: [...components] }, true)
      const result = await new FlipkartAutomation(browser, bundle, makeEvidenceSet(tmpDir), tmpDir).execute("prepare")
      assert.equal(result.stage, "prepared", components.join("+"))
      assert.equal(page.values.type, expected, components.join("+"))
    }
  })

  it("sends a missing-items claim that names no parts to a person before opening the portal", async () => {
    const tmpDir = tempDir("SYN-fk-missing-none-")
    const { browser } = fakeSellerHub(tmpDir)
    let navigated = false
    browser.navigate = async () => { navigated = true }
    const bundle = makeBundle({ marketplaceIssueCode: "missing_items", missingComponents: [], claimDescription: "SYN missing claim with no parts listed" }, false)
    const result = await new FlipkartAutomation(browser, bundle, makeEvidenceSet(tmpDir), tmpDir).execute("submit")
    assert.equal(result.checkpoint, "issue_type_unmapped")
    assert.equal(navigated, false)
  })

  it("files a claim with blank OBD Remarks (a capture marked 'no issue' by mistake) and notes it in the job log", async () => {
    const tmpDir = tempDir("SYN-fk-obd-")
    const { browser } = fakeSellerHub(tmpDir)
    const messages: string[] = []
    const fk = new FlipkartAutomation(browser, makeBundle({ obdCheck: "not_recorded", obdRemarks: "" }, true), makeEvidenceSet(tmpDir), tmpDir)
    fk.setProgressReporter(async (chk, message) => { messages.push(`${chk}: ${message}`) })
    const result = await fk.execute("prepare")
    assert.equal(result.stage, "prepared", "never stopped for review")
    assert.notEqual(result.checkpoint, "obd_remarks_missing")
    assert.ok(messages.some((m) => m.startsWith("category_opened") && m.includes("OBD Remarks are blank") && m.includes("filed anyway")))
  })

  it("files a claim whose OBD Remarks say NoIssues (the existing rule) and records Flipkart's safety checks", async () => {
    const tmpDir = tempDir("SYN-fk-obd-ok-")
    const { browser, page } = fakeSellerHub(tmpDir)
    const messages: string[] = []
    const fk = new FlipkartAutomation(browser, makeBundle({ obdCheck: "not_recorded", obdRemarks: "NoIssues" }, true), makeEvidenceSet(tmpDir), tmpDir)
    fk.setProgressReporter(async (chk, message) => { messages.push(`${chk}: ${message}`) })
    const result = await fk.execute("prepare")
    assert.equal(result.stage, "prepared")
    assert.equal(page.safetyRead, true)
    assert.ok(messages.some((m) => m.startsWith("category_opened") && m.includes("Open Box Delivery: Verification Failed (Item is different")))
    assert.equal(messages.some((m) => m.includes("OBD Remarks are blank")), false, "a NoIssues remark is not blank")
  })

  it("records the safety checks when that section loads after the form opens", async () => {
    const tmpDir = tempDir("SYN-fk-safety-slow-")
    const { browser, page } = fakeSellerHub(tmpDir, { slowSafety: true })
    const messages: string[] = []
    const fk = new FlipkartAutomation(browser, makeBundle({}, true), makeEvidenceSet(tmpDir), tmpDir)
    fk.setProgressReporter(async (chk, message) => { messages.push(`${chk}: ${message}`) })
    assert.equal((await fk.execute("prepare")).stage, "prepared")
    assert.equal(page.safetyReads, 3, "read at 0, 1.5 and 3 s after the form opened")
    assert.ok(messages.some((m) => m.startsWith("category_opened") && m.includes("Open Box Delivery: Verification Failed")))
  })

  it("sets Quantity Affected to the scan's quantity when Flipkart allows it", async () => {
    const tmpDir = tempDir("SYN-fk-qty-")
    const { browser, page } = fakeSellerHub(tmpDir, { eligibleQty: 2 })
    const result = await new FlipkartAutomation(browser, makeBundle({ affectedQuantity: 2 }, true), makeEvidenceSet(tmpDir), tmpDir).execute("prepare")
    assert.equal(result.stage, "prepared")
    assert.equal(page.quantity, 2)
  })

  it("never claims more units than Flipkart lists as eligible", async () => {
    const tmpDir = tempDir("SYN-fk-qty-over-")
    const { browser, page } = fakeSellerHub(tmpDir)
    const result = await new FlipkartAutomation(browser, makeBundle({ affectedQuantity: 2 }, false), makeEvidenceSet(tmpDir), tmpDir).execute("submit")
    assert.equal(result.checkpoint, "quantity_not_eligible")
    assert.equal(page.form, false, "the form is never opened")
    assert.equal(page.submitted, false)
  })

  it("fills the saved login and leaves the Log in click to a person", async () => {
    const tmpDir = tempDir("SYN-fk-login-")
    const typed: string[] = []
    const scripts: string[] = []
    let shown = false
    const mockBrowser = {
      profileDirectory: tmpDir,
      async connectToPage() {},
      async send() { return {} },
      async navigate() {},
      async evaluate(script: string) {
        scripts.push(script)
        if (script.includes("isPortalLoggedIn")) return false
        if (script.includes('input[type="password"]')) return true
        if (script.includes("Boolean(document.querySelector")) return true
        return false
      },
      async captureScreenshot(outputPath: string) {
        fs.writeFileSync(outputPath, Buffer.alloc(100))
        return outputPath
      },
      async detectCaptchaOrOtp() { return { challengeDetected: false } },
      async showForManualStep() { shown = true },
      async delay() {},
      async humanType(selector: string) { typed.push(selector); return true },
      async humanClick() { throw new Error("the login click belongs to a person") },
      async close() {},
    } as unknown as SupplierBrowserApi
    const fk = new FlipkartAutomation(mockBrowser, makeBundle({}, true), makeEvidenceSet(tmpDir), tmpDir)
    const result = await fk.execute("prepare")
    assert.equal(result.success, false)
    assert.equal(result.loginRequired, true)
    assert.equal(result.checkpoint, "login_required")
    assert.equal(typed.length, 2, "ID and password are typed")
    assert.ok(typed[1].includes('type="password"'))
    assert.equal(shown, true, "the browser is shown for the person to click Log in")
    assert.equal(scripts.some((s) => /\.click\(\)/.test(s)), false, "no script clicks a button on the login page")
  })

})

describe("Flipkart form dropdowns when the page has no focus", () => {
  // A react-select list as on the live form: it opens on its input's focus event, and an option is chosen on mousedown.
  function dropdown(pageHasFocus: boolean) {
    const window = new Window()
    const document = window.document
    document.body.innerHTML = '<div><div>Issue Area of Affected Item</div><div class="Select"><input type="hidden" name="SYN-area"><div class="Select-control"><div class="Select-input"><input></div></div></div></div>'
    const select = document.querySelector(".Select")!
    const control = document.querySelector(".Select-control")!
    const input = document.querySelector(".Select-input input") as unknown as { focus: () => void; addEventListener: (type: string, fn: () => void) => void }
    let menus = 0
    // The desktop's background view (seen on the warehouse PC 2026-12-08): focus() moves the focus there, but the page
    // has none, so the browser fires no focus event.
    let silent = false
    if (!pageHasFocus) {
      const nativeFocus = input.focus.bind(input)
      input.focus = () => { silent = true; nativeFocus(); silent = false }
      ;(document as unknown as { hasFocus: () => boolean }).hasFocus = () => false
    }
    input.addEventListener("focus", () => {
      if (silent) return
      menus++
      const menu = document.createElement("div")
      menu.className = "Select-menu-outer"
      menu.innerHTML = ["Main Product", "Packaging"].map((name) => `<div class="Select-option">${name}</div>`).join("")
      for (const option of Array.from(menu.querySelectorAll(".Select-option"))) {
        option.addEventListener("mousedown", () => {
          control.insertAdjacentHTML("afterbegin", `<div class="Select-value"><span class="Select-value-label">${option.textContent}</span></div>`)
          menu.remove()
        })
      }
      select.appendChild(menu)
    })
    control.addEventListener("mousedown", () => input.focus())
    const run = (script: string): unknown => (window as unknown as { eval(code: string): unknown }).eval(script)
    return { run, menus: () => menus, focusedInput: () => document.activeElement === (input as unknown) }
  }

  it("opens the list, picks the option and reads it back when the page has no focus", () => {
    const page = dropdown(false)
    assert.equal(page.run(selectScript("Issue Area of Affected Item", "open")), true)
    assert.equal(page.focusedInput(), true, "focus moved, as live, yet the list opens only because the event was sent")
    assert.equal(page.run(selectScript("Issue Area of Affected Item", "pick", "Main Product")), true)
    assert.equal(page.run(selectScript("Issue Area of Affected Item", "value")), "Main Product")
  })

  it("opens the list once when the page has focus", () => {
    const page = dropdown(true)
    page.run(selectScript("Issue Area of Affected Item", "open"))
    assert.equal(page.menus(), 1, "no second focus event once the mousedown opened the list")
    assert.equal(page.run(selectScript("Issue Area of Affected Item", "pick", "Main Product")), true)
  })
})

describe("Flipkart search boxes after a late keystroke", () => {
  it("sets the box to exactly the tracking ID before pressing Enter", () => {
    const window = new Window()
    window.document.body.innerHTML = '<input placeholder="Eg. FM87657658765678">'
    const input = window.document.querySelector("input") as unknown as { value: string; addEventListener: (type: string, fn: (e: { key: string }) => void) => void }
    input.value = "SYN-FMPR09650344988" // one extra character from a late keystroke
    const searchedWith: string[] = []
    input.addEventListener("keydown", (event) => { if (event.key === "Enter") searchedWith.push(input.value) })
    const ok = (window as unknown as { eval(code: string): unknown }).eval(pressEnterScript('input[placeholder^="Eg. FM"]', "SYN-FMPR0965034498"))
    assert.equal(ok, true)
    assert.deepEqual(searchedWith, ["SYN-FMPR0965034498"])
  })

  it("sets the description box to exactly the claim text after a late keystroke", () => {
    const window = new Window()
    window.document.body.innerHTML = '<textarea placeholder="Describe the specific issue"></textarea>'
    const box = window.document.querySelector("textarea") as unknown as { value: string; addEventListener: (type: string, fn: () => void) => void }
    const text = 'SYN-Team,\n\nWe received a wrong product. "Order" SYN-1\n\nRegards,\nSYN Claim Team'
    box.value = text + "m" // the last character typed twice
    const seen: string[] = []
    box.addEventListener("input", () => seen.push(box.value))
    const held = (window as unknown as { eval(code: string): unknown }).eval(exactValueScript('textarea[placeholder^="Describe the specific issue"]', text))
    assert.equal(held, text)
    assert.deepEqual(seen, [text], "the page hears one input event with the exact text")
  })

  it("counts the SPF search as applied only for exactly the tracking ID", () => {
    const applied = (searched: string) => {
      const window = new Window({ url: flipkartSpfClaimUrl(searched) })
      return (window as unknown as { eval(code: string): unknown }).eval(spfSearchAppliedScript("SYN-FMPR0965034498"))
    }
    assert.equal(applied("SYN-FMPR0965034498"), true)
    assert.equal(applied("SYN-FMPR09650344988"), false, "a mistyped, longer search contains the tracking ID but is not it")
    assert.equal(applied(""), false)
  })
})

describe("Flipkart ticket check on an SPF page that does not load", () => {
  it("a signed-in Seller Hub whose SPF page shows no counts is not reported as an expired session", async () => {
    const tmpDir = tempDir("SYN-fk-status-unloaded-")
    const { browser } = fakeSellerHub(tmpDir, { noCounts: true })
    const res = await new FlipkartAutomation(browser, makeBundle({}, false), new Map(), tmpDir).checkClaimStatus(NEW_CLAIM_ID)
    assert.ok(res.supported)
    if (!res.supported) return
    assert.equal(res.statusText, "")
    assert.notEqual(res.loginRequired, true)
    assert.doesNotMatch(String(res.note), /session expired/i, "desktop-app-server.ts holds the panel for a login on these words")
    assert.match(String(res.note), /did not load its status counts; the next check tries again/)
  })
})

describe("Operator task title for a claim that stopped for a person", () => {
  it("tells a filed claim without its Incident ID, and a pressed Submit, from a claim that still needs filing", () => {
    assert.equal(manualStopTaskTitle("Flipkart", 1120, "incident_id_missing"), "Flipkart: claim #1120 is filed; record its Incident ID (do not file again)")
    assert.equal(manualStopTaskTitle("Flipkart", 1121, "ticket_id_missing"), "Flipkart: Submit was pressed for claim #1121; check the portal before filing again")
    assert.equal(manualStopTaskTitle("Flipkart", 901, "issue_type_missing"), "Flipkart: manual filing needed for claim #901")
    assert.equal(manualStopTaskTitle("Meesho", 902), "Meesho: manual filing needed for claim #902")
  })
})
