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
function fakeSellerHub(tmpDir: string, opts: { existingClaim?: boolean; eligible?: boolean; types?: string[]; slowCounts?: number } = {}) {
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
    raiseClicks: 0,
    readsSinceSearch: 0,
  }
  const hasClaim = () => opts.existingClaim || page.submitted
  const counts = (processing: number) =>
    `0\nAwaiting your Response\n${processing}\nProcessing\n0\nApproved\n0\nClosed for No Response\n0\nNot Approved\n`
  // Menus and Setu AI suggestions come first on the live page, the claim panel last.
  const chrome = "Orders\nPayments\nSetu AI\nWhich orders are in transit?\n"
  const text = (): string => {
    if (page.drawer && page.packetFound && !page.form) {
      return `${chrome}Raise New SPF Claim\n1 Return Packet Found\nTracking ID:\nSYN-FMPR0965034498\nSelect an affected product\nSYN Kurta Set\nItem ID: ${ITEM_ID}\n${opts.eligible === false ? "0/1" : "1/1"} Eligible\nProceed to Raise Claim`
    }
    if (page.drawer) return `${chrome}Raise New SPF Claim\nFind Return with Tracking ID / Order ID / Item ID`
    const unsearched = `SPF Claims\n${counts(20).replace("0\nAwaiting", "3\nAwaiting")}`
    if (!page.searched || page.readsSinceSearch++ < (opts.slowCounts || 0)) return unsearched
    return `SPF Claims\n${counts(hasClaim() ? 1 : 0)}${hasClaim() ? `Product Details:\nSYN Set\nClaim ID:\n${NEW_CLAIM_ID}\nStatus:\nIn Processing\nItem ID:\n${ITEM_ID}` : "No requests available"}`
  }
  const browser = {
    profileDirectory: tmpDir,
    async connectToPage() {},
    async send() { return {} },
    async navigate() {
      page.searched = ""
      page.readsSinceSearch = 0
      page.drawer = page.packetFound = page.picked = page.form = false
    },
    async evaluate(script: string) {
      if (script.includes("isPortalLoggedIn")) return true
      if (script.includes('input[type="password"]')) return false
      if (script.includes("fk:search-applied")) return Boolean(page.searched)
      if (script.includes("fk:press-enter")) {
        if (page.drawer) page.packetFound = true
        return true
      }
      if (script.includes("fk:return-cards")) {
        return [{ text: `SYN Kurta Set\nItem ID: ${ITEM_ID}\n${opts.eligible === false ? "0/1" : "1/1"} Eligible`, disabled: false }]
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
      if (script.includes("fk:upload-section")) {
        const list = page.uploads[script.includes("Upload Shipping Label") ? "label" : "evidence"]
        const shown = list.length
        const keep = Number(script.match(/if \((-?\d+) >= 0\)/)?.[1] ?? -1)
        if (keep >= 0) list.splice(keep)
        return shown
      }
      if (script.includes("fk:submit-ready")) return page.uploads.label.length === 1 && page.uploads.evidence.length >= 3 && Boolean(page.description)
      if (script.includes("isSubmitText")) {
        page.submitted = true
        page.drawer = page.form = false
        return true
      }
      if (script.includes("Boolean(document.querySelector")) {
        if (script.includes("Search by Tracking ID")) return !page.drawer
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
      if (selector.includes("Search by Tracking ID")) page.searched = value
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

  it("never raises a second claim when Flipkart already holds one for the tracking ID", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "SYN-fk-dup-"))
    const { browser, page } = fakeSellerHub(tmpDir, { existingClaim: true })
    const result = await new FlipkartAutomation(browser, makeBundle({}, false), makeEvidenceSet(tmpDir), tmpDir).execute("submit")
    assert.equal(result.stage, "manual_intervention_required")
    assert.equal(result.checkpoint, "spf_claim_exists")
    assert.ok(result.manualActionReason?.includes(NEW_CLAIM_ID))
    assert.equal(page.raiseClicks, 0, "the claim panel is never opened")
    assert.equal(page.submitted, false)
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

  it("stops before opening the portal when the claim has fewer than 3 evidence photos", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "SYN-fk-few-"))
    const { browser } = fakeSellerHub(tmpDir)
    let navigated = false
    browser.navigate = async () => { navigated = true }
    const result = await new FlipkartAutomation(browser, makeBundle({}, false), makeEvidenceSet(tmpDir, 2), tmpDir).execute("submit")
    assert.equal(result.checkpoint, "evidence_missing")
    assert.equal(navigated, false)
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
