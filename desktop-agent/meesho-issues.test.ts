// M7 §6/§10: Meesho portal mapping and ticket-row parsing are pure so fixtures
// can test them without a browser. SYN data only.
import { describe, it } from "node:test"
import assert from "node:assert/strict"
import os from "node:os"
import {
  MeeshoAutomation,
  MEESHO_PORTAL_ISSUE_LABELS,
  MEESHO_VIDEO_MAX_BYTES,
  MEESHO_VIDEO_SIZE_TOLERANCE_BYTES,
  checkMeeshoEvidenceFileLocal,
  detectMeeshoEarlyBlocker,
  parseMeeshoTicketRow,
  extractMeeshoResolution,
  extractTicketIdFromConfirmation,
  meeshoFilingDescription,
  meeshoSubmitClickScript,
  resolveMeeshoIssueLabel,
  resolveMeeshoPacketLabel,
  resolveMeeshoUploadField,
  summarizeMeeshoUploadFailures,
  validateMeeshoVideoForUpload,
} from "./src/marketplaces/meesho.js"

describe("Meesho Submit click", () => {
  class El {
    clicked = false
    constructor(
      readonly textContent: string,
      readonly value = "",
      readonly disabled = false,
      private readonly ariaDisabled: string | null = null,
      private readonly width = 10,
    ) {}
    getAttribute(name: string): string | null {
      return name === "aria-disabled" ? this.ariaDisabled : null
    }
    getBoundingClientRect(): { width: number; height: number } {
      return { width: this.width, height: 10 }
    }
    scrollIntoView(): void {}
    click(): void { this.clicked = true }
    closest(): this { return this }
  }

  function run(nodes: El[]): El | undefined {
    const document = { querySelectorAll: () => nodes }
    const window = { HTMLInputElement: function HTMLInputElement() { /* marker for instanceof */ } }
    const click = new Function("document", "window", "HTMLInputElement", `${meeshoSubmitClickScript()};`)
    click(document, window, window.HTMLInputElement)
    return nodes.find((node) => node.clicked)
  }

  it("clicks only an enabled control whose text is exactly Submit", () => {
    const submit = new El("Submit")
    const history = new El("Submitted on 21/11")
    assert.equal(run([history, submit]), submit)
    assert.equal(run([new El("Submit", "", true)]), undefined)
    assert.equal(run([new El("Submit", "", false, "true")]), undefined)
    assert.equal(run([new El("Submit", "", false, null, 0)]), undefined)
    assert.equal(run([history]), undefined)
  })
})

describe("Meesho portal issue mapping", () => {
  it("maps every known claim issue code to a portal label", () => {
    assert.equal(resolveMeeshoIssueLabel("wrong_return"), "I have received wrong return")
    assert.equal(resolveMeeshoIssueLabel("missing_items"), "Item/s are missing in my return")
    assert.equal(resolveMeeshoIssueLabel("wrong_barcode_rto"), "I have received a wrong barcoded package in RTO")
    assert.equal(resolveMeeshoIssueLabel("damaged_return"), "I have received damaged return")
    assert.equal(resolveMeeshoIssueLabel("used_product"), "I have received used product as return")
  })

  it("refuses to map unknown or missing issue codes instead of substituting", () => {
    assert.equal(resolveMeeshoIssueLabel("other"), null)
    assert.equal(resolveMeeshoIssueLabel(""), null)
    assert.equal(resolveMeeshoIssueLabel("  "), null)
    assert.equal(Object.keys(MEESHO_PORTAL_ISSUE_LABELS).length, 5)
  })
})

describe("Meesho parcel-condition mapping", () => {
  it("files Intact only for a recorded Intact, in any case", () => {
    assert.equal(resolveMeeshoPacketLabel("Intact"), "Intact")
    assert.equal(resolveMeeshoPacketLabel("  INTACT "), "Intact")
    assert.equal(resolveMeeshoPacketLabel("tampered"), "Tampered")
    assert.equal(resolveMeeshoPacketLabel("  TAMPERED  "), "Tampered")
  })

  it("defaults Unknown, empty and anything else to Tampered (owner, 2026-12-08)", () => {
    assert.equal(resolveMeeshoPacketLabel("Unknown"), "Tampered")
    assert.equal(resolveMeeshoPacketLabel(""), "Tampered")
    assert.equal(resolveMeeshoPacketLabel(undefined as unknown as string), "Tampered")
    assert.equal(resolveMeeshoPacketLabel("crushed"), "Tampered")
  })
})

describe("Meesho ticket-row parsing", () => {
  it("returns the row status text for the matching ticket", () => {
    const rows = [
      ["SYN-111111111", "In Progress", "2026-10-01"],
      ["SYN-222222222", "Resolved", "2026-10-02"],
    ]
    // A bare Resolved row carries no approval hint: the server decides from the raw text.
    assert.deepEqual(parseMeeshoTicketRow(rows, "SYN-222222222"), { statusText: "Resolved | 2026-10-02" })
  })

  it("flags unambiguous paid and rejected wording only", () => {
    assert.deepEqual(parseMeeshoTicketRow([["SYN-1", "Claim Paid"]], "SYN-1"), {
      statusText: "Claim Paid",
      normalizedStatus: "paid",
    })
    assert.deepEqual(parseMeeshoTicketRow([["SYN-1", "Rejected: not eligible"]], "SYN-1"), {
      statusText: "Rejected: not eligible",
      normalizedStatus: "rejected",
    })
    assert.deepEqual(parseMeeshoTicketRow([["SYN-1", "Under Review"]], "SYN-1"), {
      statusText: "Under Review",
    })
    // A bare Completed row is progress narration, not approval evidence.
    assert.deepEqual(parseMeeshoTicketRow([["SYN-1", "Completed"]], "SYN-1"), {
      statusText: "Completed",
    })
  })

  it("infers nothing when the ticket row is absent", () => {
    assert.equal(parseMeeshoTicketRow([["SYN-1", "Resolved"]], "SYN-9"), null)
    assert.equal(parseMeeshoTicketRow([], "SYN-1"), null)
    assert.equal(parseMeeshoTicketRow([["SYN-1", "Resolved"]], ""), null)
  })
})

describe("Meesho upload-field mapping (M9 Phase 6: Claim #1 regression)", () => {
  it("maps the five production upload boxes to their evidence fields", () => {
    assert.equal(resolveMeeshoUploadField("barcode_image_link_6"), "barcode_image")
    assert.equal(resolveMeeshoUploadField("product_image_link_7"), "product_images")
    assert.equal(resolveMeeshoUploadField("product_reverse_way_bill_link_8"), "reverse_waybill")
    assert.equal(resolveMeeshoUploadField("product_openingvideo_link_9"), "unboxing_video")
    assert.equal(resolveMeeshoUploadField("attachments_12"), "attachments")
  })

  it("returns null for empty or unknown inputs instead of guessing", () => {
    assert.equal(resolveMeeshoUploadField(""), null)
    assert.equal(resolveMeeshoUploadField("some_random_box"), null)
  })

  it("rejects missing, empty, and wrong-MIME local evidence files", async () => {
    const { default: fs } = await import("node:fs")
    const { default: os } = await import("node:os")
    const { default: path } = await import("node:path")
    assert.equal(checkMeeshoEvidenceFileLocal("D:/no-such-dir/SYN-missing.jpg").ok, false)
    assert.equal(checkMeeshoEvidenceFileLocal("D:/no-such-dir/SYN-missing.jpg").reason, "file missing on disk")
    // Wrong MIME: a real non-empty .txt file must be rejected by extension.
    const tmpTxt = path.join(os.tmpdir(), `SYN-meesho-mime-${Date.now()}.txt`)
    fs.writeFileSync(tmpTxt, "SYN not an image")
    try {
      const mimeCheck = checkMeeshoEvidenceFileLocal(tmpTxt)
      assert.equal(mimeCheck.ok, false)
      assert.ok(mimeCheck.reason.includes("MIME"))
    } finally {
      fs.rmSync(tmpTxt, { force: true })
    }
    // Empty file: a real zero-byte .jpg must be rejected, not attached.
    const tmpEmpty = path.join(os.tmpdir(), `SYN-meesho-empty-${Date.now()}.jpg`)
    fs.writeFileSync(tmpEmpty, "")
    try {
      const emptyCheck = checkMeeshoEvidenceFileLocal(tmpEmpty)
      assert.equal(emptyCheck.ok, false)
      assert.ok(emptyCheck.reason.includes("empty"))
    } finally {
      fs.rmSync(tmpEmpty, { force: true })
    }
  })

  it("names the exact failed field and attachment status for the claim panel", () => {
    const summary = summarizeMeeshoUploadFailures([
      { inputId: "barcode_image_link_6", field: "barcode_image", ok: false, reason: "no portal acknowledgement (files=1, no file name/thumbnail/success chip nearby)", attachedCount: 1, portalAck: false },
      { inputId: "attachments_12", field: "attachments", ok: false, reason: "DOM.setFileInputFiles rejected the files", attachedCount: 0, portalAck: false },
    ])
    assert.ok(summary.includes("#barcode_image_link_6 (barcode_image)"))
    assert.ok(summary.includes("#attachments_12 (attachments)"))
    assert.ok(summary.includes("portalAck=no"))
  })
})

describe("Meesho ticket resolution and rejection reason extraction", () => {
  it("extracts rejection reason from agent remarks and resolution notes", () => {
    const text1 = "Ticket #123456789. Rejection reason: AWB / Reverse waybill barcode is not clear or missing. Please refer to return guidelines."
    const res1 = extractMeeshoResolution(text1)
    assert.equal(res1.rejectionReason, "AWB / Reverse waybill barcode is not clear or missing")

    const text2 = "Your claim has been reviewed. Claim rejected due to: Unboxing video does not display full package condition from all sides."
    const res2 = extractMeeshoResolution(text2)
    assert.equal(res2.rejectionReason, "Unboxing video does not display full package condition from all sides")

    const text3 = "Reason for rejection: Claim raised after the 7 day policy window."
    const res3 = extractMeeshoResolution(text3)
    assert.equal(res3.rejectionReason, "Claim raised after the 7 day policy window")
  })

  it("extracts approved compensation amount when present", () => {
    const text1 = "Ticket #987654321. Approved amount of ₹549 will be credited to your bank account within 3 business days."
    const res1 = extractMeeshoResolution(text1)
    assert.equal(res1.approvedAmount, 549)

    const text2 = "Resolution note: Compensation: Rs. 1,299.50 approved by claims department."
    const res2 = extractMeeshoResolution(text2)
    assert.equal(res2.approvedAmount, 1299.5)

    const text3 = "Claim Approved. ₹850 credited to supplier balance."
    const res3 = extractMeeshoResolution(text3)
    assert.equal(res3.approvedAmount, 850)

    const text4 = "Claim approved for ₹749."
    const res4 = extractMeeshoResolution(text4)
    assert.equal(res4.approvedAmount, 749)
  })

  it("handles empty or uninformative resolution text gracefully", () => {
    assert.deepEqual(extractMeeshoResolution(""), {})
    assert.deepEqual(extractMeeshoResolution("Under investigation"), {})
  })
})

describe("Meesho unpacking-video upload gate (legacy filer port)", () => {
  it("accepts .mp4 within the 23 MB portal limit plus the MiB tolerance", () => {
    assert.deepEqual(validateMeeshoVideoForUpload("D:/evidence/SYN-unboxing.mp4", MEESHO_VIDEO_MAX_BYTES), { ok: true })
    // Exactly at the 512 KiB binary-MB/MiB tolerance still passes.
    assert.deepEqual(
      validateMeeshoVideoForUpload("D:/evidence/SYN-unboxing.mp4", MEESHO_VIDEO_MAX_BYTES + MEESHO_VIDEO_SIZE_TOLERANCE_BYTES),
      { ok: true },
    )
  })

  it("rejects an oversized .mp4 naming the real portal limit", () => {
    const size = Math.round(25.4 * 1024 * 1024)
    const res = validateMeeshoVideoForUpload("D:/evidence/SYN-unboxing.mp4", size)
    assert.equal(res.ok, false)
    if (!res.ok) {
      assert.equal(res.reason, "Unpacking video is 25.4 MB; Meesho accepts at most 23 MB (.mp4 only).")
    }
  })

  it("rejects files past the tolerance even by one byte", () => {
    const res = validateMeeshoVideoForUpload("D:/evidence/SYN-unboxing.mp4", MEESHO_VIDEO_MAX_BYTES + MEESHO_VIDEO_SIZE_TOLERANCE_BYTES + 1)
    assert.equal(res.ok, false)
    if (!res.ok) assert.ok(res.reason.includes("23 MB"), res.reason)
  })

  it("rejects webm/mov/other formats even when small, naming the .mp4-only limit", () => {
    for (const f of ["D:/evidence/SYN-unboxing.webm", "D:/evidence/SYN-unboxing.mov", "D:/evidence/SYN-unboxing.avi"]) {
      const res = validateMeeshoVideoForUpload(f, 1024)
      assert.equal(res.ok, false)
      if (!res.ok) assert.ok(/\.mp4/.test(res.reason), res.reason)
    }
  })
})

describe("Meesho early blocker detection (legacy filer port)", () => {
  it("flags every portal skip message, case-insensitively", () => {
    const texts = [
      "Return order has been delivered to the customer",
      "A ticket already exists for this sub order",
      "This order is NOT ELIGIBLE for a claim",
      "You can create this ticket only if the return is delivered",
      "A claim was already raised for this order",
      "Duplicate claim request",
    ]
    for (const text of texts) {
      assert.equal(detectMeeshoEarlyBlocker(text), text)
    }
  })

  it("returns null for ordinary form text and empty input", () => {
    assert.equal(detectMeeshoEarlyBlocker("Please upload a clear unboxing video of the package"), null)
    assert.equal(detectMeeshoEarlyBlocker("Sub Order 1234567890123 verified successfully"), null)
    assert.equal(detectMeeshoEarlyBlocker(""), null)
    assert.equal(detectMeeshoEarlyBlocker("   "), null)
  })
})

class TestableMeeshoAutomation extends MeeshoAutomation {
  getExposedEvidenceMap(): Map<string, string[]> {
    return this.evidenceFilesMap
  }
  getExposedWorkDir(): string {
    return this.workDir
  }
}

describe("Meesho claim on several sub-orders", () => {
  it("stops for a person before touching the portal instead of filing on the first sub-order", async () => {
    const touched: string[] = []
    const mockBrowser: any = new Proxy({}, {
      get: (_target, prop) => (prop === "then" ? undefined : async () => { touched.push(String(prop)); return false }),
    })
    const mockJob: any = {
      jobId: 1,
      claimId: 1,
      portalUrl: "",
      credentials: { username: "", password: "" },
      claim: { marketplaceIssueCode: "missing_items", packetState: "Intact", subOrderId: "SYN-SUB-A, SYN-SUB-B" },
    }
    const res = await new MeeshoAutomation(mockBrowser, mockJob).execute("submit")
    assert.equal(res.success, false)
    assert.equal(res.stage, "manual_intervention_required")
    assert.equal(res.checkpoint, "multiple_sub_orders")
    assert.match(res.manualActionReason || "", /SYN-SUB-A, SYN-SUB-B/)
    assert.deepEqual(touched, [])
  })
})

describe("Meesho filing description", () => {
  const claim = {
    marketplaceIssueCode: "wrong_return",
    subOrderId: "SYN-SUB-1_1",
    orderNumber: "SYN-ORD-1",
    trackingId: "SYN-AWB-1",
    packetId: "SYN-PKT-1",
    sku: "SYN-SKU-1",
  }

  it("states what happened for each issue, then the order references, packet state and attachments", () => {
    const refs = "Sub Order ID: SYN-SUB-1_1, AWB: SYN-AWB-1, Packet ID: SYN-PKT-1, Ordered SKU: SYN-SKU-1, State of the packet: Tampered."
    const attached = "Product images, the reverse waybill and the unpacking video are attached."
    const expected: Record<string, string> = {
      wrong_return: "We received a wrong product in the return.",
      missing_items: "Item(s) were missing from the return.",
      wrong_barcode_rto: "We received a wrong barcoded package in RTO.",
      damaged_return: "We received a damaged product in the return.",
      used_product: "We received a used product as the return.",
    }
    for (const [code, sentence] of Object.entries(expected)) {
      assert.equal(meeshoFilingDescription({ ...claim, marketplaceIssueCode: code }, "Tampered"), `${sentence} ${refs} ${attached}`)
    }
  })

  it("leaves out values the bundle does not have instead of inventing them", () => {
    const text = meeshoFilingDescription({ ...claim, sku: "", packetId: "  ", subOrderId: "" }, "Intact")
    assert.equal(text, "We received a wrong product in the return. Sub Order ID: SYN-ORD-1, AWB: SYN-AWB-1, State of the packet: Intact. Product images, the reverse waybill and the unpacking video are attached.")
    assert.doesNotMatch(text, /SKU|Packet ID/)
  })

  it("lists the missing parts and units on a missing-items claim only", () => {
    const missing = { ...claim, marketplaceIssueCode: "missing_items", missingComponents: ["SYN-Top", " ", "SYN-Dupatta"], affectedQuantity: 2 }
    assert.match(meeshoFilingDescription(missing, "Tampered"), /^Item\(s\) were missing from the return\. Missing: SYN-Top, SYN-Dupatta\. Units affected: 2\. Sub Order ID/)
    assert.doesNotMatch(meeshoFilingDescription({ ...missing, marketplaceIssueCode: "wrong_return" }, "Tampered"), /Missing:|Units affected/)
    assert.doesNotMatch(meeshoFilingDescription({ ...missing, missingComponents: [], affectedQuantity: 0 }, "Tampered"), /Missing:|Units affected/)
  })

  it("never exceeds Meesho's 1000-character Description limit", () => {
    const long = { ...claim, marketplaceIssueCode: "missing_items", missingComponents: Array.from({ length: 200 }, (_, i) => `SYN-Part-${i}`) }
    assert.equal(meeshoFilingDescription(long, "Tampered").length, 1000)
  })
})

describe("MeeshoAutomation and BaseMarketplaceAutomation defaults", () => {
  it("initializes with default evidenceFilesMap and workDir when optional arguments are omitted", () => {
    const mockBrowser: any = {}
    const mockJob: any = { jobId: 1, claimId: 1, claim: {} }
    const automation = new TestableMeeshoAutomation(mockBrowser, mockJob)
    assert.equal(automation.marketplaceName, "Meesho")
    assert.ok(automation.getExposedEvidenceMap() instanceof Map)
    assert.equal(automation.getExposedEvidenceMap().size, 0)
    assert.equal(automation.getExposedWorkDir(), os.tmpdir())
  })
})

describe("extractTicketIdFromConfirmation", () => {
  it("extracts ticket ID from confirmation URL or body text while excluding order/AWB IDs", () => {
    const exclude = new Set(["123456789012", "999888777666"])
    assert.equal(
      extractTicketIdFromConfirmation("https://supplier.meesho.com/panel/v3/new/experience/abc/support/ticket/98765432101", "", exclude),
      "98765432101",
    )
    assert.equal(
      extractTicketIdFromConfirmation(
        "https://supplier.meesho.com/panel/v3/new/experience/abc/support",
        "Sub Order 123456789012 Ticket ID: 98765432102 raised successfully",
        exclude,
      ),
      "98765432102",
    )
    assert.equal(
      extractTicketIdFromConfirmation(
        "https://supplier.meesho.com/panel/v3/new/experience/abc/support",
        "Ticket for order 123456789012 is pending",
        exclude,
      ),
      "",
    )
  })

  it("checkClaimStatus triggers loginRequired when session expired even if stored portalUrl already has a seller slug", async () => {
    const envKeys = ["MEESHOID", "MEESHO_ID", "MEESHO_USERNAME", "MEESHO_PWD", "MEESHO_PASSWORD", "MEESHO_PASS"] as const
    const savedEnv: Record<string, string | undefined> = {}
    for (const k of envKeys) {
      savedEnv[k] = process.env[k]
      delete process.env[k]
    }
    const origNow = Date.now
    let fakeNow = 100_000
    Date.now = () => {
      fakeNow += 2000
      return fakeNow
    }
    try {
      const mockBrowser: any = {
        async navigate() {},
        async evaluate(script: string) {
          if (script.trim() === "window.location.href") return "https://supplier.meesho.com/panel/v3/new/root/login"
          if (script.includes("isPortalLoggedIn")) return false
          if (script.includes("hasPassword")) return { text: "", hasPassword: true }
          return false
        },
        async humanClick() { return true },
        async detectCaptchaOrOtp() { return { challengeDetected: false } },
        async showForManualStep() {},
        async delay() {},
      }
      const mockJob: any = {
        jobId: 1,
        claimId: 1,
        portalUrl: "https://supplier.meesho.com/panel/v3/new/experience/SYN-SLUG/support",
        credentials: { username: "", password: "" },
        claim: {},
      }
      const automation = new MeeshoAutomation(mockBrowser, mockJob)
      const res = await automation.checkClaimStatus("98765432101")
      assert.equal(res.supported, true)
      if (res.supported) {
        assert.equal(res.statusText, "")
        assert.equal(res.loginRequired, true)
      }
    } finally {
      Date.now = origNow
      for (const k of envKeys) {
        if (savedEnv[k] !== undefined) process.env[k] = savedEnv[k]
        else delete process.env[k]
      }
    }
  })
})

describe("Meesho ticket check on a new view (night of 2026-12-11: 15 reads timed out)", () => {
  // A new native view has no page; reading it waits until the adapter's 20 s timeout. The reader must load the panel first.
  function blankViewBrowser() {
    const visited: string[] = []
    const reads: string[] = []
    const browser: any = {
      async navigate(url: string) { visited.push(url) },
      async evaluate(script: string) {
        reads.push(script)
        if (!visited.length) throw new Error("Page evaluate timed out after 20s.")
        const here = visited[visited.length - 1]
        if (script.trim() === "window.location.href") return here.includes("/support/ticket/") ? here : "https://supplier.meesho.com/panel/v3/new/experience/SYN-SLUG/home"
        if (script.includes("hasPassword")) return { text: "Welcome back SYN supplier", hasPassword: false }
        if (script.includes("text.length > 40")) return true
        if (script.includes("const selectors")) return ["SYN ticket 98765432101 Status In Progress. Our team is reviewing your claim for this sub order."]
        return []
      },
      async captureScreenshot(output: string) { return output },
      async detectCaptchaOrOtp() { return { challengeDetected: false } },
      async humanClick() { return true },
      async showForManualStep() {},
      async delay() {},
    }
    return { browser, visited, reads }
  }

  it("opens the panel before its first read and reaches the ticket page", async () => {
    const { browser, visited } = blankViewBrowser()
    const automation = new MeeshoAutomation(browser, { jobId: 1, claimId: 1, portalUrl: "", credentials: { username: "", password: "" }, claim: {} } as any, new Map(), os.tmpdir())
    const res = await automation.checkClaimStatus("98765432101")
    assert.ok(visited.length > 0, "the panel was opened")
    assert.ok(visited.some((url) => url.includes("/support/ticket/98765432101")), JSON.stringify(visited))
    assert.equal(res.supported, true)
    assert.doesNotMatch(String(res.supported && res.note), /timed out/i)
  })

  it("waits for a slow redirect after a restart instead of signing in again on a good session", async () => {
    const visited: string[] = []
    let hrefReads = 0
    const login = "https://supplier.meesho.com/panel/v3/new/root/login"
    const browser: any = {
      async navigate(url: string) { visited.push(url) },
      async evaluate(script: string) {
        if (!visited.length) throw new Error("Page evaluate timed out after 20s.")
        const here = visited[visited.length - 1]
        if (script.trim() === "window.location.href") {
          if (here.includes("/support/ticket/")) return here
          // The saved session's redirect takes two readings (about 4 s) on a PC that just restarted.
          return ++hrefReads <= 2 ? login : "https://supplier.meesho.com/panel/v3/new/experience/SYN-SLUG/home"
        }
        if (script.includes("hasPassword")) return hrefReads <= 2 ? { text: "SYN loading", hasPassword: false } : { text: "Welcome back SYN supplier", hasPassword: false }
        if (script.includes("text.length > 40")) return true
        if (script.includes("const selectors")) return ["SYN ticket 98765432101 Status In Progress. Our team is reviewing your claim for this sub order."]
        return []
      },
      async captureScreenshot(output: string) { return output },
      async detectCaptchaOrOtp() { return { challengeDetected: false } },
      async humanClick() { return true },
      async humanType() { throw new Error("nothing is typed on a good session") },
      async showForManualStep() {},
      async delay() {},
    }
    const automation = new MeeshoAutomation(browser, { jobId: 1, claimId: 1, portalUrl: "", credentials: { username: "SYN-ID", password: "SYN-PW" }, claim: {} } as any, new Map(), os.tmpdir())
    const res = await automation.checkClaimStatus("98765432101")
    assert.equal(visited.filter((url) => url === login).length, 1, `one load of the login address, no second sign-in: ${JSON.stringify(visited)}`)
    assert.ok(visited.some((url) => url.includes("/support/ticket/98765432101")))
    assert.equal(res.supported && res.loginRequired, undefined)
  })

  it("a page whose every read times out ends the redirect wait after about 20 s, not minutes", async () => {
    // Each read takes the adapter's full 20 s before failing; the clock is moved by that much per read.
    const realNow = Date.now
    let now = realNow()
    Date.now = () => now
    let hrefReads = 0
    try {
      const browser: any = {
        async navigate() {},
        async evaluate(script: string) {
          now += 20_000
          if (script.trim() === "window.location.href") hrefReads++
          throw new Error("Page evaluate timed out after 20s.")
        },
        async captureScreenshot(output: string) { return output },
        async detectCaptchaOrOtp() { return { challengeDetected: false } },
        async humanClick() { return true },
        async showForManualStep() {},
        async delay(ms = 0) { now += ms },
      }
      const automation = new MeeshoAutomation(browser, { jobId: 1, claimId: 1, portalUrl: "", credentials: { username: "", password: "" }, claim: {} } as any, new Map(), os.tmpdir())
      await automation.checkClaimStatus("98765432101")
      assert.ok(hrefReads <= 2, `${hrefReads} address reads before giving up`)
    } finally {
      Date.now = realNow
    }
  })

  it("a page that never answers is reloaded once and is not taken as signed out", async () => {
    const realNow = Date.now
    let now = realNow()
    Date.now = () => now
    let navigations = 0
    let reads = 0
    const started = now
    try {
      const browser: any = {
        async navigate() { navigations++ },
        async evaluate() {
          reads++
          now += 20_000
          throw new Error("Page evaluate timed out after 20s.")
        },
        async captureScreenshot(output: string) { return output },
        async detectCaptchaOrOtp() { return { challengeDetected: false } },
        async humanClick() { return true },
        async humanType() { throw new Error("the saved login is never typed into a dead page") },
        async showForManualStep() {},
        async delay(ms = 0) { now += ms },
      }
      const automation = new MeeshoAutomation(browser, { jobId: 1, claimId: 1, portalUrl: "", credentials: { username: "SYN-ID", password: "SYN-PW" }, claim: {} } as any, new Map(), os.tmpdir())
      const res = await automation.checkClaimStatus("98765432101")
      assert.equal(navigations, 2, "the panel is opened, then reloaded once")
      assert.equal(reads, 2, "one timed-out address read per opening: the text read is skipped on a page that does not answer")
      assert.ok(now - started <= 45_000, `gave up after ${(now - started) / 1000} s, not minutes`)
      assert.equal(res.supported, true)
      if (res.supported) {
        assert.notEqual(res.loginRequired, true)
        assert.match(String(res.note), /did not answer/)
        assert.doesNotMatch(String(res.note), /Page evaluate timed out/)
      }
    } finally {
      Date.now = realNow
    }
  })

  it("a Support page whose address read fails is not taken as signed out", async () => {
    const home = "https://supplier.meesho.com/panel/v3/new/experience/SYN-SLUG/home"
    const browser: any = {
      async navigate() {},
      async evaluate(script: string) {
        if (script.trim() === "window.location.href") return home
        if (script.includes("href:") && script.includes("hasPassword")) throw new Error("Page evaluate timed out after 20s.")
        if (script.includes("hasPassword")) return { text: "Welcome back SYN supplier", hasPassword: false }
        if (script.includes("text.length > 40")) return true
        if (script.includes("const selectors")) return ["SYN short"]
        if (/my tickets/i.test(script)) return false
        return []
      },
      async captureScreenshot(output: string) { return output },
      async detectCaptchaOrOtp() { return { challengeDetected: false } },
      async humanClick() { return true },
      async humanType() { throw new Error("nothing is typed on a good session") },
      async showForManualStep() {},
      async delay() {},
    }
    const automation = new MeeshoAutomation(browser, { jobId: 1, claimId: 1, portalUrl: "", credentials: { username: "SYN-ID", password: "SYN-PW" }, claim: {} } as any, new Map(), os.tmpdir())
    const res = await automation.checkClaimStatus("98765432101")
    assert.equal(res.supported, true)
    if (res.supported) {
      assert.notEqual(res.loginRequired, true)
      assert.match(String(res.note), /did not answer/)
    }
  })

  it("a page still loading is 'not ready yet' for waitForContent, never a thrown read", async () => {
    class Probe extends MeeshoAutomation {
      probe(): Promise<boolean> { return this.waitForContent(20) }
    }
    const browser: any = { async evaluate() { throw new Error("Page evaluate timed out after 20s.") }, async delay() {} }
    const probe = new Probe(browser, { jobId: 1, claimId: 1, portalUrl: "", credentials: { username: "", password: "" }, claim: {} } as any, new Map(), os.tmpdir())
    assert.equal(await probe.probe(), false)
  })
})
