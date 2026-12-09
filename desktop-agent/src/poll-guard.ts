/**
 * Poll-cycle guards for the engine worker loop.
 *
 * These two decisions were the source of two CodeAnt findings on PR #35, and
 * both are pure so they can be tested without starting a server or a browser:
 *
 *   1. A manual "Poll Now" must run exactly one cycle even while the worker is
 *      paused, while a scheduled poll must not run at all when paused.
 *   2. A route that would open a second browser on a supplier profile must see
 *      that a cycle is in flight, not just that a job is being processed. The
 *      processing flag is only set after the queue lease returns, so testing it
 *      alone leaves a window where the engine looks idle but is about to launch.
 */

export type PollCycleState = {
  /** The continuous worker is switched on. */
  workerRunning: boolean
  /** A cycle is already in flight, from the queue lease through browser teardown. */
  pollInFlight: boolean
  /** A supplier login browser holds the shared profile. */
  portalBrowserHeld: boolean
  /**
   * A supplier login test is running.
   *
   * It pauses the poller and drives the profile itself, so it sets neither
   * `workerRunning` (it forces it off) nor `pollInFlight`. Without this the
   * manual one-shot would bypass the paused check and launch a claim browser on
   * the same profile the login test is using.
   */
  portalTestInFlight?: boolean
  /**
   * A follow-up ticket check is running.
   *
   * The follow-up worker opens the same supplier profile the filing worker uses,
   * so the two must never overlap. A filing cycle waits for the check to finish,
   * and a check waits for the engine to be idle.
   */
  followUpInFlight?: boolean
  /**
   * A claim agent decide pass is running (claim-agent/worker.ts).
   *
   * It opens no browser, so it does not make the engine busy for the supplier
   * profile routes, but a filing cycle never starts alongside it: the PC runs
   * one claim workload at a time (AGENTS.md rule 13).
   */
  agentDecideInFlight?: boolean
  /** A one-shot "Poll Now" rather than the scheduled chain. */
  manual?: boolean
}

/**
 * True when a poll cycle may start.
 *
 * `manual` bypasses only the paused check. Every other guard still applies: a
 * one-shot must never overlap a cycle already running, and it must never open a
 * browser while the login flow — a held browser or a running login test — owns
 * the profile.
 */
export function shouldRunPollCycle(state: PollCycleState): boolean {
  if (!state.workerRunning && !state.manual) return false
  if (state.pollInFlight) return false
  if (state.portalBrowserHeld) return false
  if (state.portalTestInFlight) return false
  // A follow-up ticket check owns the supplier profile while it runs. A manual
  // one-shot must wait for it too: both drive the same profile and debug port.
  if (state.followUpInFlight) return false
  if (state.agentDecideInFlight) return false
  return true
}

/**
 * True when a claim agent decide pass may start: the worker is on, and no
 * filing cycle, ticket check, login test or other decide pass is in flight.
 * A held login browser does not block it, because the pass opens no browser.
 */
export function shouldRunDecideCycle(state: Omit<PollCycleState, "portalBrowserHeld" | "manual">): boolean {
  if (!state.workerRunning) return false
  return !(state.pollInFlight || state.portalTestInFlight || state.followUpInFlight || state.agentDecideInFlight)
}

/**
 * True when an idle session check (session-check.ts) may open a supplier portal in the follow-up slot: the worker is
 * on with an operator signed in, no ticket was checked in this slot, the nightly-only window is open, and nothing
 * owns or is about to own a supplier profile (a filing cycle, ticket check, login test, held login browser, a
 * sign-in reading of a live tab, or a decide pass). Rule 14: the check never overlaps either engine loop.
 */
export function shouldRunSessionCheck(state: {
  workerRunning: boolean
  operatorSignedIn: boolean
  ticketChecked: boolean
  outsideTrackingWindow: boolean
  isCurrentlyProcessing: boolean
  pollInFlight: boolean
  portalTestInFlight: boolean
  followUpInFlight: boolean
  agentDecideInFlight: boolean
  portalBrowserHeld: boolean
  loginCheckInFlight: boolean
}): boolean {
  if (!state.workerRunning || !state.operatorSignedIn || state.ticketChecked || state.outsideTrackingWindow) return false
  return !(supplierProfileInUse(state) || state.agentDecideInFlight || state.loginCheckInFlight)
}

/**
 * True while the engine must be treated as busy.
 *
 * `isCurrentlyProcessing` is set only after the queue lease returns a job, so it
 * misses the lease window. `pollInFlight` covers the whole cycle. `portalTestInFlight`
 * covers a supplier login test, which pauses the poller and drives the supplier
 * profile itself, so it sets neither of the other two. Routes that would start a
 * browser on a supplier profile test this so they cannot race a claim that is
 * about to launch, or a login test that already owns the profile.
 */
export function engineBusy(state: {
  isCurrentlyProcessing: boolean
  pollInFlight: boolean
  portalTestInFlight?: boolean
  followUpInFlight?: boolean
}): boolean {
  return (
    state.isCurrentlyProcessing ||
    state.pollInFlight ||
    Boolean(state.portalTestInFlight) ||
    Boolean(state.followUpInFlight)
  )
}

/**
 * True when a browser already owns a supplier profile.
 *
 * `engineBusy()` covers the engine's own cycles and a running login test. A
 * browser left open by the manual-login flow is the third case: the poll cycle
 * refuses to run until it closes, so a route that would queue work for that
 * profile must refuse too, or the claim is accepted and then never picked up.
 */
export function supplierProfileInUse(state: {
  isCurrentlyProcessing: boolean
  pollInFlight: boolean
  portalTestInFlight?: boolean
  followUpInFlight?: boolean
  portalBrowserHeld: boolean
}): boolean {
  return engineBusy(state) || state.portalBrowserHeld
}
