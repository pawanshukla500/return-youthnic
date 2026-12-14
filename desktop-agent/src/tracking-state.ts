import fs from "node:fs"
import { asksForSomething } from "./claim-agent/decide.js"
import { writeSecretFile } from "./paths.js"

/**
 * Claim-tracking state on the warehouse PC, backed up to Firebase through the server (owner, 2026-12-14).
 *
 * The Return App database stays the record: it schedules every check, stores every reading and decision, and moves
 * the claim to Approved or Rejected. The desktop also keeps the state of each ticket it is tracking in
 * AGENT_DATA_DIR/claim-tracking.json (latest verified status, last check, the marketplace's latest request, reply
 * drafts, retry progress), one entry per follow-up, and backs each entry up through the server, which writes it to the
 * app's Firebase Realtime Database under claim-tracking/<marketplace>/<account>/<claim id> inside this desktop's
 * account scope (server/tracking-backup.ts). No Firebase token is on the PC.
 *
 * When the server stops tracking a ticket (final Approved or Rejected, or stopped for a person) the claim record is
 * already saved, so the entry is deleted here and in the backup. A write or delete that fails is retried. The backup is
 * read before the desktop first writes to it, and every hour after, to reconcile with the follow-ups the server still
 * tracks: a lost file is restored, a rebuilt entry gets back the drafts and status only the copy had, a tracked
 * ticket with no copy is uploaded again, and any copy of a ticket the server no longer tracks is deleted, so a stale
 * backup can never bring back a resolved claim.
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

/** Entries and queues are keyed by follow-up id; the server turns that into the Firebase path. */
export type TrackingFile = {
  version: 1
  entries: Record<string, TrackingEntry>
  /** Follow-ups whose backup is behind (a failed write) or must go (a failed delete). */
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

/** How the store reaches the backup: the server's tracking-backup routes (agent-client.ts). */
export type BackupBridge = {
  /** The follow-ups still tracked in this desktop's scope and their copies (entries null: Firebase unreadable). Null when the server cannot be reached. */
  read(): Promise<{ activeFollowUpIds: number[]; entries: Record<string, unknown> | null; error?: string } | null>
  /** "gone": nothing to do any more (the ticket is no longer tracked, or not in this scope). */
  put(followUpId: number, entry: TrackingEntry): Promise<"ok" | "gone" | "failed">
  remove(followUpId: number): Promise<"ok" | "gone" | "failed">
}

const MAX_REPLIES = 10
const PUSH_LIMIT = 20
const BACK_OFF_MS = 10 * 60_000
const RECONCILE_EVERY_MS = 60 * 60_000

export function emptyTrackingFile(): TrackingFile {
  return { version: 1, entries: {}, pendingPut: [], pendingDelete: [] }
}

const addKey = (list: string[], key: string) => (list.includes(key) ? list : [...list, key])
const dropKey = (list: string[], key: string) => list.filter((k) => k !== key)

/** Firebase stores no empty list or object, so a copy read back can lack `replies` or `retry`. */
export function normalizeEntry(raw: unknown): TrackingEntry {
  const e = (raw && typeof raw === "object" ? raw : {}) as Partial<TrackingEntry>
  return {
    ...(e as TrackingEntry),
    replies: Array.isArray(e.replies) ? e.replies : [],
    retry: { errorStreak: 0, lastError: "", nextCheckAt: "", ...(e.retry ?? {}) },
  }
}

/** Apply one reported check. Returns the key and whether the entry now needs a backup write or delete. */
export function applyCheck(file: TrackingFile, check: CheckRecord, now: Date): { key: string; op: "put" | "delete" } {
  const key = String(check.followUpId)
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
  const key = String(decision.followUpId)
  const entry = file.entries[key]
  if (!entry) return null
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
 * Reconcile with what the server still tracks. With the backup read (`remote`, by follow-up id): a tracked ticket
 * missing here is restored; one on both sides keeps its local state plus the reply drafts, and the verified status and
 * request when it has none, that only the copy holds (a check may have rebuilt it after the file was lost); a tracked
 * ticket with no copy is uploaded again; a copy of a ticket no longer tracked is deleted. Without it (null), only local
 * entries of tickets no longer tracked are dropped. Returns the keys restored or filled in.
 */
export function reconcile(file: TrackingFile, active: Set<number>, remote: Record<string, unknown> | null): string[] {
  const restored: string[] = []
  if (remote) {
    for (const [key, raw] of Object.entries(remote)) {
      if (!active.has(Number(key))) {
        file.pendingDelete = addKey(file.pendingDelete, key)
        continue
      }
      if (file.pendingDelete.includes(key)) continue
      const copy = normalizeEntry(raw)
      const local = file.entries[key]
      if (!local) {
        file.entries[key] = copy
        restored.push(key)
        continue
      }
      const missing = copy.replies.filter((r) => !local.replies.some((l) => l.draft === r.draft))
      if (missing.length) local.replies = [...missing, ...local.replies].sort((a, b) => a.at.localeCompare(b.at)).slice(-MAX_REPLIES)
      const fillStatus = !local.status && Boolean(copy.status)
      if (fillStatus) Object.assign(local, { status: copy.status, statusText: copy.statusText, request: copy.request })
      if (missing.length || fillStatus) {
        file.pendingPut = addKey(file.pendingPut, key)
        restored.push(key)
      }
    }
    for (const key of Object.keys(file.entries)) {
      if (active.has(Number(key)) && !(key in remote)) file.pendingPut = addKey(file.pendingPut, key)
    }
  }
  for (const key of Object.keys(file.entries)) {
    if (active.has(Number(key))) continue
    delete file.entries[key]
    file.pendingPut = dropKey(file.pendingPut, key)
    file.pendingDelete = addKey(file.pendingDelete, key)
  }
  return restored
}

export type TrackingStoreDeps = {
  filePath: string
  backup: BackupBridge
  now?: () => Date
  log?: (message: string) => void
}

/** Never throws: tracking state is a mirror, and a failure here must not stop a ticket check or a decision. */
export class TrackingStore {
  private file: TrackingFile
  /** After a failed backup call no other is tried until this time: a dead link must not slow every check. */
  private retryAt = 0
  /** No write goes to the backup before one reconcile has read it, so a rebuilt entry never overwrites a richer copy. */
  private reconciled = false
  private lastReconcileAt = 0
  private lastBackupOkAt = ""
  private lastError = ""

  constructor(private readonly deps: TrackingStoreDeps) {
    this.file = this.load()
  }

  private now(): number {
    return (this.deps.now?.() ?? new Date()).getTime()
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

  private backOff(reason: string): void {
    this.lastError = reason
    this.retryAt = this.now() + BACK_OFF_MS
  }

  private succeeded(): void {
    this.lastBackupOkAt = new Date(this.now()).toISOString()
    this.lastError = ""
  }

  /**
   * Push queued deletes, then writes, at most PUSH_LIMIT per pass so a long queue never holds up a check. The first
   * failure ends the pass and starts the back-off; the rest wait.
   */
  private async push(): Promise<void> {
    if (this.now() < this.retryAt) return
    const queue = [...this.file.pendingDelete.map((key) => ["delete", key] as const), ...this.file.pendingPut.map((key) => ["put", key] as const)]
    for (const [op, key] of queue.slice(0, PUSH_LIMIT)) {
      const entry = this.file.entries[key]
      const failed = "failed" as const
      const result =
        op === "delete"
          ? await this.deps.backup.remove(Number(key)).catch(() => failed)
          : entry
            ? await this.deps.backup.put(Number(key), entry).catch(() => failed)
            : "gone"
      if (result === "failed") {
        this.backOff(`The tracking backup could not be ${op === "delete" ? "deleted" : "written"}; tried again in 10 minutes.`)
        break
      }
      if (result === "ok") this.succeeded()
      if (op === "delete") this.file.pendingDelete = dropKey(this.file.pendingDelete, key)
      else this.file.pendingPut = dropKey(this.file.pendingPut, key)
    }
    this.save()
  }

  /** After a local change: the first time, reconcile (read the backup before writing to it); after that, push. */
  private async flush(): Promise<void> {
    if (this.reconciled) await this.push()
    else await this.sync(true)
  }

  async recordCheck(check: CheckRecord): Promise<void> {
    try {
      applyCheck(this.file, check, new Date(this.now()))
      this.save()
      await this.flush()
    } catch (error) {
      this.deps.log?.(`Tracking state not updated for claim ${check.claimId}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  async recordDecision(decision: DecisionRecord): Promise<void> {
    try {
      if (!applyDecision(this.file, decision, new Date(this.now()))) return
      this.save()
      await this.flush()
    } catch (error) {
      this.deps.log?.(`Tracking state not updated for follow-up ${decision.followUpId}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /** Hourly (and before the first write): reconcile with the server and the backup, then retry what failed. */
  async sync(force = false): Promise<void> {
    try {
      if (!force && this.reconciled && this.now() - this.lastReconcileAt < RECONCILE_EVERY_MS) {
        if (this.file.pendingPut.length || this.file.pendingDelete.length) await this.push()
        return
      }
      if (this.now() < this.retryAt) return
      const view = await this.deps.backup.read().catch(() => null)
      if (!view) return this.backOff("The server could not be reached for the tracking backup.")
      const active = new Set(view.activeFollowUpIds)
      if (!view.entries) {
        // The backup could not be read: drop tickets no longer tracked here, but write nothing to it blind.
        reconcile(this.file, active, null)
        this.save()
        return this.backOff(view.error || "The Firebase backup could not be read.")
      }
      const restored = reconcile(this.file, active, view.entries)
      if (restored.length) this.deps.log?.(`Tracking state: restored ${restored.length} ticket(s) from the Firebase backup.`)
      this.reconciled = true
      this.lastReconcileAt = this.now()
      this.succeeded()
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
