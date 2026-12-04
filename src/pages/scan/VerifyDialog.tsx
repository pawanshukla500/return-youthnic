import { type RefObject, useEffect, useMemo, useState } from "react"
import { Icon } from "../../ui"
import type { IssueCategory, LookupShipment, ObdCheck, SubIssue } from "../../types"
import { chipLabel, orderedCategories, recordIssueUsage, themeStyle } from "./issue-themes"
import {
  type LineForm,
  categoryQty,
  duplicateTickets,
  healthyQty,
  linePlan,
  normalLine,
  patchIssue,
  setCategoryQty,
  shipmentTotals,
  sizeFromSku,
} from "./scan-logic"
import { ScanDialog } from "./ScanDialog"
import { FlyerStep, OBD_TITLE, ObdStep, SaveFailure } from "./steps"
import { ZoomImage, catalogImageSrc } from "./ZoomImage"

export type VerifyStep = "verify" | "obd" | "flyer"

// Multi-SKU and multi-quantity verification. One product at a time with an item rail, quantity buckets per issue
// (so one SKU can be part healthy, part damaged, part missing), and totals plus the save buttons always in the footer.
export function VerifyDialog({
  shipment,
  scannedAwb,
  mode,
  step,
  lines,
  categories,
  subIssues,
  notes,
  saving,
  failure,
  obdCheck,
  flyer,
  onLinesChange,
  onNotesChange,
  onConfirm,
  onBack,
  onDiscard,
}: {
  shipment: LookupShipment
  scannedAwb: string
  mode: "new" | "correct"
  step: VerifyStep
  lines: Record<number, LineForm>
  categories: IssueCategory[]
  subIssues: SubIssue[]
  notes: string
  saving: boolean
  failure: { message: string; details: string[] } | null
  obdCheck: ObdCheck
  flyer: {
    value: string
    error: string
    inputRef: RefObject<HTMLInputElement | null>
    onChange: (value: string) => void
    onSubmit: () => void
    onUnavailable: () => void
  }
  onLinesChange: (next: Record<number, LineForm>) => void
  onNotesChange: (value: string) => void
  onConfirm: () => void
  onBack: () => void
  onDiscard: () => void
}) {
  const [active, setActive] = useState(0)
  const [confirmDiscard, setConfirmDiscard] = useState(false)
  const items = shipment.items
  const index = Math.min(active, items.length - 1)
  const item = items[index]
  const line = lines[item.itemId] ?? { verified: false, received: String(item.expectedQty), issues: [] }
  const issueCategories = useMemo(() => orderedCategories(categories).filter((category) => !category.isClear), [categories])
  const totals = shipmentTotals(shipment, lines, categories)
  const problems = [
    ...items.flatMap((entry, position) =>
      linePlan(entry, lines[entry.itemId] ?? { verified: false, received: "", issues: [] }, categories, `Item ${position + 1}`).problems,
    ),
    ...duplicateTickets(lines),
  ]
  const canSave = problems.length === 0 && !saving && categories.length > 0
  const selectedLabels = [
    ...new Set(
      Object.values(lines).flatMap((entry) =>
        entry.issues.map((issue) => {
          const category = categories.find((candidate) => candidate.code === issue.categoryCode)
          return category ? chipLabel(category) : issue.categoryCode
        }),
      ),
    ),
  ]

  const setLine = (itemId: number, next: LineForm) => onLinesChange({ ...lines, [itemId]: next })
  const goTo = (next: number) => setActive(Math.max(0, Math.min(items.length - 1, next)))
  const nextUnchecked = (from: number, after: Record<number, LineForm>) => {
    for (let offset = 1; offset <= items.length; offset++) {
      const candidate = (from + offset) % items.length
      if (!after[items[candidate].itemId]?.verified) return candidate
    }
    return from
  }
  const markHealthy = () => {
    const after = { ...lines, [item.itemId]: normalLine(item) }
    onLinesChange(after)
    goTo(nextUnchecked(index, after))
  }
  const markAllHealthy = () => {
    const after: Record<number, LineForm> = {}
    for (const entry of items) after[entry.itemId] = normalLine(entry)
    onLinesChange(after)
  }

  // Arrow keys move between items; Enter saves once everything is checked. A barcode scanner's Enter is consumed (and
  // marked defaultPrevented) by the bench's capture handler first, so a scan can never save this dialog.
  useEffect(() => {
    if (step !== "verify") return
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.ctrlKey || event.altKey || event.metaKey) return
      const target = event.target as HTMLElement | null
      if (target && ["INPUT", "TEXTAREA", "SELECT", "BUTTON"].includes(target.tagName)) return
      if (event.key === "ArrowRight") {
        event.preventDefault()
        setActive((value) => Math.min(items.length - 1, value + 1))
      } else if (event.key === "ArrowLeft") {
        event.preventDefault()
        setActive((value) => Math.max(0, value - 1))
      } else if (event.key === "Enter" && canSave && !confirmDiscard) {
        event.preventDefault()
        onConfirm()
      }
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [step, items.length, canSave, confirmDiscard, onConfirm])

  const requestClose = () => {
    if (saving) return
    if (step !== "verify") {
      onBack()
      return
    }
    setConfirmDiscard(true)
  }

  const units = items.reduce((sum, entry) => sum + entry.expectedQty, 0)
  const title =
    step === "obd" ? OBD_TITLE : step === "flyer" ? "Scan the Meesho flyer" : mode === "correct" ? "Update the saved return" : "Verify this return"

  const totalsBar = (
    <div className="bench-totals" aria-label="Quantity totals">
      <span>
        Expected <b>{totals.expected}</b>
      </span>
      <span>
        Received <b>{totals.received}</b>
      </span>
      <span className={totals.missing ? "warn" : ""}>
        Missing <b>{totals.missing}</b>
      </span>
      <span className="ok">
        Healthy <b>{totals.healthy}</b>
      </span>
      <span className={totals.issues ? "warn" : ""}>
        Issues <b>{totals.issues}</b>
      </span>
      <span className={totals.ironSend ? "info" : ""}>
        Iron Send <b>{totals.ironSend}</b>
      </span>
      <span className={totals.checked === totals.items ? "ok" : ""}>
        Checked <b>{totals.checked}/{totals.items}</b>
      </span>
    </div>
  )

  let footer
  if (confirmDiscard) {
    footer = (
      <>
        <span className="bench-foot-msg warn">
          {mode === "correct" ? "Discard these changes? The saved return stays as it was." : "Discard this verification? Nothing is saved."}
        </span>
        <div className="bench-foot-actions">
          <button type="button" className="bench-btn" onClick={() => setConfirmDiscard(false)}>
            Keep verifying
          </button>
          <button type="button" className="bench-btn danger" onClick={onDiscard}>
            Discard
          </button>
        </div>
      </>
    )
  } else if (step === "obd") {
    footer = (
      <>
        {totalsBar}
        <div className="bench-foot-actions">
          <button type="button" className="bench-btn" onClick={onBack} disabled={saving}>
            Back to items
          </button>
          <button type="button" className="bench-btn warning" onClick={onConfirm} disabled={saving}>
            {saving ? "Saving…" : "Record for review & save"}
          </button>
        </div>
      </>
    )
  } else if (step === "flyer") {
    footer = (
      <>
        {totalsBar}
        <div className="bench-foot-actions">
          <button type="button" className="bench-btn" onClick={onBack} disabled={saving}>
            Back to items
          </button>
          <button type="button" className="bench-btn" onClick={flyer.onUnavailable} disabled={saving}>
            Flyer unavailable
          </button>
          <button type="button" className="bench-btn primary" onClick={flyer.onSubmit} disabled={saving}>
            {saving ? "Saving…" : "Save with flyer"}
          </button>
        </div>
      </>
    )
  } else {
    footer = (
      <>
        {totalsBar}
        <span className={`bench-foot-msg ${canSave ? "ok" : "warn"}`} title={problems.join("\n")}>
          {categories.length === 0
            ? "Issue choices have not loaded yet."
            : canSave
              ? "Every item is checked. Ready to save."
              : problems[0]}
          {problems.length > 1 && ` (+${problems.length - 1} more)`}
        </span>
        <div className="bench-foot-actions">
          <button type="button" className="bench-btn" onClick={markAllHealthy} disabled={saving} title="Every unit of every item received with no issue">
            <Icon name="check" size={15} /> Mark all healthy
          </button>
          <button type="button" className="bench-btn" onClick={requestClose} disabled={saving}>
            Cancel
          </button>
          <button
            type="button"
            className="bench-btn primary"
            onClick={onConfirm}
            disabled={!canSave}
            title={canSave ? "Save this return (Enter)" : saving ? "Saving this return…" : problems[0] || "Check every item first"}
          >
            <Icon name="check" size={15} /> {saving ? "Saving…" : mode === "correct" ? "Save changes" : "Confirm & save"}
          </button>
        </div>
      </>
    )
  }

  return (
    <ScanDialog
      size="full"
      tone={step === "obd" ? "warning" : step === "flyer" ? "info" : "neutral"}
      icon={step === "obd" ? "alert" : step === "flyer" ? "scan" : "box"}
      eyebrow={`${items.length} SKU${items.length === 1 ? "" : "s"} · ${units} unit${units === 1 ? "" : "s"} · ${shipment.marketplace}`}
      title={title}
      subtitle={
        <span className="mono">
          AWB {scannedAwb || shipment.trackingId} · Order {shipment.orderId || "—"} · {shipment.logisticPartner || shipment.courier || "Partner not stated"} ·{" "}
          {shipment.returnType || "—"}
        </span>
      }
      onClose={requestClose}
      closeLabel={step === "verify" ? "Cancel verification" : "Back to items"}
      footer={footer}
    >
      {failure && <SaveFailure message={failure.message} details={failure.details} />}
      {step === "obd" ? (
        <ObdStep obd={shipment.obd} check={obdCheck} selected={selectedLabels} />
      ) : step === "flyer" ? (
        <FlyerStep
          trackingId={shipment.trackingId}
          value={flyer.value}
          error={flyer.error}
          inputRef={flyer.inputRef}
          onChange={flyer.onChange}
          onSubmit={flyer.onSubmit}
        />
      ) : (
        <div className="bench-verify">
          <nav className="bench-rail" aria-label="Items">
            {items.map((entry, position) => {
              const entryLine = lines[entry.itemId]
              const issues = entryLine?.issues.reduce((sum, issue) => sum + (Number(issue.qty) || 0), 0) ?? 0
              const status = !entryLine?.verified ? "todo" : issues ? "issue" : "ok"
              const thumb = catalogImageSrc(entry.imageUrl)
              return (
                <button
                  key={entry.itemId}
                  type="button"
                  className={`bench-rail-item ${status}${position === index ? " active" : ""}`}
                  onClick={() => goTo(position)}
                  aria-current={position === index ? "true" : undefined}
                >
                  <span className="bench-rail-thumb">{thumb ? <img key={thumb} src={thumb} alt="" loading="lazy" /> : <Icon name="box" size={16} />}</span>
                  <span className="bench-rail-text">
                    <b className="mono">{entry.marketplaceSku || `Item ${position + 1}`}</b>
                    <small>
                      {status === "todo" ? "Not checked" : status === "ok" ? "Healthy" : `${issues} with issue`} · qty {entry.expectedQty}
                    </small>
                  </span>
                </button>
              )
            })}
          </nav>

          <section className="bench-verify-item" aria-label={`Item ${index + 1} of ${items.length}`}>
            <div className="bench-verify-media">
              <ZoomImage imageUrl={item.imageUrl} alt={`Catalog photo of ${item.productName || item.marketplaceSku}`} />
              <div className="bench-item-switch">
                <button type="button" onClick={() => goTo(index - 1)} disabled={index === 0} aria-label="Previous item" title="Previous item (←)">
                  ‹
                </button>
                <span>
                  Item <b>{index + 1}</b> of {items.length}
                </span>
                <button
                  type="button"
                  onClick={() => goTo(index + 1)}
                  disabled={index === items.length - 1}
                  aria-label="Next item"
                  title="Next item (→)"
                >
                  ›
                </button>
              </div>
            </div>

            <div className="bench-verify-info">
              <div className="bench-sku-block compact">
                <span className="bench-label">Marketplace SKU</span>
                <strong className="bench-sku">{item.marketplaceSku || "Not in the file"}</strong>
              </div>
              <div className={`bench-sku-block compact master${item.productSku ? "" : " unresolved"}`}>
                <span className="bench-label">Master SKU</span>
                <strong className="bench-sku">{item.productSku || "Not resolved — check before accepting"}</strong>
              </div>
              <p className="bench-product-name">{item.productName || "Product name not in the file"}</p>
              <div className="bench-qty-row">
                <div className="bench-qty size">
                  <span>Size</span>
                  <b>{sizeFromSku(item.marketplaceSku, item.productSku, item.productName) || "—"}</b>
                </div>
                <div className="bench-qty">
                  <span>Expected</span>
                  <b>{item.expectedQty}</b>
                </div>
                <div className={`bench-qty ${Number(line.received) < item.expectedQty ? "short" : "full"}`}>
                  <span>Received</span>
                  <b>{line.received || "—"}</b>
                </div>
                <div className="bench-qty ok">
                  <span>Healthy</span>
                  <b title={line.verified ? undefined : "Not checked yet"}>{line.verified ? healthyQty(item, line, categories) : "—"}</b>
                </div>
              </div>

              <div className="bench-buckets" role="group" aria-label="Units with each issue">
                {issueCategories.map((category) => {
                  const qty = categoryQty(line, category.code)
                  const room = healthyQty(item, line, categories)
                  const entry = line.issues.find((issue) => issue.categoryCode === category.code)
                  const choices = subIssues.filter((sub) => sub.categoryCode === category.code)
                  return (
                    <div key={category.code} className={`bench-bucket${qty ? " on" : ""}`} style={themeStyle(category.code)}>
                      <span className="bench-bucket-name">{chipLabel(category)}</span>
                      <div className="bench-stepper">
                        <button
                          type="button"
                          aria-label={`One less ${chipLabel(category)}`}
                          disabled={qty === 0 || saving}
                          onClick={() => setLine(item.itemId, setCategoryQty(item, line, category, qty - 1, categories))}
                        >
                          −
                        </button>
                        <b aria-live="polite">{qty}</b>
                        <button
                          type="button"
                          aria-label={`One more ${chipLabel(category)}`}
                          disabled={room === 0 || saving}
                          title={room === 0 ? "Every unit already has an issue or is missing" : undefined}
                          onClick={() => {
                            recordIssueUsage(category.code)
                            setLine(item.itemId, setCategoryQty(item, line, category, qty + 1, categories))
                          }}
                        >
                          +
                        </button>
                      </div>
                      {qty > 0 && category.allowsSubIssue && choices.length > 0 && (
                        <select
                          aria-label={`${chipLabel(category)}: what exactly`}
                          value={entry?.subIssueId ?? ""}
                          onChange={(event) => setLine(item.itemId, patchIssue(line, category.code, { subIssueId: event.target.value }))}
                          className={category.requiresSubIssue && !entry?.subIssueId ? "needs" : ""}
                        >
                          <option value="">{category.requiresSubIssue ? "Choose what is missing…" : "Detail (optional)…"}</option>
                          {choices.map((sub) => (
                            <option key={sub.id} value={String(sub.id)}>
                              {sub.label}
                            </option>
                          ))}
                        </select>
                      )}
                      {qty > 0 && category.requiresTicket && (
                        <input
                          aria-label={`${chipLabel(category)} ticket ID`}
                          placeholder="Ticket ID"
                          maxLength={60}
                          value={entry?.ticketCode ?? ""}
                          onChange={(event) => setLine(item.itemId, patchIssue(line, category.code, { ticketCode: event.target.value }))}
                        />
                      )}
                    </div>
                  )
                })}
              </div>

              <div className="bench-verify-actions">
                <label className="bench-field inline">
                  <span>Note for this item</span>
                  <input
                    value={line.issues[0]?.notes ?? ""}
                    maxLength={500}
                    disabled={!line.issues.length}
                    title={line.issues.length ? undefined : "Add an issue to this item to write a note"}
                    placeholder={line.issues.length ? "Optional" : "Only with an issue"}
                    onChange={(event) => {
                      let next = line
                      for (const issue of line.issues) next = patchIssue(next, issue.categoryCode, { notes: event.target.value })
                      setLine(item.itemId, next)
                    }}
                  />
                </label>
                <button type="button" className="bench-btn ok" onClick={markHealthy} disabled={saving} title="All units of this item received with no issue">
                  <Icon name="check" size={15} /> Item healthy
                </button>
              </div>
              <label className="bench-field inline">
                <span>Note for the claim team</span>
                <input value={notes} maxLength={500} placeholder="Optional" onChange={(event) => onNotesChange(event.target.value)} />
              </label>
            </div>
          </section>
        </div>
      )}
    </ScanDialog>
  )
}
