import { Icon } from "../../ui"
import type { IssueCategory, LookupShipment } from "../../types"
import { chipLabel, orderedCategories, themeStyle } from "./issue-themes"
import { type LineForm, needsVerification } from "./scan-logic"

// The bench's bottom bar: every issue button for a single-item return (one tap records it against the saved scan), or
// Update issues for a multi-item return (saved on its scan; issues are set per item), plus the actions that apply now.
export function IssueTray({
  categories,
  shipment,
  line,
  saved,
  busy,
  onTap,
  onDetails,
  onEditVerification,
  emptyReason = "Scan a return first",
}: {
  categories: IssueCategory[]
  // Only the quantities matter here; Recall Scan passes the one unit just scanned.
  shipment: { items: Array<{ expectedQty: number }> } | null
  line: LineForm | undefined
  saved: boolean
  busy: boolean
  onTap: (category: IssueCategory) => void
  onDetails: () => void
  onEditVerification: () => void
  emptyReason?: string
}) {
  const multi = Boolean(shipment && needsVerification(shipment as LookupShipment))
  const current = line?.issues[0]?.categoryCode ?? ""
  const disabledReason = !shipment
    ? emptyReason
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
            {shipment.items.reduce((sum, item) => sum + item.expectedQty, 0)} units — an issue is set per item in Update issues.
          </span>
          <button
            type="button"
            className="bench-btn primary"
            onClick={onEditVerification}
            disabled={Boolean(disabledReason)}
            title={disabledReason || "Mark an issue on an item of this saved return"}
          >
            <Icon name="check" size={16} /> Update issues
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
      </div>
    </div>
  )
}
