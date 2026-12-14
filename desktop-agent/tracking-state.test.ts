// Local claim-tracking state and its Firebase backup (tracking-state.ts). A fake fetch stands in for Firebase and a
// temp folder for AGENT_DATA_DIR; every value is synthetic.

import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {
  applyCheck,
  applyDecision,
  emptyTrackingFile,
  flattenBackup,
  reconcile,
  trackingKey,
  TrackingStore,
  type BackupAccess,
  type CheckRecord,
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

test("keys are marketplace/account/claim with characters Firebase refuses folded away", () => {
  assert.equal(trackingKey("Myntra EJ", "SYN-Acct.#1", 42), "myntra-ej/syn-acct-1/42")
  assert.equal(trackingKey("Flipkart", "", 7), "flipkart/default/7")
})

test("a read keeps the verified status and the marketplace's request; blocked and failed checks keep it too", () => {
  const file = emptyTrackingFile()
  const asked = "SYN-Action Required: please provide the unboxing video"
  const { key, op } = applyCheck(file, check({ statusText: asked }), NOW)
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
  const draft = { followUpId: 501, action: "reply", draftText: "SYN-Please find the unboxing video attached.", decidedBy: "model", model: "muse-ember-1.1" }
  assert.equal(applyDecision(file, draft, NOW), key)
  assert.equal(applyDecision(file, draft, NOW), null, "the same draft again adds nothing")
  assert.equal(applyDecision(file, { ...draft, action: "wait", draftText: "" }, NOW), null)
  assert.equal(applyDecision(file, { ...draft, followUpId: 999 }, NOW), null, "an untracked follow-up is ignored")
  assert.equal(file.entries[key].replies.length, 1)
  assert.equal(file.entries[key].replies[0].delivery, "draft_for_person")
  assert.deepEqual(file.pendingPut, [key])
})

test("reconcile restores a lost file from the backup, only for tickets still tracked, and clears stale copies", () => {
  const remote = flattenBackup({
    meesho: { "syn-account-one": { "9001": { ...emptyEntry(501, 9001) }, "9002": { ...emptyEntry(502, 9002) } } },
  })
  const lost = emptyTrackingFile()
  const restored = reconcile(lost, new Set([501]), remote)
  assert.deepEqual(restored, ["meesho/syn-account-one/9001"])
  assert.deepEqual(Object.keys(lost.entries), ["meesho/syn-account-one/9001"])
  assert.deepEqual(lost.pendingDelete, ["meesho/syn-account-one/9002"], "a resolved claim's stale backup is deleted, not restored")

  // A backup whose delete is still queued (the ticket just went final) is never restored, even if listed as tracked.
  const deleting = emptyTrackingFile()
  deleting.pendingDelete = ["meesho/syn-account-one/9001"]
  assert.deepEqual(reconcile(deleting, new Set([501]), remote), [])
  assert.deepEqual(deleting.entries, {})

  // A local entry whose ticket a person closed on the web is dropped too.
  const local = emptyTrackingFile()
  applyCheck(local, check(), NOW)
  reconcile(local, new Set(), null)
  assert.deepEqual(local.entries, {})
  assert.deepEqual(local.pendingDelete, ["meesho/syn-account-one/9001"])
})

function emptyEntry(followUpId: number, claimId: number) {
  return {
    marketplace: "Meesho", account: "SYN-Account One", claimId, followUpId, ticketId: "SYN-T", status: "under_review",
    statusText: "SYN-In Progress", lastCheckedAt: NOW.toISOString(), lastOutcome: "status_read", request: "", replies: [],
    retry: { errorStreak: 0, lastError: "", nextCheckAt: "" }, updatedAt: NOW.toISOString(),
  }
}

type Call = { method: string; url: string; auth: string; body?: unknown }

function fakeFirebase(state: { tree: Record<string, unknown>; fail?: boolean }) {
  const calls: Call[] = []
  const fetchFn = (async (url: string, init: RequestInit = {}) => {
    const method = String(init.method || "GET")
    calls.push({ method, url, auth: String((init.headers as Record<string, string>)?.authorization || ""), body: init.body ? JSON.parse(String(init.body)) : undefined })
    if (state.fail) return new Response("SYN-down", { status: 503 })
    const rel = url.replace("https://syn-db.example/claim-tracking", "").replace(/\.json$/, "")
    const parts = rel.split("/").filter(Boolean)
    if (method === "GET") return new Response(JSON.stringify(state.tree), { status: 200 })
    let node: any = state.tree
    for (const p of parts.slice(0, -1)) node = node[p] ??= {}
    if (method === "PUT") node[parts[parts.length - 1]] = init.body ? JSON.parse(String(init.body)) : null
    if (method === "DELETE") delete node[parts[parts.length - 1]]
    return new Response("null", { status: 200 })
  }) as unknown as typeof fetch
  return { calls, fetchFn }
}

function tempFile(): string {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), "syn-tracking-")), "claim-tracking.json")
}

const grant = (active: number[]): BackupAccess => ({
  databaseUrl: "https://syn-db.example",
  accessToken: "SYN-token",
  expiresAt: new Date(NOW.getTime() + 3600_000).toISOString(),
  activeFollowUpIds: active,
})

test("the store reads Firebase once before its first write, writes each check to disk and Firebase, and deletes both when the ticket is final", async () => {
  const firebase = { tree: {} as Record<string, any> }
  const { calls, fetchFn } = fakeFirebase(firebase)
  const filePath = tempFile()
  const store = new TrackingStore({ filePath, access: async () => grant([501]), fetchFn, now: () => NOW })
  await store.recordCheck(check())
  assert.deepEqual(calls.map((c) => c.method), ["GET", "PUT"], "the copy is read before anything is written to it")
  assert.equal(calls[1].url, "https://syn-db.example/claim-tracking/meesho/syn-account-one/9001.json")
  assert.ok(calls.every((c) => c.auth === "Bearer SYN-token" && !c.url.includes("SYN-token")), "the token goes in a header, never the URL")
  assert.equal(firebase.tree.meesho["syn-account-one"]["9001"].status, "under_review")
  assert.equal(JSON.parse(fs.readFileSync(filePath, "utf8")).entries["meesho/syn-account-one/9001"].followUpId, 501)
  assert.equal(store.stats().pendingWrites, 0)
  assert.equal(store.stats().lastBackupOkAt, NOW.toISOString())

  await store.recordCheck(check({ normalizedStatus: "rejected", statusText: "SYN-Rejected", isActive: false, nextCheckAt: "" }))
  assert.equal(calls[calls.length - 1].method, "DELETE")
  assert.equal(firebase.tree.meesho["syn-account-one"]["9001"], undefined)
  assert.equal(store.stats().tickets, 0)
  assert.equal(new TrackingStore({ filePath, access: async () => null, now: () => NOW }).stats().tickets, 0, "deleted on disk too")
})

test("a ticket checked before the first sync keeps the reply drafts its Firebase copy holds", async () => {
  const saved = { ...emptyEntry(501, 9001), replies: [{ at: "2026-12-10T18:00:00.000Z", action: "reply", draft: "SYN-earlier draft", decidedBy: "model", model: "muse-ember-1.1", delivery: "draft_for_person" }] }
  const firebase = { tree: { meesho: { "syn-account-one": { "9001": saved } } } as Record<string, any> }
  const { fetchFn } = fakeFirebase(firebase)
  // The local file was lost; the first thing after the restart is a ticket check.
  const store = new TrackingStore({ filePath: tempFile(), access: async () => grant([501]), fetchFn, now: () => NOW })
  await store.recordCheck(check({ statusText: "SYN-In Progress again" }))
  const copy = firebase.tree.meesho["syn-account-one"]["9001"]
  assert.equal(copy.statusText, "SYN-In Progress again", "the new reading wins")
  assert.deepEqual(copy.replies.map((r: { draft: string }) => r.draft), ["SYN-earlier draft"], "the earlier draft is kept")
})

test("a dead Firebase link costs one try per 10 minutes, never one per check, and the queue catches up after", async () => {
  const firebase = { tree: {} as Record<string, any>, fail: true }
  const { calls, fetchFn } = fakeFirebase(firebase)
  let clock = NOW.getTime()
  const store = new TrackingStore({ filePath: tempFile(), access: async () => grant([501, 502, 503]), fetchFn, now: () => new Date(clock) })
  await store.recordCheck(check())
  await store.recordCheck(check({ claimId: 9002, followUpId: 502 }))
  await store.recordCheck(check({ claimId: 9003, followUpId: 503 }))
  await store.recordCheck(check({ claimId: 9002, followUpId: 502, isActive: false, normalizedStatus: "rejected" }))
  await store.sync()
  assert.equal(calls.length, 1, "one failed read, then nothing until the back-off ends")
  assert.match(store.stats().lastError, /HTTP 503/)
  assert.equal(store.stats().lastBackupOkAt, "", "a failed read is never reported as a backup")
  assert.deepEqual([store.stats().pendingWrites, store.stats().pendingDeletes], [2, 1])

  firebase.fail = false
  clock += 11 * 60_000
  await store.recordCheck(check({ claimId: 9003, followUpId: 503 }))
  assert.deepEqual([store.stats().pendingWrites, store.stats().pendingDeletes], [0, 0], "everything queued is written once Firebase answers")
  assert.deepEqual(Object.keys(firebase.tree.meesho["syn-account-one"]).sort(), ["9001", "9003"])
  assert.equal(store.stats().lastError, "")

  // The link dies again after a good sync: one failed write, then quiet until the back-off ends.
  firebase.fail = true
  const before = calls.length
  await store.recordCheck(check())
  await store.recordCheck(check({ claimId: 9003, followUpId: 503 }))
  assert.equal(calls.length - before, 1)
})

test("a server without Firebase is asked again after 10 minutes, not on every check", async () => {
  const { calls, fetchFn } = fakeFirebase({ tree: {} })
  let clock = NOW.getTime()
  let asked = 0
  const offline = new TrackingStore({ filePath: tempFile(), access: async () => { asked += 1; return null }, fetchFn, now: () => new Date(clock) })
  await offline.recordCheck(check())
  await offline.recordCheck(check())
  assert.equal(asked, 1)
  assert.equal(calls.length, 0, "no Firebase call without access")
  assert.equal(offline.stats().pendingWrites, 1)
  assert.equal(offline.stats().tickets, 1, "the local state is kept all the same")
  clock += 11 * 60_000
  await offline.recordCheck(check())
  assert.equal(asked, 2)
})

test("a long queue is written 20 at a time, so one check never waits on all of it", async () => {
  const firebase = { tree: {} as Record<string, any>, fail: true }
  const { calls, fetchFn } = fakeFirebase(firebase)
  let clock = NOW.getTime()
  const ids = Array.from({ length: 25 }, (_, i) => 600 + i)
  const store = new TrackingStore({ filePath: tempFile(), access: async () => grant(ids), fetchFn, now: () => new Date(clock) })
  for (const id of ids) await store.recordCheck(check({ claimId: id, followUpId: id }))
  firebase.fail = false
  clock += 11 * 60_000
  const before = calls.length
  await store.sync()
  assert.equal(calls[before].method, "GET", "the copy is read first")
  assert.equal(calls.length - before, 1 + 20, "one read, then 20 writes")
  assert.equal(store.stats().pendingWrites, 5)
  await store.sync()
  assert.equal(store.stats().pendingWrites, 0)
})

test("the hourly reconcile asks the server again, so a ticket added since the last grant is kept", async () => {
  const firebase = { tree: {} as Record<string, any> }
  const { fetchFn } = fakeFirebase(firebase)
  let active = [501]
  let clock = NOW.getTime()
  // Grants here last two hours, so the first one is still cached when the hourly reconcile runs.
  const store = new TrackingStore({ filePath: tempFile(), access: async () => ({ ...grant(active), expiresAt: new Date(clock + 2 * 3600_000).toISOString() }), fetchFn, now: () => new Date(clock) })
  await store.recordCheck(check())
  active = [501, 502]
  clock += 61 * 60_000
  await store.recordCheck(check({ claimId: 9002, followUpId: 502 }))
  await store.sync()
  assert.equal(store.stats().tickets, 2)
})

test("a PC that lost its file gets its tracked tickets back from Firebase, and stale backups are removed", async () => {
  const firebase = {
    tree: {
      meesho: { "syn-account-one": { "9001": emptyEntry(501, 9001), "9002": emptyEntry(502, 9002) } },
    } as Record<string, any>,
  }
  const { fetchFn } = fakeFirebase(firebase)
  const store = new TrackingStore({ filePath: tempFile(), access: async () => grant([501]), fetchFn, now: () => NOW })
  await store.sync(true)
  assert.equal(store.stats().tickets, 1)
  assert.deepEqual(Object.keys(firebase.tree.meesho["syn-account-one"]), ["9001"], "claim 9002 is resolved on the server: its backup is gone")
})

test("an entry read back from Firebase without its empty lists is filled in", () => {
  const stored = { ...emptyEntry(501, 9001) } as Record<string, unknown>
  delete stored.replies
  delete stored.retry
  const [entry] = Object.values(flattenBackup({ meesho: { acct: { "9001": stored } } }))
  assert.deepEqual(entry.replies, [])
  assert.deepEqual(entry.retry, { errorStreak: 0, lastError: "", nextCheckAt: "" })
  const file = emptyTrackingFile()
  reconcile(file, new Set([501]), { "meesho/acct/9001": entry })
  assert.equal(applyDecision(file, { followUpId: 501, action: "reply", draftText: "SYN-draft", decidedBy: "model", model: "m" }, NOW), "meesho/acct/9001")
})
