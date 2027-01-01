// Claims > Overview: which department made the mistake behind each rejection, and whether it has been dealt with. The
// department comes from the rejection reason (server/claim-rejections.ts); a supervisor or administrator can correct it,
// add a note and mark it resolved (PATCH /api/claims/mistakes).
import { useEffect, useRef, useState } from "react"
import { isSupervisorOrAdminUser } from "../../access"
import { api } from "../../api"
import type { ClaimAnalytics, ClaimRejection } from "../../types"
import { DataTable, MarketplaceBadge } from "../../ui"
import { useWorkspace } from "../../workspace"
import { DEPARTMENTS, formatCount, formatDay, formatInr } from "./overview-logic"

const PAGE = 25
const STATUSES = [
  { key: "open", label: "To check" },
  { key: "resolved", label: "Resolved" },
  { key: "all", label: "All" },
] as const

const keyOf = (c: ClaimRejection) => `${c.claimId ?? "ticket"}:${c.scanId ?? ""}:${c.ticket}`
// Each row's controls are named after its return, so a screen reader can tell them apart.
const nameOf = (c: ClaimRejection) => c.orderId || c.awb || `${c.marketplace} claim ${c.claimId ?? c.ticket}`

export function MistakesPanel({ data, onSaved }: { data: ClaimAnalytics; onSaved: () => Promise<void> }) {
  const { user } = useWorkspace()
  const canEdit = isSupervisorOrAdminUser(user)
  const [department, setDepartment] = useState("")
  const [status, setStatus] = useState<(typeof STATUSES)[number]["key"]>("open")
  const [shown, setShown] = useState(PAGE)
  const [notes, setNotes] = useState<Record<string, string>>({})
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState("")
  const used = useRef<HTMLElement | null>(null)
  const count = useRef<HTMLSpanElement>(null)

  // Disabling the controls while saving drops keyboard focus: give it back, or to the count when the row left the list.
  useEffect(() => {
    if (saving || !used.current) return
    ;(used.current.isConnected ? used.current : count.current)?.focus()
    used.current = null
  }, [saving])

  if (!data.rejectedClaims.length) return null

  const matching = data.rejectedClaims.filter(
    (c) => (!department || c.department === department) && (status === "all" || c.resolved === (status === "resolved")),
  )
  const why = canEdit ? undefined : "Only a supervisor or administrator can change this."

  // Saving waits for the reload, so a second change never sends the values from before the first one.
  const save = async (claim: ClaimRejection, change: { department?: string; resolved?: boolean }) => {
    used.current = document.activeElement as HTMLElement | null
    setSaving(true)
    try {
      await api("/api/claims/mistakes", {
        method: "PATCH",
        body: JSON.stringify({
          claimId: claim.claimId,
          scanId: claim.scanId,
          department: claim.department,
          resolved: claim.resolved,
          note: notes[keyOf(claim)] ?? claim.note,
          ...change,
        }),
      })
      setError("")
      await onSaved()
      // The saved value now comes from the server; a kept draft would overwrite a note someone else writes later.
      setNotes(({ [keyOf(claim)]: _sent, ...others }) => others)
    } catch (err) {
      setError(err instanceof Error ? err.message : "The change was not saved.")
    } finally {
      setSaving(false)
    }
  }

  const pick = (next: string) => {
    setDepartment(next)
    setShown(PAGE)
  }

  return (
    <section className="panel ov-panel">
      <div className="panel-head">
        <div>
          <h2>Mistakes by department</h2>
          <p>Who has to check each rejection of this period. The department comes from the rejection reason; change it if it is wrong.</p>
        </div>
      </div>
      <DataTable
        columns={[
          {
            key: "department",
            header: "Department",
            render: (d) => (
              <button type="button" className="ov-link" aria-pressed={department === d.department} onClick={() => pick(department === d.department ? "" : d.department)}>
                {d.department}
              </button>
            ),
          },
          { key: "count", header: "Rejected", render: (d) => formatCount(d.count) },
          { key: "value", header: "Value", render: (d) => formatInr(d.value) },
          { key: "open", header: "To check", render: (d) => <strong>{formatCount(d.open)}</strong> },
          { key: "resolved", header: "Resolved", render: (d) => formatCount(d.resolved) },
          { key: "reasons", header: "Main reasons", render: (d) => d.reasons.slice(0, 2).map((r) => `${r.reason} (${r.count})`).join(", ") },
        ]}
        rows={data.departments}
        rowKey={(d) => d.department}
      />
      <div className="ov-filters ov-mistake-filters">
        <select aria-label="Department" value={department} onChange={(e) => pick(e.target.value)}>
          <option value="">All departments</option>
          {DEPARTMENTS.map((name) => (
            <option key={name} value={name}>{name}</option>
          ))}
        </select>
        <div className="ov-toggle" role="group" aria-label="Checked or not">
          {STATUSES.map((s) => (
            <button key={s.key} type="button" className={status === s.key ? "active" : ""} aria-pressed={status === s.key} onClick={() => { setStatus(s.key); setShown(PAGE) }}>
              {s.label}
            </button>
          ))}
        </div>
        <span className="ov-note" ref={count} tabIndex={-1}>{formatCount(matching.length)} of {formatCount(data.rejectedClaims.length)} rejected claims</span>
      </div>
      {error && <div className="form-error" role="alert">{error}</div>}
      <DataTable
        columns={[
          { key: "day", header: "Rejected", render: (c) => formatDay(c.day) },
          {
            key: "return",
            header: "Return",
            render: (c) => (
              <span className="ov-money">
                <MarketplaceBadge name={c.marketplace} />
                <small>{c.orderId || c.awb || "—"}</small>
                <small>{formatInr(c.value)}</small>
              </span>
            ),
          },
          {
            key: "reason",
            header: "Why it was rejected",
            render: (c) => (
              <span className="ov-money ov-why">
                <strong>{c.reason}</strong>
                {c.text && <small>{c.text}</small>}
              </span>
            ),
          },
          {
            key: "department",
            header: "Department",
            render: (c) => (
              <select aria-label={`Department for ${nameOf(c)}`} value={c.department} disabled={!canEdit || saving} title={why}
                onChange={(e) => void save(c, { department: e.target.value })}>
                {DEPARTMENTS.map((name) => (
                  <option key={name} value={name}>{name}</option>
                ))}
              </select>
            ),
          },
          {
            key: "check",
            header: "Check",
            render: (c) => (
              <span className="ov-check">
                <input aria-label={`Note for ${nameOf(c)}`} placeholder="What was done" maxLength={500} disabled={!canEdit || saving} title={why}
                  value={notes[keyOf(c)] ?? c.note} onChange={(e) => setNotes((n) => ({ ...n, [keyOf(c)]: e.target.value }))} />
                {notes[keyOf(c)] !== undefined && notes[keyOf(c)] !== c.note && (
                  <button type="button" className="btn secondary" aria-label={`Save note for ${nameOf(c)}`} disabled={saving} onClick={() => void save(c, {})}>
                    Save note
                  </button>
                )}
                <button type="button" className={c.resolved ? "btn secondary" : "btn primary"} disabled={!canEdit || saving} title={why}
                  aria-label={`${c.resolved ? "Reopen" : "Mark resolved"} for ${nameOf(c)}`}
                  onClick={() => void save(c, { resolved: !c.resolved })}>
                  {c.resolved ? "Reopen" : "Mark resolved"}
                </button>
              </span>
            ),
          },
        ]}
        rows={matching.slice(0, shown)}
        rowKey={keyOf}
        empty={status === "open" ? "Nothing left to check here." : "No rejected claims match."}
      />
      {matching.length > shown && (
        <p className="ov-note">
          <button type="button" className="btn secondary" onClick={() => setShown(shown + PAGE)}>
            Show {Math.min(PAGE, matching.length - shown)} more
          </button>
        </p>
      )}
    </section>
  )
}
