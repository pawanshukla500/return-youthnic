import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { engineBusy, shouldRunDecideCycle, shouldRunPollCycle, shouldRunSessionCheck, supplierProfileInUse } from "./src/poll-guard.js"

/**
 * These two rules were CodeAnt findings on PR #35. Both are easy to undo by
 * accident while refactoring the worker loop, so they are pinned here.
 */

describe("poll cycle guard", () => {
  it("runs a scheduled cycle only while the worker is on", () => {
    assert.equal(shouldRunPollCycle({ workerRunning: true, pollInFlight: false, portalBrowserHeld: false }), true)
    assert.equal(shouldRunPollCycle({ workerRunning: false, pollInFlight: false, portalBrowserHeld: false }), false)
  })

  it("runs a manual Poll Now even while the worker is paused", () => {
    // The operator paused continuous filing; a one-shot check is not consent to
    // resume it, but the check itself must still happen.
    assert.equal(
      shouldRunPollCycle({ workerRunning: false, pollInFlight: false, portalBrowserHeld: false, manual: true }),
      true,
    )
  })

  it("never overlaps a cycle that is already in flight, manual or not", () => {
    assert.equal(shouldRunPollCycle({ workerRunning: true, pollInFlight: true, portalBrowserHeld: false }), false)
    assert.equal(
      shouldRunPollCycle({ workerRunning: false, pollInFlight: true, portalBrowserHeld: false, manual: true }),
      false,
    )
  })

  it("never starts while a supplier login browser holds the profile, manual or not", () => {
    assert.equal(shouldRunPollCycle({ workerRunning: true, pollInFlight: false, portalBrowserHeld: true }), false)
    assert.equal(
      shouldRunPollCycle({ workerRunning: false, pollInFlight: false, portalBrowserHeld: true, manual: true }),
      false,
    )
  })

  it("never starts while a supplier login test is running, manual or not", () => {
    // The login test forces workerRunning off and sets no pollInFlight, so without
    // this check a manual Poll Now would bypass the paused guard and launch a claim
    // browser on the profile the login test is using.
    assert.equal(
      shouldRunPollCycle({ workerRunning: true, pollInFlight: false, portalBrowserHeld: false, portalTestInFlight: true }),
      false,
    )
    assert.equal(
      shouldRunPollCycle({
        workerRunning: false,
        pollInFlight: false,
        portalBrowserHeld: false,
        portalTestInFlight: true,
        manual: true,
      }),
      false,
    )
  })

  it("never starts while a follow-up ticket check owns the profile, manual or not", () => {
    // A follow-up check opens the same supplier profile the filing worker uses.
    // The two must never overlap, and a manual one-shot is no exception.
    assert.equal(
      shouldRunPollCycle({ workerRunning: true, pollInFlight: false, portalBrowserHeld: false, followUpInFlight: true }),
      false,
    )
    assert.equal(
      shouldRunPollCycle({
        workerRunning: false,
        pollInFlight: false,
        portalBrowserHeld: false,
        followUpInFlight: true,
        manual: true,
      }),
      false,
    )
  })
})

describe("engine busy guard", () => {
  it("reports busy while a job is being processed", () => {
    assert.equal(engineBusy({ isCurrentlyProcessing: true, pollInFlight: false }), true)
  })

  it("reports busy during the queue lease window, before the job is set", () => {
    // The regression this pins: the processing flag is only set after pollJob()
    // returns, so a route testing it alone could open a second browser on the
    // same supplier profile just as a claim launched.
    assert.equal(engineBusy({ isCurrentlyProcessing: false, pollInFlight: true }), true)
  })

  it("reports idle only when neither is set", () => {
    assert.equal(engineBusy({ isCurrentlyProcessing: false, pollInFlight: false }), false)
  })

  it("reports busy while a supplier login test is open", () => {
    // A login test pauses the poller and drives the profile itself, so it sets
    // neither of the other two flags. Without this, two concurrent login tests
    // would both pass the busy check and fight over the same profile and port.
    assert.equal(
      engineBusy({ isCurrentlyProcessing: false, pollInFlight: false, portalTestInFlight: true }),
      true,
    )
  })

  it("treats an omitted login-test flag as idle", () => {
    assert.equal(engineBusy({ isCurrentlyProcessing: false, pollInFlight: false, portalTestInFlight: undefined }), false)
  })

  it("reports busy while a follow-up ticket check is open", () => {
    // The follow-up worker drives the panel's supplier profile too. Routes that
    // would open a browser on that profile (a login test, run-one) must see it.
    assert.equal(engineBusy({ isCurrentlyProcessing: false, pollInFlight: false, followUpInFlight: true }), true)
  })

  it("treats an omitted follow-up flag as idle", () => {
    assert.equal(engineBusy({ isCurrentlyProcessing: false, pollInFlight: false, followUpInFlight: undefined }), false)
  })
})

describe("supplier profile guard", () => {
  const idle = { isCurrentlyProcessing: false, pollInFlight: false, portalBrowserHeld: false }

  it("reports idle when nothing holds the profile", () => {
    assert.equal(supplierProfileInUse(idle), false)
  })

  it("reports in use while a browser is held by the manual-login flow", () => {
    // Polling refuses to run until that browser closes, so a claim queued in the
    // meantime would never be picked up. run-one must refuse it.
    assert.equal(supplierProfileInUse({ ...idle, portalBrowserHeld: true }), true)
  })

  it("still reports in use for every case engineBusy() covers", () => {
    assert.equal(supplierProfileInUse({ ...idle, isCurrentlyProcessing: true }), true)
    assert.equal(supplierProfileInUse({ ...idle, pollInFlight: true }), true)
    assert.equal(supplierProfileInUse({ ...idle, portalTestInFlight: true }), true)
    assert.equal(supplierProfileInUse({ ...idle, followUpInFlight: true }), true)
  })
})

describe("claim agent decide pass guard", () => {
  const idle = { workerRunning: true, pollInFlight: false }

  it("a filing cycle never starts while a decide pass runs, manual or not", () => {
    assert.equal(shouldRunPollCycle({ ...idle, portalBrowserHeld: false, agentDecideInFlight: true }), false)
    assert.equal(shouldRunPollCycle({ ...idle, portalBrowserHeld: false, agentDecideInFlight: true, manual: true }), false)
  })

  it("a decide pass waits for filing, ticket checks, login tests and itself, and stops when paused", () => {
    assert.equal(shouldRunDecideCycle(idle), true)
    assert.equal(shouldRunDecideCycle({ ...idle, workerRunning: false }), false)
    assert.equal(shouldRunDecideCycle({ ...idle, pollInFlight: true }), false)
    assert.equal(shouldRunDecideCycle({ ...idle, followUpInFlight: true }), false)
    assert.equal(shouldRunDecideCycle({ ...idle, portalTestInFlight: true }), false)
    assert.equal(shouldRunDecideCycle({ ...idle, agentDecideInFlight: true }), false)
  })
})

describe("idle session check guard", () => {
  const idle = {
    workerRunning: true,
    operatorSignedIn: true,
    ticketChecked: false,
    outsideTrackingWindow: false,
    isCurrentlyProcessing: false,
    pollInFlight: false,
    portalTestInFlight: false,
    followUpInFlight: false,
    agentDecideInFlight: false,
    portalBrowserHeld: false,
    loginCheckInFlight: false,
  }

  it("runs only in an idle follow-up slot of a running worker with an operator signed in", () => {
    assert.equal(shouldRunSessionCheck(idle), true)
    assert.equal(shouldRunSessionCheck({ ...idle, workerRunning: false }), false)
    assert.equal(shouldRunSessionCheck({ ...idle, operatorSignedIn: false }), false)
    assert.equal(shouldRunSessionCheck({ ...idle, ticketChecked: true }), false, "a slot that checked a ticket opens no second portal")
    assert.equal(shouldRunSessionCheck({ ...idle, outsideTrackingWindow: true }), false, "FOLLOWUP_NIGHTLY_ONLY keeps portal visits to the night window")
  })

  it("never overlaps filing, a ticket check, a login test, a held login browser, a sign-in reading or a decide pass (rule 14)", () => {
    for (const busy of [
      "isCurrentlyProcessing",
      "pollInFlight",
      "portalTestInFlight",
      "followUpInFlight",
      "agentDecideInFlight",
      "portalBrowserHeld",
      "loginCheckInFlight",
    ] as const) {
      assert.equal(shouldRunSessionCheck({ ...idle, [busy]: true }), false, busy)
    }
  })
})
