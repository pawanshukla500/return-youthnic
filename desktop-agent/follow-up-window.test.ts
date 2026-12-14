// Checks for the engine-side nightly gate: by default follow-up cycles lease
// whenever a ticket is due; FOLLOWUP_NIGHTLY_ONLY=1 opts back into leasing
// only inside the 23:00-07:00 Asia/Kolkata window.

import test from "node:test"
import assert from "node:assert/strict"
import {
  nextFollowUpDelayMs,
  nightlyFollowUpOnly,
  nightlyWindowStatus,
  shouldSkipFollowUpCycle,
} from "./src/follow-up-window.ts"

const INSIDE_WINDOW = new Date("2026-01-31T20:00:00.000Z") // 01:30 IST, past midnight in the 23:00 run
const OUTSIDE_WINDOW = new Date("2026-02-02T12:00:00.000Z") // 17:30 IST

test("check-whenever-due is the default and explicit values parse", () => {
  assert.equal(nightlyFollowUpOnly({} as NodeJS.ProcessEnv), false)
  assert.equal(nightlyFollowUpOnly({ FOLLOWUP_NIGHTLY_ONLY: "1" } as NodeJS.ProcessEnv), true)
  for (const value of ["0", "false", "no", "off", "OFF"]) {
    assert.equal(nightlyFollowUpOnly({ FOLLOWUP_NIGHTLY_ONLY: value } as NodeJS.ProcessEnv), false, value)
  }
})

test("cycles outside the window are skipped only when nightly-only is opted into", () => {
  assert.equal(shouldSkipFollowUpCycle(OUTSIDE_WINDOW, true), true)
  assert.equal(shouldSkipFollowUpCycle(INSIDE_WINDOW, true), false)
})

test("check-whenever-due never skips a cycle, at any hour", () => {
  assert.equal(shouldSkipFollowUpCycle(OUTSIDE_WINDOW, false), false)
  assert.equal(shouldSkipFollowUpCycle(INSIDE_WINDOW, false), false)
})

test("window status exposes the next window for the dashboard", () => {
  const status = nightlyWindowStatus(OUTSIDE_WINDOW, {} as NodeJS.ProcessEnv)
  assert.equal(status.nightlyOnly, false)
  assert.equal(status.inWindow, false)
  assert.equal(status.nextWindowStartIso, "2026-02-02T17:30:00.000Z") // 23:00 IST
  assert.equal(status.msUntilWindow, 5.5 * 60 * 60 * 1000)
  const inside = nightlyWindowStatus(INSIDE_WINDOW, {} as NodeJS.ProcessEnv)
  assert.equal(inside.inWindow, true)
  assert.equal(inside.msUntilWindow, 0)
  const optedIn = nightlyWindowStatus(OUTSIDE_WINDOW, { FOLLOWUP_NIGHTLY_ONLY: "1" } as NodeJS.ProcessEnv)
  assert.equal(optedIn.nightlyOnly, true)
  assert.equal(optedIn.inWindow, false)
})

test("a cycle that checked a ticket looks for the next one after about a minute; an idle cycle waits the interval", () => {
  assert.equal(nextFollowUpDelayMs(true, 1_800_000), 60_000)
  assert.equal(nextFollowUpDelayMs(false, 1_800_000), 1_800_000)
  assert.equal(nextFollowUpDelayMs(true, 30_000), 30_000, "never slower than a shorter configured interval")
})
