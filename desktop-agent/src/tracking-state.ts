import fs from "node:fs"
import { asksForSomething } from "./claim-agent/decide.js"
import { writeSecretFile } from "./paths.js"

/**
 * Claim-tracking state on the warehouse PC, backed up to Firebase (owner, 2026-12-14).
 *
 * The Return App database stays the record: it schedules every check, stores every reading and decision, and moves
 * the claim to Approved or Rejected. The desktop also keeps the state of each ticket it is tracking in
 * AGENT_DATA_DIR/claim-tracking.json (latest verified status, last check, the marketplace's latest request, reply
 * drafts, retry progress) and backs each entry up to the app's Firebase Realtime Database under
 * claim-tracking/<marketplace>/<account>/<claim id>.
 *
 * When the server stops tracking a ticket (final Approved or Rejected, or stopped for a person), the claim record is
 * already saved, so the entry is deleted here and in Firebase. A Firebase write or delete that fails is retried on the
 * next pass. Every hour (and at start) the entries are reconciled with the follow-ups the server still tracks: a
 * lost local file is restored from Firebase, and any entry, local or in Firebase, for a ticket the server no longer
 * tracks is deleted, so a stale backup can never bring back a resolved claim.
 */

export type ReplyRecord = {
  at: string
  action: string
  draft: string
  decidedBy: string
  model: string
  /** The desktop never sends a reply itself (owner's rule): a person copies the draft from Claims > View details. */
  delivery: "draft_for_person"
}

export type TrackingEntry = {
  marketplace: string
  account: string
  claimId: number
  followUpId: number
  ticketId: string
  /** Latest verified status (the server's normalized reading); unchanged by a blocked or failed check. */
  status: string
  statusText: string
  lastCheckedAt: string
  lastOutcome: string
  /** The marketplace's latest request when its ticket asks the seller for something, else "". */
  request: string
  replies: ReplyRecord[]
  retry: { errorStreak: number; lastError: string; nextCheckAt: string }
  updatedAt: string
}

export type TrackingFile = {
  version: 1
  entries: Record<string, TrackingEntry>
  /** Keys whose Firebase copy is behind (a failed write) or must go (a failed delete). */
  pendingPut: string[]
  pendingDelete: string[]
}

export type CheckRecord = {
  marketplace: string
  accountName: string
  claimId: number
  followUpId: number
  marketplaceClaimId: string
  outcome: string
  statusText?: string
  note?: string
  /** From the server's answer: the reading it kept, whether it still tracks the ticket, and the next check time. */
  normalizedStatus: string
  isActive: boolean
  nextCheckAt: string
}

export type DecisionRecord = { followUpId: number; action: string; draftText: string; decidedBy: string; model: string }

export type BackupAccess = { databaseUrl: string; accessToken: string; expiresAt: string; activeFollowUpIds: number[] }

const MAX_REPLIES = 10
const PUSH_LIMIT = 20

export function emptyTrackingFile(): TrackingFile {
  return { version: 1, entries: {}, pendingPut: [], pendingDelete: [] }
}

/** Firebase keys may not contain . $ # [ ] /; a marketplace or account name is folded into a safe lower-case word. */
export function trackingKey(marketplace: string, account: string, claimId: number): string {
  const seg = (value: string) => value.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "default"
  return `${seg(marketplace)}/${seg(account)}/${claimId}`
}

const addKey = (list: string[], key: string) => (list.includes(key) ? list : [...list, key])
const dropKey = (list: string[], key: string) => list.filter((k) => k !== key)

/** Apply one reported check. Returns the key and whether the entry now needs a Firebase write or delete. */
export function applyCheck(file: TrackingFile, check: CheckRecord, now: Date): { key: string; op: "put" | "delete" } {
  const key = trackingKey(check.marketplace, check.accountName, check.claimId)
  if (!check.isActive) {
    delete file.entries[key]
    file.pendingPut = dropKey(file.pendingPut, key)
    file.pendingDelete = addKey(file.pendingDelete, key)
    return { key, op: "delete" }
  }
  const previous = file.entries[key]
  const read = check.outcome === "status_read"
  const statusText = String(check.statusText || "").trim()
  // A read clears the streak, a blocked check (signed out, panel held) keeps it, a failed one adds to it.
  const errors = previous?.retry.errorStreak ?? 0
  const errorStreak = read ? 0 : check.outcome === "login_required" ? errors : errors + 1
  file.entries[key] = {
    marketplace: check.marketplace,
    account: check.accountName,
    claimId: check.claimId,
    followUpId: check.followUpId,
    ticketId: check.marketplaceClaimId,
    status: read ? check.normalizedStatus : previous?.status ?? "",
    statusText: read ? statusText.slice(0, 1000) : previous?.statusText ?? "",
    lastCheckedAt: now.toISOString(),
    lastOutcome: check.outcome,
    request: read ? (asksForSomething(statusText) ? statusText.slice(0, 1000) : "") : previous?.request ?? "",
    replies: previous?.replies ?? [],
    retry: {
      errorStreak,
      lastError: read ? "" : String(check.note || statusText || check.outcome).slice(0, 300),
      nextCheckAt: check.nextCheckAt,
    },
    updatedAt: now.toISOString(),
  }
  file.pendingDelete = dropKey(file.pendingDelete, key)
  file.pendingPut = addKey(file.pendingPut, key)
  return { key, op: "put" }
}

/** Record a reply or appeal draft on the ticket's entry. Null when nothing changed. */
export function applyDecision(file: TrackingFile, decision: DecisionRecord, now: Date): string | null {
  if ((decision.action !== "reply" && decision.action !== "appeal") || !decision.draftText.trim()) return null
  const key = Object.keys(file.entries).find((k) => file.entries[k].followUpId === decision.followUpId)
  if (!key) return null
  const entry = file.entries[key]
  if (entry.replies.some((r) => r.draft === decision.draftText)) return null
  entry.replies = [
    ...entry.replies,
    { at: now.toISOString(), action: decision.action, draft: decision.draftText.slice(0, 2000), decidedBy: decision.decidedBy, model: decision.model, delivery: "draft_for_person" as const },
  ].slice(-MAX_REPLIES)
  entry.updatedAt = now.toISOString()
  file.pendingPut = addKey(file.pendingPut, key)
  return key
}

/**
 * Reconcile with what the server still tracks. A tracked ticket missing here is restored from its Firebase copy, and a
 * ticket on both sides keeps its local state plus any reply drafts only the copy still has (a check may have rebuilt
 * the entry after the file was lost). Local entries and Firebase entries of tickets the server no longer tracks are
 * queued for deletion. Returns the keys restored or merged.
 */
export function reconcile(file: TrackingFile, active: Set<number>, remote: Record<string, TrackingEntry> | null): string[] {
  const restored: string[] = []
  for (const [key, entry] of Object.entries(remote ?? {})) {
    if (!active.has(Number(entry.followUpId)) || file.pendingDelete.includes(key)) continue
    const local = file.entries[key]
    if (!local) {
      file.entries[key] = entry
      restored.push(key)
      continue
    }
    const missing = entry.replies.filter((r) => !local.replies.some((l) => l.draft === r.draft))
    if (missing.length === 0) continue
    local.replies = [...missing, ...local.replies].sort((a, b) => a.at.localeCompare(b.at)).slice(-MAX_REPLIES)
    file.pendingPut = addKey(file.pendingPut, key)
    restored.push(key)
  }
  for (const [key, entry] of Object.entries(file.entries)) {
    if (active.has(entry.followUpId)) continue
    delete file.entries[key]
    file.pendingPut = dropKey(file.pendingPut, key)
    file.pendingDelete = addKey(file.pendingDelete, key)
  }
  for (const [key, entry] of Object.entries(remote ?? {})) {
    if (!file.entries[key] && !active.has(Number(entry.followUpId))) file.pendingDelete = addKey(file.pendingDelete, key)
  }
  return restored
}

/**
 * Firebase's REST tree is marketplace > account > claim id; flattened to the same keys as the local file. Firebase
 * stores no empty list, so an entry with no reply drafts comes back without `replies`.
 */
export function flattenBackup(tree: unknown): Record<string, TrackingEntry> {
  const out: Record<string, TrackingEntry> = {}
  if (!tree || typeof tree !== "object") return out
  for (const [mk, accounts] of Object.entries(tree as Record<string, unknown>)) {
    if (!accounts || typeof accounts !== "object") continue
    for (const [acct, claims] of Object.entries(accounts as Record<string, unknown>)) {
      if (!claims || typeof claims !== "object") continue
      for (const [claimId, entry] of Object.entries(claims as Record<string, unknown>)) {
        if (!entry || typeof entry !== "object") continue
        const e = entry as Partial<TrackingEntry>
        out[`${mk}/${acct}/${claimId}`] = {
          ...(e as TrackingEntry),
          replies: Array.isArray(e.replies) ? e.replies : [],
          retry: { errorStreak: 0, lastError: "", nextCheckAt: "", ...(e.retry ?? {}) },
        }
      }
    }
  }
  return out
}

export type TrackingStoreDeps = {
  filePath: string
  /** The server's short-lived Firebase access and the follow-ups it still tracks; null when it cannot give them. */
  access: () => Promise<BackupAccess | null>
  fetchFn?: typeof fetch
  now?: () => Date
  log?: (message: string) => void
}

/** Never throws: tracking state is a mirror, and a failure here must not stop a ticket check or a decision. */
export class TrackingStore {
  private file: TrackingFile
  private grant: BackupAccess | null = null
  private grantRetryAt = 0
  /** After a Firebase call fails, no other is tried until this time: a dead link must not slow every check. */
  private remoteRetryAt = 0
  /** No write goes to Firebase before one reconcile has read it, so a rebuilt entry never overwrites a richer copy. */
  private reconciled = false
  private lastReconcileAt = 0
  private lastBackupOkAt = ""
  private lastError = ""

  constructor(private readonly deps: TrackingStoreDeps) {
    this.file = this.load()
  }

  private now(): Date {
    return this.deps.now?.() ?? new Date()
  }

  private load(): TrackingFile {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.deps.filePath, "utf8")) as Partial<TrackingFile>
      return { ...emptyTrackingFile(), ...parsed, entries: parsed.entries ?? {} }
    } catch {
      return emptyTrackingFile()
    }
  }

  private save(): void {
    try {
      // Written beside the file and renamed over it, so a crash mid-write never leaves half a file.
      const tmp = `${this.deps.filePath}.tmp`
      writeSecretFile(tmp, JSON.stringify(this.file))
      fs.renameSync(tmp, this.deps.filePath)
    } catch (error) {
      this.lastError = `local save failed: ${error instanceof Error ? error.message : String(error)}`
    }
  }

  private async accessGrant(fresh = false): Promise<BackupAccess | null> {
    const now = this.now().getTime()
    if (!fresh && this.grant && Date.parse(this.grant.expiresAt) - now > 5 * 60_000) return this.grant
    // A server without Firebase (or offline) is asked again after 10 minutes, not on every check.
    if (now < this.grantRetryAt) return null
    this.grant = await this.deps.access().catch(() => null)
    if (!this.grant) {
      this.grantRetryAt = now + 10 * 60_000
      this.lastError = "The server gave no Firebase access (not configured or unreachable)."
    }
    return this.grant
  }

  private async remote(method: "PUT" | "DELETE" | "GET", path: string, body?: unknown): Promise<{ ok: boolean; json?: unknown }> {
    if (this.now().getTime() < this.remoteRetryAt) return { ok: false }
    const grant = await this.accessGrant()
    if (!grant) return { ok: false }
    const failed = (message: string) => {
      this.lastError = message
      this.remoteRetryAt = this.now().getTime() + 10 * 60_000
      return { ok: false }
    }
    try {
      const res = await (this.deps.fetchFn ?? fetch)(`${grant.databaseUrl}/claim-tracking${path}.json`, {
        method,
        headers: { authorization: `Bearer ${grant.accessToken}`, "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(15_000),
      })
      if (!res.ok) {
        if (res.status === 401 || res.status === 403) this.grant = null
        return failed(`Firebase ${method} answered HTTP ${res.status}`)
      }
      const json = method === "GET" ? await res.json().catch(() => null) : undefined
      this.lastBackupOkAt = this.now().toISOString()
      this.lastError = ""
      return { ok: true, json }
    } catch {
      return failed(`Firebase ${method} failed or timed out`)
    }
  }

  /**
   * Push queued deletes, then writes, at most PUSH_LIMIT per pass so a long queue never holds up a check. The first
   * failure ends the pass; the rest wait for the next one.
   */
  private async push(): Promise<void> {
    const queue = [...this.file.pendingDelete.map((key) => ["DELETE", key] as const), ...this.file.pendingPut.map((key) => ["PUT", key] as const)]
    for (const [method, key] of queue.slice(0, PUSH_LIMIT)) {
      const entry = this.file.entries[key]
      if (method === "DELETE" || entry) {
        if (!(await this.remote(method, `/${key}`, method === "PUT" ? entry : undefined)).ok) break
      }
      if (method === "DELETE") this.file.pendingDelete = dropKey(this.file.pendingDelete, key)
      else this.file.pendingPut = dropKey(this.file.pendingPut, key)
    }
    this.save()
  }

  /** After a local change: the first time, reconcile (read Firebase before writing to it); after that, push. */
  private async flush(): Promise<void> {
    if (this.reconciled) await this.push()
    else await this.sync(true)
  }

  async recordCheck(check: CheckRecord): Promise<void> {
    try {
      applyCheck(this.file, check, this.now())
      this.save()
      await this.flush()
    } catch (error) {
      this.deps.log?.(`Tracking state not updated for claim ${check.claimId}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  async recordDecision(decision: DecisionRecord): Promise<void> {
    try {
      if (!applyDecision(this.file, decision, this.now())) return
      this.save()
      await this.flush()
    } catch (error) {
      this.deps.log?.(`Tracking state not updated for follow-up ${decision.followUpId}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /** Hourly (and at start): reconcile with the server, restore a lost file, delete stale copies, retry what failed. */
  async sync(force = false): Promise<void> {
    try {
      if (!force && this.now().getTime() - this.lastReconcileAt < 60 * 60_000) {
        if (this.file.pendingPut.length || this.file.pendingDelete.length) await this.push()
        return
      }
      if (this.now().getTime() < this.remoteRetryAt) return
      // A fresh grant: its list of tracked tickets must be current, or a ticket added since would look resolved.
      const grant = await this.accessGrant(true)
      if (!grant) return
      const remote = await this.remote("GET", "")
      // Without a read of the copy nothing is reconciled or written: deleting or overwriting it blind could lose drafts.
      if (!remote.ok) return
      const restored = reconcile(this.file, new Set(grant.activeFollowUpIds), flattenBackup(remote.json))
      if (restored.length) this.deps.log?.(`Tracking state: restored ${restored.length} ticket(s) from the Firebase backup.`)
      this.reconciled = true
      this.lastReconcileAt = this.now().getTime()
      await this.push()
    } catch (error) {
      this.lastError = error instanceof Error ? error.message : String(error)
    }
  }

  stats(): { tickets: number; pendingWrites: number; pendingDeletes: number; lastBackupOkAt: string; lastError: string } {
    return {
      tickets: Object.keys(this.file.entries).length,
      pendingWrites: this.file.pendingPut.length,
      pendingDeletes: this.file.pendingDelete.length,
      lastBackupOkAt: this.lastBackupOkAt,
      lastError: this.lastError,
    }
  }
}
