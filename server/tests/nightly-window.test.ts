// Pure checks for the nightly tracking run (starts 23:00 Asia/Kolkata) and the
// 48-hour eligibility rule. No database, no network, no clock dependency: every
// case uses a fixed instant.

import test from "node:test"
import assert from "node:assert/strict"
import {
  FOLLOW_UP_ELIGIBILITY_HOURS,
  isEligibleForNightlyCheck,
  isWithinNightlyWindow,
  istWallClock,
  msUntilNightlyWindow,
  nextEligibleCheckAt,
  nextNightlyWindowStart,
  nightlyWindowStartForIstDay,
  currentNightlyWindowStart,
  nextNightlyRun,
  nightlyRunFor,
  NIGHTLY_WINDOW_END_HOUR_IST,
  NIGHTLY_WINDOW_START_HOUR_IST,
} from "../nightly-window.js"

test("the run starts 23:00 Asia/Kolkata and its window ends 07:00", () => {
  assert.equal(NIGHTLY_WINDOW_START_HOUR_IST, 23)
  assert.equal(NIGHTLY_WINDOW_END_HOUR_IST, 7)
  assert.equal(FOLLOW_UP_ELIGIBILITY_HOURS, 48)
})

test("fixed instants convert to the expected IST wall clock", () => {
  // 2026-06-01T00:00:00Z is 05:30 IST (IST has no daylight saving).
  assert.equal(istWallClock(new Date("2026-06-01T00:00:00.000Z")).hour, 5)
  // 2026-01-31T19:30:00Z is exactly 01:00 IST on 2026-02-01.
  const wall = istWallClock(new Date("2026-01-31T19:30:00.000Z"))
  assert.equal(wall.hour, 1)
  assert.equal(wall.minute, 0)
  assert.equal(wall.day, 1)
})

test("the window covers [23:00, 07:00) IST across midnight and nothing else", () => {
  assert.equal(isWithinNightlyWindow(new Date("2026-02-02T17:30:00.000Z")), true) // 23:00 IST
  assert.equal(isWithinNightlyWindow(new Date("2026-02-02T18:45:00.000Z")), true) // 00:15 IST, past midnight
  assert.equal(isWithinNightlyWindow(new Date("2026-02-03T01:29:59.000Z")), true) // 06:59:59 IST
  assert.equal(isWithinNightlyWindow(new Date("2026-02-02T17:29:59.000Z")), false) // 22:59:59 IST
  assert.equal(isWithinNightlyWindow(new Date("2026-02-03T01:30:00.000Z")), false) // 07:00 IST sharp
  assert.equal(isWithinNightlyWindow(new Date("2026-02-02T09:30:00.000Z")), false) // 15:00 IST
  assert.equal(currentNightlyWindowStart(new Date("2026-02-02T20:00:00.000Z"))?.toISOString(), "2026-02-02T17:30:00.000Z")
  assert.equal(currentNightlyWindowStart(new Date("2026-02-02T09:30:00.000Z")), null)
})

test("eligibility anchors on the submission timestamp at >= 48h", () => {
  const now = new Date("2026-03-10T10:00:00.000Z")
  assert.equal(isEligibleForNightlyCheck(new Date("2026-03-08T10:00:00.000Z"), now), true) // exactly 48h
  assert.equal(isEligibleForNightlyCheck(new Date("2026-03-08T09:00:00.000Z"), now), true) // 49h
  assert.equal(isEligibleForNightlyCheck(new Date("2026-03-08T10:00:01.000Z"), now), false) // 1s short
  assert.equal(isEligibleForNightlyCheck(new Date("2026-03-10T11:00:00.000Z"), now), false) // future
  assert.equal(isEligibleForNightlyCheck(new Date("not-a-date"), now), false)
})

test("the next run start is the coming 23:00 IST", () => {
  // Monday 2026-02-02 17:30 IST -> Monday 23:00 IST == Monday 17:30Z.
  assert.equal(nextNightlyWindowStart(new Date("2026-02-02T12:00:00.000Z")).toISOString(), "2026-02-02T17:30:00.000Z")
  // Exactly at 23:00 IST stays on the same run.
  assert.equal(nextNightlyWindowStart(new Date("2026-02-02T17:30:00.000Z")).toISOString(), "2026-02-02T17:30:00.000Z")
  // 02:00 IST on Tuesday: the next start is Tuesday 23:00 IST.
  assert.equal(nextNightlyWindowStart(new Date("2026-02-02T20:30:00.000Z")).toISOString(), "2026-02-03T17:30:00.000Z")
  assert.equal(nightlyWindowStartForIstDay(new Date("2026-02-02T12:00:00.000Z")).toISOString(), "2026-02-02T17:30:00.000Z")
})

test("a read ticket is due at the start of the run its interval lands in", () => {
  // Read at Monday 23:40 IST (in Monday's run): +48h lands in Wednesday's run, due Wednesday 23:00 IST.
  assert.equal(nextEligibleCheckAt(new Date("2026-02-02T18:10:00.000Z")).toISOString(), "2026-02-04T17:30:00.000Z")
  // Read at Tuesday 03:00 IST, still Monday's run: +48h is Thursday 03:00 IST, inside Wednesday's run.
  assert.equal(nextEligibleCheckAt(new Date("2026-02-02T21:30:00.000Z")).toISOString(), "2026-02-04T17:30:00.000Z")
  // A manual check Monday 15:00 IST: +48h is Wednesday 15:00 IST, outside a run, so Wednesday 23:00 IST.
  assert.equal(nextEligibleCheckAt(new Date("2026-02-02T09:30:00.000Z")).toISOString(), "2026-02-04T17:30:00.000Z")
  // A marketplace interval of 24h from Monday's run is Tuesday's run.
  assert.equal(nextEligibleCheckAt(new Date("2026-02-02T18:10:00.000Z"), 24).toISOString(), "2026-02-03T17:30:00.000Z")
  // A start time maps to itself, so realigning stored times twice changes nothing.
  assert.equal(nightlyRunFor(new Date("2026-02-04T17:30:00.000Z")).toISOString(), "2026-02-04T17:30:00.000Z")
  assert.equal(nightlyRunFor(new Date("2026-02-02T19:30:00.000Z")).toISOString(), "2026-02-02T17:30:00.000Z") // old 01:00 slot
})

test("a blocked or failed check is due at the next run, never two days later", () => {
  // Blocked Monday 23:05 IST and Tuesday 01:30 IST (both Monday's run): due Tuesday 23:00 IST.
  assert.equal(nextNightlyRun(new Date("2026-02-02T17:35:00.000Z")).toISOString(), "2026-02-03T17:30:00.000Z")
  assert.equal(nextNightlyRun(new Date("2026-02-02T20:00:00.000Z")).toISOString(), "2026-02-03T17:30:00.000Z")
  // Blocked by a daytime check Monday 15:00 IST: tonight's run.
  assert.equal(nextNightlyRun(new Date("2026-02-02T09:30:00.000Z")).toISOString(), "2026-02-02T17:30:00.000Z")
})

test("milliseconds-until-window is zero inside the window", () => {
  assert.equal(msUntilNightlyWindow(new Date("2026-02-02T20:00:00.000Z")), 0)
  assert.equal(msUntilNightlyWindow(new Date("2026-02-02T12:00:00.000Z")), 5.5 * 60 * 60 * 1000)
})
