import type pg from "pg"
import { accountCondition, NO_ACCOUNTS, type AccountScope } from "./access.js"
import { auditClaimChange, claimTransitionError, isValidStatus, updateClaimStatus, type ClaimStatus } from "./claims-service.js"
import { ServiceError, type Actor } from "./register-service.js"
import { completeJobSubmission, isActiveFilingAgent, PLACEHOLDER_TICKET, SUBMIT_CLICKED_CHECKPOINT, syncClaimTicketToRegister } from "./claim-automation-service.js"
import { currentNightlyWindowStart, nextEligibleCheckAt, nextNightlyRun, nightlyRunFor } from "./nightly-window.js"
import { createTask, resolveWorkerTasks } from "./operator-tasks.js"

/**
 * Claim follow-ups (marketplace ticket tracking).
 *
 * A filed claim is not final. When a filing job completes, a follow-up row is created for the ticket. The
 * desktop re-opens the supplier portal on a cadence (default every 48 hours), reads the ticket status, and
 * reports it back here. Recording a result reschedules the next check, and the row stops being leased once the
 * ticket reaches a terminal state, the marketplace has no status reader yet, or the check budget is spent.
 *
 * The cadence and the terminal rules live in pure functions so they can be tested without a database
 * (server/tests/claim-follow-up.test.ts). Nothing here deletes a row: a stopped follow-up stays for history.
 */

export const FOLLOW_UP_INTERVAL_HOURS = 48
/** Safety budget: ~180 days of checks at the default cadence, then stop and flag for a human. */
export const FOLLOW_UP_MAX_CHECKS = 90
export const FOLLOW_UP_MAX_ERROR_STREAK = 3
export const FOLLOW_UP_LEASE_MINUTES = 15

/** Ticket states after which there is nothing left to chase. */
export const FOLLOW_UP_TERMINAL_STATUSES = ["approved", "rejected", "paid", "reconciled", "closed", "resolved"] as const

export type FollowUpOutcome = "status_read" | "not_supported" | "login_required" | "not_found" | "error"

export const FOLLOW_UP_OUTCOMES: readonly FollowUpOutcome[] = [
  "status_read",
  "not_supported",
  "login_required",
  "not_found",
  "error",
]

/**
 * Free text read from a supplier portal, mapped to one normalized ticket state. Ordered deliberately, and the
 * first match wins:
 *  0. A negated rejection ("not rejected, pending approval", "has not been declined") is still open, so it is under
 *     review. Looked for only before the desktop's " | Reason: " suffix, so a reason never turns a rejection open.
 *  1. An explicit rejection (rejected, declined, denied, closed without approval, not eligible), so a rejection
 *     reason such as "Rejected - product not yet received" stays a rejection. "Not eligible" never means waiting.
 *  2. Waiting wording ("Pending approval", "Awaiting approval", "Approval pending", "Not yet credited",
 *     "Not approved yet", "Under review", "Accepted for review", "On hold", "In progress", "Verification",
 *     "Action required"), so an approval word beside it never closes the ticket. It is looked for only before the
 *     desktop's " | Reason: " suffix, which the desktop adds to rejections alone: a reason such as "pickup pending"
 *     says why the claim was refused, not that it is still open.
 *  3. A negated decision means the marketplace said no ("not approved", "has not been accepted", "could not be
 *     approved", "isn't approved", "never accepted"): rejected. The negator may sit up to three words before the word.
 *  4. Negated money ("not settled", "has not been credited", "not paid"): the claim is still open, so these are
 *     under review. They are not rejections, because nothing says the claim was refused.
 *  5. The final positive states (approved, paid, reconciled). "Approved" and "accepted" are whole words, so
 *     "approval" or "acceptance" on their own (as in "sent for approval") never read as a decision.
 *  6. The other active states (escalated, reopened, processing, submitted). "Approved - payment processing" stays
 *     approved, because processing there is the payout, not the decision.
 * A state that matches nothing is "unknown", which keeps the follow-up running rather than closing it, because
 * wrongly closing a live ticket loses it while an extra check costs nothing.
 */
const negated = (words: string): RegExp =>
  new RegExp(`(?:\\bnot|\\bnever|\\bcannot|n['’]t)\\s+(?:\\w+\\s+){0,3}(?:${words})\\b`, "i")

const STATUS_PATTERNS: ReadonlyArray<{ key: string; test: RegExp; beforeReasonOnly?: true }> = [
  { key: "under_review", test: negated("reject\\w*|declin\\w*|denied"), beforeReasonOnly: true },
  { key: "rejected", test: /\breject|\bdeclin|\bdenied|\bclosed\s+without|\bclosed\s+for\s+no\s+response|\bnot\s+eligible/i },
  {
    key: "under_review",
    test: /\bpending\b|\bawait|\byet\b|\b(?:under|in|for)\s*review|in\s*progress|on\s*hold|verification|action\s+required|please\s+provide|waiting\s+for\s+(?:you|your)|share\s+proof|reply\s+required|dispute\s+opened/i,
    beforeReasonOnly: true,
  },
  { key: "rejected", test: negated("approved|accepted|eligible|granted") },
  { key: "under_review", test: negated("settled|credited|paid") },
  // Amazon SAFE-T says "Granted" (read live 2026-12-12).
  { key: "approved", test: /\bapproved\b|\baccepted\b|\bgranted\b|\bsettled\b|\bcredited\b/i },
  { key: "paid", test: /\bpaid\b|payment\s+(done|completed|released|processed)/i },
  { key: "reconciled", test: /\breconcil|\badjusted\b/i },
  { key: "escalated", test: /\bescalat/i },
  { key: "reclaim", test: /\breclaim|re-?opened?\b/i },
  // Amazon SAFE-T's "Under Investigation" (read live 2026-12-12); after the final states, so "granted after investigation" stays approved.
  { key: "under_review", test: /processing|\binvestigat/i },
  { key: "submitted", test: /\bsubmitted|\braised|\bcreated|ticket\s+open|\bopen\b/i },
]

const KNOWN_READINGS: ReadonlySet<string> = new Set(STATUS_PATTERNS.map((pattern) => pattern.key))

/**
 * Normalizes raw portal ticket status text into a standard lifecycle status key.
 * Evaluates terminal, review, and progress states using pattern matching.
 */
export function normalizeFollowUpStatus(raw: string): string {
  const value = String(raw || "").trim()
  if (!value) return "unknown"
  // The desktop sends a rejection as "<status> | Reason: <reason>" (desktop-agent/src/marketplaces/meesho.ts).
  const beforeReason = value.split(/\|\s*reason\s*:/i)[0]
  for (const pattern of STATUS_PATTERNS) {
    if (pattern.test.test(pattern.beforeReasonOnly ? beforeReason : value)) return pattern.key
  }
  return "unknown"
}

/**
 * Evaluates whether a normalized follow-up status represents a terminal state (approved, rejected, paid, reconciled).
 */
export function isTerminalFollowUpStatus(normalized: string): boolean {
  return (FOLLOW_UP_TERMINAL_STATUSES as readonly string[]).includes(String(normalized || "").trim())
}

/**
 * The reading to keep when the server's reading of the ticket text and the desktop's reported normalizedStatus
 * differ. The less final one is kept, so a disagreement never closes a ticket:
 *  - server open: the server's reading stands (its wording rules are the authority between open states);
 *  - server final, desktop open: the desktop's open reading is kept;
 *  - approved against paid: both say the claim was granted, and a portal "paid" is recorded as approved anyway
 *    (followUpClaimChange), so the less final of the two, approved, is kept;
 *  - any other pair of final readings (approved against rejected) contradicts itself and stays "unknown".
 * A desktop value the server does not recognize is ignored, as before.
 */
export function agreedFollowUpStatus(serverReading: string, reportedReading: string): string {
  const reported = String(reportedReading || "").trim()
  if (!reported || reported === serverReading || !KNOWN_READINGS.has(reported)) return serverReading
  if (!isTerminalFollowUpStatus(serverReading)) return serverReading
  if (!isTerminalFollowUpStatus(reported)) return reported
  const granted = ["approved", "paid"]
  if (granted.includes(serverReading) && granted.includes(reported)) return "approved"
  return "unknown"
}

/** Claim states a person settles by hand. A follow-up never moves a claim out of them and stops chasing it. */
const SETTLED_CLAIM_STATUSES: readonly string[] = ["reconciled", "paid"]

export const PAID_WITHOUT_PAYOUT_NOTE =
  "The portal reports the claim paid, but a ticket check carries no paid amount or payout reference, so the claim is recorded as approved. Record the payout to mark it paid."

/**
 * The claim lifecycle status a normalized ticket state maps to, or null when the ticket state does not change
 * the claim status. Only the states in CLAIM_STATUSES can be returned (server/claims-service.ts).
 */
export function claimStatusForFollowUp(normalized: string): string | null {
  switch (String(normalized || "").trim()) {
    case "approved":
      return "approved"
    case "rejected":
      return "rejected"
    case "paid":
      return "paid"
    case "reconciled":
      return "reconciled"
    case "under_review":
      return "under_review"
    case "escalated":
      return "escalated"
    case "reclaim":
      return "reclaim"
    default:
      return null
  }
}

/**
 * The claim status change one ticket reading makes. Follow-ups go through CLAIM_TRANSITIONS
 * (server/claims-service.ts), the same rules a person's status change follows, so a claim only moves forward.
 * Paid needs a paid amount and a payout reference, which a ticket check never has, so a portal "paid" is recorded
 * as approved with a note. A move the rules refuse changes nothing and returns the refusal as the note.
 */
export function followUpClaimChange(currentStatus: string, normalized: string): { toStatus: ClaimStatus | null; note: string } {
  const mapped = claimStatusForFollowUp(normalized)
  if (!mapped) return { toStatus: null, note: "" }
  const target = mapped === "paid" ? "approved" : mapped
  if (target === currentStatus || !isValidStatus(target) || !isValidStatus(currentStatus)) return { toStatus: null, note: "" }
  const refused = claimTransitionError(currentStatus, target)
  if (refused) return { toStatus: null, note: refused }
  return { toStatus: target, note: mapped === "paid" ? PAID_WITHOUT_PAYOUT_NOTE : "" }
}

/**
 * Generates an operator-facing message describing why a follow-up stopped checking.
 */
export function stopReasonMessage(stopReason: string, marketplace: string): string {
  switch (stopReason) {
    case "ticket_resolved":
      return "Ticket reached a final state. No further checks are needed."
    case "claim_settled":
      return "The claim is already reconciled or paid. No further checks are needed."
    case "check_not_supported":
      return `Automated ticket check is not implemented for ${marketplace || "this marketplace"} yet.`
    case "repeated_errors":
      return "Stopped after repeated check failures. Open the ticket once by hand to confirm its state."
    case "max_checks_reached":
      return `Stopped after ${FOLLOW_UP_MAX_CHECKS} checks. Confirm the ticket by hand.`
    default:
      return ""
  }
}

export type FollowUpStep = {
  stopReason: string
  countAsCheck: boolean
  countAsError: boolean
  /** An open claim's ticket that keeps failing to read is not dropped: it is checked weekly instead. */
  weekly?: boolean
}

/**
 * What to do after one check. Pure: given the reported outcome and the row's counters, say whether this check
 * counts against the budget, whether it is an error, and whether the follow-up should stop.
 */
export function decideFollowUpStep(input: {
  outcome: FollowUpOutcome
  normalizedStatus?: string
  checkCount: number
  errorStreak: number
  claimStatus?: string
}): FollowUpStep {
  const outcome = input.outcome
  const normalized = String(input.normalizedStatus || "")

  // A person already reconciled or paid the claim. Nothing on the portal can move it, so stop chasing the ticket.
  if (SETTLED_CLAIM_STATUSES.includes(String(input.claimStatus || ""))) {
    return { stopReason: "claim_settled", countAsCheck: false, countAsError: false }
  }

  // A marketplace whose status reader is not built yet cannot be chased; stop rather than open its portal every
  // two days for nothing. New submissions re-create an active follow-up, so building the reader is enough to
  // start tracking that marketplace.
  if (outcome === "not_supported") return { stopReason: "check_not_supported", countAsCheck: false, countAsError: false }

  // The saved session expired or the operator must confirm something on the portal. Not an error and not a
  // spent check: keep the follow-up active and let the next cadence try again.
  if (outcome === "login_required") return { stopReason: "", countAsCheck: false, countAsError: false }

  if (outcome === "status_read") {
    if (isTerminalFollowUpStatus(normalized)) return { stopReason: "ticket_resolved", countAsCheck: true, countAsError: false }
    if (input.checkCount + 1 >= FOLLOW_UP_MAX_CHECKS) {
      return { stopReason: "max_checks_reached", countAsCheck: true, countAsError: false }
    }
    return { stopReason: "", countAsCheck: true, countAsError: false }
  }

  // not_found | error: the ticket could not be read. Retry a few times; a claim still waiting on the marketplace is
  // then checked weekly, any other stops and is flagged for a human.
  if (input.errorStreak + 1 >= FOLLOW_UP_MAX_ERROR_STREAK) {
    if (!TRACKABLE_CLAIM_STATUSES.includes(String(input.claimStatus || ""))) {
      return { stopReason: "repeated_errors", countAsCheck: true, countAsError: true }
    }
    if (input.checkCount + 1 >= FOLLOW_UP_MAX_CHECKS) return { stopReason: "max_checks_reached", countAsCheck: true, countAsError: true }
    return { stopReason: "", countAsCheck: true, countAsError: true, weekly: true }
  }
  return { stopReason: "", countAsCheck: true, countAsError: true }
}

/**
 * When a ticket is checked again. A ticket read keeps its marketplace's interval (48h unless the row says otherwise),
 * aligned to the nightly run it lands in. A check that was blocked or failed (signed out, panel held, page error,
 * ticket not found) is carried to the next nightly run instead of waiting a whole interval. A check that belonged to a
 * run (`dueAt` inside its window) counts from that run, so a long run that spills past 07:00 does not skip a night.
 */
export function nextCheckAfter(outcome: FollowUpOutcome, now: Date, intervalHours = FOLLOW_UP_INTERVAL_HOURS, dueAt?: Date | null): Date {
  const next = (from: Date) => (outcome === "status_read" ? nextEligibleCheckAt(from, intervalHours) : nextNightlyRun(from))
  const run = dueAt && !Number.isNaN(dueAt.getTime()) ? currentNightlyWindowStart(dueAt) : null
  if (run && now.getTime() - run.getTime() < 24 * 60 * 60 * 1000) {
    const fromRun = next(run)
    if (fromRun.getTime() > now.getTime()) return fromRun
  }
  return next(now)
}

/**
 * Calculates the next check timestamp by advancing from a given date by a number of hours.
 */
export function nextCheckAtFrom(from: Date, hours = FOLLOW_UP_INTERVAL_HOURS): Date {
  return new Date(from.getTime() + hours * 60 * 60 * 1000)
}

export type FollowUpRow = {
  id: number
  claimId: number
  jobId: number | null
  marketplaceId: number | null
  marketplace: string
  accountName: string
  marketplaceClaimId: string
  orderNumber: string
  claimStatus: string
  stage: string
  isActive: boolean
  stopReason: string
  statusAtLastCheck: string
  /** The portal's own words from the last status read; statusAtLastCheck holds only its normalized key. */
  lastStatusText: string
  lastCheckedAt: string | null
  nextCheckAt: string
  checkIntervalHours: number
  checkCount: number
  errorStreak: number
  lastError: string
  createdAt: string
  updatedAt: string
  subOrderId?: string
  awb?: string
  claimAmount?: number
  approvedAmount?: number
}

function iso(value: unknown): string | null {
  if (!value) return null
  return value instanceof Date ? value.toISOString() : String(value)
}

/** The portal's own words from the newest status read in a follow-up's history (alias f). */
const LAST_STATUS_TEXT_SQL = `COALESCE((SELECT h.entry ->> 'statusText'
                      FROM jsonb_array_elements(f.history) WITH ORDINALITY AS h(entry, n)
                      WHERE h.entry ->> 'outcome' = 'status_read'
                      ORDER BY h.n DESC LIMIT 1), '')`

/** Claim states whose marketplace ticket is still open. Approved, rejected, paid and reconciled are final. */
export const TRACKABLE_CLAIM_STATUSES: readonly string[] = ["submitted", "under_review", "escalated", "reclaim"]

/**
 * A marketplace ticket number as the console accepts it: 6 to 25 digits (Myntra SPF tickets have 7-8, Meesho tickets
 * 9-15, Flipkart SPF claim IDs 23).
 */
export function isTicketNumber(value: string): boolean {
  return /^[0-9]{6,25}$/.test(String(value || "").trim())
}

/**
 * Where a claim filed outside the filing path keeps its ticket number (PostgreSQL and JavaScript regex alike, read
 * case-insensitively): the remarks a manual import writes ("Marketplace Claim ID: <digits>") and its description
 * ("... manually filed claim ticket <digits>").
 */
export const CLAIM_TICKET_PATTERNS = {
  remarks: "Marketplace Claim ID:\\s*([0-9]{6,25})(?![0-9])",
  description: "manually filed claim ticket\\s*([0-9]{6,25})(?![0-9])",
} as const

/** What a supervisor can teach a piece of ticket text to mean. */
export const TEACH_VERDICTS = ["approved", "rejected", "under_review"] as const
export type TeachVerdict = (typeof TEACH_VERDICTS)[number]

export const MAX_TICKET_PHRASE = 400
export const MIN_PHRASE_WORDS = 6

/**
 * Ticket text in the form a taught phrase is stored and matched in: lower case, every SYN- style id and every run of
 * digits (order ids, amounts, dates) as "#", whitespace collapsed, at most 400 characters. Two tickets that differ
 * only in their numbers then share one phrase.
 */
export function normalizeTicketPhrase(text: string): string {
  return String(text || "")
    .toLowerCase()
    .replace(/\bsyn-[a-z0-9-]*/g, "#")
    .replace(/[0-9]+/g, "#")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_TICKET_PHRASE)
    .trim()
}

/** A phrase is learnable with at least six words that carry a letter, so a chip such as "Closed" never becomes a rule. */
export function isLearnablePhrase(phrase: string): boolean {
  return phrase.split(" ").filter((word) => /[a-z]/.test(word)).length >= MIN_PHRASE_WORDS
}

// ---------------------------------------------------------------------------------------------------------------
// Writing
// ---------------------------------------------------------------------------------------------------------------

/**
 * Create (or re-arm) the follow-up for a claim whose filing job just completed. Runs inside the caller's
 * transaction. One follow-up per claim: re-filing the same claim resets the timer instead of adding a row.
 */
export async function createFollowUpForJob(
  client: pg.PoolClient,
  jobId: number,
  marketplaceClaimId: string,
): Promise<void> {
  const ref = String(marketplaceClaimId || "").trim()
  if (!ref) return
  await client.query(
    `INSERT INTO claim_automation_follow_ups (
       claim_id, job_id, marketplace_id, marketplace_credential_id, marketplace_claim_id, account_name,
       stage, is_active, stop_reason, next_check_at, check_interval_hours, updated_at
     )
     SELECT j.claim_id, j.id, c.marketplace_id, j.marketplace_credential_id, $2,
            COALESCE(mc.account_name, ''), 'scheduled', true, '',
            $4::timestamptz, $3::int, now()
     FROM claim_automation_jobs j
     JOIN claims c ON c.id = j.claim_id
     LEFT JOIN marketplace_credentials mc ON mc.id = j.marketplace_credential_id
     WHERE j.id = $1
     ON CONFLICT (claim_id) DO UPDATE
       SET job_id = EXCLUDED.job_id,
           marketplace_id = EXCLUDED.marketplace_id,
           marketplace_credential_id = EXCLUDED.marketplace_credential_id,
           marketplace_claim_id = EXCLUDED.marketplace_claim_id,
           account_name = EXCLUDED.account_name,
           stage = 'scheduled',
           is_active = true,
           stop_reason = '',
           status_at_last_check = '',
           check_count = 0,
           error_streak = 0,
           lease_expires_at = NULL,
           agent_id = NULL,
           last_error = '',
           next_check_at = EXCLUDED.next_check_at,
           updated_at = now()`,
    // The first check is in the nightly run the interval lands in (23:00 IST), like every later one.
    [jobId, ref, FOLLOW_UP_INTERVAL_HOURS, nextEligibleCheckAt(new Date(), FOLLOW_UP_INTERVAL_HOURS).toISOString()],
  )
}

/** How long after the stop the first Incident ID lookup runs: Flipkart posts the incident a while after the claim. */
export const INCIDENT_LOOKUP_DELAY_MS = 30 * 60_000

/**
 * A Flipkart claim whose Submit was pressed, or that was found filed, but whose Incident ID never came back is on the
 * portal and tracked by nobody. This schedules a read-only ticket check for it: the desktop finds the claim by its tracking ID and reads the
 * Incident ID (a check never files), and recordFollowUpResult records it. The ticket is a CLM- placeholder until then.
 * A stopped follow-up of an earlier filing (a reclaimed claim) gives way to it, and an active one stays. A stopped
 * lookup comes back only for a fresh Submit (`jobId`), so a restart never gives one that gave up its checks again.
 * `jobId` 0 looks at every claim. Returns the claim ids enrolled.
 */
export async function startIncidentLookups(client: pg.PoolClient, jobId: number, firstCheckAt: Date): Promise<number[]> {
  const res = await client.query(
    `INSERT INTO claim_automation_follow_ups (
       claim_id, job_id, marketplace_id, marketplace_credential_id, marketplace_claim_id, account_name,
       stage, is_active, stop_reason, next_check_at, check_interval_hours, last_error, updated_at
     )
     SELECT c.id, j.id, c.marketplace_id, j.marketplace_credential_id, 'CLM-' || c.id, COALESCE(mc.account_name, ''),
            'scheduled', true, '', $1::timestamptz, $2::int, 'Filed on Flipkart; reading its Incident ID.', now()
     FROM claims c
     JOIN marketplaces m ON m.id = c.marketplace_id
     JOIN LATERAL (
       SELECT id, stage, checkpoint, marketplace_credential_id FROM claim_automation_jobs
       WHERE claim_id = c.id ORDER BY id DESC LIMIT 1
     ) j ON true
     LEFT JOIN marketplace_credentials mc ON mc.id = j.marketplace_credential_id
     WHERE LOWER(m.name) LIKE 'flipkart%'
       AND c.status = 'manual_action_required'
       AND j.stage = 'manual_intervention_required'
       AND j.checkpoint IN ($4, 'incident_id_missing')
       AND ($3::int = 0 OR j.id = $3::int)
     ON CONFLICT (claim_id) DO UPDATE
       SET job_id = EXCLUDED.job_id, marketplace_credential_id = EXCLUDED.marketplace_credential_id,
           marketplace_claim_id = EXCLUDED.marketplace_claim_id, account_name = EXCLUDED.account_name,
           stage = 'scheduled', is_active = true, stop_reason = '', status_at_last_check = '', check_count = 0,
           error_streak = 0, lease_expires_at = NULL, agent_id = NULL, last_error = EXCLUDED.last_error,
           next_check_at = EXCLUDED.next_check_at, updated_at = now()
       WHERE claim_automation_follow_ups.is_active = false
         AND ($3::int <> 0 OR claim_automation_follow_ups.marketplace_claim_id NOT LIKE 'CLM-%')
     RETURNING claim_id`,
    [firstCheckAt.toISOString(), FOLLOW_UP_INTERVAL_HOURS, jobId, SUBMIT_CLICKED_CHECKPOINT],
  )
  return res.rows.map((row) => Number(row.claim_id))
}

/**
 * Start tracking open claims that have a ticket number but no follow-up: claims filed by hand or imported, which
 * never passed through a filing job's completion. The ticket number is the newest non-empty job ticket, else the
 * digits a manual import left in the remarks or the description. A claim with no ticket number is skipped, and an
 * existing follow-up (a stopped one included) is never touched, so a ticket a person or the rules stopped stays
 * stopped. Runs at server start; returns how many claims it enrolled.
 */
/** Marketplace name patterns (lower case, SQL LIKE) whose desktop ticket readers came after their first follow-ups. */
export const FOLLOW_UP_READER_MARKETPLACES: readonly string[] = ["flipkart%", "myntra%", "amazon%"]

export async function enrollUntrackedClaims(db: pg.Pool): Promise<number> {
  const client = await db.connect()
  try {
    await client.query("BEGIN")
    const res = await client.query(
      `INSERT INTO claim_automation_follow_ups (
         claim_id, job_id, marketplace_id, marketplace_credential_id, marketplace_claim_id, account_name,
         stage, is_active, stop_reason, next_check_at, check_interval_hours, updated_at
       )
       SELECT t.claim_id, t.job_id, t.marketplace_id, t.marketplace_credential_id, t.ticket, t.account_name,
              'scheduled', true, '', now(), $2::int, now()
       FROM (
         SELECT c.id AS claim_id, c.marketplace_id, j.id AS job_id, j.marketplace_credential_id,
                COALESCE(mc.account_name, '') AS account_name,
                COALESCE(jt.marketplace_claim_id,
                         NULLIF(c.spf_ticket_number, ''),
                         (regexp_match(c.remarks, $3, 'i'))[1],
                         (regexp_match(c.claim_description, $4, 'i'))[1]) AS ticket
         FROM claims c
         LEFT JOIN LATERAL (
           SELECT id, marketplace_credential_id FROM claim_automation_jobs WHERE claim_id = c.id ORDER BY id DESC LIMIT 1
         ) j ON true
         LEFT JOIN LATERAL (
           SELECT btrim(marketplace_claim_id) AS marketplace_claim_id FROM claim_automation_jobs
           WHERE claim_id = c.id AND btrim(marketplace_claim_id) <> '' ORDER BY id DESC LIMIT 1
         ) jt ON true
         LEFT JOIN marketplace_credentials mc ON mc.id = j.marketplace_credential_id
         WHERE c.status = ANY($1::text[])
           AND c.claim_subject_type NOT IN ('return_order', 'order_item')
           AND NOT EXISTS (SELECT 1 FROM claim_automation_follow_ups f WHERE f.claim_id = c.id)
       ) t
       WHERE t.ticket IS NOT NULL
       ON CONFLICT (claim_id) DO NOTHING
       RETURNING claim_id`,
      [TRACKABLE_CLAIM_STATUSES, FOLLOW_UP_INTERVAL_HOURS, CLAIM_TICKET_PATTERNS.remarks, CLAIM_TICKET_PATTERNS.description],
    )
    const claimIds = res.rows.map((row) => Number(row.claim_id))
    if (claimIds.length > 0) {
      await client.query(
        `INSERT INTO register_audit_log (actor_user_id, action, entity_type, entity_id, details)
         VALUES (NULL, 'claim.follow_up_enroll', 'claim_automation_follow_up', 'startup', $1::jsonb)`,
        [JSON.stringify({ count: claimIds.length, claimIds })],
      )
    }
    // Flipkart, Myntra and Amazon (SAFE-T, desktop 1.3.84) got ticket readers after their follow-ups were stopped as
    // "not supported": re-arm the open
    // ones. A desktop not yet updated stops them again with the same reason, and the next start re-arms them.
    const rearmed = await client.query(
      `UPDATE claim_automation_follow_ups f
       SET is_active = true, stage = 'scheduled', stop_reason = '', error_streak = 0, last_error = '',
           next_check_at = now(), updated_at = now()
       FROM claims c
       JOIN marketplaces m ON m.id = c.marketplace_id
       WHERE f.claim_id = c.id
         AND f.is_active = false
         AND f.stop_reason = 'check_not_supported'
         AND LOWER(m.name) LIKE ANY($1::text[])
         AND c.status = ANY($2::text[])
       RETURNING f.claim_id`,
      [FOLLOW_UP_READER_MARKETPLACES, TRACKABLE_CLAIM_STATUSES],
    )
    const rearmedIds = rearmed.rows.map((row) => Number(row.claim_id))
    if (rearmedIds.length > 0) {
      await client.query(
        `INSERT INTO register_audit_log (actor_user_id, action, entity_type, entity_id, details)
         VALUES (NULL, 'claim.follow_up_rearm', 'claim_automation_follow_up', 'startup', $1::jsonb)`,
        [JSON.stringify({ count: rearmedIds.length, claimIds: rearmedIds, reason: "ticket reader added" })],
      )
    }
    // Desktop 1.3.87 read Meesho tickets from a page it had not opened, so every read timed out (fixed in 1.3.88).
    // Those failures are not the tickets' fault: once, clear their error count and resume the ones they stopped.
    // Only failures before the fix reached the warehouse PC match, so a later real failure still stops a ticket.
    const unblocked = await client.query(
      `UPDATE claim_automation_follow_ups f
       SET is_active = true,
           stage = CASE WHEN f.is_active THEN f.stage ELSE 'scheduled' END,
           stop_reason = '', error_streak = 0, last_error = '',
           next_check_at = CASE WHEN f.is_active THEN f.next_check_at ELSE $3::timestamptz END,
           updated_at = now()
       FROM claims c
       JOIN marketplaces m ON m.id = c.marketplace_id
       WHERE f.claim_id = c.id
         AND (f.is_active OR f.stop_reason = 'repeated_errors')
         AND f.error_streak > 0
         AND LOWER(m.name) LIKE 'meesho%'
         AND c.status = ANY($1::text[])
         AND f.history->-1->>'note' ILIKE '%evaluate timed out%'
         AND f.last_checked_at < $2::timestamptz
       RETURNING f.claim_id`,
      [TRACKABLE_CLAIM_STATUSES, MEESHO_TIMEOUT_FIX_AT, nextNightlyRun(new Date()).toISOString()],
    )
    const unblockedIds = unblocked.rows.map((row) => Number(row.claim_id))
    if (unblockedIds.length > 0) {
      await client.query(
        `INSERT INTO register_audit_log (actor_user_id, action, entity_type, entity_id, details)
         VALUES (NULL, 'claim.follow_up_rearm', 'claim_automation_follow_up', 'startup', $1::jsonb)`,
        [JSON.stringify({ count: unblockedIds.length, claimIds: unblockedIds, reason: "Meesho page timeouts of desktop 1.3.87 cleared" })],
      )
    }
    // Tickets stopped after three failed reads while their claim still waits on the marketplace: checked again.
    const resumed = await client.query(
      `UPDATE claim_automation_follow_ups f
       SET is_active = true, stage = 'scheduled', stop_reason = '', last_error = '', next_check_at = $2::timestamptz, updated_at = now()
       FROM claims c
       WHERE f.claim_id = c.id AND f.is_active = false AND f.stop_reason = 'repeated_errors' AND c.status = ANY($1::text[])
       RETURNING f.claim_id`,
      [TRACKABLE_CLAIM_STATUSES, nextNightlyRun(new Date()).toISOString()],
    )
    if (resumed.rows.length > 0) {
      await client.query(
        `INSERT INTO register_audit_log (actor_user_id, action, entity_type, entity_id, details)
         VALUES (NULL, 'claim.follow_up_rearm', 'claim_automation_follow_up', 'startup', $1::jsonb)`,
        [JSON.stringify({ count: resumed.rows.length, claimIds: resumed.rows.map((r) => Number(r.claim_id)), reason: "open claims are checked weekly, not dropped" })],
      )
    }
    // Old "needs review" tasks for a ticket read since, or a claim since decided.
    await client.query(
      `UPDATE operator_tasks t
       SET status = 'resolved', resolved_at = now(), updated_at = now(),
           history = t.history || jsonb_build_array(jsonb_build_object('at', now(), 'by', 'server', 'note', 'Closed: the ticket was read again, or the claim is decided.'))
       FROM claims c LEFT JOIN claim_automation_follow_ups f ON f.claim_id = c.id
       WHERE t.claim_id = c.id AND t.status = 'open' AND t.source = 'worker'
         AND t.kind IN ('tracking_failure', 'expired_session') AND t.title LIKE '% needs review'
         AND (c.status IN ('approved', 'rejected', 'paid', 'reconciled')
              OR (f.history->-1->>'outcome' = 'status_read' AND f.last_checked_at > t.updated_at))`,
    )
    const realigned = await realignToNightlyRuns(client)
    if (realigned > 0) {
      await client.query(
        `INSERT INTO register_audit_log (actor_user_id, action, entity_type, entity_id, details)
         VALUES (NULL, 'claim.follow_up_realign', 'claim_automation_follow_up', 'startup', $1::jsonb)`,
        [JSON.stringify({ count: realigned, reason: "next check moved to the start of its nightly run (23:00 IST)" })],
      )
    }
    // After the realign, so these stay due now instead of waiting for tonight's run.
    const lookups = await startIncidentLookups(client, 0, new Date())
    if (lookups.length > 0) {
      await client.query(
        `INSERT INTO register_audit_log (actor_user_id, action, entity_type, entity_id, details)
         VALUES (NULL, 'claim.follow_up_enroll', 'claim_automation_follow_up', 'startup', $1::jsonb)`,
        [JSON.stringify({ count: lookups.length, claimIds: lookups, reason: "Flipkart Incident ID lookup" })],
      )
    }
    await client.query("COMMIT")
    return claimIds.length
  } catch (error) {
    await client.query("ROLLBACK")
    throw error
  } finally {
    client.release()
  }
}

/** Desktop 1.3.88, which fixed the Meesho ticket reader's page timeouts, was on the warehouse PC before this time. */
export const MEESHO_TIMEOUT_FIX_AT = "2026-12-14T12:00:00.000Z"

/**
 * Moves every scheduled check that is not yet due to the start of its nightly run (23:00 IST), so one run picks them
 * up together and works through them a marketplace at a time. Checks already due stay due: a missed run is caught up
 * at the next poll. A start time maps to itself, so running this again changes nothing. Returns how many moved.
 */
export async function realignToNightlyRuns(client: pg.PoolClient): Promise<number> {
  const due = await client.query(
    `SELECT id, next_check_at FROM claim_automation_follow_ups
     WHERE is_active = true AND stage = 'scheduled' AND next_check_at > now()`,
  )
  const ids: number[] = []
  const times: string[] = []
  for (const row of due.rows) {
    const current = new Date(row.next_check_at)
    const aligned = nightlyRunFor(current)
    if (aligned.getTime() === current.getTime()) continue
    ids.push(Number(row.id))
    times.push(aligned.toISOString())
  }
  if (ids.length === 0) return 0
  await client.query(
    `UPDATE claim_automation_follow_ups f SET next_check_at = v.at, updated_at = now()
     FROM unnest($1::int[], $2::timestamptz[]) AS v(id, at)
     WHERE f.id = v.id AND f.stage = 'scheduled'`,
    [ids, times],
  )
  return ids.length
}

/** Starts (or restarts) the ticket checks of one claim, the first one due now. The caller locked the claim and checked the ticket. */
export async function startFollowUp(client: pg.PoolClient, claimId: number, ticket: string): Promise<number> {
  const res = await client.query(
    `INSERT INTO claim_automation_follow_ups (
       claim_id, job_id, marketplace_id, marketplace_credential_id, marketplace_claim_id, account_name,
       stage, is_active, stop_reason, next_check_at, check_interval_hours, updated_at
     )
     SELECT c.id, j.id, c.marketplace_id, j.marketplace_credential_id, $2, COALESCE(mc.account_name, ''),
            'scheduled', true, '', now(), $3::int, now()
     FROM claims c
     LEFT JOIN LATERAL (
       SELECT id, marketplace_credential_id FROM claim_automation_jobs WHERE claim_id = c.id ORDER BY id DESC LIMIT 1
     ) j ON true
     LEFT JOIN marketplace_credentials mc ON mc.id = j.marketplace_credential_id
     WHERE c.id = $1
     ON CONFLICT (claim_id) DO UPDATE
       SET job_id = COALESCE(EXCLUDED.job_id, claim_automation_follow_ups.job_id),
           marketplace_id = EXCLUDED.marketplace_id,
           marketplace_credential_id = COALESCE(EXCLUDED.marketplace_credential_id, claim_automation_follow_ups.marketplace_credential_id),
           marketplace_claim_id = EXCLUDED.marketplace_claim_id,
           account_name = CASE WHEN EXCLUDED.account_name <> '' THEN EXCLUDED.account_name ELSE claim_automation_follow_ups.account_name END,
           stage = 'scheduled',
           is_active = true,
           stop_reason = '',
           status_at_last_check = '',
           check_count = 0,
           error_streak = 0,
           lease_expires_at = NULL,
           agent_id = NULL,
           last_error = '',
           next_check_at = now(),
           updated_at = now()
     RETURNING id`,
    [claimId, ticket, FOLLOW_UP_INTERVAL_HOURS],
  )
  return Number(res.rows[0]?.id || 0)
}

/**
 * A supervisor starts (or restarts) ticket tracking for one open claim with the marketplace's ticket number. The
 * follow-up is re-armed the way a completed filing re-arms it, and checked at the engine's next poll.
 */
export async function trackClaimTicket(
  db: pg.Pool,
  actor: Actor,
  scope: AccountScope,
  claimId: number,
  ticketId: string,
): Promise<{ claimId: number; followUpId: number; marketplaceId: number; marketplaceClaimId: string }> {
  const ticket = String(ticketId || "").trim()
  if (!isTicketNumber(ticket)) throw new ServiceError(400, "The marketplace ticket number must be 6 to 25 digits.")
  const client = await db.connect()
  try {
    await client.query("BEGIN")
    const params: unknown[] = [claimId]
    const scopeCondition = accountCondition(scope, "c.marketplace_id", params)
    const claimRes = await client.query(
      `SELECT c.id, c.status, c.marketplace_id, c.claim_subject_type FROM claims c WHERE c.id = $1 AND ${scopeCondition} FOR UPDATE`,
      params,
    )
    const claim = claimRes.rows[0]
    if (!claim) throw new ServiceError(404, "Claim not found.")
    if (["return_order", "order_item"].includes(String(claim.claim_subject_type || ""))) {
      throw new ServiceError(409, "Tickets of this Return tracking claim are checked by a person, not by the desktop.")
    }
    const status = String(claim.status || "")
    if (!TRACKABLE_CLAIM_STATUSES.includes(status)) {
      throw new ServiceError(
        409,
        `A ${status} claim is not tracked. Only submitted, under review, escalated and reclaim claims have an open ticket; approved, rejected, paid and reconciled are final.`,
      )
    }
    const followUpId = await startFollowUp(client, claimId, ticket)
    await auditClaimChange(client, actor.id, "claim.track_ticket", String(claimId), {
      marketplaceClaimId: ticket,
      followUpId,
      claimStatus: status,
    })
    await client.query("COMMIT")
    return { claimId, followUpId, marketplaceId: Number(claim.marketplace_id), marketplaceClaimId: ticket }
  } catch (error) {
    await client.query("ROLLBACK")
    throw error
  } finally {
    client.release()
  }
}

/**
 * Flipkart shows two ids for an SPF claim. The ticket is the Incident ID from the claim conversation ("IN" and 20
 * digits); the Claim ID in the SPF list (20 to 25 digits) is information only and never the ticket (owner, 2026-12-08).
 */
export function isFlipkartIncidentId(value: unknown): boolean {
  return typeof value === "string" && /^IN[0-9]{20}$/.test(value.trim().toUpperCase())
}

export function isFlipkartClaimId(value: unknown): boolean {
  return typeof value === "string" && /^[0-9]{20,25}$/.test(value.trim())
}

/** Why a ticket a person typed cannot be a Flipkart claim's ticket ("" when it can): the Claim ID never is. */
export function flipkartTicketError(marketplace: string, ticket: string): string {
  return /flipkart/i.test(marketplace) && isFlipkartClaimId(ticket)
    ? "Enter the Incident ID (IN + 20 digits) from the claim conversation; the Claim ID is not the ticket."
    : ""
}

/**
 * Whether an Incident ID belongs to a Claim ID by time: Flipkart posts the incident under a second after the claim, so its
 * YYMMDDHHMM (digits 1-10) is the Claim ID's digits 3-12 or the next minute. A guard only; it never builds an ID.
 */
export function flipkartIncidentMatchesClaimId(incidentId: string, claimId: string): boolean {
  const claimMinute = claimId.trim().slice(2, 12)
  const incidentMinute = incidentId.trim().toUpperCase().slice(2, 12)
  const [yy, mo, dd, hh, mi] = (claimMinute.match(/\d\d/g) ?? []).map(Number)
  const next = new Date(Date.UTC(2000 + yy, mo - 1, dd, hh, mi + 1))
  const nextMinute = [next.getUTCFullYear() % 100, next.getUTCMonth() + 1, next.getUTCDate(), next.getUTCHours(), next.getUTCMinutes()]
    .map((n) => String(n).padStart(2, "0"))
    .join("")
  return incidentMinute === claimMinute || incidentMinute === nextMinute
}

export type FlipkartTicketCorrection = {
  result: "changed" | "unchanged" | "mismatch"
  from: string
  to: string
  marketplaceId: number
}

/**
 * Replace a Flipkart claim's ticket with its Incident ID, inside the caller's transaction. The stored ticket is the
 * follow-up's, else the newest completed job's, else the Return Register's (a CLM- placeholder counts as none). Only
 * an SPF Claim ID posted the same or the previous minute is replaced: on every job and follow-up of the claim that holds
 * it, and on the Return Register ticket (its status kept), unless the register holds another Incident ID. The same
 * Incident ID is a no-op; any other stored ticket is never overwritten. A person cannot record one on a claim with no
 * ticket: manual-resolve files and tracks it.
 */
export async function applyFlipkartIncidentId(
  client: pg.PoolClient,
  actorId: number | null,
  scope: AccountScope,
  claimId: number,
  incidentId: string,
  source: "operator" | "follow_up",
): Promise<FlipkartTicketCorrection> {
  if (!isFlipkartIncidentId(incidentId)) {
    throw new ServiceError(400, "The Flipkart Incident ID is IN followed by 20 digits, as in Flipkart's claim conversation.")
  }
  const to = incidentId.trim().toUpperCase()
  const params: unknown[] = [claimId]
  const scopeCondition = accountCondition(scope, "c.marketplace_id", params)
  const found = await client.query(
    `SELECT c.marketplace_id, c.receipt_scan_id, COALESCE(m.name, '') AS marketplace,
            COALESCE(
              (SELECT NULLIF(btrim(f.marketplace_claim_id), '') FROM claim_automation_follow_ups f WHERE f.claim_id = c.id),
              (SELECT NULLIF(btrim(j.marketplace_claim_id), '') FROM claim_automation_jobs j
               WHERE j.claim_id = c.id AND j.stage = 'completed' ORDER BY j.id DESC LIMIT 1),
              NULLIF(btrim(t.ticket_code), ''),
              '') AS ticket,
            COALESCE(t.ticket_code, '') AS register_ticket,
            COALESCE(t.status, '') AS register_status
     FROM claims c
     LEFT JOIN marketplaces m ON m.id = c.marketplace_id
     LEFT JOIN LATERAL (
       SELECT ticket_code, status FROM claim_tickets WHERE receipt_scan_id = c.receipt_scan_id ORDER BY id DESC LIMIT 1
     ) t ON true
     WHERE c.id = $1 AND ${scopeCondition}
     FOR UPDATE OF c`,
    params,
  )
  const row = found.rows[0]
  if (!row) throw new ServiceError(404, "Claim not found.")
  if (!/flipkart/i.test(String(row.marketplace))) throw new ServiceError(409, "An Incident ID is recorded for Flipkart claims only.")
  const marketplaceId = Number(row.marketplace_id)
  const stored = String(row.ticket || "")
  const from = PLACEHOLDER_TICKET.test(stored) ? "" : stored
  const receiptScanId = Number(row.receipt_scan_id || 0)
  // The register row is read again under a lock: its ticket guards the correction and its status is kept as it is now,
  // so a status a person changes meanwhile is never reverted.
  const register = receiptScanId
    ? (await client.query(
        `SELECT id, ticket_code, status FROM claim_tickets WHERE receipt_scan_id = $1 ORDER BY id DESC LIMIT 1 FOR UPDATE`,
        [receiptScanId],
      )).rows[0]
    : undefined
  const registerTicket = String(register?.ticket_code || "").trim().toUpperCase()
  // Any other ticket on the Return Register (another Incident ID, another Claim ID, a typed value) is kept and flagged.
  if (registerTicket && !PLACEHOLDER_TICKET.test(registerTicket) && registerTicket !== to && registerTicket !== from.toUpperCase()) {
    return { result: "mismatch", from: registerTicket, to, marketplaceId }
  }
  if (from.toUpperCase() === to) return { result: "unchanged", from, to, marketplaceId }
  if (from && !(isFlipkartClaimId(from) && flipkartIncidentMatchesClaimId(to, from))) return { result: "mismatch", from, to, marketplaceId }
  if (!from && source === "operator") {
    throw new ServiceError(409, "This claim has no ticket yet; record it with Save ticket (manual-resolve).")
  }

  if (from) {
    const log = JSON.stringify([
      {
        timestamp: new Date().toISOString(),
        level: "info",
        message: `Flipkart Incident ID ${to} recorded as the ticket; Flipkart Claim ID ${from} kept as information.`,
      },
    ])
    await client.query(
      `UPDATE claim_automation_jobs SET marketplace_claim_id = $2, logs = logs || $4::jsonb, updated_at = now()
       WHERE claim_id = $1 AND btrim(marketplace_claim_id) = $3`,
      [claimId, to, from, log],
    )
    await client.query(
      `UPDATE claim_automation_follow_ups SET marketplace_claim_id = $2, updated_at = now()
       WHERE claim_id = $1 AND btrim(marketplace_claim_id) = $3`,
      [claimId, to, from],
    )
  }
  if (receiptScanId) {
    const kept = String(register?.status || "")
    const status = (["Draft", "Review", "Approved", "Rejected"].includes(kept) ? kept : "Raised") as "Draft" | "Raised" | "Review" | "Approved" | "Rejected"
    await syncClaimTicketToRegister(client, { receiptScanId, ticketCode: to, status, actorId })
  }
  await auditClaimChange(client, actorId, "claim.ticket_corrected", String(claimId), { from, to, source })
  return { result: "changed", from, to, marketplaceId }
}

/** A supervisor records a Flipkart claim's Incident ID (POST /api/claims/:id/flipkart-incident). */
export async function correctFlipkartTicket(
  db: pg.Pool,
  actor: Actor,
  scope: AccountScope,
  claimId: number,
  incidentId: string,
): Promise<{ from: string; to: string; changed: boolean; marketplaceId: number }> {
  const client = await db.connect()
  try {
    await client.query("BEGIN")
    const result = await applyFlipkartIncidentId(client, actor.id, scope, claimId, incidentId, "operator")
    if (result.result === "mismatch") {
      throw new ServiceError(
        409,
        `Claim #${claimId} already has the ticket ${result.from}, so ${result.to} was not saved. Check on Flipkart which one is right.`,
        { extra: { from: result.from, to: result.to } },
      )
    }
    await client.query("COMMIT")
    return { from: result.from, to: result.to, changed: result.result === "changed", marketplaceId: result.marketplaceId }
  } catch (error) {
    await client.query("ROLLBACK")
    throw error
  } finally {
    client.release()
  }
}

export type ClaimFollowUp = {
  isActive: boolean
  stage: string
  stopReason: string
  marketplaceClaimId: string
  lastCheckedAt: string | null
  nextCheckAt: string | null
  statusAtLastCheck: string
  lastStatusText: string
}

/** The ticket follow-up of one claim in the caller's account scope, or null when the claim is not tracked. */
export async function getClaimFollowUp(db: pg.Pool, scope: AccountScope, claimId: number): Promise<ClaimFollowUp | null> {
  const params: unknown[] = [claimId]
  const scopeCondition = accountCondition(scope, "c.marketplace_id", params)
  const res = await db.query(
    `SELECT f.is_active, f.stage, f.stop_reason, f.marketplace_claim_id, f.last_checked_at, f.next_check_at,
            f.status_at_last_check, ${LAST_STATUS_TEXT_SQL} AS last_status_text
     FROM claim_automation_follow_ups f
     JOIN claims c ON c.id = f.claim_id
     WHERE f.claim_id = $1 AND ${scopeCondition}`,
    params,
  )
  const row = res.rows[0]
  if (!row) return null
  return {
    isActive: Boolean(row.is_active),
    stage: String(row.stage || ""),
    stopReason: String(row.stop_reason || ""),
    marketplaceClaimId: String(row.marketplace_claim_id || ""),
    lastCheckedAt: iso(row.last_checked_at),
    nextCheckAt: iso(row.next_check_at),
    statusAtLastCheck: String(row.status_at_last_check || ""),
    lastStatusText: String(row.last_status_text || ""),
  }
}

/**
 * A supervisor says what the last ticket text the bot read means. The claim moves through updateClaimStatus, the
 * same transition rules, history and audit as any manual status change (a refused move refuses the whole request and
 * nothing is learned). Then the normalized text is saved as a phrase for the claim's marketplace, so the next check
 * that reads it decides on its own, and an approved or rejected verdict stops the follow-up as resolved.
 */
export async function teachClaimStatus(
  db: pg.Pool,
  actor: Actor,
  scope: AccountScope,
  claimId: number,
  verdictInput: string,
): Promise<{ claimId: number; marketplaceId: number; verdict: TeachVerdict; phrase: string; statusChanged: boolean }> {
  const verdict = String(verdictInput || "").trim() as TeachVerdict
  if (!TEACH_VERDICTS.includes(verdict)) throw new ServiceError(400, "Choose approved, rejected or under_review.")

  const params: unknown[] = [claimId]
  const scopeCondition = accountCondition(scope, "c.marketplace_id", params)
  const res = await db.query(
    `SELECT c.status, c.marketplace_id, f.id AS follow_up_id, ${LAST_STATUS_TEXT_SQL} AS last_status_text
     FROM claims c
     LEFT JOIN claim_automation_follow_ups f ON f.claim_id = c.id
     WHERE c.id = $1 AND ${scopeCondition}`,
    params,
  )
  const row = res.rows[0]
  if (!row) throw new ServiceError(404, "Claim not found.")
  const statusText = String(row.last_status_text || "").trim()
  if (!row.follow_up_id || !statusText) throw new ServiceError(409, "The bot has not read any ticket text for this claim yet.")
  const phrase = normalizeTicketPhrase(statusText)
  if (!isLearnablePhrase(phrase)) {
    throw new ServiceError(409, `The last ticket text is too short to learn from: it needs at least ${MIN_PHRASE_WORDS} words.`)
  }
  const marketplaceId = Number(row.marketplace_id)

  const statusChanged = String(row.status || "") !== verdict
  if (statusChanged) {
    await updateClaimStatus(db, actor, scope, claimId, {
      status: verdict,
      reason: `Taught from the ticket text the bot read: ${statusText}`.slice(0, 500),
    })
  }

  const client = await db.connect()
  try {
    await client.query("BEGIN")
    const saved = await client.query(
      `INSERT INTO claim_status_phrases (marketplace_id, phrase, verdict, created_by)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (marketplace_id, phrase) DO UPDATE
         SET verdict = EXCLUDED.verdict, created_by = EXCLUDED.created_by, is_active = true
       RETURNING id`,
      [marketplaceId, phrase, verdict, actor.id],
    )
    if (verdict !== "under_review") {
      await client.query(
        `UPDATE claim_automation_follow_ups
         SET stage = 'stopped', is_active = false, stop_reason = 'ticket_resolved', status_at_last_check = $2,
             lease_expires_at = NULL, agent_id = NULL, last_error = '', updated_at = now()
         WHERE id = $1`,
        [Number(row.follow_up_id), verdict],
      )
    }
    await auditClaimChange(client, actor.id, "claim.teach_status", String(claimId), {
      verdict,
      phrase,
      phraseId: Number(saved.rows[0]?.id || 0),
      marketplaceId,
      statusChanged,
    })
    await client.query("COMMIT")
  } catch (error) {
    await client.query("ROLLBACK")
    throw error
  } finally {
    client.release()
  }
  return { claimId, marketplaceId, verdict, phrase, statusChanged }
}

export type FollowUpLease = {
  followUpId: number
  claimId: number
  marketplace: string
  accountName: string
  marketplaceClaimId: string
  portalUrl: string
  /** The claim's tracking ID: Flipkart's SPF search cannot find an "IN…" Incident ID, so the desktop reads those by it. */
  trackingId: string
  /** The claim's sub-order (Flipkart's Order Item ID): the desktop keeps a sibling item's claim out of the check. */
  subOrderId: string
}

/**
 * Lease the next due follow-up for this agent, scoped to the accounts the enrolling user may see. Reading a
 * ticket state has no external side effect, so an expired lease is simply returned to the queue.
 */
export async function leaseNextDueFollowUp(
  db: pg.Pool,
  agentUuid: string,
  scope: AccountScope,
): Promise<FollowUpLease | null> {
  const client = await db.connect()
  try {
    await client.query("BEGIN")

    const agentRes = await client.query(
      `SELECT id FROM claim_automation_agents WHERE agent_uuid = $1 AND is_authorized = true`,
      [agentUuid],
    )
    if (!agentRes.rows[0]) {
      await client.query("ROLLBACK")
      return null
    }
    const agentId = Number(agentRes.rows[0].id)

    await client.query(
      `UPDATE claim_automation_follow_ups
       SET stage = 'scheduled',
           lease_expires_at = NULL,
           agent_id = NULL,
           last_error = CASE WHEN last_error = '' THEN 'Desktop check lease expired; rescheduled.' ELSE last_error END,
           updated_at = now()
       WHERE stage = 'leased' AND lease_expires_at IS NOT NULL AND lease_expires_at < now()`,
    )

    // C3: ticket checks drive the same supplier browser, so only the active filing desktop gets one.
    if (!(await isActiveFilingAgent(client, agentId))) {
      await client.query("COMMIT")
      return null
    }

    const params: unknown[] = []
    const scopeCondition = accountCondition(scope, "c.marketplace_id", params)
    const res = await client.query(
      `SELECT f.id, f.claim_id, f.marketplace_claim_id, f.account_name,
              COALESCE(m.name, '') AS marketplace,
              COALESCE(mc.portal_url, '') AS portal_url,
              COALESCE(NULLIF(c.awb_snapshot, ''), rs.scanned_tracking, '') AS tracking_id,
              COALESCE(c.sub_order_id_snapshot, '') AS sub_order_id
       FROM claim_automation_follow_ups f
       JOIN claims c ON c.id = f.claim_id
       LEFT JOIN marketplaces m ON m.id = c.marketplace_id
       LEFT JOIN marketplace_credentials mc ON mc.id = f.marketplace_credential_id
       LEFT JOIN receipt_scans rs ON rs.id = c.receipt_scan_id
       WHERE f.is_active = true
         AND f.stage = 'scheduled'
         AND f.next_check_at <= now()
         AND ${scopeCondition}
       -- A nightly run works one marketplace at a time, account by account, so the desktop keeps one supplier panel
       -- open instead of switching panels between every ticket.
       ORDER BY lower(COALESCE(m.name, '')), lower(f.account_name), f.next_check_at ASC, f.id ASC
       LIMIT 1
       FOR UPDATE OF f SKIP LOCKED`,
      params,
    )
    const row = res.rows[0]
    if (!row) {
      await client.query("COMMIT")
      return null
    }

    await client.query(
      `UPDATE claim_automation_follow_ups
       SET stage = 'leased',
           agent_id = $2,
           lease_expires_at = now() + make_interval(mins => $3::int),
           updated_at = now()
       WHERE id = $1`,
      [row.id, agentId, FOLLOW_UP_LEASE_MINUTES],
    )
    await client.query("COMMIT")

    return {
      followUpId: Number(row.id),
      claimId: Number(row.claim_id),
      marketplace: String(row.marketplace || ""),
      accountName: String(row.account_name || ""),
      marketplaceClaimId: String(row.marketplace_claim_id || ""),
      portalUrl: String(row.portal_url || ""),
      trackingId: String(row.tracking_id || ""),
      subOrderId: String(row.sub_order_id || ""),
    }
  } catch (error) {
    await client.query("ROLLBACK")
    throw error
  } finally {
    client.release()
  }
}

export type FollowUpResultInput = {
  outcome: FollowUpOutcome
  statusText?: string
  normalizedStatus?: string
  note?: string
  screenshotPath?: string
  /** Flipkart's Incident ID read from the claim conversation ("IN" + 20 digits); any other value is ignored. */
  incidentId?: string
  /** The desktop read this claim's own panel (desktops before this release never send it, and are never flagged). */
  incidentChecked?: boolean
}

/**
 * Record the outcome of one ticket check for the agent that holds the lease.
 *
 * On a status read the ticket text is normalized here (one place for the wording rules), the claim status and
 * history advance when the ticket state maps to a lifecycle status, and the next check is scheduled. Terminal
 * states, a missing status reader, and repeated failures stop the row without deleting it.
 */
function extractFollowUpApprovedAmount(text: string): number {
  const amtMatch = text.match(/(?:approved(?:\s+(?:compensation|for|amount|claim))?|compensation(?:\s+amount)?|settlement(?:\s+amount)?|payout(?:\s+amount)?|refund\s+amount|credit(?:ed)?)\s*(?:is|of|:)?\s*(?:₹|rs\.?)\s*([\d,]+(?:\.\d+)?)/i)
    || text.match(/(?:₹|rs\.?)\s*([\d,]+(?:\.\d+)?)\s*(?:approved|credited|refunded|compensation|settled)/i)
  if (!amtMatch) return 0
  const num = Number.parseFloat(amtMatch[1].replace(/,/g, ""))
  return Number.isFinite(num) && num > 0 ? num : 0
}

function extractFollowUpRejectionReason(note: string, statusText: string, normalizedStatus: string): string {
  const rawNote = (note || "").trim()
  let explicitReason = ""
  if (rawNote.startsWith("Rejected:")) {
    explicitReason = rawNote.replace(/^Rejected:\s*/, "").trim()
  }
  return (explicitReason || statusText || normalizedStatus || "Rejected on marketplace portal").slice(0, 500)
}

/** Closes the scan's register ticket with the claim's outcome. Also used when a marketplace refuses a claim outright. */
export async function syncClaimTicketFromFollowUp(
  client: pg.PoolClient,
  receiptScanId: number,
  ticketCodeHint: string,
  targetOutcome: "approved" | "rejected",
  historyReason: string,
  rejectionReason: string,
): Promise<void> {
  if (!receiptScanId) return
  const ticketRes = await client.query<{ id: number; status: string }>(
    `SELECT id, status
     FROM claim_tickets
     WHERE receipt_scan_id = $1
     ORDER BY (ticket_code = $2) DESC, id DESC
     LIMIT 1
     FOR UPDATE`,
    [receiptScanId, ticketCodeHint],
  )
  const ticketRow = ticketRes.rows[0]
  if (!ticketRow) return
  const targetTicketStatus = targetOutcome === "approved" ? "Approved" : "Rejected"
  const storedRejection = targetOutcome === "rejected" ? (rejectionReason || "Rejected on marketplace portal").slice(0, 500) : ""
  if (String(ticketRow.status) === targetTicketStatus) return
  await client.query(
    `UPDATE claim_tickets SET status = $2, rejection_reason = $3, updated_at = now() WHERE id = $1`,
    [Number(ticketRow.id), targetTicketStatus, storedRejection],
  )
  await client.query(
    `INSERT INTO claim_ticket_history (claim_ticket_id, from_status, to_status, reason, changed_by)
     VALUES ($1, $2, $3, $4, NULL)`,
    [Number(ticketRow.id), String(ticketRow.status), targetTicketStatus, historyReason.slice(0, 500)],
  )
}

export async function recordFollowUpResult(
  db: pg.Pool,
  agentUuid: string,
  followUpId: number,
  input: FollowUpResultInput,
  /** The enrolling user's accounts (scopeForAutomationAgent); a Flipkart Incident ID is applied only inside them. */
  scope: AccountScope = NO_ACCOUNTS,
): Promise<{ marketplaceId: number | null; stopReason: string; normalizedStatus: string; isActive: boolean; statusChanged: boolean; nextCheckAt: string | null }> {
  if (!FOLLOW_UP_OUTCOMES.includes(input.outcome)) throw new ServiceError(400, "Unknown follow-up outcome.")

  const client = await db.connect()
  try {
    await client.query("BEGIN")

    const agentRes = await client.query(
      `SELECT id FROM claim_automation_agents WHERE agent_uuid = $1 AND is_authorized = true`,
      [agentUuid],
    )
    if (!agentRes.rows[0]) throw new ServiceError(401, "Agent authentication failed.")
    const agentId = Number(agentRes.rows[0].id)

    // The claim row is locked with the follow-up, so its status cannot change while this result is applied.
    const leaseRes = await client.query(
      `SELECT f.id, f.claim_id, f.job_id, f.check_count, f.error_streak, f.status_at_last_check, f.marketplace_claim_id,
              f.check_interval_hours, f.next_check_at,
              f.marketplace_id, COALESCE(m.name, '') AS marketplace, c.status AS claim_status, c.remarks,
              c.receipt_scan_id, COALESCE(c.approved_amount, 0)::numeric AS approved_amount
       FROM claim_automation_follow_ups f
       JOIN claims c ON c.id = f.claim_id
       LEFT JOIN marketplaces m ON m.id = c.marketplace_id
       WHERE f.id = $1 AND f.agent_id = $2 AND f.is_active = true
       FOR UPDATE OF f, c`,
      [followUpId, agentId],
    )
    const row = leaseRes.rows[0]
    if (!row) throw new ServiceError(404, "Follow-up not found or not leased by this agent.")

    const marketplace = String(row.marketplace || "")
    const currentClaimStatus = String(row.claim_status || "")
    const incidentId = isFlipkartIncidentId(input.incidentId) ? String(input.incidentId).trim().toUpperCase() : ""
    // A lookup (startIncidentLookups) has no ticket yet: only the Incident ID counts, anything else read is a miss.
    const lookup = /flipkart/i.test(marketplace) && currentClaimStatus === "manual_action_required" &&
      PLACEHOLDER_TICKET.test(String(row.marketplace_claim_id || ""))
    // An Incident ID already in the claim's remarks is an earlier filing's, not the one being looked up.
    const lookupFound = lookup && Boolean(incidentId) && input.outcome === "status_read" && !String(row.remarks || "").includes(incidentId)
    const outcome: FollowUpOutcome = lookup && !lookupFound && input.outcome === "status_read" ? "not_found" : input.outcome

    const statusText = String(input.statusText || "").trim()
    // The server reads the ticket text itself (one place for the wording rules). When the desktop's reading
    // differs, the less final of the two is kept, so a disagreement never closes a ticket.
    const reportedStatus = String(input.normalizedStatus || "").trim()
    let normalizedStatus =
      outcome === "status_read" ? agreedFollowUpStatus(normalizeFollowUpStatus(statusText), reportedStatus) : ""
    // Text the wording rules leave unclear is decided by a phrase a supervisor taught for this marketplace, if any.
    // The verdict still goes through the same forward-only claim rules below.
    let learnedVerdict = ""
    if (normalizedStatus === "unknown" || normalizedStatus === "under_review") {
      const phrase = normalizeTicketPhrase(statusText)
      if (isLearnablePhrase(phrase)) {
        const learned = await client.query(
          `SELECT verdict FROM claim_status_phrases WHERE marketplace_id = $1 AND phrase = $2 AND is_active = true`,
          [row.marketplace_id, phrase],
        )
        const verdict = String(learned.rows[0]?.verdict || "")
        if (verdict && verdict !== normalizedStatus) {
          learnedVerdict = verdict
          normalizedStatus = verdict
        }
      }
    }
    // A found lookup stays active whatever the portal says, so a failed save below is tried again.
    const decision: FollowUpStep = lookupFound ? { stopReason: "", countAsCheck: true, countAsError: false } : decideFollowUpStep({
      outcome,
      normalizedStatus,
      checkCount: Number(row.check_count || 0),
      errorStreak: Number(row.error_streak || 0),
      // A lookup's claim is on Flipkart, so it is kept like any open ticket.
      claimStatus: lookup ? "submitted" : currentClaimStatus,
    })
    // A settled claim is never moved; any other claim moves only along the transition rules.
    const claimChange =
      outcome === "status_read" && !lookup && decision.stopReason !== "claim_settled"
        ? followUpClaimChange(currentClaimStatus, normalizedStatus)
        : { toStatus: null, note: "" }
    const refusedChange = claimChange.toStatus ? "" : claimChange.note
    const stopping = decision.stopReason !== ""
    const nextCheckCount = Number(row.check_count || 0) + (decision.countAsCheck ? 1 : 0)
    const nextErrorStreak = decision.countAsError ? Number(row.error_streak || 0) + 1 : 0
    const stopMessage = stopping ? stopReasonMessage(decision.stopReason, marketplace) : ""
    const nextCheckAt = stopping
      ? null
      : (decision.weekly
          ? nextEligibleCheckAt(new Date(), 7 * 24)
          : nextCheckAfter(outcome, new Date(), Number(row.check_interval_hours) || FOLLOW_UP_INTERVAL_HOURS, row.next_check_at ? new Date(row.next_check_at) : null)).toISOString()
    const lastError = stopping
      ? (refusedChange ? `${stopMessage} The claim was not changed: ${refusedChange}` : stopMessage)
      : outcome === "status_read"
        ? ""
        : String(input.note || statusText || `Check reported ${outcome}.`).slice(0, 500)

    const historyEntry = JSON.stringify([
      {
        at: new Date().toISOString(),
        outcome,
        statusText: statusText.slice(0, 500),
        normalizedStatus,
        reportedStatus: reportedStatus.slice(0, 50),
        ...(learnedVerdict ? { decidedBy: "learned_phrase" } : {}),
        claimNote: claimChange.note,
        note: String(input.note || "").slice(0, 500),
        agentId,
      },
    ])

    await client.query(
      `UPDATE claim_automation_follow_ups
       SET stage = $2,
           is_active = $3,
           stop_reason = $4,
           status_at_last_check = CASE WHEN $5::text <> '' THEN $5 ELSE status_at_last_check END,
           last_checked_at = now(),
           check_count = $6,
           error_streak = $7,
           next_check_at = CASE WHEN $8::timestamptz IS NULL THEN next_check_at ELSE $8::timestamptz END,
           lease_expires_at = NULL,
           agent_id = NULL,
           last_error = $9,
           history = history || $10::jsonb,
           updated_at = now()
       WHERE id = $1`,
      [
        followUpId,
        stopping ? "stopped" : "scheduled",
        !stopping,
        decision.stopReason,
        normalizedStatus || statusText,
        nextCheckCount,
        nextErrorStreak,
        nextCheckAt,
        lastError,
        historyEntry,
      ],
    )

    // Advance the claim when the ticket state is an allowed forward move (followUpClaimChange).
    const claimStatus = claimChange.toStatus
    const receiptScanId = Number(row.receipt_scan_id || 0)
    const ticketCodeHint = String(row.marketplace_claim_id || "")
    const parsedAmount = (claimStatus === "approved" || (currentClaimStatus === "approved" && (normalizedStatus === "approved" || normalizedStatus === "paid")))
      ? extractFollowUpApprovedAmount(`${input.note || ""} ${statusText || ""}`)
      : 0
    if (claimStatus) {
      const currentRemarks = String(row.remarks || "").trim()
      let updateRes: { rowCount: number | null } = { rowCount: 0 }
      let historyReason = `Follow-up check: ${statusText || normalizedStatus}`
      let rejectionReason = ""

      if (claimStatus === "rejected") {
        rejectionReason = extractFollowUpRejectionReason(input.note || "", statusText, normalizedStatus)
        historyReason = `Follow-up check: Rejected - Reason: ${rejectionReason}`
        const newRemarks = currentRemarks
          ? (currentRemarks.includes(rejectionReason) ? currentRemarks : `${currentRemarks} | Rejection reason: ${rejectionReason}`.slice(0, 1000))
          : `Rejection reason: ${rejectionReason}`.slice(0, 1000)

        updateRes = await client.query(
          `UPDATE claims
           SET status = $2,
               remarks = $3,
               updated_at = now()
           WHERE id = $1 AND status <> $2`,
          [row.claim_id, claimStatus, newRemarks],
        )
      } else if (claimStatus === "approved") {
        if (parsedAmount > 0) {
          historyReason = `Follow-up check: Approved (Amount: ₹${parsedAmount})`
          updateRes = await client.query(
            `UPDATE claims
             SET status = $2,
                 approved_amount = CASE WHEN $3::numeric > 0 THEN $3::numeric ELSE approved_amount END,
                 updated_at = now()
             WHERE id = $1 AND status <> $2`,
            [row.claim_id, claimStatus, parsedAmount],
          )
        } else {
          updateRes = await client.query(
            `UPDATE claims SET status = $2, updated_at = now() WHERE id = $1 AND status <> $2`,
            [row.claim_id, claimStatus],
          )
        }
      } else {
        updateRes = await client.query(
          `UPDATE claims SET status = $2, updated_at = now() WHERE id = $1 AND status <> $2`,
          [row.claim_id, claimStatus],
        )
      }

      if (claimChange.note) historyReason = `${historyReason}. ${claimChange.note}`
      if (learnedVerdict) historyReason = `${historyReason}. Decided by a phrase a supervisor taught.`
      if (updateRes && (updateRes.rowCount ?? 0) > 0) {
        await client.query(
          `INSERT INTO claim_status_history (claim_id, from_status, to_status, reason, changed_by)
           VALUES ($1, $2, $3, $4, NULL)`,
          [row.claim_id, currentClaimStatus, claimStatus, historyReason],
        )
      }
      if (claimStatus === "approved" || claimStatus === "rejected") {
        await syncClaimTicketFromFollowUp(client, receiptScanId, ticketCodeHint, claimStatus, historyReason, rejectionReason)
      }
    } else if (
      (currentClaimStatus === "approved" && (normalizedStatus === "approved" || normalizedStatus === "paid"))
      || (currentClaimStatus === "rejected" && normalizedStatus === "rejected")
    ) {
      // Backfill approved_amount (when missing) and keep the linked register ticket in sync
      // even when the claim row had already moved to its terminal status beforehand.
      const reason = `Follow-up check: ${statusText || normalizedStatus}`
      if (currentClaimStatus === "approved" && parsedAmount > 0 && Number(row.approved_amount || 0) <= 0) {
        await client.query(
          `UPDATE claims
           SET approved_amount = $2::numeric,
               updated_at = now()
           WHERE id = $1 AND COALESCE(approved_amount, 0) <= 0`,
          [row.claim_id, parsedAmount],
        )
      }
      const rejectionReason = currentClaimStatus === "rejected"
        ? extractFollowUpRejectionReason(input.note || "", statusText, normalizedStatus)
        : ""
      await syncClaimTicketFromFollowUp(client, receiptScanId, ticketCodeHint, currentClaimStatus, reason, rejectionReason)
    }

    // Flipkart's ticket is the Incident ID. One the check read replaces a stored Claim ID; a different stored ticket,
    // or a Claim ID the check found no Incident ID for, is flagged for a person and never guessed.
    if (/flipkart/i.test(marketplace) && !lookup) {
      const claimId = Number(row.claim_id)
      if (incidentId) {
        const correction = await applyFlipkartIncidentId(client, null, scope, claimId, incidentId, "follow_up")
        if (correction.result === "mismatch") {
          await createTask(client, scope, {
            claimId,
            kind: "operator_action",
            title: `Flipkart Incident ID differs for claim #${claimId}: stored ${correction.from}, read ${incidentId}`,
            note: "The ticket check read an Incident ID that does not match the stored ticket (another Incident ID, or a Claim ID from another minute), so the stored one was kept. Check the claim on Flipkart and correct it by hand if needed.",
            dedupeOnTitle: true,
          })
        }
      } else if (input.incidentChecked === true && outcome === "status_read" && isFlipkartClaimId(ticketCodeHint)) {
        await createTask(client, scope, {
          claimId,
          kind: "tracking_failure",
          title: `Flipkart Incident ID not found for claim #${claimId} (Claim ID ${ticketCodeHint.trim()}); record it by hand`,
          note: "The ticket is Flipkart's Incident ID (IN + 20 digits) from the claim conversation. Open the claim in SPF Claims and enter it in Claims > View details.",
          dedupeOnTitle: true,
        })
      }
    }

    if (outcome === "status_read") {
      await resolveWorkerTasks(client, Number(row.claim_id), "Closed: the ticket was read again.", { needsReviewOnly: true })
    }

    await client.query(
      `INSERT INTO register_audit_log (actor_user_id, action, entity_type, entity_id, details)
       VALUES (NULL, 'claim.follow_up_check', 'claim_automation_follow_up', $1, $2::jsonb)`,
      [
        String(followUpId),
        JSON.stringify({
          claimId: Number(row.claim_id),
          marketplaceClaimId: String(row.marketplace_claim_id || ""),
          outcome,
          statusText: statusText.slice(0, 200),
          normalizedStatus,
          ...(learnedVerdict ? { decidedBy: "learned_phrase" } : {}),
          ...(incidentId ? { incidentId } : {}),
          stopReason: decision.stopReason,
          screenshotPath: String(input.screenshotPath || ""),
        }),
      ],
    )

    await client.query("COMMIT")

    // The looked-up Incident ID files the claim exactly as the desktop's own completion would: job completed, claim
    // Submitted, register ticket, and a normal follow-up in place of the lookup. Done after the commit (it locks the
    // same rows); if it fails, the lookup stays active and a later check tries again.
    if (lookupFound) {
      await completeJobSubmission(
        db,
        Number(row.job_id),
        { marketplaceClaimId: incidentId, notes: "Incident ID read by the ticket check after filing." },
        scope,
        { operatorOverride: true },
      )
      // Read again at once: the portal may already show it approved or rejected, and the normal rules apply that.
      await db.query(`UPDATE claim_automation_follow_ups SET next_check_at = now() WHERE claim_id = $1`, [Number(row.claim_id)])
    }

    return {
      marketplaceId: row.marketplace_id === null || row.marketplace_id === undefined ? null : Number(row.marketplace_id),
      stopReason: decision.stopReason,
      normalizedStatus,
      isActive: !stopping,
      statusChanged: normalizedStatus !== "" && normalizedStatus !== String(row.status_at_last_check || ""),
      nextCheckAt,
    }
  } catch (error) {
    await client.query("ROLLBACK")
    throw error
  } finally {
    client.release()
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Reading (dashboard)
// ---------------------------------------------------------------------------------------------------------------

export type FollowUpSummary = {
  active: number
  due: number
  dueSoon: number
  resolved: number
  stopped: number
  withErrors: number
}

/**
 * Lists follow-ups with account scoping, filtering, pagination, and dashboard summary aggregates.
 */
export async function listFollowUps(
  db: pg.Pool,
  scope: AccountScope,
  filter: { activeOnly?: boolean; search?: string; page?: number; pageSize?: number } = {},
): Promise<{ rows: FollowUpRow[]; total: number; summary: FollowUpSummary }> {
  const page = Math.max(1, Number(filter.page) || 1)
  const pageSize = Math.min(500, Math.max(1, Number(filter.pageSize) || 50))

  const params: unknown[] = []
  const scopeCondition = accountCondition(scope, "c.marketplace_id", params)
  const conditions: string[] = [scopeCondition]
  if (filter.activeOnly) conditions.push("f.is_active = true")
  const search = String(filter.search || "").trim()
  if (search) {
    params.push(`%${search}%`)
    conditions.push(
      `(f.marketplace_claim_id ILIKE $${params.length} OR er.order_number ILIKE $${params.length} OR COALESCE(c.sub_order_id_snapshot, '') ILIKE $${params.length} OR COALESCE(c.awb_snapshot, '') ILIKE $${params.length} OR f.account_name ILIKE $${params.length} OR c.status ILIKE $${params.length} OR f.status_at_last_check ILIKE $${params.length} OR ${LAST_STATUS_TEXT_SQL} ILIKE $${params.length})`,
    )
  }
  const where = conditions.join(" AND ")

  const summaryRes = await db.query(
    `SELECT
       (COUNT(*) FILTER (WHERE f.is_active))::int AS active,
       (COUNT(*) FILTER (WHERE f.is_active AND f.next_check_at <= now()))::int AS due,
       (COUNT(*) FILTER (WHERE f.is_active AND f.next_check_at <= now() + make_interval(hours => 24)))::int AS due_soon,
       (COUNT(*) FILTER (WHERE NOT f.is_active AND f.stop_reason IN ('ticket_resolved', 'claim_settled')))::int AS resolved,
       (COUNT(*) FILTER (WHERE NOT f.is_active AND f.stop_reason NOT IN ('ticket_resolved', 'claim_settled')))::int AS stopped,
       (COUNT(*) FILTER (WHERE f.error_streak > 0))::int AS with_errors
     FROM claim_automation_follow_ups f
     JOIN claims c ON c.id = f.claim_id
     LEFT JOIN receipt_scans rs ON rs.id = c.receipt_scan_id
     LEFT JOIN expected_returns er ON er.id = rs.expected_return_id
     WHERE ${where}`,
    params,
  )
  const summaryRow = summaryRes.rows[0] || {}
  const summary: FollowUpSummary = {
    active: Number(summaryRow.active || 0),
    due: Number(summaryRow.due || 0),
    dueSoon: Number(summaryRow.due_soon || 0),
    resolved: Number(summaryRow.resolved || 0),
    stopped: Number(summaryRow.stopped || 0),
    withErrors: Number(summaryRow.with_errors || 0),
  }

  const listParams = [...params, pageSize, (page - 1) * pageSize]
  const listRes = await db.query(
    `SELECT f.id, f.claim_id, f.job_id, f.marketplace_id, f.marketplace_claim_id, f.account_name, f.stage,
            f.is_active, f.stop_reason, f.status_at_last_check, f.last_checked_at, f.next_check_at,
            f.check_interval_hours, f.check_count, f.error_streak, f.last_error,
            ${LAST_STATUS_TEXT_SQL} AS last_status_text,
            f.created_at, f.updated_at,
            COALESCE(m.name, '') AS marketplace,
            COALESCE(NULLIF(c.sub_order_id_snapshot, ''), er.order_number, '') AS order_number,
            COALESCE(c.sub_order_id_snapshot, '') AS sub_order_id,
            COALESCE(NULLIF(c.awb_snapshot, ''), rs.scanned_tracking, '') AS awb,
            COALESCE(c.claim_amount, 0)::float AS claim_amount,
            COALESCE(c.approved_amount, 0)::float AS approved_amount,
            c.status AS claim_status, (COUNT(*) OVER())::int AS total_count
     FROM claim_automation_follow_ups f
     JOIN claims c ON c.id = f.claim_id
     LEFT JOIN marketplaces m ON m.id = c.marketplace_id
     LEFT JOIN receipt_scans rs ON rs.id = c.receipt_scan_id
     LEFT JOIN expected_returns er ON er.id = rs.expected_return_id
     WHERE ${where}
     -- Tracked tickets by next check, then finished ones newest first: a stopped row keeps its old due time, so by
     -- next_check_at the ticket that just finished would be last, past the desktop's page of 500.
     ORDER BY f.is_active DESC, CASE WHEN f.is_active THEN f.next_check_at END ASC, f.last_checked_at DESC NULLS LAST, f.id DESC
     LIMIT $${listParams.length - 1} OFFSET $${listParams.length}`,
    listParams,
  )

  const rows: FollowUpRow[] = listRes.rows.map((r) => ({
    id: Number(r.id),
    claimId: Number(r.claim_id),
    jobId: r.job_id === null || r.job_id === undefined ? null : Number(r.job_id),
    marketplaceId: r.marketplace_id === null || r.marketplace_id === undefined ? null : Number(r.marketplace_id),
    marketplace: String(r.marketplace || ""),
    accountName: String(r.account_name || ""),
    marketplaceClaimId: String(r.marketplace_claim_id || ""),
    orderNumber: String(r.order_number || ""),
    claimStatus: String(r.claim_status || ""),
    stage: String(r.stage || ""),
    isActive: Boolean(r.is_active),
    stopReason: String(r.stop_reason || ""),
    statusAtLastCheck: String(r.status_at_last_check || ""),
    lastStatusText: String(r.last_status_text || ""),
    lastCheckedAt: iso(r.last_checked_at),
    nextCheckAt: iso(r.next_check_at) || "",
    checkIntervalHours: Number(r.check_interval_hours || FOLLOW_UP_INTERVAL_HOURS),
    checkCount: Number(r.check_count || 0),
    errorStreak: Number(r.error_streak || 0),
    lastError: String(r.last_error || ""),
    createdAt: iso(r.created_at) || "",
    updatedAt: iso(r.updated_at) || "",
    subOrderId: String(r.sub_order_id || ""),
    awb: String(r.awb || ""),
    claimAmount: Number(r.claim_amount || 0),
    approvedAmount: Number(r.approved_amount || 0),
  }))

  return { rows, total: Number(listRes.rows[0]?.total_count || 0), summary }
}
