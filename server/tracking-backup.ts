import type pg from "pg"
import { accountCondition, type AccountScope } from "./access.js"
import { firebaseDatabaseAccess } from "./firebase-storage.js"
import { ServiceError } from "./register-service.js"

/**
 * The desktop's claim-tracking backup in the app's Firebase Realtime Database (desktop 1.3.92, owner 2026-12-14).
 *
 * The desktop keeps the state of each ticket it tracks on the PC (desktop-agent/src/tracking-state.ts) and backs it up
 * here, under claim-tracking/<marketplace>/<account>/<claim id>. The server does the Firebase calls with its own
 * service account, so no Firebase token reaches the PC, and it works out every path from its own follow-up row, inside
 * the agent's account scope: a desktop can neither read nor change another account's copies. PostgreSQL stays the
 * record; this is a copy the desktop uses to recover its tracking state.
 */

export type BackupDeps = {
  access?: () => Promise<{ databaseUrl: string; accessToken: string } | null>
  fetchFn?: typeof fetch
}

/** marketplace/account/claim id, each folded into a lower-case word Firebase accepts in a path. */
export function trackingKey(marketplace: string, account: string, claimId: number): string {
  const seg = (value: string) => value.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "default"
  return `${seg(marketplace)}/${seg(account)}/${claimId}`
}

type Tracked = { active: boolean; key: string; claimId: number }

/** Every follow-up in the agent's scope (tracked or stopped), with its Firebase path. */
async function followUpsInScope(db: pg.Pool, scope: AccountScope, followUpId?: number): Promise<Map<number, Tracked>> {
  const params: unknown[] = []
  const scopeCondition = accountCondition(scope, "c.marketplace_id", params)
  let only = ""
  if (followUpId) {
    params.push(followUpId)
    only = `AND f.id = $${params.length}`
  }
  const res = await db.query(
    `SELECT f.id, f.is_active, f.claim_id, f.account_name, COALESCE(m.name, '') AS marketplace
     FROM claim_automation_follow_ups f
     JOIN claims c ON c.id = f.claim_id
     LEFT JOIN marketplaces m ON m.id = c.marketplace_id
     WHERE ${scopeCondition} ${only}`,
    params,
  )
  return new Map(
    res.rows.map((row) => [
      Number(row.id),
      {
        active: row.is_active === true,
        key: trackingKey(String(row.marketplace), String(row.account_name), Number(row.claim_id)),
        claimId: Number(row.claim_id),
      },
    ]),
  )
}

async function rtdb(deps: BackupDeps, method: "GET" | "PUT" | "DELETE", path: string, body?: unknown): Promise<unknown> {
  let access: { databaseUrl: string; accessToken: string } | null
  try {
    access = await (deps.access ?? firebaseDatabaseAccess)()
  } catch {
    throw new ServiceError(502, "A Firebase token could not be obtained from Google.")
  }
  if (!access) throw new ServiceError(503, "Firebase is not configured on the server.")
  let res: Response
  try {
    res = await (deps.fetchFn ?? fetch)(`${access.databaseUrl}/claim-tracking${path}.json`, {
      method,
      headers: { authorization: `Bearer ${access.accessToken}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    })
  } catch {
    throw new ServiceError(502, `Firebase ${method} failed or timed out.`)
  }
  if (!res.ok) throw new ServiceError(502, `Firebase ${method} answered HTTP ${res.status}.`)
  if (method !== "GET") return null
  // A body that does not parse is a failed read, never an empty backup: an empty one would let the desktop overwrite.
  const text = await res.text().catch(() => undefined)
  if (text === undefined) throw new ServiceError(502, "Firebase GET returned no body.")
  try {
    return JSON.parse(text)
  } catch {
    throw new ServiceError(502, "Firebase GET returned a body that is not JSON.")
  }
}

/**
 * What the desktop needs to reconcile: the follow-ups still tracked in its scope, and the backed-up entries of every
 * follow-up in its scope (tracked or stopped, so it can delete stale copies), by follow-up id. `entries` is null with
 * `error` set when Firebase could not be read; the tracked list is still given, so the desktop can prune its file.
 */
export async function readTrackingBackup(
  db: pg.Pool,
  scope: AccountScope,
  deps: BackupDeps = {},
): Promise<{ activeFollowUpIds: number[]; entries: Record<string, unknown> | null; error: string }> {
  const followUps = await followUpsInScope(db, scope)
  const activeFollowUpIds = [...followUps].filter(([, f]) => f.active).map(([id]) => id).sort((a, b) => a - b)
  let tree: unknown
  try {
    tree = await rtdb(deps, "GET", "")
  } catch (error) {
    return { activeFollowUpIds, entries: null, error: error instanceof Error ? error.message : String(error) }
  }
  // Claim ids are unique, so a copy is matched to its follow-up by its claim id; only claims in this scope match, so
  // another account's copies are never shown. A copy at an older path (the follow-up's account name changed since)
  // is deleted here: only the copy at the follow-up's current path counts.
  const byClaim = new Map([...followUps].map(([id, f]) => [f.claimId, { id, key: f.key }]))
  const entries: Record<string, unknown> = {}
  const moved: string[] = []
  for (const [mk, accounts] of Object.entries(tree && typeof tree === "object" ? (tree as Record<string, unknown>) : {})) {
    for (const [acct, claims] of Object.entries(accounts && typeof accounts === "object" ? (accounts as Record<string, unknown>) : {})) {
      for (const [claimId, entry] of Object.entries(claims && typeof claims === "object" ? (claims as Record<string, unknown>) : {})) {
        const followUp = byClaim.get(Number(claimId))
        if (!followUp || !entry || typeof entry !== "object") continue
        const path = `${mk}/${acct}/${claimId}`
        if (path === followUp.key) entries[String(followUp.id)] = entry
        else moved.push(path)
      }
    }
  }
  for (const path of moved) await rtdb(deps, "DELETE", `/${path}`).catch(() => undefined)
  return { activeFollowUpIds, entries, error: "" }
}

const MAX_ENTRY_BYTES = 32_000

/** Write one ticket's entry, only while the server still tracks it. False when it no longer does (nothing written). */
export async function writeTrackingEntry(db: pg.Pool, scope: AccountScope, followUpId: number, entry: unknown, deps: BackupDeps = {}): Promise<boolean> {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw new ServiceError(400, "The entry must be an object.")
  if (JSON.stringify(entry).length > MAX_ENTRY_BYTES) throw new ServiceError(413, "The entry is too large.")
  const followUp = (await followUpsInScope(db, scope, followUpId)).get(followUpId)
  if (!followUp) throw new ServiceError(404, "Follow-up not found.")
  if (!followUp.active) return false
  await rtdb(deps, "PUT", `/${followUp.key}`, { ...(entry as Record<string, unknown>), followUpId })
  return true
}

/** Delete one ticket's copy (the ticket went final or stopped). */
export async function deleteTrackingEntry(db: pg.Pool, scope: AccountScope, followUpId: number, deps: BackupDeps = {}): Promise<void> {
  const followUp = (await followUpsInScope(db, scope, followUpId)).get(followUpId)
  if (!followUp) throw new ServiceError(404, "Follow-up not found.")
  await rtdb(deps, "DELETE", `/${followUp.key}`)
}
