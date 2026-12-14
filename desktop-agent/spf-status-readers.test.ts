// Ticket status readers for Flipkart SPF claims and Myntra SPF tickets. The page texts below copy the shape of the
// live Seller Hub "SPF Claims" page and the Partner Portal "SPF?ticketId=" page as read on 2026-12-05 (labels, line
// breaks, order); every value is synthetic.
import { describe, it } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import type { JobExecutionBundle } from "./src/agent-client.js"
import type { SupplierBrowserApi } from "./src/browser-adapter.js"
import {
  FlipkartAutomation,
  findFlipkartIncidentIds,
  fixFlipkartPortalUrl,
  flipkartSpfClaimUrl,
  readFlipkartSpfDetails,
  readFlipkartSpfSearch,
} from "./src/marketplaces/flipkart.js"
import { MyntraAutomation, myntraSpfTicketUrl, readMyntraSpfTicketStatus } from "./src/marketplaces/myntra.js"
import { isPortalLoggedIn, resolvePortalLoginUrl } from "./src/portal-login.js"

// The signed-out checks clear and write session markers: keep them out of this PC's real supplier profiles.
process.env.AGENT_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "SYN-spf-readers-"))

const CLAIM = "20990101000000000000001"

function spfSearchPage(counts: [number, number, number, number, number], raised = 1, auto = 0): string {
  const [awaiting, processing, approved, closed, notApproved] = counts
  return [
    "SPF Claims",
    "Download Report",
    "Raise New Claim",
    `NFBF — Raised by you (${raised})`,
    `FBF — Auto approved (${auto})`,
    `${awaiting}`, "Awaiting your Response",
    `${processing}`, "Processing",
    `${approved}`, "Approved",
    `${closed}`, "Closed for No Response",
    `${notApproved}`, "Not Approved",
    "Claim ID\t", "Tracking ID\t",
  ].join("\n")
}

const APPROVED_DETAILS = [
  "Claim Details",
  "Approved",
  "SYN Kurta",
  "Approval Reason:",
  "Wrong product returned",
  "Claim ID",
  CLAIM,
  "Expected Settlement Price:",
  "₹357",
  "Final Approved Amount:",
  "₹1,256.42",
  "Conversations",
  "Dear Sir/Ma'am,",
  "",
  "Incident ID: IN99010100000000000001",
  "We Are Happy To Inform You That Your Claim Request Has Been Approved.",
].join("\n")

const REJECTED_DETAILS = [
  "Claim Details",
  "Not Approved",
  "SYN Saree",
  "Claim ID",
  CLAIM,
  "Conversations",
  "Dear Seller,",
  "",
  "We Regret To Inform You That Your Incident ID IN99010100000000000002 Claim Has Not Been Approved.",
  "",
  "SYN wrong product shipped from your end.",
].join("\n")

describe("Flipkart SPF page readers", () => {
  it("finds the one status bucket a claim search lands in", () => {
    assert.deepEqual(readFlipkartSpfSearch(spfSearchPage([0, 0, 1, 0, 0])), { found: "one", bucket: { label: "Approved", status: "APPROVED" } })
    assert.deepEqual(readFlipkartSpfSearch(spfSearchPage([0, 0, 0, 0, 1])), { found: "one", bucket: { label: "Not Approved", status: "REJECTED" } })
    assert.deepEqual(readFlipkartSpfSearch(spfSearchPage([1, 0, 0, 0, 0])), { found: "one", bucket: { label: "Awaiting your Response", status: "SELLER_PENDING" } })
    assert.deepEqual(readFlipkartSpfSearch(spfSearchPage([0, 0, 0, 1, 0])), { found: "one", bucket: { label: "Closed for No Response", status: "AUTO_CLOSE" } })
  })

  it("tells no match, several matches, auto-approved and an unloaded page apart", () => {
    assert.deepEqual(readFlipkartSpfSearch(spfSearchPage([0, 0, 0, 0, 0], 0)), { found: "none" })
    assert.deepEqual(readFlipkartSpfSearch(spfSearchPage([0, 1, 1, 0, 0], 2)), { found: "many" })
    assert.deepEqual(readFlipkartSpfSearch(spfSearchPage([0, 2, 0, 0, 0], 2)), { found: "many" })
    assert.deepEqual(readFlipkartSpfSearch(spfSearchPage([0, 0, 0, 0, 0], 0, 1)), { found: "auto_approved" })
    assert.deepEqual(readFlipkartSpfSearch("Become an Online Seller in India\nLogin\nStart Selling"), { found: "unreadable" })
  })

  it("reads the approved amount and reason, and Flipkart's latest message", () => {
    const approved = readFlipkartSpfDetails(APPROVED_DETAILS)
    assert.equal(approved.approvedAmount, "₹1,256.42")
    assert.equal(approved.approvalReason, "Wrong product returned")
    const rejected = readFlipkartSpfDetails(REJECTED_DETAILS)
    assert.match(rejected.latestMessage, /^We Regret To Inform You .* Has Not Been Approved\. SYN wrong product shipped from your end\.$/)
  })

  it("reads the Incident ID from a claim's conversation, never the Claim ID", () => {
    assert.deepEqual(findFlipkartIncidentIds(APPROVED_DETAILS), ["IN99010100000000000001"])
    assert.deepEqual(findFlipkartIncidentIds(REJECTED_DETAILS), ["IN99010100000000000002"])
  })

  it("replaces the 404 returns address saved on older logins and builds the claim URL", () => {
    assert.equal(fixFlipkartPortalUrl("https://seller.flipkart.com/index.html#dashboard/returns-v2"), "https://seller.flipkart.com/index.html#dashboard/returnsV2")
    // Test Login, filing and status checks all resolve the saved address here.
    assert.equal(resolvePortalLoginUrl("Flipkart", "https://seller.flipkart.com/index.html#dashboard/returns-v2"), "https://seller.flipkart.com/index.html#dashboard/returnsV2")
    assert.equal(resolvePortalLoginUrl("Flipkart", "https://seller.flipkart.com/index.html#dashboard/payments/spf"), "https://seller.flipkart.com/index.html#dashboard/payments/spf")
    const query = JSON.parse(decodeURIComponent(flipkartSpfClaimUrl(CLAIM, "APPROVED", true).split("query=")[1]))
    assert.equal(query.filter.search, CLAIM)
    assert.equal(query.filter.status, "APPROVED")
    assert.equal(query.claim.claim_id, CLAIM)
    assert.equal(JSON.parse(decodeURIComponent(flipkartSpfClaimUrl(CLAIM).split("query=")[1])).claim.claim_id, "")
  })
})

describe("Myntra SPF ticket reader", () => {
  it("reads the status line under the ticket number", () => {
    for (const status of ["Approved", "Rejected", "Paid", "In Review", "Awaiting Seller Response", "Awaiting Agent Response"]) {
      assert.deepEqual(readMyntraSpfTicketStatus(`Ticket Number: 10000001\n${status}\nIssue Order ID/ Return ID/ Tracking ID`, "10000001"), { status, shown: status })
    }
    assert.deepEqual(readMyntraSpfTicketStatus("Ticket Number: 10000001\nSYN Something New\nIssue", "10000001"), { status: null, shown: "SYN Something New" })
    assert.deepEqual(readMyntraSpfTicketStatus("Ticket Number: 10000002\nApproved", "10000001"), { status: null, shown: null })
    assert.equal(myntraSpfTicketUrl("10000001"), "https://partners.myntrainfo.com/SPF?ticketId=10000001")
  })
})

/**
 * A supplier browser whose page text depends on the last URL it was sent to. `landedAt` is where a signed-out visit
 * really ends up; the sign-in check is the real isPortalLoggedIn run on that page.
 */
function fakeBrowser(pageFor: (url: string) => string, landedAt?: string) {
  const visited: string[] = []
  const location = () => landedAt || visited.at(-1) || ""
  const browser = {
    visited,
    async navigate(url: string) { visited.push(url) },
    async evaluate(script: string) {
      const text = pageFor(visited.at(-1) || "")
      if (script.includes("document.body.innerText") && !script.includes("password")) return text
      if (script.trim() === "window.location.href") return location()
      if (script.includes("isPortalLoggedIn")) {
        const marketplace = JSON.parse(script.match(/fn\(("[^"]*")/)?.[1] || '""')
        return isPortalLoggedIn(marketplace, location(), text, false)
      }
      if (script.includes("hasPassword")) return { href: location(), text, hasPassword: false }
      return false
    },
    async captureScreenshot(p: string) { return p },
    async humanClick() { return true },
    async humanType() { return true },
    async detectCaptchaOrOtp() { return { challengeDetected: false } },
    async showForManualStep() {},
    async delay() {},
  }
  return browser as unknown as SupplierBrowserApi & { visited: string[] }
}

function job(marketplace: string): JobExecutionBundle {
  return {
    jobId: 1,
    claimId: 1,
    marketplace,
    accountName: marketplace,
    portalUrl: "",
    credentials: { username: "", password: "" },
    claim: {},
  } as unknown as JobExecutionBundle
}

/** completePortalLogin waits on Date.now(); move the clock so a signed-out check gives up at once. */
async function withFastClock<T>(work: () => Promise<T>): Promise<T> {
  const realNow = Date.now
  let now = 1_000_000
  Date.now = () => (now += 5000)
  try {
    return await work()
  } finally {
    Date.now = realNow
  }
}

describe("Flipkart checkClaimStatus", () => {
  it("reports an approved claim with its final approved amount", async () => {
    const browser = fakeBrowser((url) => (url.includes("claim_id%22%3A%22" + CLAIM) ? APPROVED_DETAILS : `${spfSearchPage([0, 0, 1, 0, 0])}\n${CLAIM}`))
    const res = await new FlipkartAutomation(browser, job("Flipkart")).checkClaimStatus(CLAIM)
    assert.equal(res.supported, true)
    if (!res.supported) return
    assert.equal(res.statusText, "Approved")
    assert.match(String(res.note), /Final Approved Amount: ₹1,256\.42/)
    assert.equal(res.incidentId, "IN99010100000000000001", "the ticket ID is read from the claim's own panel")
    assert.equal(res.incidentChecked, true)
    assert.equal(browser.visited.length, 2, "search, then the details panel")
  })

  it("reports a not-approved claim with Flipkart's reason", async () => {
    const browser = fakeBrowser((url) => (url.includes("claim_id%22%3A%22" + CLAIM) ? REJECTED_DETAILS : `${spfSearchPage([0, 0, 0, 0, 1])}\n${CLAIM}`))
    const res = await new FlipkartAutomation(browser, job("Flipkart")).checkClaimStatus(CLAIM)
    assert.ok(res.supported)
    if (!res.supported) return
    assert.match(res.statusText, /^Not Approved \| Reason: We Regret To Inform You/)
    assert.match(String(res.note), /^Rejected: /)
  })

  it("reports a claim Flipkart closed for no response with a reason the server reads as final", async () => {
    const browser = fakeBrowser(() => `${spfSearchPage([0, 0, 0, 1, 0])}\n${CLAIM}`)
    const res = await new FlipkartAutomation(browser, job("Flipkart")).checkClaimStatus(CLAIM)
    assert.ok(res.supported)
    if (!res.supported) return
    assert.equal(res.statusText, "Closed for No Response | Reason: closed without a seller response")
    assert.match(res.statusText, /\bclosed\s+without/i, "server/claim-follow-up-service.ts reads this wording as rejected")
  })

  it("never reads another claim's counts left on the page", async () => {
    // The previous claim's search is still showing: one approved claim, but not this one.
    const browser = fakeBrowser(() => `${spfSearchPage([0, 0, 1, 0, 0])}\n20990101000000000000099`)
    const res = await new FlipkartAutomation(browser, job("Flipkart")).checkClaimStatus(CLAIM)
    assert.ok(res.supported)
    if (!res.supported) return
    assert.equal(res.statusText, "")
    assert.match(String(res.note), /did not show claim/)
  })

  it("reports a processing claim from the search, and reads its Incident ID from its details panel", async () => {
    const PROCESSING_DETAILS = `Claim Details\nIn Processing\nClaim ID\n${CLAIM}\nConversations\nDear Seller,\nIncident ID: IN99010100000000000004`
    const browser = fakeBrowser((url) => (url.includes("claim_id%22%3A%22" + CLAIM) ? PROCESSING_DETAILS : `${spfSearchPage([0, 1, 0, 0, 0])}\n${CLAIM}`))
    const res = await new FlipkartAutomation(browser, job("Flipkart")).checkClaimStatus(CLAIM)
    assert.ok(res.supported && res.statusText === "Processing")
    assert.equal(res.incidentId, "IN99010100000000000004")
    assert.equal(browser.visited.length, 2, "search, then the details panel")
  })

  it("never takes the Incident ID from another claim's details panel, and still reads the status", async () => {
    const other = APPROVED_DETAILS.replace(CLAIM, "20990101000000000000099")
    const browser = fakeBrowser((url) => (url.includes("claim_id%22%3A%22" + CLAIM) ? other : `${spfSearchPage([0, 0, 1, 0, 0])}\n${CLAIM}`))
    const res = await new FlipkartAutomation(browser, job("Flipkart")).checkClaimStatus(CLAIM)
    assert.ok(res.supported)
    if (!res.supported) return
    assert.equal(res.statusText, "Approved")
    assert.equal(res.incidentId, undefined)
    assert.equal(res.incidentChecked, undefined, "another claim's panel is not a reading of this claim")
  })

  it("reports an unknown claim as not found, without a sign-in attempt", async () => {
    const browser = fakeBrowser(() => spfSearchPage([0, 0, 0, 0, 0], 0))
    const res = await new FlipkartAutomation(browser, job("Flipkart")).checkClaimStatus(CLAIM)
    assert.ok(res.supported)
    if (!res.supported) return
    assert.equal(res.statusText, "")
    assert.equal(res.loginRequired, undefined)
    assert.match(String(res.note), /No SPF claim matches/)
  })

  it("reads a ticket recorded as an Incident ID by its claim's tracking ID", async () => {
    // Live 2026-12-07: searching an "IN…" Incident ID finds nothing; the claim's tracking ID finds it (approved).
    const TRACKING = "SYN-FMPR1009439164"
    const INCIDENT = "IN99010100000000000003"
    let searched = ""
    let url = ""
    const typed: string[] = []
    const page = () => {
      if (url.includes("claim_id%22%3A%22" + CLAIM)) return APPROVED_DETAILS
      if (searched === TRACKING) return `${spfSearchPage([0, 0, 1, 0, 0])}\nClaim ID:\n${CLAIM}\nTracking ID:\n${TRACKING}`
      return searched ? spfSearchPage([0, 0, 0, 0, 0], 0) : spfSearchPage([3, 20, 1860, 61, 791], 2729)
    }
    const browser = {
      async navigate(next: string) {
        url = next
        searched = JSON.parse(decodeURIComponent(next.split("?query=")[1] || "%7B%7D")).filter?.search || ""
      },
      async evaluate(script: string) {
        if (script.includes("fk:close-panel")) return true
        if (script.includes("fk:search-applied")) return Boolean(searched)
        if (script.includes("Boolean(document.querySelector")) return true
        if (script.includes("document.body")) return page()
        return true
      },
      async humanType(_selector: string, value: string) { typed.push(value); searched = value; return true },
      async captureScreenshot(p: string) { return p },
      async delay() {},
    } as unknown as SupplierBrowserApi
    const withTracking = { ...job("Flipkart"), claim: { trackingId: TRACKING } } as unknown as JobExecutionBundle
    const res = await new FlipkartAutomation(browser, withTracking).checkClaimStatus(INCIDENT)
    assert.ok(res.supported)
    if (!res.supported) return
    assert.equal(res.statusText, "Approved")
    assert.match(String(res.note), /Final Approved Amount: ₹1,256\.42/)
    assert.deepEqual(typed, [TRACKING], "searched by the tracking ID, never the Incident ID")
    assert.equal(res.incidentId, "IN99010100000000000001", "the claim's own Incident ID, which corrects a wrong ticket")

    // A search that never reaches the URL leaves the previous claim's counts on the page: they are not this ticket's.
    let applied = true
    const stale = {
      ...browser,
      async evaluate(script: string) {
        if (script.includes("fk:search-applied")) return applied
        return (browser as unknown as { evaluate: (s: string) => Promise<unknown> }).evaluate(script)
      },
    } as unknown as SupplierBrowserApi
    applied = false
    const unsettled = await new FlipkartAutomation(stale, withTracking).checkClaimStatus(INCIDENT)
    assert.ok(unsettled.supported)
    if (!unsettled.supported) return
    assert.equal(unsettled.statusText, "")
    assert.equal(unsettled.loginRequired, undefined)
    assert.match(String(unsettled.note), /did not settle/)

    // A 23-digit Claim ID is still searched by itself, even when a tracking ID is known.
    const byId = fakeBrowser(() => `${spfSearchPage([0, 1, 0, 0, 0])}\n${CLAIM}`)
    const processing = await new FlipkartAutomation(byId, withTracking).checkClaimStatus(CLAIM)
    assert.ok(processing.supported && processing.statusText === "Processing")
  })

  it("reads the Incident ID by tracking ID from this item's panel only", async () => {
    // A ticket that is not a Claim ID is read by the claim's tracking ID; the follow-up carries the claim's item.
    const TRACKING = "SYN-FMPR1009439165"
    const ITEM = "339900000000000007"
    const run = async (panelItem: string) => {
      let searched = ""
      let url = ""
      const page = () => {
        if (url.includes("claim_id%22%3A%22" + CLAIM)) {
          return `${spfSearchPage([0, 1, 0, 0, 0])}\nClaim Details\nIn Processing\nClaim ID\n${CLAIM}\nOrder Item ID\n${panelItem}\nConversations\nIncident ID: IN99010100000000000005`
        }
        if (searched === TRACKING) return `${spfSearchPage([0, 1, 0, 0, 0])}\nClaim ID:\n${CLAIM}\nItem ID:\n${ITEM}`
        return searched ? spfSearchPage([0, 0, 0, 0, 0], 0) : spfSearchPage([3, 20, 1860, 61, 791], 2729)
      }
      const browser = {
        async navigate(next: string) {
          url = next
          searched = JSON.parse(decodeURIComponent(next.split("?query=")[1] || "%7B%7D")).filter?.search || ""
        },
        async evaluate(script: string) {
          if (script.includes("fk:search-applied")) return Boolean(searched)
          if (script.includes("document.body")) return page()
          return true
        },
        async humanType(_selector: string, value: string) { searched = value; return true },
        async captureScreenshot(p: string) { return p },
        async delay() {},
      } as unknown as SupplierBrowserApi
      const followUp = { ...job("Flipkart"), claim: { trackingId: TRACKING, subOrderId: ITEM } } as unknown as JobExecutionBundle
      return new FlipkartAutomation(browser, followUp).checkClaimStatus("IN99010100000000000009")
    }
    const mine = await run(ITEM)
    assert.ok(mine.supported && mine.statusText === "Processing")
    assert.equal(mine.supported && mine.incidentId, "IN99010100000000000005")
    const other = await run("339900000000000008")
    assert.ok(other.supported && other.statusText === "Processing", "the status is still read")
    assert.equal(other.supported && other.incidentId, undefined, "another item's panel is never trusted")
  })

  it("asks for a sign-in when the session is gone", async () => {
    const browser = fakeBrowser(() => "Become an Online Seller in India\nLogin", "https://seller.flipkart.com/?referral_url=%2Findex.html")
    const res = await withFastClock(() => new FlipkartAutomation(browser, job("Flipkart")).checkClaimStatus(CLAIM))
    assert.ok(res.supported)
    if (!res.supported) return
    assert.equal(res.statusText, "")
    assert.equal(res.loginRequired, true)
  })
})

describe("Myntra checkClaimStatus", () => {
  it("reads the status from the ticket's own page, for VB and EJ alike", async () => {
    for (const account of ["Myntra VB", "Myntra EJ"]) {
      const browser = fakeBrowser(() => "Partner Portal\nTicket Number: 10000001\nAwaiting Seller Response\nIssue Order ID/ Return ID/ Tracking ID")
      const res = await new MyntraAutomation(browser, job(account)).checkClaimStatus("10000001")
      assert.ok(res.supported && res.statusText === "Awaiting Seller Response", account)
      assert.equal(browser.visited[0], "https://partners.myntrainfo.com/SPF?ticketId=10000001")
    }
  })

  it("reports an unknown ticket as not found, without a sign-in attempt", async () => {
    const browser = fakeBrowser(() => "Partner Portal\nNo orders found")
    const res = await new MyntraAutomation(browser, job("Myntra EJ")).checkClaimStatus("10000009")
    assert.ok(res.supported)
    if (!res.supported) return
    assert.equal(res.statusText, "")
    assert.equal(res.loginRequired, undefined)
    assert.match(String(res.note), /No SPF ticket 10000009/)
    assert.equal(browser.visited.length, 1)
  })

  it("asks for a sign-in when the session is gone", async () => {
    // The public landing page sits on the portal's own host, so only its LOGIN / REGISTER buttons give it away.
    const browser = fakeBrowser(() => "Sell On Myntra\nSuccess Stories\nServices\nFAQs\nLOGIN\nREGISTER", "https://partners.myntrainfo.com/")
    const res = await withFastClock(() => new MyntraAutomation(browser, job("Myntra VB")).checkClaimStatus("10000001"))
    assert.ok(res.supported)
    if (!res.supported) return
    assert.equal(res.loginRequired, true)
    assert.equal(res.statusText, "")
  })

  it("a ticket page that stays empty on a signed-in portal is a slow page, never 'no such ticket' nor a sign-in", async () => {
    const browser = fakeBrowser(() => "FBM/PPMP/MDirect\nPartner Portal\nHome")
    const res = await withFastClock(() => new MyntraAutomation(browser, job("Myntra EJ")).checkClaimStatus("10000001"))
    assert.ok(res.supported)
    if (!res.supported) return
    assert.equal(res.loginRequired, undefined)
    assert.equal(res.statusText, "")
    assert.match(String(res.note), /page did not load/)
    assert.doesNotMatch(String(res.note), /session expired|no such ticket|not found/i)
  })

  it("never reports a word it does not know as the status", async () => {
    const browser = fakeBrowser(() => "Ticket Number: 10000001\nSYN Something New\nIssue")
    const res = await new MyntraAutomation(browser, job("Myntra VB")).checkClaimStatus("10000001")
    assert.ok(res.supported)
    if (!res.supported) return
    assert.equal(res.statusText, "")
    assert.match(String(res.note), /shows "SYN Something New"/)
  })
})
