import type { ReactNode, RefObject } from "react"
import { Icon } from "../../ui"
import type { ObdCheck, ObdInfo } from "../../types"

export const OBD_TITLE = "OBD Issue Not Recorded"
export const OBD_MESSAGE =
  "Please verify that Open Box Delivery was completed and the correct issue was recorded. Your claim may be rejected if the issue was not recorded during OBD."

const OBD_REASON: Record<ObdCheck, string> = {
  not_applicable: "",
  verified: "",
  not_recorded: "The OBD remarks for this tracking ID record no issue.",
  unrecognized: "The OBD remarks for this tracking ID do not name an issue the bench recognises.",
  mismatch: "The OBD remarks for this tracking ID name a different issue from the one selected.",
}

// The OBD warning, shown before an OBD-checked issue is saved on a Flipkart return. The return can still be recorded
// for review; the server stores it as not OBD-verified.
export function ObdStep({ obd, check, selected }: { obd: ObdInfo | undefined; check: ObdCheck; selected: string[] }) {
  return (
    <div className="bench-step obd" role="alert">
      <p className="bench-step-lead">{OBD_MESSAGE}</p>
      <dl className="bench-step-facts">
        <div>
          <dt>OBD remarks in the Flipkart file</dt>
          <dd className="mono">{obd?.remarks || "Blank"}</dd>
        </div>
        <div>
          <dt>Issue selected</dt>
          <dd>{selected.join(", ") || "—"}</dd>
        </div>
        <div>
          <dt>Why this warning</dt>
          <dd>{OBD_REASON[check]}</dd>
        </div>
      </dl>
      <p className="bench-step-note">
        Recording it keeps the physical return for review. The claim is <b>not</b> marked OBD-verified.
      </p>
    </div>
  )
}

// Meesho flyer capture: the next barcode scanned fills this field and saves (ScanReturns routes it here).
export function FlyerStep({
  trackingId,
  value,
  error,
  inputRef,
  onChange,
  onSubmit,
}: {
  trackingId: string
  value: string
  error: string
  inputRef: RefObject<HTMLInputElement | null>
  onChange: (value: string) => void
  onSubmit: () => void
}) {
  return (
    <div className="bench-step flyer">
      <p className="bench-step-lead">
        Scan the Meesho flyer barcode. It is stored against <b className="mono">{trackingId}</b> for the claim.
      </p>
      <label className="bench-field">
        <span>Meesho flyer ID</span>
        <input
          ref={inputRef}
          autoFocus
          aria-label="Meesho flyer ID"
          value={value}
          maxLength={80}
          placeholder="Scan flyer barcode"
          autoComplete="off"
          onChange={(event) => onChange(event.target.value.toUpperCase())}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault()
              onSubmit()
            }
          }}
        />
      </label>
      {error && <p className="bench-field-error">{error}</p>}
    </div>
  )
}

// A failed save, inside whichever dialog was saving, so a second dialog never opens on top.
export function SaveFailure({ message, details, action }: { message: string; details: string[]; action?: ReactNode }) {
  return (
    <div className="bench-failure" role="alert">
      <Icon name="alert" size={18} />
      <div>
        <strong>Not saved — {message}</strong>
        {details.length > 0 && (
          <ul>
            {details.slice(0, 6).map((detail) => (
              <li key={detail}>{detail}</li>
            ))}
          </ul>
        )}
        <small>Nothing was lost: the scan key, items and issues are kept. Retry saves the same return once.</small>
      </div>
      {action}
    </div>
  )
}
