// The signed-in user of a request: the profile row the session check loads, its account scope, and the requireUser
// middleware. It lives here, not in index.ts, so a test can mount real routes behind the real session check
// (index.ts loads .env and starts listening when imported).
import type { NextFunction, Request, Response } from "express"
import { scopeFor, type AccountScope } from "./access.js"
import { extractSessionToken, validateSessionToken } from "./auth.js"
import { getPool } from "./db.js"

// One row of the signed-in user, as userSelect reads it. password_hash is used only to check a sign-in and is never
// sent to the browser (publicUser picks the fields).
export type UserRow = {
  id: number
  initials: string
  name: string
  email: string
  role: string
  sidebar_label: string
  has_all_marketplaces: boolean
  can_receive_reports?: boolean
  marketplace_ids: number[]
  assigned_marketplaces: string
  scans_today: number
  status: string
  last_session_at: Date | null
  password_hash: string
}

// The request after requireUser: the profile row, plus the account scope every route of this request is limited to.
export type SessionRequest = Request & {
  user: UserRow & { scope: AccountScope }
  sessionMetadata?: { sessionId?: number; tokenHash?: string; isRemembered?: boolean }
}

// Calendar days are Indian Standard Time, the timezone the scan screen already uses.
const TODAY_IST = "(now() AT TIME ZONE 'Asia/Kolkata')::date"
const SCAN_DAY_IST = "(rs.scanned_at AT TIME ZONE 'Asia/Kolkata')::date"

export const userSelect = `
  u.id,
  u.initials,
  u.name,
  u.email,
  u.role,
  u.sidebar_label,
  u.status,
  u.password_hash,
  u.has_all_marketplaces,
  COALESCE(u.can_receive_reports, false) AS can_receive_reports,
  ARRAY(
    SELECT um.marketplace_id FROM user_marketplaces um WHERE um.user_id = u.id ORDER BY um.marketplace_id
  )::integer[] AS marketplace_ids,
  (
    SELECT GREATEST(
      (SELECT MAX(se.created_at) FROM sessions se WHERE se.user_id = u.id),
      (SELECT MAX(us.last_active_at) FROM user_sessions us WHERE us.user_id = u.id AND us.revoked_at IS NULL)
    )
  ) AS last_session_at,
  (
    SELECT COUNT(*)::int
    FROM receipt_scans rs
    WHERE rs.scanned_by = u.id AND ${SCAN_DAY_IST} = ${TODAY_IST}
  ) AS scans_today,
  CASE
    WHEN u.has_all_marketplaces THEN 'All marketplaces'
    ELSE COALESCE((
      SELECT string_agg(m.name, ', ' ORDER BY m.sort_order, m.id)
      FROM user_marketplaces um
      JOIN marketplaces m ON m.id = um.marketplace_id
      WHERE um.user_id = u.id
    ), '')
  END AS assigned_marketplaces
`

export function scopeOfRow(row: UserRow): AccountScope {
  return scopeFor({
    role: row.role,
    hasAllMarketplaces: row.has_all_marketplaces,
    marketplaceIds: row.marketplace_ids ?? [],
  })
}

// Loads the signed-in user from the session token (cookie or header) and attaches the account scope. notReady() gives
// the 503 message while the database is not ready, or "" once it is.
export function makeRequireUser(notReady: () => string) {
  return async function requireUser(req: Request, res: Response, next: NextFunction) {
    try {
      const message = notReady()
      if (message) return res.status(503).json({ error: message })
      const token = extractSessionToken(req)
      if (!token) return res.status(401).json({ error: "Sign in required" })
      const validated = await validateSessionToken(getPool(), token, userSelect, req.header("user-agent"))
      if (!validated) return res.status(401).json({ error: "Sign in required or session expired" })
      const userRow = validated.user as UserRow
      ;(req as SessionRequest).user = { ...userRow, scope: scopeOfRow(userRow) }
      ;(req as SessionRequest).sessionMetadata = {
        sessionId: validated.sessionId,
        tokenHash: validated.tokenHash,
        isRemembered: validated.isRemembered,
      }
      next()
    } catch (error) {
      next(error)
    }
  }
}
