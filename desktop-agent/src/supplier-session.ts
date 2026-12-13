import fs from "node:fs"
import path from "node:path"
import { logger } from "./logger.js"

/**
 * Supplier-session locations shared by the login, status and worker code.
 *
 * Two browser adapters keep two different kinds of sessions, so the
 * on-disk marker that says "this panel signed in at <time>" must be
 * scoped by adapter as well as by marketplace account:
 *
 * - external: the system-Chromium profile directory
 *   `<userDataDir>/profile-<account>` (cookies live there).
 * - native: the Electron partition `persist:supplier-<panel>` owns the
 *   cookies, which is not a filesystem path. Markers live in
 *   `<userDataDir>/native-<panel>` instead, so a native marker can never
 *   be mistaken for an external profile and vice versa.
 *
 * The marker is only ever written after the marketplace session itself
 * verified signed-in (`loggedIn()` in portal-login.ts); status readers
 * report the marker, and Test Login re-verifies against the live panel.
 */

export function accountKey(accountName: string): string {
  return accountName.toLowerCase().replace(/[^a-z0-9]/g, "_") || "unknown"
}

/** Filesystem directory of the external adapter's per-account CDP profile. */
export function profileDirFor(userDataDir: string, marketplace: string): string {
  return path.join(userDataDir, `profile-${accountKey(marketplace)}`)
}

/**
 * Directory that holds the `return-app-session.json` marker for an account
 * under the currently selected adapter. Native markers live beside — never
 * inside — the external profiles.
 */
export function supplierSessionDir(userDataDir: string, accountName: string, adapterKind: "external" | "native"): string {
  if (adapterKind === "native") return path.join(userDataDir, `native-${accountKey(accountName)}`)
  return profileDirFor(userDataDir, accountName)
}

export function sessionMarkerPath(sessionDir: string): string {
  return path.join(sessionDir, "return-app-session.json")
}

/**
 * The marker as written: when the session was saved, when it was last really checked, what that check found, and since
 * when the checks have found it signed out (the first of a run of signed-out readings; none once one is signed in).
 */
export type SessionMarker = { savedAt: string | null; checkedAt: string | null; valid: boolean | null; signedOutSince?: string | null }

export function readSessionMarker(sessionDir: string): SessionMarker | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(sessionMarkerPath(sessionDir), "utf8")) as { savedAt?: string; checkedAt?: string; valid?: unknown; signedOutSince?: string }
    return {
      savedAt: parsed.savedAt || null,
      checkedAt: parsed.checkedAt || null,
      valid: typeof parsed.valid === "boolean" ? parsed.valid : null,
      // A marker an older build wrote signed out has no signedOutSince: its last check found it signed out.
      signedOutSince: parsed.signedOutSince || (parsed.valid === false ? parsed.checkedAt || null : null),
    }
  } catch {
    return null
  }
}

/** When the saved session was saved; null when there is none, or when the last check found the portal signed out. */
export function readSessionSavedAt(sessionDir: string): string | null {
  const marker = readSessionMarker(sessionDir)
  return marker?.valid === false ? null : marker?.savedAt ?? null
}

/** A confirmed sign-in: saves the session and counts as a check that found it signed in. */
export function writeSessionMarker(sessionDir: string, accountName: string): void {
  if (!sessionDir) return
  fs.mkdirSync(sessionDir, { recursive: true })
  const now = new Date().toISOString()
  fs.writeFileSync(
    sessionMarkerPath(sessionDir),
    JSON.stringify({ accountName, savedAt: now, checkedAt: now, valid: true }),
    "utf8",
  )
}

/**
 * Records a real check of a saved session beside its savedAt. A signed-out answer keeps the marker, so the status
 * can say "Signed out" instead of "Not set up"; with no marker there is no saved session to describe.
 */
export function recordSessionCheck(sessionDir: string, valid: boolean): void {
  if (!sessionDir) return
  const file = sessionMarkerPath(sessionDir)
  let marker: Record<string, unknown>
  try {
    marker = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>
  } catch {
    return // No marker (never signed in) or an unreadable one: nothing to record.
  }
  try {
    const now = new Date().toISOString()
    // The first signed-out reading of a run is kept; a signed-in one ends the run (JSON drops the undefined).
    const earlier = marker.valid === false && ((typeof marker.signedOutSince === "string" && marker.signedOutSince) || (typeof marker.checkedAt === "string" && marker.checkedAt))
    const signedOutSince = valid ? undefined : earlier || now
    fs.writeFileSync(file, JSON.stringify({ ...marker, checkedAt: now, valid, signedOutSince }), "utf8")
  } catch (error) {
    // Not thrown: the sign-in expiry paths call this and must carry on. A signed-out answer that cannot be written
    // removes the marker instead (unlinking needs no free space), so an older "signed in" cannot stay on show; a
    // signed-in one keeps the previous check, which is the cautious side.
    const removed = !valid && clearSessionMarker(sessionDir)
    logger.warn(
      `Could not record the session check (${valid ? "signed in" : "signed out"}) in ${file}: ${error instanceof Error ? error.message : String(error)}` +
        (removed ? "; removed the session marker so the status cannot stay signed in" : ""),
    )
  }
}

export function clearSessionMarker(sessionDir: string): boolean {
  if (!sessionDir) return false
  try {
    const file = sessionMarkerPath(sessionDir)
    if (!fs.existsSync(file)) return false
    fs.unlinkSync(file)
    return true
  } catch {
    return false
  }
}
