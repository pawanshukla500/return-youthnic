import { useEffect, useState } from "react"
import { api } from "./api"
import type { AutomationAgent, AutomationPanelStatus } from "./types"

const POLL_MS = 60_000
const SNOOZE_MS = 4 * 60 * 60 * 1000
const SNOOZE_KEY = "returnapp.portalLoginSnooze"

export type LoginSnooze = { until: number; keys: string[] }

/**
 * The marketplaces the working claim desktop found signed out. An offline PC's last heartbeat is stale, so it says
 * nothing; a panel never set up (no session was ever saved or checked) is not a sign-out.
 */
export function signedOutPanels(agents: AutomationAgent[]): { agentName: string; panels: AutomationPanelStatus[] } {
  const online = agents.filter((agent) => agent.status !== "offline")
  const agent = online.find((a) => a.active) ?? online[0]
  const panels = (agent?.currentTaskInfo?.panels ?? []).filter((p) => p.reloginRequired || p.sessionValid === false)
  return { agentName: agent?.agentName ?? "", panels }
}

/** "Remind me later" hides the pop-up for a while; a marketplace that signs out after it brings it back at once. */
export function loginAlertDue(keys: string[], snooze: LoginSnooze | null, now: number): boolean {
  if (keys.length === 0) return false
  return !snooze || now >= snooze.until || keys.some((key) => !snooze.keys.includes(key))
}

/** A snoozed marketplace that has signed back in is forgotten, so its next sign-out is asked about at once. */
export function forgetSignedIn(snooze: LoginSnooze | null, signedOut: string[]): LoginSnooze | null {
  if (!snooze || snooze.keys.every((key) => signedOut.includes(key))) return snooze
  return { until: snooze.until, keys: snooze.keys.filter((key) => signedOut.includes(key)) }
}

function readSnooze(): LoginSnooze | null {
  try {
    const value = JSON.parse(window.localStorage.getItem(SNOOZE_KEY) || "null") as LoginSnooze | null
    return value && Array.isArray(value.keys) ? value : null
  } catch {
    return null
  }
}

/** Asks a supervisor or an Admin to sign the claim desktop back in when a marketplace has logged it out. */
export function PortalLoginAlert() {
  const [state, setState] = useState(() => signedOutPanels([]))
  const [snooze, setSnooze] = useState(readSnooze)

  useEffect(() => {
    let live = true
    const load = () => {
      api<{ agents: AutomationAgent[] }>("/api/automation/agents")
        .then((data) => {
          if (!live) return
          const next = signedOutPanels(data.agents ?? [])
          setState(next)
          // Only an online PC says who is signed in again.
          if (next.agentName) setSnooze((current) => forgetSignedIn(current, next.panels.map((p) => p.key)))
        })
        // The page the user is on reports a lost connection; this only asks when it knows a panel is signed out.
        .catch(() => undefined)
    }
    load()
    const timer = window.setInterval(load, POLL_MS)
    return () => {
      live = false
      window.clearInterval(timer)
    }
  }, [])

  useEffect(() => {
    try {
      if (snooze) window.localStorage.setItem(SNOOZE_KEY, JSON.stringify(snooze))
    } catch {
      // Private mode: the pop-up stays closed until the page is reloaded.
    }
  }, [snooze])

  const keys = state.panels.map((p) => p.key)
  if (!loginAlertDue(keys, snooze, Date.now())) return null

  const names = state.panels.map((p) => p.name).join(", ")

  // Not a modal: it arrives on a timer, so it must not take the focus from what the person is typing.
  return (
    <div className="portal-login-alert" role="alert">
      <strong>Please sign in to {names}</strong>
      <p>
        The claim desktop {state.agentName} is signed out, so claims and ticket checks for these wait. On that PC, open
        the Return App, go to <b>Browsers</b>, choose the marketplace and log in.
      </p>
      <ul>
        {state.panels.map((panel) => (
          <li key={panel.key}>{panel.name}: {panel.reloginRequired ? "needs a person (code, captcha or password)" : "signed out"}</li>
        ))}
      </ul>
      <button className="btn secondary small" onClick={() => setSnooze({ until: Date.now() + SNOOZE_MS, keys })}>Remind me later</button>
    </div>
  )
}
