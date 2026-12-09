// Session-location rules for the supplier browsers: external profiles keep
// their own marker, native partitions get a marker dir beside the profiles
// so a native marker can never be mistaken for an external profile.

import test, { mock } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {
  accountKey,
  profileDirFor,
  readSessionMarker,
  readSessionSavedAt,
  recordSessionCheck,
  sessionMarkerPath,
  supplierSessionDir,
  writeSessionMarker,
} from "./src/supplier-session.ts"
import { getPanelStatuses, resetPanelRuntime } from "./src/panel-queue.ts"
import { logger } from "./src/logger.ts"

test("external sessions keep the profile directory", () => {
  const root = path.join(os.tmpdir(), "SYN-supplier-session")
  assert.equal(supplierSessionDir(root, "Meesho", "external"), path.join(root, "profile-meesho"))
  assert.equal(supplierSessionDir(root, "Myntra VB", "external"), profileDirFor(root, "Myntra VB"))
})

test("native sessions use a marker dir beside the profiles", () => {
  const root = path.join(os.tmpdir(), "SYN-supplier-session")
  const dir = supplierSessionDir(root, "Meesho", "native")
  assert.equal(dir, path.join(root, "native-meesho"))
  assert.ok(!dir.startsWith("persist:"))
})

test("markers round-trip through the adapter-scoped dir", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "SYN-supplier-marker-"))
  assert.equal(readSessionSavedAt(dir), null)
  writeSessionMarker(dir, "SYN-Account")
  assert.match(readSessionSavedAt(dir) || "", /^\d{4}-\d{2}-\d{2}T/)
  assert.equal(sessionMarkerPath(dir), path.join(dir, "return-app-session.json"))
  assert.equal(accountKey("Myntra EJ"), "myntra_ej")
})

test("a sign-in is a check; a signed-out check keeps savedAt but no longer counts as a saved session", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "SYN-supplier-check-"))
  writeSessionMarker(dir, "SYN-Account")
  const signedIn = readSessionMarker(dir)!
  assert.equal(signedIn.valid, true, "a confirmed sign-in counts as a check")
  assert.equal(signedIn.checkedAt, signedIn.savedAt)

  recordSessionCheck(dir, false)
  const out = readSessionMarker(dir)!
  assert.equal(out.valid, false)
  assert.equal(out.savedAt, signedIn.savedAt, "savedAt survives the check")
  assert.match(out.checkedAt || "", /^\d{4}-\d{2}-\d{2}T/)
  assert.equal(readSessionSavedAt(dir), null, "every 'has a session' reader treats signed out as no session")
  assert.equal(JSON.parse(fs.readFileSync(sessionMarkerPath(dir), "utf8")).accountName, "SYN-Account")

  recordSessionCheck(dir, true)
  assert.equal(readSessionSavedAt(dir), signedIn.savedAt, "a later signed-in check restores the saved session")
})

test("a check that cannot be written is logged, and a signed-out one never leaves an older signed-in showing", { skip: process.getuid?.() === 0 && "root ignores file permissions" }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "SYN-supplier-readonly-"))
  writeSessionMarker(dir, "SYN-Account")
  const before = fs.readFileSync(sessionMarkerPath(dir), "utf8")
  fs.chmodSync(sessionMarkerPath(dir), 0o444)
  const warn = mock.method(logger, "warn", () => undefined)
  try {
    // Signed in but unwritable: the previous check stays, the cautious side.
    assert.doesNotThrow(() => recordSessionCheck(dir, true))
    assert.equal(fs.readFileSync(sessionMarkerPath(dir), "utf8"), before)
    assert.match(String(warn.mock.calls[0].arguments[0]), /^Could not record the session check \(signed in\)/)

    // Signed out but unwritable: the marker goes, so the earlier "signed in" cannot stay on show.
    assert.doesNotThrow(() => recordSessionCheck(dir, false), "the sign-in expiry paths must carry on")
    assert.equal(warn.mock.callCount(), 2)
    assert.match(String(warn.mock.calls[1].arguments[0]), /\(signed out\).*removed the session marker/)
    assert.equal(readSessionMarker(dir), null)
    assert.equal(readSessionSavedAt(dir), null, "the bot treats the panel as signed out")
  } finally {
    warn.mock.restore()
    if (fs.existsSync(sessionMarkerPath(dir))) fs.chmodSync(sessionMarkerPath(dir), 0o644)
  }
})

test("a check never creates a marker for a panel that was never signed in", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "SYN-supplier-nocheck-"))
  recordSessionCheck(dir, false)
  assert.equal(fs.existsSync(sessionMarkerPath(dir)), false)
  assert.equal(readSessionMarker(dir), null)
})

test("panel status reports when the session was checked and what the check found (K1)", () => {
  resetPanelRuntime()
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "SYN-supplier-status-"))
  const amazon = supplierSessionDir(root, "Amazon", "external")
  writeSessionMarker(amazon, "Amazon")
  recordSessionCheck(amazon, false)
  // A marker written before checks existed: savedAt only.
  const ajio = supplierSessionDir(root, "Ajio", "external")
  fs.mkdirSync(ajio, { recursive: true })
  fs.writeFileSync(sessionMarkerPath(ajio), JSON.stringify({ accountName: "Ajio", savedAt: "2026-10-01T00:00:00.000Z" }))

  const statuses = getPanelStatuses(root)
  const amazonStatus = statuses.find((panel) => panel.key === "amazon")!
  assert.equal(amazonStatus.sessionValid, false)
  assert.match(amazonStatus.sessionCheckedAt || "", /^\d{4}-/)
  assert.equal(amazonStatus.sessionSavedAt, null)
  const ajioStatus = statuses.find((panel) => panel.key === "ajio")!
  assert.deepEqual([ajioStatus.sessionSavedAt, ajioStatus.sessionCheckedAt, ajioStatus.sessionValid], ["2026-10-01T00:00:00.000Z", null, null])
  const meesho = statuses.find((panel) => panel.key === "meesho")!
  assert.deepEqual([meesho.sessionSavedAt, meesho.sessionCheckedAt, meesho.sessionValid], [null, null, null])
})
