// Deep 8-Scenario Claim Automation & Headless Verification Suite
// Tests 8 distinct real-world marketplace claim flows:
//   1. Meesho Customer Return: Wrong Product (Intact packet, 4 evidence uploads, suborder fill, exact ticket extraction)
//   2. Meesho Customer Return: Missing Items / Empty Box (Tampered packet, 3 evidence uploads, ticket extraction)
//   3. Meesho Customer Return: Damaged Product (Intact packet, damage photo, unboxing video, ticket extraction)
//   4. Meesho RTO: Wrong-Barcoded package (RTO issue, flyer barcode fill, ticket extraction)
//   5. Meesho Session Expired: Headless automatic claim detects expired session -> fail fast with loginRequired: true
//   6. Meesho Duplicate Claim: My Tickets search finds this sub order's ticket -> recorded (ticket_recovered), never refiled
//   7. Flipkart SPF Claim: Wrong Return (Returns search, eligibility check, multi-file evidence upload, IN... Incident ID extraction)
//   8. Myntra SPF Claim: Missing Items goes to a person before the portal opens (the live form asks for a Disputed Amount)

import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import type { JobExecutionBundle } from "./src/agent-client.ts"
import type { SupplierBrowserApi } from "./src/browser-adapter.ts"
import { MeeshoAutomation } from "./src/marketplaces/meesho.ts"
import { FlipkartAutomation } from "./src/marketplaces/flipkart.ts"
import { MyntraAutomation } from "./src/marketplaces/myntra.ts"

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function createDummyEvidenceFile(dir: string, name: string, sizeBytes: number = 1024): string {
  const filePath = path.join(dir, name)
  fs.writeFileSync(filePath, Buffer.alloc(sizeBytes, 0x61))
  return filePath
}

type BrowserFormState = {
  authenticated: boolean
  route: string
  subOrderId?: string
  orderNumber?: string
  awb?: string
  packetId?: string
  packetState?: string
  description?: string
  uploadedFiles: Record<string, string[]>
  /** Meesho's My Tickets search result for the claim's sub order (empty: no ticket yet). */
  myTickets?: Array<{ ticketId: string; issue: string; status: string }>
  ticketAfterSubmit?: string
  formSubmitted: boolean
  /** The Meesho create form's Issue box. */
  issueShown?: string
}

function createSimulatedSupplierBrowser(state: BrowserFormState, workDir: string): SupplierBrowserApi {
  return {
    profileDirectory: workDir,
    async connectToPage() {},
    async send() { return {} },
    async navigate(url: string) {
      state.route = url
      if ((url.includes("/root/login") || url === "https://supplier.meesho.com" || url === "https://supplier.meesho.com/") && state.authenticated) {
        state.route = "https://supplier.meesho.com/panel/v3/new/experience/syn-seller-slug/home"
      }
    },
    async evaluate<T>(script: string): Promise<T> {
      if (script.startsWith("/*ms:ticket-search*/")) return { applied: true, rows: state.myTickets || [] } as unknown as T

      // Session status
      if (script.includes("isPortalLoggedIn")) {
        return (state.authenticated && !state.route.includes("/login")) as unknown as T
      }
      if (script.includes('input[type="password"]')) {
        return (!state.authenticated) as unknown as T
      }
      if (script.trim() === "window.location.href") {
        return state.route as unknown as T
      }
      if (script.includes("text.length > 40")) {
        return state.authenticated as unknown as T
      }

      // Ineligible & early blocker check (empty when eligible)
      if (script.includes("isErrorStyled") || script.includes("detectMeeshoEarlyBlocker")) {
        return "" as unknown as T
      }

      if (script.includes("issue\\b")) return (state.issueShown || "") as unknown as T

      // Raise ticket button & category navigation
      if (script.includes("Raise a Ticket")) {
        return true as unknown as T
      }

      // Form presence check
      if (script.includes("Sub Order") || script.includes("suborder") || script.includes("subOrderInputSelector")) {
        return (!state.formSubmitted && state.route.includes("support")) as unknown as T
      }

      // Packet state selection
      if (script.includes("state of the packet") || script.includes("State of the packet")) {
        return true as unknown as T
      }

      // Input elements search
      if (script.includes('input[type="file"]')) {
        return ["file_box", "file_waybill", "file_product", "file_video"] as unknown as T
      }

      // Upload acknowledgement check
      if (script.includes("hasName") || script.includes("hasThumb")) {
        return { files: 1, ack: true, error: "" } as unknown as T
      }

      // Submit disabled check
      if (script.includes("btn.classList.contains('disabled')") || script.includes("btn.getAttribute('aria-disabled')") || script.includes("submitDisabledJs") || (script.includes("isSubmitText") && script.includes("disabled"))) {
        return false as unknown as T
      }

      // Submit execution click (IIFE from meeshoSubmitClickScript, flipkartSubmitClickScript, or myntraSubmitClickScript)
      if (script.includes("isSubmitText") || (script.includes("target.click()") && script.includes("Submit"))) {
        state.formSubmitted = true
        return true as unknown as T
      }

      // Confirmation URL & text
      if (script.includes("innerText") && script.includes("location.href")) {
        if (state.formSubmitted && state.ticketAfterSubmit) {
          return {
            href: `${state.route}/ticket/${state.ticketAfterSubmit}`,
            text: `Thank you! Your ticket ${state.ticketAfterSubmit} has been raised successfully.`
          } as unknown as T
        }
        return { href: state.route, text: "" } as unknown as T
      }

      return true as unknown as T
    },
    async captureScreenshot(outputPath: string): Promise<string> {
      fs.writeFileSync(outputPath, Buffer.from("SYN_PNG_DATA"))
      return outputPath
    },
    async detectCaptchaOrOtp() {
      return { challengeDetected: false }
    },
    async delay() {},
    async humanType(selector: string, text: string): Promise<boolean> {
      if (selector.includes("suborder") || selector.includes("Sub Order")) state.subOrderId = text
      if (selector.includes("awb") || selector.includes("AWB")) state.awb = text
      if (selector.includes("packet") || selector.includes("Packet")) state.packetId = text
      if (selector.includes("description") || selector.includes("textarea")) state.description = text
      return true
    },
    async humanClick(): Promise<boolean> {
      return true
    },
    async clickByTextIncludes(): Promise<boolean> {
      return true
    },
    async clickByExactText(): Promise<boolean> {
      return true
    },
    async clickVisibleLabel(): Promise<boolean> {
      return true
    },
    async clickLabelInDom() {
      return { clicked: true, href: "" }
    },
    async uploadViaChooser() {
      return true
    },
    async setFileInputFiles(selector: string, filePaths: string[]): Promise<boolean> {
      state.uploadedFiles[selector] = filePaths
      return true
    },
    async close() {},
  }
}

type TestJobOverrides = Omit<Partial<JobExecutionBundle>, "claim" | "credentials"> & {
  credentials?: Partial<JobExecutionBundle["credentials"]>
  claim?: Partial<JobExecutionBundle["claim"]>
}

function buildTestJob(overrides: TestJobOverrides): JobExecutionBundle {
  const claimOverrides = overrides.claim || {}
  return {
    jobId: overrides.jobId || 101,
    claimId: overrides.claimId || 501,
    stage: overrides.stage || "submitting",
    checkpoint: overrides.checkpoint,
    claimStatus: overrides.claimStatus || "submitting",
    marketplace: overrides.marketplace || "meesho",
    accountName: overrides.accountName || "default",
    portalUrl: overrides.portalUrl || "https://supplier.meesho.com",
    credentials: {
      username: overrides.credentials?.username ?? "syn_seller",
      password: overrides.credentials?.password ?? "syn_password",
      authState: overrides.credentials?.authState ?? {},
    },
    automationMode: overrides.automationMode || "full_auto",
    requireApprovalBeforeSubmit: overrides.requireApprovalBeforeSubmit ?? false,
    claim: {
      orderNumber: claimOverrides.orderNumber || "12345678901",
      subOrderId: claimOverrides.subOrderId || "12345678901_1",
      trackingId: claimOverrides.trackingId || "AWB99887766",
      packetId: claimOverrides.packetId || "PKT112233",
      packetState: claimOverrides.packetState || "Intact",
      marketplaceIssueCode: claimOverrides.marketplaceIssueCode || "wrong_return",
      sku: claimOverrides.sku || "SYN-SKU-001",
      customerName: claimOverrides.customerName || "SYN Customer",
      totalPrice: claimOverrides.totalPrice || 999,
      claimReason: claimOverrides.claimReason || "Wrong item",
      claimTitle: claimOverrides.claimTitle || "Wrong item",
      claimDescription: claimOverrides.claimDescription || "Wrong item received",
      claimContent: claimOverrides.claimContent || "Wrong item received",
      remarks: claimOverrides.remarks || "",
      returnType: claimOverrides.returnType || "Customer Return",
    },
    evidenceFiles: overrides.evidenceFiles || [],
  }
}

test("Scenario 1: Meesho Customer Return - Wrong Product (Intact packet, 4 evidence uploads, exact ticket extracted)", async () => {
  const workDir = createTempDir("SYN-meesho-s1-")
  const imgBox = createDummyEvidenceFile(workDir, "box.jpg")
  const imgWaybill = createDummyEvidenceFile(workDir, "waybill.jpg")
  const imgProd = createDummyEvidenceFile(workDir, "wrong_product.jpg")
  const vidUnboxing = createDummyEvidenceFile(workDir, "unboxing.mp4", 5000)

  const evidenceMap = new Map<string, string[]>([
    ["product_images", [imgProd]],
    ["reverse_waybill", [imgWaybill]],
    ["unboxing_video", [vidUnboxing]],
    ["attachments", [imgBox]],
  ])

  const state: BrowserFormState = {
    authenticated: true,
    route: "https://supplier.meesho.com/panel/v3/new/experience/syn-seller-slug/home",
    uploadedFiles: {},
    ticketAfterSubmit: "98765432101",
    issueShown: "I have received wrong return",
    formSubmitted: false,
  }

  const browser = createSimulatedSupplierBrowser(state, workDir)
  const job = buildTestJob({
    jobId: 101,
    claimId: 501,
    marketplace: "meesho",
    portalUrl: "https://supplier.meesho.com",
    credentials: { username: "syn_seller", password: "syn_password", authState: {} },
    claim: {
      subOrderId: "12345678901_1",
      orderNumber: "12345678901",
      trackingId: "AWB99887766",
      packetId: "PKT112233",
      marketplaceIssueCode: "wrong_return",
      packetState: "Intact",
      returnType: "Customer Return",
      claimDescription: "Customer returned completely wrong generic item instead of ordered garment.",
    },
    requireApprovalBeforeSubmit: false,
  })

  const automation = new MeeshoAutomation(browser, job, evidenceMap, workDir)
  const result = await automation.execute("submit")

  assert.equal(result.success, true, `Claim execution should succeed, got reason: ${result.manualActionReason}`)
  assert.equal(result.stage, "completed", "Stage should be completed")
  assert.equal(result.marketplaceClaimId, "98765432101", "Exact Ticket ID should be extracted")
  assert.ok(fs.existsSync(result.screenshotPath || ""), "Confirmation screenshot should be saved")
  fs.rmSync(workDir, { recursive: true, force: true })
})

test("Scenario 2: Meesho Customer Return - Missing Items / Empty Box (Tampered packet, 3 evidence uploads)", async () => {
  const workDir = createTempDir("SYN-meesho-s2-")
  const imgBox = createDummyEvidenceFile(workDir, "empty_box.jpg")
  const imgWaybill = createDummyEvidenceFile(workDir, "waybill.jpg")
  const vidUnboxing = createDummyEvidenceFile(workDir, "unboxing.mp4", 4000)

  const evidenceMap = new Map<string, string[]>([
    ["reverse_waybill", [imgWaybill]],
    ["unboxing_video", [vidUnboxing]],
    ["attachments", [imgBox]],
  ])

  const state: BrowserFormState = {
    authenticated: true,
    route: "https://supplier.meesho.com/panel/v3/new/experience/syn-seller-slug/home",
    uploadedFiles: {},
    ticketAfterSubmit: "98765432102",
    issueShown: "Item/s are missing in my return",
    formSubmitted: false,
  }

  const browser = createSimulatedSupplierBrowser(state, workDir)
  const job = buildTestJob({
    jobId: 102,
    claimId: 502,
    marketplace: "meesho",
    portalUrl: "https://supplier.meesho.com",
    credentials: { username: "syn_seller", password: "syn_password", authState: {} },
    claim: {
      subOrderId: "12345678902_1",
      orderNumber: "12345678902",
      trackingId: "AWB99887767",
      packetId: "PKT112234",
      marketplaceIssueCode: "missing_items",
      packetState: "Tampered",
      returnType: "Customer Return",
      claimDescription: "Parcel arrived cut open and completely empty. Inner item stolen.",
    },
    requireApprovalBeforeSubmit: false,
  })

  const automation = new MeeshoAutomation(browser, job, evidenceMap, workDir)
  const result = await automation.execute("submit")

  assert.equal(result.success, true, `Claim execution should succeed, got reason: ${result.manualActionReason}`)
  assert.equal(result.stage, "completed")
  assert.equal(result.marketplaceClaimId, "98765432102")
  fs.rmSync(workDir, { recursive: true, force: true })
})

test("Scenario 3: Meesho Customer Return - Damaged Product (Intact packet, damage photo + unboxing video)", async () => {
  const workDir = createTempDir("SYN-meesho-s3-")
  const imgDamage = createDummyEvidenceFile(workDir, "damaged_item.jpg")
  const imgWaybill = createDummyEvidenceFile(workDir, "waybill.jpg")
  const vidUnboxing = createDummyEvidenceFile(workDir, "unboxing.mp4", 4000)

  const evidenceMap = new Map<string, string[]>([
    ["product_images", [imgDamage]],
    ["reverse_waybill", [imgWaybill]],
    ["unboxing_video", [vidUnboxing]],
  ])

  const state: BrowserFormState = {
    authenticated: true,
    route: "https://supplier.meesho.com/panel/v3/new/experience/syn-seller-slug/home",
    uploadedFiles: {},
    ticketAfterSubmit: "98765432103",
    issueShown: "I have received damaged return",
    formSubmitted: false,
  }

  const browser = createSimulatedSupplierBrowser(state, workDir)
  const job = buildTestJob({
    jobId: 103,
    claimId: 503,
    marketplace: "meesho",
    portalUrl: "https://supplier.meesho.com",
    credentials: { username: "syn_seller", password: "syn_password", authState: {} },
    claim: {
      subOrderId: "12345678903_1",
      orderNumber: "12345678903",
      trackingId: "AWB99887768",
      packetId: "PKT112235",
      marketplaceIssueCode: "damaged_return",
      packetState: "Intact",
      returnType: "Customer Return",
      claimDescription: "Product received torn and crushed inside unopened plastic seal.",
    },
    requireApprovalBeforeSubmit: false,
  })

  const automation = new MeeshoAutomation(browser, job, evidenceMap, workDir)
  const result = await automation.execute("submit")

  assert.equal(result.success, true, `Claim execution should succeed, got reason: ${result.manualActionReason}`)
  assert.equal(result.stage, "completed")
  assert.equal(result.marketplaceClaimId, "98765432103")
  fs.rmSync(workDir, { recursive: true, force: true })
})

test("Scenario 4: Meesho RTO - Wrong-Barcoded package (RTO issue & flyer ID)", async () => {
  const workDir = createTempDir("SYN-meesho-s4-")
  const imgFlyer = createDummyEvidenceFile(workDir, "flyer_barcode.jpg")
  const imgWaybill = createDummyEvidenceFile(workDir, "waybill.jpg")
  const vidUnboxing = createDummyEvidenceFile(workDir, "unboxing.mp4", 3500)

  const evidenceMap = new Map<string, string[]>([
    ["product_images", [imgFlyer]],
    ["reverse_waybill", [imgWaybill]],
    ["unboxing_video", [vidUnboxing]],
  ])

  const state: BrowserFormState = {
    authenticated: true,
    route: "https://supplier.meesho.com/panel/v3/new/experience/syn-seller-slug/home",
    uploadedFiles: {},
    ticketAfterSubmit: "98765432104",
    issueShown: "I have received a wrong barcoded package in RTO",
    formSubmitted: false,
  }

  const browser = createSimulatedSupplierBrowser(state, workDir)
  const job = buildTestJob({
    jobId: 104,
    claimId: 504,
    marketplace: "meesho",
    portalUrl: "https://supplier.meesho.com",
    credentials: { username: "syn_seller", password: "syn_password", authState: {} },
    claim: {
      subOrderId: "12345678904_1",
      orderNumber: "12345678904",
      trackingId: "AWB99887769",
      packetId: "FL-998811",
      marketplaceIssueCode: "wrong_barcode_rto",
      packetState: "Intact",
      returnType: "Courier Return / RTO",
      claimDescription: "RTO flyer has mismatched tracking barcode that belongs to another seller.",
    },
    requireApprovalBeforeSubmit: false,
  })

  const automation = new MeeshoAutomation(browser, job, evidenceMap, workDir)
  const result = await automation.execute("submit")

  assert.equal(result.success, true, `Claim execution should succeed, got reason: ${result.manualActionReason}`)
  assert.equal(result.stage, "completed")
  assert.equal(result.marketplaceClaimId, "98765432104")
  fs.rmSync(workDir, { recursive: true, force: true })
})

test("Scenario 5: Meesho Session Expired - Headless claim detects expired session -> fails fast with loginRequired: true", async () => {
  const workDir = createTempDir("SYN-meesho-s5-")
  const state: BrowserFormState = {
    authenticated: false,
    route: "https://supplier.meesho.com/panel/v3/new/root/login",
    uploadedFiles: {},
    formSubmitted: false,
  }

  const browser = createSimulatedSupplierBrowser(state, workDir)
  const job = buildTestJob({
    jobId: 105,
    claimId: 505,
    marketplace: "meesho",
    portalUrl: "https://supplier.meesho.com",
    credentials: { username: "", password: "", authState: {} },
    claim: {
      subOrderId: "12345678905_1",
      orderNumber: "12345678905",
      marketplaceIssueCode: "wrong_return",
      packetState: "Intact",
      returnType: "Customer Return",
    },
    requireApprovalBeforeSubmit: false,
  })

  const automation = new MeeshoAutomation(browser, job, new Map(), workDir)
  const result = await automation.execute("submit")

  assert.equal(result.success, false, "Execution should pause gracefully")
  assert.equal(result.stage, "manual_intervention_required")
  assert.equal(result.loginRequired, true, "loginRequired must be flagged so desktop prompts operator")
  assert.equal(result.checkpoint, "login_required")
  assert.ok(fs.existsSync(result.screenshotPath || ""), "Screenshot must be captured")
  fs.rmSync(workDir, { recursive: true, force: true })
})

test("Scenario 6: Meesho Duplicate Claim - an existing ticket for the order is recorded, never filed again", async () => {
  const workDir = createTempDir("SYN-meesho-s6-")
  const freshState = (): BrowserFormState => ({
    authenticated: true,
    route: "https://supplier.meesho.com/panel/v3/new/experience/syn-seller-slug/home",
    uploadedFiles: {},
    myTickets: [{ ticketId: "98765432106", issue: "I have received wrong return", status: "Issue Raised" }],
    formSubmitted: false,
  })
  const state = freshState()

  const browser = createSimulatedSupplierBrowser(state, workDir)
  const job = buildTestJob({
    jobId: 106,
    claimId: 506,
    marketplace: "meesho",
    portalUrl: "https://supplier.meesho.com",
    credentials: { username: "syn_seller", password: "syn_password", authState: {} },
    claim: {
      subOrderId: "12345678906_1",
      orderNumber: "12345678906",
      trackingId: "AWB99887771",
      packetId: "PKT112238",
      marketplaceIssueCode: "wrong_return",
      packetState: "Intact",
      returnType: "Customer Return",
    },
    requireApprovalBeforeSubmit: false,
  })

  const automation = new MeeshoAutomation(browser, job, new Map(), workDir)
  const result = await automation.execute("submit")

  assert.equal(result.success, true)
  assert.equal(result.stage, "completed")
  assert.equal(result.checkpoint, "ticket_recovered")
  assert.equal(result.marketplaceClaimId, "98765432106")
  assert.equal(state.formSubmitted, false, "no second ticket is filed")

  // An account that needs approval records the ticket only from an approved run: its prepare run hands it to a person.
  const approvalState = freshState()
  const prepared = await new MeeshoAutomation(createSimulatedSupplierBrowser(approvalState, workDir), { ...job, requireApprovalBeforeSubmit: true }, new Map(), workDir).execute("prepare")
  assert.equal(prepared.stage, "manual_intervention_required")
  assert.equal(prepared.checkpoint, "duplicate_ticket_found")
  assert.match(prepared.manualActionReason || "", /already shows ticket 98765432106/i)
  assert.equal(approvalState.formSubmitted, false)

  // This sub order's ticket under another issue: a person checks it, it is never recorded here and nothing is filed.
  const otherIssueState: BrowserFormState = { ...freshState(), myTickets: [{ ticketId: "98765432107", issue: "Item/s are missing in my return", status: "Issue Raised" }] }
  const otherIssue = await new MeeshoAutomation(createSimulatedSupplierBrowser(otherIssueState, workDir), job, new Map(), workDir).execute("submit")
  assert.equal(otherIssue.stage, "manual_intervention_required")
  assert.equal(otherIssue.checkpoint, "duplicate_ticket_found")
  assert.match(otherIssue.manualActionReason || "", /ticket 98765432107 \(issue Item\/s are missing in my return\) for sub order 12345678906_1/)
  assert.equal(otherIssue.marketplaceClaimId, undefined, "a ticket under another issue is not recorded on this claim")
  assert.equal(otherIssueState.formSubmitted, false)
  fs.rmSync(workDir, { recursive: true, force: true })
})

test("Scenario 7: Flipkart SPF Claim - one evidence photo is held for a person before the portal opens (the live form needs a label and 3+ photos)", async () => {
  // The full live-form flow (find return, issue type, uploads, Claim ID read-back) is in flipkart-claim-flow.test.ts.
  const workDir = createTempDir("SYN-flipkart-s7-")
  const evidenceMap = new Map<string, string[]>([
    ["product_images", [createDummyEvidenceFile(workDir, "damaged_prod.jpg")]],
    ["reverse_waybill", [createDummyEvidenceFile(workDir, "shipping_label.jpg")]],
  ])
  const state: BrowserFormState = {
    authenticated: true,
    route: "https://seller.flipkart.com/index.html#dashboard/returnsV2",
    uploadedFiles: {},
    formSubmitted: false,
  }
  const browser = createSimulatedSupplierBrowser(state, workDir)
  let navigated = false
  browser.navigate = async () => { navigated = true }

  const job = buildTestJob({
    jobId: 107,
    claimId: 507,
    marketplace: "flipkart",
    portalUrl: "https://seller.flipkart.com",
    credentials: { username: "syn_flipkart_seller", password: "syn_password", authState: {} },
    claim: {
      orderNumber: "OD4049988771122",
      trackingId: "FMPC99887766",
      marketplaceIssueCode: "wrong_return",
      packetState: "Intact",
      claimDescription: "SYN received a wrong product in return.",
    },
    requireApprovalBeforeSubmit: false,
  })

  const result = await new FlipkartAutomation(browser, job, evidenceMap, workDir).execute("submit")
  assert.equal(result.stage, "manual_intervention_required")
  assert.equal(result.checkpoint, "evidence_missing")
  assert.equal(navigated, false, "the portal is not opened for a claim Flipkart would refuse")
  assert.equal(state.formSubmitted, false)
  fs.rmSync(workDir, { recursive: true, force: true })
})

test("Scenario 8: Myntra SPF Claim - a missing-items claim with no Disputed Amount from the server is held for a person before the portal opens", async () => {
  // The full live-form flow (existing-ticket check, Apply Claim, Issue Category, uploads, ticket read-back) is in myntra-claim-flow.test.ts.
  const workDir = createTempDir("SYN-myntra-s8-")
  const evidenceMap = new Map<string, string[]>([
    ["shipping_label", [createDummyEvidenceFile(workDir, "myntra_label.jpg")]],
    ["product_outer_packing", [1, 2, 3, 4].map((n) => createDummyEvidenceFile(workDir, `myntra_photo_${n}.jpg`))],
  ])
  const state: BrowserFormState = {
    authenticated: true,
    route: "https://partners.myntrainfo.com/SPF",
    uploadedFiles: {},
    formSubmitted: false,
  }
  const browser = createSimulatedSupplierBrowser(state, workDir)
  let navigated = false
  browser.navigate = async () => { navigated = true }

  const job = buildTestJob({
    jobId: 108,
    claimId: 508,
    marketplace: "myntra_vb",
    accountName: "Myntra VB",
    portalUrl: "https://partners.myntrainfo.com/",
    credentials: { username: "syn_myntra_seller", password: "syn_password", authState: {} },
    claim: {
      orderNumber: "100000000123",
      subOrderId: "11000000456",
      trackingId: "SYN-MYSR11",
      marketplaceIssueCode: "missing_items",
      packetState: "Tampered",
      claimDescription: "SYN one set of product pieces omitted by customer.",
    },
    requireApprovalBeforeSubmit: false,
  })

  const result = await new MyntraAutomation(browser, job, evidenceMap, workDir).execute("submit")
  assert.equal(result.stage, "manual_intervention_required")
  assert.equal(result.checkpoint, "disputed_amount_missing")
  assert.match(String(result.manualActionReason), /Partial Return.*Disputed Amount: the server sent none for this order line\. File it by hand/)
  assert.equal(navigated, false, "the portal is not opened for a claim the filer cannot complete")
  assert.equal(state.formSubmitted, false)
  fs.rmSync(workDir, { recursive: true, force: true })
})
