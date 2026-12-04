import { Icon } from "../../ui"
import type { IssueCategory, LookupShipment } from "../../types"
import { chipLabel, orderedCategories, themeStyle } from "./issue-themes"
import { type LineForm, needsVerification } from "./scan-logic"

// The bench's bottom bar: every issue button for a single-item return (one tap records it against the saved scan), or
// the verification button for a multi-item return, plus the actions that apply right now. Always visible.
export function IssueTray({
  categories,
  shipment,
  line,
  saved,
  busy,
  paused,
  queued,
  onTap,
  onDetails,
  onEditVerification,
  onNext,
}: {
  categories: IssueCategory[]
  shipment: LookupShipment | null
  line: LineForm | undefined
  saved: boolean
  busy: boolean
  paused: boolean
  queued: number
  onTap: (category: IssueCategory) => void
  onDetails: () => void
  onEditVerification: () => void
  onNext: () => void
}) {
  const multi = Boolean(shipment && needsVerification(shipment))
  const current = line?.issues[0]?.categoryCode ?? ""
  const disabledReason = !shipment
    ? "Scan a return first"
    : categories.length === 0
      ? "Issue choices have not loaded yet"
      : busy
        ? "Saving this return…"
        : ""

  return (
    <div className="bench-tray" aria-label="Issue and save actions">
      {multi && shipment ? (
        <div className="bench-tray-multi">
          <span>
            {saved ? "Saved." : "Not saved yet."} {shipment.items.length} SKU{shipment.items.length === 1 ? "" : "s"} ·{" "}
            {shipment.items.reduce((sum, item) => sum + item.expectedQty, 0)} units — issues are set per item in the verification.
          </span>
          <button
            type="button"
            className="bench-btn primary"
            onClick={onEditVerification}
            disabled={Boolean(disabledReason)}
            title={disabledReason || (saved ? "Change the issues of this saved return" : "Open the item verification")}
          >
            <Icon name="check" size={16} /> {saved ? "Update issues" : "Verify items"}
          </button>
        </div>
      ) : (
        <div className="bench-issue-row" role="group" aria-label="Issue for this return">
          {orderedCategories(categories).map((category) => {
            const pressed = category.isClear ? Boolean(shipment && saved && !current) : current === category.code
            return (
              <button
                key={category.code}
                type="button"
                className={`bench-issue${pressed ? " pressed" : ""}`}
                style={themeStyle(category.code)}
                aria-pressed={pressed}
                disabled={Boolean(disabledReason)}
                title={disabledReason || category.label}
                onClick={() => onTap(category)}
              >
                {chipLabel(category)}
              </button>
            )
          })}
          {categories.length === 0 && <span className="bench-tray-hint">Issue choices have not loaded yet.</span>}
        </div>
      )}
      <div className="bench-tray-actions">
        {!multi && current && (
          <button
            type="button"
            className="bench-btn"
            onClick={onDetails}
            disabled={Boolean(disabledReason)}
            title={disabledReason || "Change what is missing, the notes or the ticket for this issue"}
          >
            Issue details
          </button>
        )}
        {paused && (
          <button
            type="button"
            className="bench-btn primary"
            onClick={onNext}
            disabled={busy}
            title={busy ? "Saving this return…" : "Continuous scan is off: go on to the next parcel"}
          >
            Next parcel{queued ? ` (${queued})` : ""} <Icon name="arrow" size={15} />
          </button>
        )}
      </div>
    </div>
  )
}
