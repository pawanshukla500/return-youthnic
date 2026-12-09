import type { FollowUpsSummary, JobRow, PanelStatus, StatusSnapshot } from '../../types/engine'
import { whenText } from '../FollowUps'

/**
 * Pure dashboard derivations — no DOM, no React. Kept side-effect free so the
 * co-located node:test suite (Dashboard.test.ts) can exercise them directly.
 * Behaviour mirrors the legacy engine dashboard in
 * desktop-agent/src/desktop-app-server.ts (renderOverall ~line 2019,
 * KPI counters ~line 2087) unless a deviation is called out in a comment.
 */

/* ------------------------------------------------------------------ */
/* Job stage KPIs                                                       */
/* ------------------------------------------------------------------ */

export const IN_PROGRESS_STAGES = ['downloading_media', 'opening_portal', 'filling_form', 'submitting'] as const
export const ACTION_REQUIRED_STAGES = ['manual_intervention_required', 'failed', 'prepared'] as const

export type JobStageCounts = {
  total: number
  completed: number
  queued: number
  inProgress: number
  actionRequired: number
}

/**
 * Buckets the job list into the five dashboard KPI counters.
 * Tolerates a missing list (initial load) so a slow poll can never white-screen the page.
 */
export function countJobStages(rows: readonly JobRow[] | null | undefined): JobStageCounts {
  const safe = rows ?? []
  const counts: JobStageCounts = { total: safe.length, completed: 0, queued: 0, inProgress: 0, actionRequired: 0 }
  for (const row of safe) {
    if (row.stage === 'completed') counts.completed += 1
    else if (row.stage === 'queued') counts.queued += 1
    else if ((IN_PROGRESS_STAGES as readonly string[]).includes(row.stage)) counts.inProgress += 1
    else if ((ACTION_REQUIRED_STAGES as readonly string[]).includes(row.stage)) counts.actionRequired += 1
  }
  return counts
}

/* ------------------------------------------------------------------ */
/* Overall status headline                                              */
/* ------------------------------------------------------------------ */

export type OverallStatusState = 'checking' | 'signed-out' | 'action-required' | 'all-green'

export type OverallStatus = {
  state: OverallStatusState
  title: string
  detail: string
  reasons: string[]
}

/**
 * Derives the one headline the dashboard leads with.
 *
 * Deviation from the legacy dashboard (kept deliberately, per mission spec):
 * only ASSISTED panels without a saved session count as "unconnected".
 * The old dashboard counted every session-less panel, including automated ones.
 */
/**
 * `undefined` means the value is still loading (no verdict yet); `null` means
 * the poll failed (that becomes an "Action required" reason, as in the legacy
 * dashboard). Only ASSISTED panels without a saved session count as
 * "unconnected" — the old dashboard counted every session-less panel,
 * including automated ones.
 */
export function deriveOverallStatus(input: {
  status: StatusSnapshot | null
  panels: PanelStatus[] | null | undefined
  followUpSummary: FollowUpsSummary | null | undefined
}): OverallStatus {
  const { status, panels, followUpSummary } = input
  if (!status || panels === undefined) {
    return {
      state: 'checking',
      title: 'Checking status…',
      detail: 'Reading panel sessions, the bot state, and ticket follow-ups.',
      reasons: [],
    }
  }
  if (!status.signedIn) {
    return {
      state: 'signed-out',
      title: 'Waiting for sign-in',
      detail: 'Sign in to start the 24/7 claim bot.',
      reasons: [],
    }
  }

  const panelList = panels ?? []
  const reasons: string[] = []
  if (!status.isRunning) reasons.push('the bot is paused')

  const unconnectedAssisted = panelList.filter((panel) => !panel.automated && !panel.sessionSavedAt)
  if (unconnectedAssisted.length) {
    reasons.push(`connect ${unconnectedAssisted.length} panel(s): ${unconnectedAssisted.map((panel) => panel.name).join(', ')}`)
  }

  const needsYou = panelList.filter((panel) => panel.state === 'manual_action')
  if (needsYou.length) {
    reasons.push(`${needsYou.map((panel) => panel.name).join(', ')} need(s) you in the supplier browser`)
  }

  const cooling = panelList.filter((panel) => panel.state === 'cooldown')
  if (cooling.length) {
    reasons.push(`${cooling.map((panel) => panel.name).join(', ')} stopped after repeated failures`)
  }

  if (followUpSummary === null) {
    reasons.push('ticket follow-ups could not be loaded')
  } else if (followUpSummary && followUpSummary.withErrors > 0) {
    reasons.push(`${followUpSummary.withErrors} ticket check(s) failing`)
  }

  if (panels === null) reasons.push('panel status could not be loaded')

  if (reasons.length) {
    return {
      state: 'action-required',
      title: 'Action required',
      detail: `Please ${reasons.join(' · ')}.`,
      reasons,
    }
  }

  // reasons empty ⇒ the summary loaded (a missing one would itself be a reason)
  const summary = followUpSummary ?? { active: 0, due: 0, resolved: 0, withErrors: 0 }
  return {
    state: 'all-green',
    title: 'All panels green',
    detail:
      `Every panel is connected and the bot is ${status.isRunning ? 'running' : 'ready'}. ` +
      (followUpSummary === undefined
        ? 'Updating follow-up status…'
        : `${summary.active || 0} ticket(s) being followed up${summary.due ? `, ${summary.due} due now` : ''}.`),
    reasons: [],
  }
}

/* ------------------------------------------------------------------ */
/* Per-panel chips                                                      */
/* ------------------------------------------------------------------ */

export type PanelChipTone = 'green' | 'amber' | 'blue'

export type PanelChip = {
  key: string
  name: string
  tone: PanelChipTone
  text: string
  /** Hover text: when the session was last checked or saved, or what to do. */
  title?: string
}

/** A saved session counts as signed in only when a real check confirmed it within this window. */
export const SESSION_FRESH_MS = 24 * 60 * 60_000

export type SessionState = 'signed-in' | 'signed-out' | 'not-checked' | 'not-set-up'

/**
 * The session half of a panel's status, shared with Settings and the web chip rule: a marker alone no longer means
 * signed in. Older engines send no check fields, which reads as never checked.
 */
export function sessionState(
  entry: { sessionSavedAt: string | null; sessionCheckedAt?: string | null; sessionValid?: boolean | null },
  now: number = Date.now(),
): SessionState {
  if (entry.sessionValid === false) return 'signed-out'
  const checkedAt = entry.sessionCheckedAt ? Date.parse(entry.sessionCheckedAt) : Number.NaN
  if (entry.sessionValid === true && now - checkedAt < SESSION_FRESH_MS) return 'signed-in'
  return entry.sessionSavedAt ? 'not-checked' : 'not-set-up'
}

/** Runtime state first (needs sign-in, needs you, cooling down, working), then the checked session. */
export function derivePanelChips(panels: PanelStatus[], now: number = Date.now()): PanelChip[] {
  return panels.map((panel) => {
    const chip = (tone: PanelChipTone, text: string, title?: string): PanelChip =>
      title ? { key: panel.key, name: panel.name, tone, text, title } : { key: panel.key, name: panel.name, tone, text }
    const session = sessionState(panel, now)
    if (panel.reloginRequired) return chip('amber', 'Needs sign-in', `Log in to ${panel.name} in the Browsers tab.`)
    if (session === 'signed-out') {
      return chip('amber', 'Signed out', panel.automated ? 'The bot signs in again on its next claim.' : `Sign in to ${panel.name} again in the Browsers tab.`)
    }
    if (session === 'not-set-up') return chip('amber', 'Connect')
    if (panel.state === 'manual_action') return chip('amber', 'Needs you')
    if (panel.state === 'cooldown') return chip('amber', 'Cooling down')
    if (panel.state !== 'idle') return chip('blue', 'Working')
    if (session === 'signed-in') return chip('green', 'Ready', `Signed in · checked ${whenText(panel.sessionCheckedAt, now)}`)
    return chip('amber', 'Not checked', `Session saved ${formatEngineTime(panel.sessionSavedAt)}; not checked in the last 24 hours.`)
  })
}

/* ------------------------------------------------------------------ */
/* Small formatters                                                     */
/* ------------------------------------------------------------------ */

/** ISO strings render localized; already-human strings (e.g. a bare en-IN time) pass through. */
export function formatEngineTime(value: string | null | undefined): string {
  const trimmed = (value ?? '').trim()
  if (!trimmed) return '—'
  const parsed = new Date(trimmed)
  if (!Number.isNaN(parsed.getTime())) return parsed.toLocaleString()
  return trimmed
}

/** '2026-11-04T10:20:30.123Z' → '10:20:30'; anything else passes through unchanged. */
export function formatLogTime(timestamp: string): string {
  const trimmed = (timestamp ?? '').trim()
  if (!trimmed) return ''
  const timePart = trimmed.split('T')[1]
  if (timePart) return (timePart.split('.')[0] ?? trimmed) || trimmed
  return trimmed
}

export type LogLevel = 'debug' | 'info' | 'warn' | 'error'

const KNOWN_LEVELS: readonly string[] = ['debug', 'info', 'warn', 'error']

export function normalizeLogLevel(level: string): LogLevel {
  return KNOWN_LEVELS.includes(level) ? (level as LogLevel) : 'info'
}
