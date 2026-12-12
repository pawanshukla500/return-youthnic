import { describe, it } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { followUpExecutionBundle } from "./src/follow-up-bundle.js"
import { getAutomationEngine } from "./src/marketplaces/registry.js"

/**
 * A follow-up check builds a synthetic execution bundle. The marketplace classes
 * read the job object only inside execute(), which a follow-up never calls, so
 * these tests pin the two things that matter: the panel-relevant fields are real,
 * and nothing pretends a filing happened.
 */

describe("follow-up execution bundle", () => {
  const bundle = followUpExecutionBundle({
    claimId: 42,
    marketplace: "Meesho",
    accountName: "vb-exports-meesho",
    portalUrl: "https://supplier.meesho.com/panel/v2/new/returns/claims",
  })

  it("carries the claim and the panel the check needs", () => {
    assert.equal(bundle.claimId, 42)
    assert.equal(bundle.marketplace, "Meesho")
    assert.equal(bundle.accountName, "vb-exports-meesho")
    assert.equal(bundle.portalUrl, "https://supplier.meesho.com/panel/v2/new/returns/claims")
  })

  it("carries the claim's tracking ID when the server sends one (Flipkart reads Incident ID tickets by it)", () => {
    assert.equal(bundle.claim.trackingId, "")
    const withTracking = followUpExecutionBundle({ claimId: 42, marketplace: "Flipkart", accountName: "SYN", portalUrl: "", trackingId: "SYN-FMPR0000000001" })
    assert.equal(withTracking.claim.trackingId, "SYN-FMPR0000000001")
  })

  it("carries the claim's item when the server sends it (Flipkart trusts only that item's claim panel)", () => {
    assert.equal(bundle.claim.subOrderId, "")
    const withItem = followUpExecutionBundle({ claimId: 42, marketplace: "Flipkart", accountName: "SYN", portalUrl: "", subOrderId: "SYN-339900000000000001" })
    assert.equal(withItem.claim.subOrderId, "SYN-339900000000000001")
  })

  it("is fed and reported by the engine with the item, the Incident ID and the Claim ID notes", () => {
    // The engine's job and follow-up loops need a server, a browser and a signed-in panel, so their hand-off to the client is
    // pinned by the source (as ai-center-ui.test.ts does): drop one of these lines and the server never sees the field.
    const engine = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "src", "desktop-app-server.ts"), "utf8")
    for (const line of ["subOrderId: followUp.subOrderId,", "incidentId: result.incidentId,", "incidentChecked: result.incidentChecked,", "notes: result.notes,"]) {
      assert.ok(engine.includes(line), `desktop-app-server.ts passes ${line}`)
    }
  })

  it("carries the saved login it is given, so an ended session can sign in again; none by default", () => {
    assert.deepEqual(bundle.credentials, { username: "", password: "", authState: {} })
    const withLogin = followUpExecutionBundle({ claimId: 42, marketplace: "Flipkart", accountName: "SYN", portalUrl: "", credentials: { username: "SYN-user", password: "SYN-pass" } })
    assert.equal(withLogin.credentials.username, "SYN-user")
    assert.equal(withLogin.credentials.password, "SYN-pass")
  })

  it("carries no evidence, because a status check uploads nothing", () => {
    assert.deepEqual(bundle.evidenceFiles, [])
  })

  it("does not pretend a filing job happened", () => {
    // jobId 0 plus a distinct stage keeps a follow-up from being mistaken for a
    // real job if it is ever logged next to one by mistake.
    assert.equal(bundle.jobId, 0)
    assert.equal(bundle.stage, "follow_up")
    assert.equal(bundle.automationMode, "follow_up")
    assert.equal(bundle.requireApprovalBeforeSubmit, false)
  })

  it("never carries supplier credentials, because the saved session signs in", () => {
    assert.deepEqual(bundle.credentials, { username: "", password: "", authState: {} })
  })

  it("requires every field of JobExecutionBundle so the type drives the shape", () => {
    for (const key of ["jobId", "claimId", "stage", "marketplace", "accountName", "portalUrl", "credentials", "claim", "evidenceFiles"] as const) {
      assert.ok(key in bundle, `expected ${key} in the follow-up bundle`)
    }
    assert.equal(bundle.claim.totalPrice, 0)
    assert.equal(bundle.claim.orderNumber, "")
  })
})

describe("ticket status reader contract", () => {
  // Until a marketplace implements checkClaimStatus(), the engine must say so
  // rather than guess a ticket state. The server stops the follow-up on that
  // answer, so a wrong "supported: true" would silently close live tickets.
  for (const marketplace of ["Ajio"]) {
    it(`${marketplace} does not advertise a status reader it has not built`, async () => {
      const engine = getAutomationEngine(
        marketplace,
        {} as never,
        followUpExecutionBundle({ claimId: 1, marketplace, accountName: "SYN", portalUrl: "" }),
        new Map(),
        ".",
      )
      const result = await engine.checkClaimStatus("SYN-TICKET-1")
      assert.equal(result.supported, false, `${marketplace} must not report a ticket state it did not read`)
      if (!result.supported) assert.match(result.reason, /not implemented/)
    })
  }

  // Built from the live Manage SAFE-T Claims page on 2026-12-12 (desktop-agent/amazon-safe-t.test.ts).
  it("Amazon overrides checkClaimStatus with its Manage SAFE-T Claims reader, and reads nothing from a ticket that is not a SAFE-T Claim ID", async () => {
    const { AmazonAutomation } = await import("./src/marketplaces/amazon.js")
    const { BaseMarketplaceAutomation } = await import("./src/marketplaces/base-automation.js")
    assert.notEqual(AmazonAutomation.prototype.checkClaimStatus, BaseMarketplaceAutomation.prototype.checkClaimStatus)
    const engine = getAutomationEngine("Amazon", {} as never, followUpExecutionBundle({ claimId: 1, marketplace: "Amazon", accountName: "SYN", portalUrl: "" }), new Map(), ".")
    assert.ok(engine instanceof AmazonAutomation)
    const result = await engine.checkClaimStatus("SYN-TICKET-1")
    assert.equal(result.supported, true)
    assert.equal(result.supported && result.statusText, "", "no state is guessed for a ticket that is not a SAFE-T Claim ID")
  })

  it("Meesho overrides checkClaimStatus with a real ticket reader", async () => {
    const { MeeshoAutomation } = await import("./src/marketplaces/meesho.js")
    const { BaseMarketplaceAutomation } = await import("./src/marketplaces/base-automation.js")
    assert.notEqual(MeeshoAutomation.prototype.checkClaimStatus, BaseMarketplaceAutomation.prototype.checkClaimStatus, "Meesho must implement its own ticket reader")
    const engine = getAutomationEngine(
      "Meesho",
      {} as never,
      followUpExecutionBundle({ claimId: 1, marketplace: "Meesho", accountName: "SYN", portalUrl: "" }),
      new Map(),
      ".",
    )
    assert.ok(engine instanceof MeeshoAutomation)
    const empty = await engine.checkClaimStatus("")
    assert.equal(empty.supported, true)
    assert.equal(empty.statusText, "")
  })

  // Built from the live SPF pages on 2026-12-05 (desktop-agent/spf-status-readers.test.ts).
  for (const marketplace of ["Flipkart", "Myntra VB", "Myntra EJ"]) {
    it(`${marketplace} overrides checkClaimStatus with its SPF page reader`, async () => {
      const { BaseMarketplaceAutomation } = await import("./src/marketplaces/base-automation.js")
      const engine = getAutomationEngine(
        marketplace,
        {} as never,
        followUpExecutionBundle({ claimId: 1, marketplace, accountName: "SYN", portalUrl: "" }),
        new Map(),
        ".",
      )
      assert.notEqual(Object.getPrototypeOf(engine).checkClaimStatus, BaseMarketplaceAutomation.prototype.checkClaimStatus)
      const empty = await engine.checkClaimStatus("")
      assert.equal(empty.supported, true)
      assert.equal(empty.statusText, "")
    })
  }
})