import { describe, it } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import type { JobExecutionBundle } from "./src/agent-client.js"
import type { SupplierBrowserApi } from "./src/browser-adapter.js"
import { FlipkartAutomation } from "./src/marketplaces/flipkart.js"

const ITEM_ID = "338582940046707100"
const NEW_CLAIM_ID = "20261205101500123456789"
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
  opts: { existingClaim?: boolean | ExistingClaim; eligible?: boolean; eligibleQty?: number; types?: string[]; slowCounts?: number; safety?: boolean; stuckPanel?: boolean; unlisted?: boolean; noConfirmation?: boolean; searchNeverApplies?: boolean } = {},
) {
  const page = {
    searched: "",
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
    quantity: 1,
    safetyRead: false,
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
    if (page.drawer && page.packetFound && !page.form) {
      return `${chrome}Raise New SPF Claim\n1 Return Packet Found\nTracking ID:\nSYN-FMPR0965034498\nSelect an affected product\nSYN Kurta Set\nItem ID: ${ITEM_ID}\n${eligibleQty}/${Math.max(eligibleQty, 1)} Eligible\nProceed to Raise Claim`
    }
    if (page.drawer) return `${chrome}Raise New SPF Claim\nFind Return with Tracking ID / Order ID / Item ID`
    const unsearched = "SPF Claims\n3\nAwaiting your Response\n20\nProcessing\n0\nApproved\n0\nClosed for No Response\n0\nNot Approved\n"
    if (!page.searched || page.readsSinceSearch++ < (opts.slowCounts || 0)) return unsearched
    const held = claimOnFlipkart()
    // The list under the cards shows only the selected status bucket's rows.
    const row = held && held.status === page.listStatus
      ? `Product Details:\nSYN Set\nClaim ID:\n${NEW_CLAIM_ID}\nStatus:\nIn Processing\nItem ID:\n${held.itemId}`
      : "No requests available"
    return `SPF Claims\n${counts(held)}${row}`
  }
  const browser = {
    profileDirectory: tmpDir,
    async connectToPage() {},
    async send() { return {} },
    async navigate(url: string) {
      // The SPF page carries its search and status filter in the URL query.
      const query = JSON.parse(decodeURIComponent(String(url).split("?query=")[1] || "%7B%7D"))
      page.searched = query.filter?.search || ""
      page.listStatus = query.filter?.status || "PROCESSING"
      page.readsSinceSearch = 0
      // Like the live Seller Hub: a page change leaves an open claim panel (and its form) open.
    },
    async evaluate(script: string) {
      if (script.includes("isPortalLoggedIn")) return true
      if (script.includes('input[type="password"]')) return false
      if (script.includes("fk:search-applied")) return Boolean(page.searched) && !opts.searchNeverApplies
      if (script.includes("fk:close-panel")) {
        if (!page.drawer) return true
        // The panel's Close button throws its form away.
        if (!opts.stuckPanel) Object.assign(page, { drawer: false, packetFound: false, picked: false, form: false, success: false, values: {}, description: "", uploads: { label: [], evidence: [] } })
        return false
      }
      if (script.includes("fk:press-enter")) {
        if (page.drawer) page.packetFound = true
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
      if (script.includes("fk:description")) return page.description
      if (script.includes("fk:safety")) {
        page.safetyRead = true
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
        if (script.includes("Search by Tracking ID")) return true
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
    async delay() {},
    async humanType(selector: string, value: string) {
      // An open claim panel keeps the focus, so text meant for the SPF search lands in its description.
      if (selector.includes("Search by Tracking ID") && page.form) page.description += value
      else if (selector.includes("Search by Tracking ID")) page.searched = value
      if (selector.includes("Describe the specific issue")) page.description = value
      return true
    },
    async humanClick() { return true },
    async clickByExactText(label: string) {
      if (label === "Raise New Claim") return Boolean(++page.raiseClicks)
      if (label === "Issue(s) with a received return packet") return (page.drawer = page.raiseClicks > 0)
      if (label === "Proceed to Raise Claim") return (page.form = page.picked)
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
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "SYN-fk-test-"))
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

  it("submits and stores the new 23-digit Claim ID read back from the SPF Claims list", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "SYN-fk-submit-"))
    const { browser, page } = fakeSellerHub(tmpDir)
    const checkpoints: string[] = []
    const fk = new FlipkartAutomation(browser, makeBundle({}, false), makeEvidenceSet(tmpDir), tmpDir)
    fk.setProgressReporter(async (chk) => { checkpoints.push(chk) })

    const result = await fk.execute("submit")
    assert.equal(page.submitted, true)
    assert.equal(result.stage, "completed")
    assert.equal(result.marketplaceClaimId, NEW_CLAIM_ID)
    assert.ok(checkpoints.indexOf("submitting_clicked") < checkpoints.indexOf("ticket_extracted"))
  })

  it("closes the claim panel an earlier run left open before searching, then files a clean claim", async () => {
    // Seen live 2026-12-07: a prepare run's open panel survived the next run's page change and took its search text.
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "SYN-fk-stale-"))
    const { browser, page } = fakeSellerHub(tmpDir)
    const evidence = makeEvidenceSet(tmpDir)
    assert.equal((await new FlipkartAutomation(browser, makeBundle({}, true), evidence, tmpDir).execute("prepare")).stage, "prepared")
    assert.equal(page.form, true, "the prepared form stays open, as on the live page")

    const result = await new FlipkartAutomation(browser, makeBundle({}, false), evidence, tmpDir).execute("submit")
    assert.equal(result.stage, "completed")
    assert.equal(result.marketplaceClaimId, NEW_CLAIM_ID)
    assert.equal(page.submittedDescription, "SYN-Team, we received an incorrect product against this return.", "the tracking ID never lands in the description")
  })

  it("tells a confirmed Submit from an unconfirmed one when the new claim never reaches the list", async () => {
    for (const confirmed of [true, false]) {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "SYN-fk-unlisted-"))
      const { browser, page } = fakeSellerHub(tmpDir, { unlisted: true, noConfirmation: !confirmed })
      const result = await new FlipkartAutomation(browser, makeBundle({}, false), makeEvidenceSet(tmpDir), tmpDir).execute("submit")
      assert.equal(page.submitted, true)
      assert.equal(result.checkpoint, "ticket_id_missing")
      assert.match(String(result.manualActionReason), confirmed ? /Claim Submitted Successfully/ : /no confirmation/)
    }
  })

  it("never decides 'no claim yet' from an SPF search that did not settle on the tracking ID", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "SYN-fk-unsettled-"))
    const { browser, page } = fakeSellerHub(tmpDir, { searchNeverApplies: true })
    const result = await new FlipkartAutomation(browser, makeBundle({}, false), makeEvidenceSet(tmpDir), tmpDir).execute("submit")
    assert.equal(result.checkpoint, "spf_search_unsettled")
    assert.equal(page.raiseClicks, 0, "no claim is started")
    assert.equal(page.submitted, false)
  })

  it("stops for a person when an earlier claim panel will not close, and types nothing", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "SYN-fk-stuck-"))
    const { browser, page } = fakeSellerHub(tmpDir, { stuckPanel: true })
    Object.assign(page, { drawer: true, packetFound: true, picked: true, form: true, description: "SYN-earlier claim" })
    const result = await new FlipkartAutomation(browser, makeBundle({}, false), makeEvidenceSet(tmpDir), tmpDir).execute("submit")
    assert.equal(result.checkpoint, "claim_panel_stuck")
    assert.equal(page.submitted, false)
    assert.equal(page.description, "SYN-earlier claim")
  })

  it("does not press Submit when the server did not record the submit step", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "SYN-fk-norecord-"))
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
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "SYN-fk-approved-"))
    const { browser, page } = fakeSellerHub(tmpDir)
    const fk = new FlipkartAutomation(browser, makeBundle({}, true), makeEvidenceSet(tmpDir), tmpDir)
    fk.setProgressReporter(async () => {
      throw new Error("HTTP 409: The submitting state is granted only by the queue lease")
    })
    const result = await fk.execute("submit")
    assert.equal(page.submitted, true)
    assert.equal(result.stage, "completed")
    assert.equal(result.marketplaceClaimId, NEW_CLAIM_ID)
  })

  it("records the Claim ID Flipkart already holds for this item instead of raising a second claim", async () => {
    // An earlier run filed it and lost contact before reporting, or a person raised it by hand.
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "SYN-fk-dup-"))
    const { browser, page } = fakeSellerHub(tmpDir, { existingClaim: true })
    const checkpoints: string[] = []
    const fk = new FlipkartAutomation(browser, makeBundle({}, false), makeEvidenceSet(tmpDir), tmpDir)
    fk.setProgressReporter(async (chk) => { checkpoints.push(chk) })
    const result = await fk.execute("submit")
    assert.equal(result.stage, "completed")
    assert.equal(result.checkpoint, "ticket_recovered")
    assert.equal(result.marketplaceClaimId, NEW_CLAIM_ID)
    assert.equal(page.raiseClicks, 0, "the claim panel is never opened")
    assert.equal(page.submitted, false)
    assert.ok(!checkpoints.includes("submitting_clicked"))
  })

  it("reads an existing claim's ID from its own status list (an approved claim is not on Processing)", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "SYN-fk-dup-appr-"))
    const { browser, page } = fakeSellerHub(tmpDir, { existingClaim: { status: "APPROVED" } })
    const result = await new FlipkartAutomation(browser, makeBundle({}, false), makeEvidenceSet(tmpDir), tmpDir).execute("submit")
    assert.equal(result.marketplaceClaimId, NEW_CLAIM_ID)
    assert.equal(page.listStatus, "APPROVED")
    assert.equal(page.submitted, false)
  })

  it("stops for a person when the tracking ID's existing claim is for another item", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "SYN-fk-dup-other-"))
    const { browser, page } = fakeSellerHub(tmpDir, { existingClaim: { itemId: "SYN-439999999999999999" } })
    const result = await new FlipkartAutomation(browser, makeBundle({}, false), makeEvidenceSet(tmpDir), tmpDir).execute("submit")
    assert.equal(result.stage, "manual_intervention_required")
    assert.equal(result.checkpoint, "spf_claim_exists")
    assert.equal(page.raiseClicks, 0)
    assert.equal(page.submitted, false)
  })

  it("an approval account's prepare run hands an existing Claim ID to a person (the server records tickets only from approved runs)", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "SYN-fk-dup-prep-"))
    const { browser } = fakeSellerHub(tmpDir, { existingClaim: true })
    const result = await new FlipkartAutomation(browser, makeBundle({}, true), makeEvidenceSet(tmpDir), tmpDir).execute("prepare")
    assert.equal(result.stage, "manual_intervention_required")
    assert.equal(result.checkpoint, "spf_claim_exists")
    assert.ok(result.manualActionReason?.includes(NEW_CLAIM_ID))
  })

  it("marks a product Flipkart shows as not eligible (0/1) not_eligible and moves on", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "SYN-fk-inelig-"))
    const { browser, page } = fakeSellerHub(tmpDir, { eligible: false })
    const result = await new FlipkartAutomation(browser, makeBundle({}, false), makeEvidenceSet(tmpDir), tmpDir).execute("submit")
    assert.equal(result.stage, "not_eligible")
    assert.equal(page.submitted, false)
  })

  it("sends the claim to a person when the form's Issue Type list lacks the mapped wording", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "SYN-fk-type-"))
    const { browser, page } = fakeSellerHub(tmpDir, { types: ["I received a damaged product"] })
    const result = await new FlipkartAutomation(browser, makeBundle({}, false), makeEvidenceSet(tmpDir), tmpDir).execute("submit")
    assert.equal(result.checkpoint, "issue_type_missing")
    assert.equal(page.submitted, false)
  })

  it("waits for the counts to change when Flipkart answers the tracking search slowly", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "SYN-fk-slow-"))
    const { browser } = fakeSellerHub(tmpDir, { slowCounts: 4 })
    const result = await new FlipkartAutomation(browser, makeBundle({}, true), makeEvidenceSet(tmpDir), tmpDir).execute("prepare")
    assert.equal(result.stage, "prepared", "the whole account's counts are never read as an existing claim")
  })

  it("stops before opening the portal when the claim has fewer than 4 evidence photos", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "SYN-fk-few-"))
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
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "SYN-fk-missing-"))
      const { browser, page } = fakeSellerHub(tmpDir)
      const bundle = makeBundle({ marketplaceIssueCode: "missing_items", missingComponents: [...components] }, true)
      const result = await new FlipkartAutomation(browser, bundle, makeEvidenceSet(tmpDir), tmpDir).execute("prepare")
      assert.equal(result.stage, "prepared", components.join("+"))
      assert.equal(page.values.type, expected, components.join("+"))
    }
  })

  it("sends a missing-items claim that names no parts to a person before opening the portal", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "SYN-fk-missing-none-"))
    const { browser } = fakeSellerHub(tmpDir)
    let navigated = false
    browser.navigate = async () => { navigated = true }
    const bundle = makeBundle({ marketplaceIssueCode: "missing_items", missingComponents: [], claimDescription: "SYN missing claim with no parts listed" }, false)
    const result = await new FlipkartAutomation(browser, bundle, makeEvidenceSet(tmpDir), tmpDir).execute("submit")
    assert.equal(result.checkpoint, "issue_type_unmapped")
    assert.equal(navigated, false)
  })

  it("routes a claim with blank OBD Remarks to review before opening the portal", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "SYN-fk-obd-"))
    const { browser } = fakeSellerHub(tmpDir)
    let navigated = false
    browser.navigate = async () => { navigated = true }
    const result = await new FlipkartAutomation(browser, makeBundle({ obdCheck: "not_recorded", obdRemarks: "" }, false), makeEvidenceSet(tmpDir), tmpDir).execute("submit")
    assert.equal(result.stage, "manual_intervention_required")
    assert.equal(result.checkpoint, "obd_remarks_missing")
    assert.equal(navigated, false)
  })

  it("files a claim whose OBD Remarks say NoIssues (the existing rule) and records Flipkart's safety checks", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "SYN-fk-obd-ok-"))
    const { browser, page } = fakeSellerHub(tmpDir)
    const messages: string[] = []
    const fk = new FlipkartAutomation(browser, makeBundle({ obdCheck: "not_recorded", obdRemarks: "NoIssues" }, true), makeEvidenceSet(tmpDir), tmpDir)
    fk.setProgressReporter(async (chk, message) => { messages.push(`${chk}: ${message}`) })
    const result = await fk.execute("prepare")
    assert.equal(result.stage, "prepared")
    assert.equal(page.safetyRead, true)
    assert.ok(messages.some((m) => m.startsWith("category_opened") && m.includes("Open Box Delivery: Verification Failed (Item is different")))
  })

  it("sets Quantity Affected to the scan's quantity when Flipkart allows it", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "SYN-fk-qty-"))
    const { browser, page } = fakeSellerHub(tmpDir, { eligibleQty: 2 })
    const result = await new FlipkartAutomation(browser, makeBundle({ affectedQuantity: 2 }, true), makeEvidenceSet(tmpDir), tmpDir).execute("prepare")
    assert.equal(result.stage, "prepared")
    assert.equal(page.quantity, 2)
  })

  it("never claims more units than Flipkart lists as eligible", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "SYN-fk-qty-over-"))
    const { browser, page } = fakeSellerHub(tmpDir)
    const result = await new FlipkartAutomation(browser, makeBundle({ affectedQuantity: 2 }, false), makeEvidenceSet(tmpDir), tmpDir).execute("submit")
    assert.equal(result.checkpoint, "quantity_not_eligible")
    assert.equal(page.form, false, "the form is never opened")
    assert.equal(page.submitted, false)
  })

  it("fills the saved login and leaves the Log in click to a person", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "SYN-fk-login-"))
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
