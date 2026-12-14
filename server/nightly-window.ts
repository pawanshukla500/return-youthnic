/**
 * Nightly claim-tracking run (starts 23:00 Asia/Kolkata) and the follow-up cadence aligned to it.
 *
 * Pure and dependency-free on purpose: the Express server (record/reschedule
 * path) and the desktop engine (lease-gate path) share this exact file, so the
 * run times can never drift between the two sides. IST is a fixed UTC+05:30 with
 * no daylight saving, so wall-clock arithmetic with a constant offset is exact.
 *
 * Rules enforced (owner, 2026-12-14):
 * - One run starts each evening at 23:00 IST. Every due check is scheduled for the start of a run, so the
 *   desktop works through them in one go, one marketplace at a time (the lease order), past midnight if needed.
 * - The window is 23:00-07:00 IST. A check anywhere in it belongs to that night's run.
 * - A ticket read successfully waits its interval (48h by default) and is due at the start of the run that
 *   interval lands in, so a 48h ticket checked tonight is checked again in the run two nights later.
 * - A check that was blocked or failed (signed out, panel held, page error) is due at the start of the next run.
 * - A run that was interrupted resumes on its own: finished checks were moved to a later run, the rest stay due.
 */

export const NIGHTLY_WINDOW_START_HOUR_IST = 23
export const NIGHTLY_WINDOW_HOURS = 8
export const NIGHTLY_WINDOW_END_HOUR_IST = (NIGHTLY_WINDOW_START_HOUR_IST + NIGHTLY_WINDOW_HOURS) % 24
export const FOLLOW_UP_ELIGIBILITY_HOURS = 48
export const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000
const DAY_MS = 24 * 60 * 60 * 1000

/** Wall-clock fields of `date` in Asia/Kolkata. */
export function istWallClock(date: Date): { year: number; month: number; day: number; hour: number; minute: number } {
  const shifted = new Date(date.getTime() + IST_OFFSET_MS)
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth(),
    day: shifted.getUTCDate(),
    hour: shifted.getUTCHours(),
    minute: shifted.getUTCMinutes(),
  }
}

/** Start of the nightly run (23:00 IST) on the IST calendar day containing `date`. */
export function nightlyWindowStartForIstDay(date: Date): Date {
  const wall = istWallClock(date)
  return new Date(Date.UTC(wall.year, wall.month, wall.day, NIGHTLY_WINDOW_START_HOUR_IST, 0, 0, 0) - IST_OFFSET_MS)
}

/** Start of the run whose window [23:00, 07:00) IST contains `at`, or null outside every window. */
export function currentNightlyWindowStart(at: Date): Date | null {
  const todayStart = nightlyWindowStartForIstDay(at)
  for (const start of [todayStart, new Date(todayStart.getTime() - DAY_MS)]) {
    const offset = at.getTime() - start.getTime()
    if (offset >= 0 && offset < NIGHTLY_WINDOW_HOURS * 60 * 60 * 1000) return start
  }
  return null
}

/** True when `at` falls inside [23:00, 07:00) Asia/Kolkata. */
export function isWithinNightlyWindow(at: Date): boolean {
  return currentNightlyWindowStart(at) !== null
}

/**
 * Eligibility for automatic checking: the confirmed marketplace submission
 * timestamp must be at least 48h old. Claims younger than that are never
 * checked automatically, no matter when the worker runs.
 */
export function isEligibleForNightlyCheck(submittedAt: Date, now: Date): boolean {
  if (!(submittedAt instanceof Date) || Number.isNaN(submittedAt.getTime())) return false
  if (!(now instanceof Date) || Number.isNaN(now.getTime())) return false
  return now.getTime() - submittedAt.getTime() >= FOLLOW_UP_ELIGIBILITY_HOURS * 60 * 60 * 1000
}

/** Start of the next nightly run at or after `from`. */
export function nextNightlyWindowStart(from: Date): Date {
  const todayStart = nightlyWindowStartForIstDay(from)
  if (from.getTime() <= todayStart.getTime()) return todayStart
  return new Date(todayStart.getTime() + DAY_MS)
}

/** The run a due time belongs to: the start of the window containing it, else the next run start. */
export function nightlyRunFor(at: Date): Date {
  return currentNightlyWindowStart(at) ?? nextNightlyWindowStart(at)
}

/**
 * When a ticket read at `from` is checked again: the run that the interval lands in. A ticket read in tonight's
 * run with the 48h default is due at the start of the run two nights later; a manual check at 15:00 is due at the
 * first run starting 48h or more later.
 */
export function nextEligibleCheckAt(from: Date, intervalHours = FOLLOW_UP_ELIGIBILITY_HOURS): Date {
  return nightlyRunFor(new Date(from.getTime() + intervalHours * 60 * 60 * 1000))
}

/** When a blocked or failed check is tried again: the start of the next run (tomorrow's when `from` is in a run). */
export function nextNightlyRun(from: Date): Date {
  const current = currentNightlyWindowStart(from)
  return current ? new Date(current.getTime() + DAY_MS) : nextNightlyWindowStart(from)
}

/** Milliseconds until the next nightly window starts (for status display). */
export function msUntilNightlyWindow(from: Date): number {
  if (isWithinNightlyWindow(from)) return 0
  return Math.max(0, nextNightlyWindowStart(from).getTime() - from.getTime())
}
