import { type MutableRefObject, type RefObject, useEffect, useState } from "react"
import { Icon } from "../../ui"
import type { IssueCategory, LookupCandidate, LookupItem, ObdCheck, ObdInfo, SubIssue } from "../../types"
import { chipLabel, themeStyle } from "./issue-themes"
import type { LineForm } from "./scan-logic"
import { ScanDialog } from "./ScanDialog"
import { FlyerStep, OBD_TITLE, ObdStep, SaveFailure } from "./steps"

// Several accounts hold this tracking ID. Nothing is chosen for the scanner.
export function ChooseShipmentDialog({
  trackingId,
  candidates,
  onChoose,
  onCancel,
}: {
  trackingId: string
  candidates: LookupCandidate[]
  onChoose: (candidate: LookupCandidate) => void
  onCancel: () => void
}) {
  return (
    <ScanDialog
      tone="info"
      icon="search"
      eyebrow="More than one match"
      title={`Choose the account for ${trackingId}`}
      subtitle="The same tracking ID is in more than one account. Pick the one that matches the parcel label."
      onClose={onCancel}
      closeLabel="Cancel and scan the next parcel"
      footer={
        <div className="bench-foot-actions">
          <button type="button" className="bench-btn" onClick={onCancel}>
            Cancel
          </button>
        </div>
      }
    >
      <div className="bench-choices">
        {candidates.map((candidate) => (
          <div key={`${candidate.accountId}-${candidate.shipmentId ?? "history"}`} className="bench-choice">
            <div>
              <strong>{candidate.accountName}</strong>
              <span className="mono">
                Order {candidate.orderId || "—"} · {candidate.itemCount} item{candidate.itemCount === 1 ? "" : "s"}
              </span>
            </div>
            {candidate.alreadyReceived ? (
              <span className="bench-pill danger">
                Already received {candidate.receivedAt} by {candidate.scannedBy}
              </span>
            ) : candidate.shipmentId !== null ? (
              <button type="button" className="bench-btn primary" onClick={() => onChoose(candidate)}>
                Use {candidate.accountName}
              </button>
            ) : (
              <span className="bench-pill" title="This account has no active return for this tracking ID">
                Not available
              </span>
            )}
          </div>
        ))}
      </div>
    </ScanDialog>
  )
}

// Details for one issue on a single-item return: what is missing, a ticket, a note. Opened when the category needs it,
// or from "Issue details" after a one-tap issue.
export function IssueDetailDialog({
  item,
  category,
  line,
  subIssues,
  notes,
  saving,
  saveRef,
  onSave,
  onCancel,
  claimNote = true,
}: {
  item: Pick<LookupItem, "marketplaceSku" | "productName">
  category: IssueCategory
  line: LineForm
  subIssues: SubIssue[]
  notes: string
  saving: boolean
  // Holds this dialog's save while every required field is filled, so the next parcel's scan can save it.
  saveRef: MutableRefObject<(() => void) | null>
  onSave: (next: LineForm, notes: string) => void
  onCancel: () => void
  // Recall Scan files no claims, so it has no note for the claim team.
  claimNote?: boolean
}) {
  const issue = line.issues.find((entry) => entry.categoryCode === category.code)
  const [subIssueId, setSubIssueId] = useState(issue?.subIssueId ?? "")
  const [ticketCode, setTicketCode] = useState(issue?.ticketCode ?? "")
  const [issueNotes, setIssueNotes] = useState(issue?.notes ?? "")
  const [claimNotes, setClaimNotes] = useState(notes)
  const choices = subIssues.filter((sub) => sub.categoryCode === category.code)
  const missingSub = category.requiresSubIssue && !subIssueId
  const missingTicket = category.requiresTicket && !ticketCode.trim()
  const ready = !missingSub && !missingTicket && !saving
  const save = () => {
    if (!ready) return
    onSave(
      { ...line, issues: line.issues.map((entry) => (entry.categoryCode === category.code ? { ...entry, subIssueId, ticketCode, notes: issueNotes } : entry)) },
      claimNotes,
    )
  }
  useEffect(() => {
    saveRef.current = ready ? save : null
    return () => {
      saveRef.current = null
    }
  })
  return (
    <ScanDialog
      tone="warning"
      icon="alert"
      eyebrow={chipLabel(category)}
      title={<span className="mono">{item.marketplaceSku || "This item"}</span>}
      subtitle={item.productName}
      onClose={saving ? undefined : onCancel}
      footer={
        <>
          <span className="bench-foot-msg warn">{missingSub ? "Choose what is missing." : missingTicket ? `${category.label} needs a ticket ID.` : ""}</span>
          <div className="bench-foot-actions">
            <button type="button" className="bench-btn" onClick={onCancel} disabled={saving}>
              Cancel
            </button>
            <button type="button" className="bench-btn primary" onClick={save} disabled={!ready} title={ready ? "Save this issue" : "Complete the fields first"}>
              {saving ? "Saving…" : "Save issue"}
            </button>
          </div>
        </>
      }
    >
      <div className="bench-issue-detail" style={themeStyle(category.code)}>
        {category.allowsSubIssue && (
          <div className="bench-field">
            <span>{category.requiresSubIssue ? "What is missing" : "Detail"}</span>
            <div className="bench-chip-grid" role="group" aria-label={category.requiresSubIssue ? "What is missing" : "Detail"}>
              {choices.map((sub) => (
                <button key={sub.id} type="button" aria-pressed={subIssueId === String(sub.id)} onClick={() => setSubIssueId(String(sub.id))}>
                  {sub.label}
                </button>
              ))}
              {choices.length === 0 && <span className="bench-tray-hint">No choices are active. An administrator adds them in Admin.</span>}
            </div>
          </div>
        )}
        {category.requiresTicket && (
          <label className="bench-field">
            <span>Ticket ID</span>
            <input value={ticketCode} maxLength={60} placeholder="From the claim system" onChange={(event) => setTicketCode(event.target.value)} />
          </label>
        )}
        <label className="bench-field">
          <span>Note on this issue</span>
          <input value={issueNotes} maxLength={500} placeholder="Optional" onChange={(event) => setIssueNotes(event.target.value)} />
        </label>
        {claimNote && (
          <label className="bench-field">
            <span>Note for the claim team</span>
            <input
              value={claimNotes}
              maxLength={500}
              placeholder="Optional"
              onChange={(event) => setClaimNotes(event.target.value)}
            />
          </label>
        )}
      </div>
    </ScanDialog>
  )
}

export function ObdDialog({
  obd,
  check,
  selected,
  saving,
  onRecord,
  onCancel,
}: {
  obd: ObdInfo | undefined
  check: ObdCheck
  selected: string[]
  saving: boolean
  onRecord: () => void
  onCancel: () => void
}) {
  return (
    <ScanDialog
      tone="warning"
      icon="alert"
      eyebrow="Flipkart Open Box Delivery"
      title={OBD_TITLE}
      onClose={saving ? undefined : onCancel}
      closeLabel="Go back without recording the issue"
      footer={
        <div className="bench-foot-actions">
          <button type="button" className="bench-btn" onClick={onCancel} disabled={saving}>
            Go back
          </button>
          <button type="button" className="bench-btn warning" onClick={onRecord} disabled={saving}>
            {saving ? "Saving…" : "Record for review"}
          </button>
        </div>
      }
    >
      <ObdStep obd={obd} check={check} selected={selected} />
    </ScanDialog>
  )
}

export function FlyerDialog({
  trackingId,
  value,
  error,
  saving,
  inputRef,
  onChange,
  onSubmit,
  onUnavailable,
  onCancel,
}: {
  trackingId: string
  value: string
  error: string
  saving: boolean
  inputRef: RefObject<HTMLInputElement | null>
  onChange: (value: string) => void
  onSubmit: () => void
  onUnavailable: () => void
  onCancel: () => void
}) {
  return (
    <ScanDialog
      tone="info"
      icon="scan"
      eyebrow="Meesho issue return"
      title="Scan the Meesho flyer"
      onClose={saving ? undefined : onCancel}
      closeLabel="Go back without recording the issue"
      footer={
        <div className="bench-foot-actions">
          <button type="button" className="bench-btn" onClick={onCancel} disabled={saving}>
            Go back
          </button>
          <button type="button" className="bench-btn" onClick={onUnavailable} disabled={saving}>
            Flyer unavailable
          </button>
          <button type="button" className="bench-btn primary" onClick={onSubmit} disabled={saving}>
            {saving ? "Saving…" : "Save with flyer"}
          </button>
        </div>
      }
    >
      <FlyerStep trackingId={trackingId} value={value} error={error} inputRef={inputRef} onChange={onChange} onSubmit={onSubmit} />
    </ScanDialog>
  )
}

export function ImageDialog({ src, alt, onClose }: { src: string; alt: string; onClose: () => void }) {
  const [zoomed, setZoomed] = useState(false)
  const [origin, setOrigin] = useState("50% 50%")
  return (
    <ScanDialog size="lg" icon="search" title="Product photo" subtitle={alt} onClose={onClose}>
      <button
        type="button"
        className={`bench-photo-full${zoomed ? " zoomed" : ""}`}
        onClick={(event) => {
          const box = event.currentTarget.getBoundingClientRect()
          setOrigin(`${((event.clientX - box.left) / box.width) * 100}% ${((event.clientY - box.top) / box.height) * 100}%`)
          setZoomed((value) => !value)
        }}
        onMouseMove={(event) => {
          if (!zoomed) return
          const box = event.currentTarget.getBoundingClientRect()
          setOrigin(`${((event.clientX - box.left) / box.width) * 100}% ${((event.clientY - box.top) / box.height) * 100}%`)
        }}
        aria-label={zoomed ? "Zoom out" : "Zoom in"}
      >
        <img src={src} alt={alt} style={{ transform: zoomed ? "scale(2.4)" : undefined, transformOrigin: origin }} />
      </button>
    </ScanDialog>
  )
}

// A save that failed outside any other dialog (the single-item auto-save or a one-tap issue).
export function SaveErrorDialog({
  trackingId,
  message,
  details,
  saving,
  queued,
  alreadySaved,
  onRetry,
  onDiscard,
}: {
  trackingId: string
  message: string
  details: string[]
  saving: boolean
  queued: number
  // True when the parcel is saved and only the issue change failed: discarding keeps the saved return as it is.
  alreadySaved: boolean
  onRetry: () => void
  onDiscard: () => void
}) {
  return (
    <ScanDialog
      tone="danger"
      icon="alert"
      eyebrow={alreadySaved ? "Issue change not saved" : "Not saved"}
      title={<span className="mono">{trackingId}</span>}
      subtitle={queued ? `${queued} scanned parcel${queued === 1 ? "" : "s"} waiting. They continue after this one.` : undefined}
      footer={
        <div className="bench-foot-actions">
          <button
            type="button"
            className="bench-btn"
            onClick={onDiscard}
            disabled={saving}
            title={alreadySaved ? "Keep the return as it is saved now" : "Leave this parcel unsaved and go on"}
          >
            {alreadySaved ? "Keep as saved" : "Set aside, scan next"}
          </button>
          <button type="button" className="bench-btn danger" onClick={onRetry} disabled={saving}>
            <Icon name="alert" size={15} /> {saving ? "Saving…" : "Retry save (Enter)"}
          </button>
        </div>
      }
    >
      <SaveFailure message={message} details={details} />
    </ScanDialog>
  )
}
