import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { crashedJobProgress, settledJobProgress } from "./src/job-progress.js"

describe("claim worker progress for a settled filing", () => {
  it("queues a portal hiccup again at its own step (failed), so the lease is not left to expire", () => {
    const progress = settledJobProgress({ success: false, stage: "failed", checkpoint: "spf_search_unsettled", manualActionReason: "SYN-search did not settle", screenshotPath: "SYN-shot.png" })
    assert.deepEqual(progress, { stage: "failed", checkpoint: "spf_search_unsettled", logMessage: "SYN-search did not settle", screenshotPath: "SYN-shot.png", manualActionReason: "SYN-search did not settle" })
    assert.equal(settledJobProgress({ success: false, stage: "failed" })?.checkpoint, "error_retry_scheduled")
  })

  it("keeps a refused order for manual review (not_eligible)", () => {
    const progress = settledJobProgress({ success: false, stage: "not_eligible", checkpoint: "not_eligible", manualActionReason: "SYN-policy" })
    assert.equal(progress?.stage, "not_eligible")
    assert.equal(progress?.checkpoint, "not_eligible")
    assert.equal(progress?.logMessage, "SYN-policy")
    assert.equal(settledJobProgress({ success: false, stage: "not_eligible", manualActionReason: "SYN" })?.checkpoint, "not_eligible")
    // The server rejects the claim on this checkpoint, so it must reach it unchanged.
    assert.equal(settledJobProgress({ success: false, stage: "not_eligible", checkpoint: "refused_by_policy", manualActionReason: "SYN" })?.checkpoint, "refused_by_policy")
  })

  it("leaves prepared, completed and manual results to the worker", () => {
    for (const stage of ["prepared", "completed", "manual_intervention_required"] as const) {
      assert.equal(settledJobProgress({ success: stage !== "manual_intervention_required", stage }), null, stage)
    }
  })
})

describe("claim worker progress for a filing cycle that threw", () => {
  it("holds a ticket the server never acknowledged for a person, with its number, instead of filing again", () => {
    const progress = crashedJobProgress("Flipkart", "SYN-0000000000000000000001", "SYN-HTTP 503")
    assert.equal(progress.stage, "manual_intervention_required")
    assert.equal(progress.checkpoint, "submit_ack_uncertain")
    assert.match(progress.manualActionReason || "", /Flipkart returned ticket SYN-0000000000000000000001.*do not file it again/)
  })

  it("queues the job again when no ticket was returned", () => {
    assert.deepEqual(crashedJobProgress("Flipkart", "", "SYN-boom"), { stage: "failed", checkpoint: "error_retry_scheduled", logMessage: "SYN-boom", manualActionReason: "SYN-boom" })
  })
})
