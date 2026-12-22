import { useState } from "react"
import { api } from "../api"
import type { RegisterTicket } from "../types"
import { Badge } from "../ui"
import { ticketStatusTone } from "../register-view"

// Edits one ticket's status in the register grid. It uses the same audited endpoint as the record view
// (PATCH /api/tickets/:id/status), so the server still checks the role and the account and writes the history.
// Rejecting a ticket needs a reason, so choosing Rejected opens a reason box instead of saving at once.
export function InlineTicketStatus({
  ticket,
  statuses,
  onSaved,
}: {
  ticket: RegisterTicket
  statuses: string[]
  onSaved: () => void
}) {
  const [pending, setPending] = useState<string | null>(null)
  const [reason, setReason] = useState("")
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState("")

  const save = async (status: string, why: string) => {
    setBusy(true)
    setMessage("")
    try {
      await api(`/api/tickets/${ticket.id}/status`, {
        method: "PATCH",
        body: JSON.stringify({ status, reason: why }),
      })
      setPending(null)
      setReason("")
      onSaved()
    } catch (err) {
      setMessage(err instanceof Error ? err.message : "The ticket was not saved.")
    } finally {
      setBusy(false)
    }
  }

  const choose = (status: string) => {
    setMessage("")
    if (status === ticket.status) {
      setPending(null)
      return
    }
    if (status === "Rejected") {
      setPending(status)
      return
    }
    setPending(null)
    void save(status, "")
  }

  // The record view has its own editor below the fields, so there it shows the badge only.
  if (statuses.length === 0) return <Badge tone={ticketStatusTone(ticket.status)}>{ticket.status}</Badge>

  return (
    <div className="grid-ticket" data-copy={ticket.status}>
      <Badge tone={ticketStatusTone(ticket.status)}>{ticket.status}</Badge>
      <select
        aria-label={`Change status of ${ticket.code}`}
        title="Change this ticket's status. The change is saved to the ticket history."
        value={pending ?? ticket.status}
        disabled={busy}
        onChange={(event) => choose(event.target.value)}
        onMouseDown={(event) => event.stopPropagation()}
      >
        {statuses.map((name) => (
          <option key={name}>{name}</option>
        ))}
      </select>
      {pending === "Rejected" && (
        <div className="grid-ticket-reason" onMouseDown={(event) => event.stopPropagation()}>
          <input
            aria-label={`Rejection reason for ${ticket.code}`}
            placeholder="Reason (required)"
            maxLength={500}
            value={reason}
            onChange={(event) => setReason(event.target.value)}
            autoFocus
          />
          <button
            className="btn primary"
            disabled={busy || !reason.trim()}
            onClick={() => void save("Rejected", reason.trim())}
          >
            Save
          </button>
          <button className="btn secondary" disabled={busy} onClick={() => setPending(null)}>
            Cancel
          </button>
        </div>
      )}
      {busy && <small>Saving…</small>}
      {message && <small className="form-error">{message}</small>}
    </div>
  )
}
