// Local claim-tracking state and its backup through the server (tracking-state.ts). A fake bridge stands in for the
// server's tracking-backup routes and a temp folder for AGENT_DATA_DIR; every value is synthetic.

import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {
  applyCheck,
  applyDecision,
  emptyTrackingFile,
  normalizeEntry,
  reconcile,
  TrackingStore,
  type BackupBridge,
  type CheckRecord,
  type TrackingEntry,
} from "./src/tracking-state.ts"

const NOW = new Date("2026-12-14T17:40:00.000Z")

function check(overrides: Partial<CheckRecord> = {}): CheckRecord {
  return {
    marketplace: "Meesho",
    accountName: "SYN-Account One",
    claimId: 9001,
    followUpId: 501,
    marketplaceClaimId: "SYN-797000000001",
    outcome: "status_read",
    statusText: "SYN-In Progress",
    normalizedStatus: "under_review",
    isActive: true,
    nextCheckAt: "2026-12-16T17:30:00.000Z",
    ...overrides,
  }
}

function entry(followUpId: number, over: Partial<TrackingEntry> = {}): TrackingEntry {
  return {
    marketplace: "Meesho", account: "SYN-Account One", claimId: followUpId + 8500, followUpId, ticketId: "SYN-T",
    status: "under_review", statusText: "SYN-In Progress", lastCheckedAt: NOW.toISOString(), lastOutcome: "status_read",
    request: "", replies: [], retry: { errorStreak: 0, lastError: "", nextCheckAt: "" }, updatedAt: NOW.toISOString(), ...over,
  }
}

const draft = (text: string, at = "2026-12-10T18:00:00.000Z") => ({ at, action: "reply", draft: text, decidedBy: "model", model: "muse-ember-1.1", delivery: "draft_for_person" as const })

test("a read keeps the verified status and the marketplace's request; blocked and failed checks keep it too", () => {
  const file = emptyTrackingFile()
  const asked = "SYN-Action Required: please provide the unboxing video"
  const { key, op } = applyCheck(file, check({ statusText: asked }), NOW)
  assert.equal(key, "501", "entries are keyed by follow-up id")
  assert.equal(op, "put")
  assert.equal(file.entries[key].status, "under_review")
  assert.equal(file.entries[key].request, asked)
  assert.deepEqual(file.pendingPut, [key])

  // Signed out: the status and request stay, the streak does not grow, the retry time moves.
  applyCheck(file, check({ outcome: "login_required", statusText: "", note: "SYN-signed out", normalizedStatus: "", nextCheckAt: "2026-12-15T17:30:00.000Z" }), NOW)
  assert.equal(file.entries[key].status, "under_review")
  assert.equal(file.entries[key].request, asked)
  assert.equal(file.entries[key].retry.errorStreak, 0)
  assert.equal(file.entries[key].retry.nextCheckAt, "2026-12-15T17:30:00.000Z")

  // A page error adds to the streak; the next read clears it.
  applyCheck(file, check({ outcome: "error", statusText: "", note: "SYN-timeout", normalizedStatus: "" }), NOW)
  applyCheck(file, check({ outcome: "error", statusText: "", note: "SYN-timeout", normalizedStatus: "" }), NOW)
  assert.equal(file.entries[key].retry.errorStreak, 2)
  assert.equal(file.entries[key].retry.lastError, "SYN-timeout")
  applyCheck(file, check({ statusText: "SYN-In Progress" }), NOW)
  assert.equal(file.entries[key].retry.errorStreak, 0)
  assert.equal(file.entries[key].request, "", "a reading that asks nothing clears the request")
})

test("a ticket the server stops tracking (final Approved or Rejected) is deleted and its backup queued for deletion", () => {
  const file = emptyTrackingFile()
  const { key } = applyCheck(file, check(), NOW)
  const result = applyCheck(file, check({ statusText: "SYN-Approved", normalizedStatus: "approved", isActive: false, nextCheckAt: "" }), NOW)
  assert.equal(result.op, "delete")
  assert.equal(file.entries[key], undefined)
  assert.deepEqual(file.pendingPut, [])
  assert.deepEqual(file.pendingDelete, [key])
})

test("reply drafts are recorded once, as drafts for a person to send", () => {
  const file = emptyTrackingFile()
  const { key } = applyCheck(file, check(), NOW)
  file.pendingPut = []
  const decision = { followUpId: 501, action: "reply", draftText: "SYN-Please find the unboxing video attached.", decidedBy: "model", model: "muse-ember-1.1" }
  assert.equal(applyDecision(file, decision, NOW), key)
  assert.equal(applyDecision(file, decision, NOW), null, "the same draft again adds nothing")
  assert.equal(applyDecision(file, { ...decision, action: "wait", draftText: "" }, NOW), null)
  assert.equal(applyDecision(file, { ...decision, followUpId: 999 }, NOW), null, "an untracked follow-up is ignored")
  assert.equal(file.entries[key].replies.length, 1)
  assert.equal(file.entries[key].replies[0].delivery, "draft_for_person")
  assert.deepEqual(file.pendingPut, [key])
})

test("reconcile restores, fills in, re-uploads and deletes against what the server still tracks", () => {
  // A lost file: tracked copies come back, a stopped ticket's copy is deleted.
  const lost = emptyTrackingFile()
  assert.deepEqual(reconcile(lost, new Set([501]), { "501": entry(501), "502": entry(502) }), ["501"])
  assert.deepEqual(Object.keys(lost.entries), ["501"])
  assert.deepEqual(lost.pendingDelete, ["502"], "a resolved claim's stale copy is deleted, not restored")

  // An entry a blocked check rebuilt after the file was lost gets back the copy's status, request and drafts.
  const rebuilt = emptyTrackingFile()
  applyCheck(rebuilt, check({ outcome: "login_required", statusText: "", normalizedStatus: "" }), NOW)
  rebuilt.pendingPut = []
  const copy = entry(501, { status: "under_review", statusText: "SYN-Action Required: share the invoice", request: "SYN-Action Required: share the invoice", replies: [draft("SYN-earlier draft")] })
  assert.deepEqual(reconcile(rebuilt, new Set([501]), { "501": copy }), ["501"])
  assert.equal(rebuilt.entries["501"].status, "under_review")
  assert.equal(rebuilt.entries["501"].request, "SYN-Action Required: share the invoice")
  assert.deepEqual(rebuilt.entries["501"].replies.map((r) => r.draft), ["SYN-earlier draft"])
  assert.equal(rebuilt.entries["501"].lastOutcome, "login_required", "the local check stays the latest")
  assert.deepEqual(rebuilt.pendingPut, ["501"])

  // A tracked ticket whose copy is missing is uploaded again; an entry with nothing new is left alone.
  const kept = emptyTrackingFile()
  applyCheck(kept, check(), NOW)
  applyCheck(kept, check({ followUpId: 503, claimId: 9003 }), NOW)
  kept.pendingPut = []
  reconcile(kept, new Set([501, 503]), { "501": kept.entries["501"] })
  assert.deepEqual(kept.pendingPut, ["503"])

  // A backup whose delete is still queued (the ticket just went final) is never restored.
  const deleting = emptyTrackingFile()
  deleting.pendingDelete = ["501"]
  assert.deepEqual(reconcile(deleting, new Set([501]), { "501": entry(501) }), [])
  assert.deepEqual(deleting.entries, {})

  // Without a read of the backup, only local entries of tickets no longer tracked are dropped.
  const blind = emptyTrackingFile()
  applyCheck(blind, check(), NOW)
  applyCheck(blind, check({ followUpId: 503, claimId: 9003 }), NOW)
  blind.pendingPut = []
  reconcile(blind, new Set([503]), null)
  assert.deepEqual(Object.keys(blind.entries), ["503"])
  assert.deepEqual(blind.pendingDelete, ["501"])
  assert.deepEqual(blind.pendingPut, [])
})

test("a copy read back without its empty lists is filled in", () => {
  const stored = { ...entry(501) } as Record<string, unknown>
  delete stored.replies
  delete stored.retry
  const normal = normalizeEntry(stored)
  assert.deepEqual(normal.replies, [])
  assert.deepEqual(normal.retry, { errorStreak: 0, lastError: "", nextCheckAt: "" })
  const file = emptyTrackingFile()
  reconcile(file, new Set([501]), { "501": stored })
  assert.equal(applyDecision(file, { followUpId: 501, action: "reply", draftText: "SYN-draft", decidedBy: "model", model: "m" }, NOW), "501")
})

type Call = { op: "read" | "put" | "delete"; id?: number }

/** The server's tracking-backup routes, in memory. */
function fakeServer(state: { copies?: Record<string, unknown>; active: number[]; down?: boolean; firebaseDown?: boolean }) {
  const copies = state.copies ?? {}
  const calls: Call[] = []
  const bridge: BackupBridge = {
    read: async () => {
      calls.push({ op: "read" })
      if (state.down) return null
      if (state.firebaseDown) return { activeFollowUpIds: state.active, entries: null, error: "SYN-Firebase GET answered HTTP 503." }
      return { activeFollowUpIds: state.active, entries: JSON.parse(JSON.stringify(copies)) }
    },
    put: async (id, e) => {
      calls.push({ op: "put", id })
      if (state.down || state.firebaseDown) return "failed"
      if (!state.active.includes(id)) return "gone"
      copies[String(id)] = JSON.parse(JSON.stringify(e))
      return "ok"
    },
    remove: async (id) => {
      calls.push({ op: "delete", id })
      if (state.down || state.firebaseDown) return "failed"
      delete copies[String(id)]
      return "ok"
    },
  }
  return { copies, calls, bridge }
}

const tempFile = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), "syn-tracking-")), "claim-tracking.json")

test("the store reads the backup once before its first write, writes each check to disk and the backup, and deletes both when final", async () => {
  const server = fakeServer({ active: [501] })
  const filePath = tempFile()
  const store = new TrackingStore({ filePath, backup: server.bridge, now: () => NOW })
  await store.recordCheck(check())
  assert.deepEqual(server.calls.map((c) => c.op), ["read", "put"], "the copy is read before anything is written to it")
  assert.equal((server.copies["501"] as TrackingEntry).status, "under_review")
  assert.equal(JSON.parse(fs.readFileSync(filePath, "utf8")).entries["501"].followUpId, 501)
  assert.equal(store.stats().pendingWrites, 0)
  assert.equal(store.stats().lastBackupOkAt, NOW.toISOString())

  await store.recordCheck(check({ normalizedStatus: "rejected", statusText: "SYN-Rejected", isActive: false, nextCheckAt: "" }))
  assert.equal(server.calls[server.calls.length - 1].op, "delete")
  assert.equal(server.copies["501"], undefined)
  assert.equal(store.stats().tickets, 0)
  assert.equal(new TrackingStore({ filePath, backup: server.bridge, now: () => NOW }).stats().tickets, 0, "deleted on disk too")
})

test("a ticket checked before the first sync keeps the drafts, status and request its copy holds", async () => {
  const copy = entry(501, { statusText: "SYN-Action Required: share the invoice", request: "SYN-Action Required: share the invoice", replies: [draft("SYN-earlier draft")] })
  const server = fakeServer({ active: [501], copies: { "501": copy } })
  // The local file was lost; the first thing after the restart is a blocked ticket check.
  const store = new TrackingStore({ filePath: tempFile(), backup: server.bridge, now: () => NOW })
  await store.recordCheck(check({ outcome: "login_required", statusText: "", normalizedStatus: "", note: "SYN-signed out" }))
  const saved = server.copies["501"] as TrackingEntry
  assert.equal(saved.status, "under_review", "the verified status is not wiped")
  assert.equal(saved.request, "SYN-Action Required: share the invoice")
  assert.deepEqual(saved.replies.map((r) => r.draft), ["SYN-earlier draft"])
  assert.equal(saved.lastOutcome, "login_required")
})

test("an unreachable server or Firebase costs one try per 10 minutes, and the queue catches up after", async () => {
  const state = { active: [501, 502, 503], down: true }
  const server = fakeServer(state)
  let clock = NOW.getTime()
  const store = new TrackingStore({ filePath: tempFile(), backup: server.bridge, now: () => new Date(clock) })
  await store.recordCheck(check())
  await store.recordCheck(check({ claimId: 9002, followUpId: 502 }))
  await store.recordCheck(check({ claimId: 9003, followUpId: 503 }))
  await store.recordCheck(check({ claimId: 9002, followUpId: 502, isActive: false, normalizedStatus: "rejected" }))
  await store.sync()
  assert.equal(server.calls.length, 1, "one failed read, then nothing until the back-off ends")
  assert.match(store.stats().lastError, /could not be reached/)
  assert.equal(store.stats().lastBackupOkAt, "", "a failed read is never reported as a backup")
  assert.equal(store.stats().tickets, 2, "the local state is kept all the same")
  assert.deepEqual([store.stats().pendingWrites, store.stats().pendingDeletes], [2, 1])

  state.down = false
  clock += 11 * 60_000
  await store.recordCheck(check({ claimId: 9003, followUpId: 503 }))
  assert.deepEqual([store.stats().pendingWrites, store.stats().pendingDeletes], [0, 0], "everything queued is written once the backup answers")
  assert.deepEqual(Object.keys(server.copies).sort(), ["501", "503"])
  assert.equal(store.stats().lastError, "")

  // The link dies again after a good sync: one failed write, then quiet until the back-off ends.
  state.down = true
  const before = server.calls.length
  await store.recordCheck(check())
  await store.recordCheck(check({ claimId: 9003, followUpId: 503 }))
  assert.equal(server.calls.length - before, 1)
})

test("when Firebase cannot be read, tickets no longer tracked still leave the file, and nothing is written blind", async () => {
  const server = fakeServer({ active: [501, 502], copies: { "501": entry(501), "502": entry(502) } })
  const filePath = tempFile()
  let clock = NOW.getTime()
  const store = new TrackingStore({ filePath, backup: server.bridge, now: () => new Date(clock) })
  await store.recordCheck(check())
  await store.recordCheck(check({ claimId: 9002, followUpId: 502 }))
  // A person closes 502 on the web, so no check reports it; then Firebase stops answering reads.
  const broken = fakeServer({ active: [501], firebaseDown: true, copies: server.copies })
  const later = new TrackingStore({ filePath, backup: broken.bridge, now: () => new Date(clock) })
  clock += 61 * 60_000
  await later.sync()
  assert.equal(later.stats().tickets, 1, "502 leaves the local file")
  assert.equal(later.stats().pendingDeletes, 1)
  assert.deepEqual(broken.calls.map((c) => c.op), ["read"], "no write without a read of the backup")
  assert.match(later.stats().lastError, /HTTP 503/)
})

test("a long queue is written 20 at a time, so one check never waits on all of it", async () => {
  const ids = Array.from({ length: 25 }, (_, i) => 600 + i)
  const state = { active: ids, down: true }
  const server = fakeServer(state)
  let clock = NOW.getTime()
  const store = new TrackingStore({ filePath: tempFile(), backup: server.bridge, now: () => new Date(clock) })
  for (const id of ids) await store.recordCheck(check({ claimId: id, followUpId: id }))
  state.down = false
  clock += 11 * 60_000
  const before = server.calls.length
  await store.sync()
  assert.equal(server.calls[before].op, "read", "the copy is read first")
  assert.equal(server.calls.length - before, 1 + 20, "one read, then 20 writes")
  assert.equal(store.stats().pendingWrites, 5)
  await store.sync()
  assert.equal(store.stats().pendingWrites, 0)
})

test("a write the server answers 'gone' (no longer tracked or not in scope) leaves the queue", async () => {
  const server = fakeServer({ active: [501] })
  const store = new TrackingStore({ filePath: tempFile(), backup: server.bridge, now: () => NOW })
  await store.recordCheck(check())
  await store.recordCheck(check({ claimId: 9002, followUpId: 502 }))
  assert.equal(store.stats().pendingWrites, 0)
  assert.equal(server.copies["502"], undefined)
})

test("a PC that lost its file gets its tracked tickets back, and stale copies are removed", async () => {
  const server = fakeServer({ active: [501], copies: { "501": entry(501), "502": entry(502) } })
  const store = new TrackingStore({ filePath: tempFile(), backup: server.bridge, now: () => NOW })
  await store.sync(true)
  assert.equal(store.stats().tickets, 1)
  assert.deepEqual(Object.keys(server.copies), ["501"], "claim 9002 is resolved on the server: its copy is gone")
})
