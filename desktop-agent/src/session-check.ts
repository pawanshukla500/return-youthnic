import type { SupplierBrowserApi } from "./browser-adapter.js"
import { CYCLE_TIMEOUT, withCycleTimeout } from "./cycle-watchdog.js"
import { isPortalLoggedIn, READ_PORTAL_PAGE_SCRIPT } from "./portal-login.js"
import type { SessionMarker } from "./supplier-session.js"

/**
 * Idle-time checks of saved supplier sessions.
 *
 * A panel's status used to stay "Signed in" for as long as its session marker existed, so a panel that files no
 * claims (Amazon) looked signed in long after the portal had logged it out. The engine now revisits each saved
 * session at most once per SESSION_CHECK_INTERVAL_MS, from the follow-up chain when no ticket is due, and records
 * what it found beside the marker. A check only reads the page: it never types a password or presses Log in.
 */

/** A saved session is checked again once its last confirmed reading is this old: one portal visit per panel per 6 h at most. */
export const SESSION_CHECK_INTERVAL_MS = 6 * 60 * 60_000

/** Backstop for one check (navigation plus the reading wait); the browser's own timeouts normally end it sooner. */
export const SESSION_CHECK_TIMEOUT_MS = 2 * 60_000

export type SessionCheckCandidate = {
  key: string
  marker: SessionMarker | null
  /** When this engine last tried to check the panel (memory only), including a try whose page never loaded. */
  attemptedAt?: number
  /** A held sign-in browser, a claim waiting on the operator, or a detached tab. */
  busy: boolean
  /**
   * The panel has a live tab. A check would adopt it and navigate away the operator's page (a half-typed sign-in or
   * OTP), so it is never checked this way: the view-settle listener reads a live tab's state without navigating.
   */
  liveView: boolean
}

/**
 * What a ticket check does about the panel's sign-in before it opens a browser. "check": there is a saved session or a
 * login to type (ticketCheckLogin). "postpone": a panel the bot signs in to itself was found signed out and there is no
 * login to type (the engine restarted and the operator may not read saved logins): its next claim signs in with the
 * claim's login, so nobody is asked and the panel is not held (owner, 2026-12-13: Meesho asked for a login after every restart). "ask": only a person can sign it in.
 */
export function followUpSignInGate(input: {
  sessionSaved: boolean
  markerSignedOut: boolean
  loginAvailable: boolean
  automated: boolean
  /** How long the checks have found the panel signed out (0 when unknown). */
  signedOutForMs: number
}): "check" | "postpone" | "ask" {
  if (input.sessionSaved || input.loginAvailable) return "check"
  // A day with no claim to sign it in (a marketplace the server does not file, such as Myntra EJ): a person is asked.
  return input.markerSignedOut && input.automated && input.signedOutForMs < SIGNED_OUT_POSTPONE_MS ? "postpone" : "ask"
}

/**
 * The login a ticket check may sign in with: the one the last claim used, else the saved one, read with the signed-in
 * Admin's own sign-in and not kept (so a corrected password is picked up). The login of a claim is in memory only, so
 * without this a restarted engine could not sign an ended session in until a new claim was filed on that panel, and
 * its ticket checks waited for as long as there was none. A panel only a person signs in to (Amazon, Ajio) gets none.
 */
export async function ticketCheckLogin(
  automated: boolean,
  lastClaimLogin: { username: string; password: string } | undefined,
  readSavedLogin: () => Promise<{ username: string; password: string } | null>,
): Promise<{ username: string; password: string } | undefined> {
  if (!automated) return undefined
  if (lastClaimLogin) return lastClaimLogin
  const saved = await readSavedLogin().catch(() => null)
  return saved ? { username: saved.username, password: saved.password } : undefined
}

/** How long a signed-out filing panel's ticket checks wait for a claim to sign it in before a person is asked. */
export const SIGNED_OUT_POSTPONE_MS = 24 * 60 * 60_000

/** The due panel whose saved session was confirmed longest ago, or null when none is due. */
export function pickSessionCheckPanel(candidates: readonly SessionCheckCandidate[], now: number = Date.now()): string | null {
  let pick: { key: string; at: number } | null = null
  for (const candidate of candidates) {
    if (candidate.busy || candidate.liveView || !candidate.marker?.savedAt) continue
    // A marker from before checks existed has no checkedAt: its savedAt was itself a confirmed sign-in.
    const confirmed = Date.parse(candidate.marker.checkedAt || candidate.marker.savedAt)
    const last = Math.max(Number.isNaN(confirmed) ? 0 : confirmed, candidate.attemptedAt ?? 0)
    if (now - last < SESSION_CHECK_INTERVAL_MS) continue
    if (!pick || last < pick.at) pick = { key: candidate.key, at: last }
  }
  return pick?.key ?? null
}

/**
 * Opens the portal and reads whether it is signed in. True once two readings in a row (2 s apart, same address) are
 * signed in, so a loading shell that a signed-out portal shows before its login redirect is not taken for a session;
 * a saved session may still redirect from the login page to the panel first. False when the loaded readings were
 * signed out, null when the page never loaded or a signed-in reading was not yet confirmed (nothing is recorded then).
 */
export async function readPortalSession(
  browser: SupplierBrowserApi,
  panelName: string,
  portalUrl: string,
  waitMs = 20_000,
): Promise<boolean | null> {
  await browser.navigate(portalUrl)
  const deadline = Date.now() + waitMs
  let signedOut = false
  let signedInHref: string | null = null
  do {
    await browser.delay(2000)
    const page = await browser
      .evaluate<{ href: string; text: string; hasPassword: boolean; signedInChrome?: boolean } | null>(READ_PORTAL_PAGE_SCRIPT)
      .catch(() => null)
    if (!page || !/^https?:/i.test(page.href) || !page.text.trim()) continue
    if (isPortalLoggedIn(panelName, page.href, page.text, page.hasPassword, page.signedInChrome)) {
      if (signedInHref === page.href) return true
      signedInHref = page.href
      continue
    }
    signedInHref = null
    signedOut = true
  } while (Date.now() < deadline)
  return signedOut && signedInHref === null ? false : null
}

/**
 * One idle check of a saved panel session. It owns the supplier profile from before the browser opens until after it
 * closes (`setInFlight`, read by poll-guard, so filing waits and never overlaps it, rule 14) and gives it back on a
 * throw or on the watchdog timeout, after which a late reading is not recorded. Returns what was recorded, or null.
 */
export async function runSessionCheck(deps: {
  setInFlight: (inFlight: boolean) => void
  open: () => Promise<{ browser: SupplierBrowserApi; close: () => Promise<void> }>
  read: (browser: SupplierBrowserApi) => Promise<boolean | null>
  record: (signedIn: boolean) => Promise<void>
  timeoutMs?: number
}): Promise<boolean | null> {
  deps.setInFlight(true)
  let abandoned = false
  const check = async (): Promise<boolean | null> => {
    const handle = await deps.open()
    try {
      const signedIn = await deps.read(handle.browser)
      if (abandoned || signedIn === null) return null
      await deps.record(signedIn)
      return signedIn
    } finally {
      await handle.close().catch(() => undefined)
    }
  }
  try {
    const result = await withCycleTimeout(check(), deps.timeoutMs ?? SESSION_CHECK_TIMEOUT_MS, () => {
      abandoned = true
      deps.setInFlight(false)
    })
    return result === CYCLE_TIMEOUT ? null : result
  } finally {
    deps.setInFlight(false)
  }
}
