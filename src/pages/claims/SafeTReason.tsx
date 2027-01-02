import { useState } from "react"
import { api } from "../../api"
import { canEnterManualTicket } from "../../claim-tracking"
import type { ClaimDetail } from "../../types"

/** The reason and sub-reason an Amazon claim is filed under, changeable until it is filed. */
export function SafeTReason({ claim, canSave, onSaved }: { claim: ClaimDetail; canSave: boolean; onSaved: () => void }) {
  const [picked, setPicked] = useState<string>()
  const [condition, setCondition] = useState<string>()
  const [saving, setSaving] = useState(false)
  const [message, setMessage] = useState("")
  const [error, setError] = useState("")
  const reason = claim.safeTReason
  if (!reason) return null

  const value = picked ?? reason.subReason
  const observed = condition ?? reason.observedCondition
  const damaged = value.startsWith("ADMGD-")
  const locked = !canEnterManualTicket(claim.status) && claim.status !== "reclaim"
  const disabledTitle = locked
    ? "This claim is filed or being filed, so its reason cannot change."
    : !canSave
      ? "Only a supervisor or administrator can change the reason."
      : ""
  const blocked = disabledTitle
    || (picked === undefined && condition === undefined ? "Change the reason or the observed condition first." : "")
    || (!value ? "Choose a sub-reason." : "")
    || (damaged && !observed.trim() ? "Describe the observed condition." : "")

  const save = async () => {
    const choice = reason.options.find((option) => option.subReason === value)
    if (!window.confirm(`Claim #${claim.id}: the claim bot files it on Amazon as\n\n${choice?.reason}\n→ ${choice?.text}`)) return
    setSaving(true)
    setError("")
    setMessage("")
    try {
      const saved = await api<{ queued: boolean }>(`/api/claims/${claim.id}/safet-reason`, {
        method: "POST",
        body: JSON.stringify({ subReason: value, observedCondition: observed }),
      })
      setPicked(undefined)
      setCondition(undefined)
      setMessage(saved.queued ? "Saved. The claim is queued for the claim bot." : "Saved. If the claim bot had stopped, use Retry Automation below.")
      onSaved()
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to save the reason.")
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="claim-detail-card">
      <h4>🏷️ Amazon reason and sub-reason</h4>
      <div style={{ display: "grid", gap: 8 }}>
        <select
          aria-label="Amazon reason and sub-reason"
          value={value}
          disabled={Boolean(disabledTitle) || saving}
          title={disabledTitle}
          onChange={(e) => setPicked(e.target.value)}
        >
          {!value && <option value="">Choose a sub-reason</option>}
          {[...new Set(reason.options.map((option) => option.reason))].map((group) => (
            <optgroup key={group} label={group}>
              {reason.options.filter((option) => option.reason === group).map((option) => (
                <option key={option.subReason} value={option.subReason}>{option.text}</option>
              ))}
            </optgroup>
          ))}
        </select>
        {damaged && (
          <textarea
            aria-label="Observed condition"
            placeholder="What the returned item looks like. This goes into the claim text."
            maxLength={300}
            rows={2}
            value={observed}
            disabled={Boolean(disabledTitle) || saving}
            title={disabledTitle}
            onChange={(e) => setCondition(e.target.value)}
          />
        )}
        <div style={{ display: "flex", gap: 12, alignItems: "center", flexWrap: "wrap" }}>
          <button type="button" className="btn primary" disabled={Boolean(blocked) || saving} title={blocked || "Save the reason the claim is filed under"} onClick={() => void save()}>
            {saving ? "Saving…" : "Save reason"}
          </button>
          {message && <span role="status" style={{ fontSize: 13, color: "#065f46" }}>{message}</span>}
          {error && <span className="form-error" role="alert">{error}</span>}
        </div>
      </div>
    </div>
  )
}
