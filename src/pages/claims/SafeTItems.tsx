import { useState } from "react"
import { api } from "../../api"
import { canEnterManualTicket } from "../../claim-tracking"
import type { ClaimDetail, SafeTItem } from "../../types"

const ISSUE_LABELS: Record<string, string> = {
  wrong_return: "Wrong item received",
  item_not_received: "Not received (not in the parcel)",
  damaged_return: "Received damaged",
  used_product: "Received used",
  missing_items: "Received with missing parts",
}
// The claim's own damaged, used or missing-part issue can go to one item (server/amazon-safet.ts).
const OWN_ISSUES = ["damaged_return", "used_product", "missing_items"]

type Choice = { issueCode: string; quantity: number; claimId: string }

/** What to claim for each item of a multi-item Amazon return: SAFE-T files one claim per item. */
export function SafeTItems({ claim, canSave, onSaved }: { claim: ClaimDetail; canSave: boolean; onSaved: () => void }) {
  const [edits, setEdits] = useState<Record<string, Partial<Choice>>>({})
  const [saving, setSaving] = useState(false)
  const [message, setMessage] = useState("")
  const [error, setError] = useState("")
  const items = claim.safetItems || []
  if (!items.length) return null

  const locked = !canEnterManualTicket(claim.status) && claim.status !== "reclaim"
  const codes = ["wrong_return", "item_not_received", ...(OWN_ISSUES.includes(claim.marketplaceIssueCode) ? [claim.marketplaceIssueCode] : [])]
  const choice = (item: SafeTItem): Choice => ({ issueCode: item.issueCode, quantity: item.quantity, claimId: item.claimId, ...edits[item.asin] })
  const edit = (asin: string, change: Partial<Choice>) => setEdits((all) => ({ ...all, [asin]: { ...all[asin], ...change } }))
  const chosen = items.filter((item) => choice(item).issueCode)
  // A filed item keeps its quantity; the others need a whole number of what was expected.
  const badQuantity = chosen.find((item) => {
    const { quantity } = choice(item)
    return !item.claimId && !(Number.isInteger(quantity) && quantity >= 1 && quantity <= item.maxQuantity)
  })
  const blocked = locked
    ? "This claim is filed or being filed, so its items cannot change."
    : !canSave
      ? "Only a supervisor or administrator can choose what is claimed."
      : !chosen.length
        ? "Choose what happened to at least one item."
        : badQuantity
          ? `Enter a quantity from 1 to ${badQuantity.maxQuantity} for ${badQuantity.sku || badQuantity.asin}.`
          : ""
  const disabledTitle = locked || !canSave ? blocked : ""

  const save = async () => {
    const summary = chosen.map((item) => {
      const { issueCode, quantity, claimId } = choice(item)
      return `${item.sku || item.asin}: ${ISSUE_LABELS[issueCode]} × ${quantity}${claimId ? ` (already filed: SAFE-T claim ${claimId})` : ""}`
    }).join("\n")
    if (!window.confirm(`Claim #${claim.id}: the claim bot files one SAFE-T claim for each of these.\n\n${summary}`)) return
    setSaving(true)
    setError("")
    setMessage("")
    try {
      const saved = await api<{ queued: boolean }>(`/api/claims/${claim.id}/safet-items`, {
        method: "POST",
        // The claim ID goes only when edited here (undefined is not sent), so an old screen never clears the bot's.
        body: JSON.stringify({ items: items.map((item) => ({ asin: item.asin, ...choice(item), claimId: edits[item.asin]?.claimId })) }),
      })
      setEdits({})
      setMessage(saved.queued ? "Saved. The claim is queued for the claim bot." : "Saved. If the claim bot had stopped, use Retry Automation below.")
      onSaved()
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to save the items.")
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="claim-detail-card">
      <h4>🧾 Items on this return ({items.length}): Amazon takes one claim per item</h4>
      <p style={{ color: "var(--muted)", fontSize: 12, margin: "0 0 8px" }}>
        Filed one by hand? Enter its SAFE-T Claim ID here, not in the ticket box: that box marks the whole claim as filed.
      </p>
      {items.map((item) => {
        const value = choice(item)
        const name = item.sku || item.asin
        return (
          <div key={item.asin} style={{ display: "grid", gap: 6, padding: "10px 0", borderTop: "1px solid var(--line)" }}>
            <div style={{ fontSize: 13 }}>
              <strong>{name}</strong> <span style={{ color: "var(--muted)" }}>({item.asin}) × {item.maxQuantity}</span>
              {item.name && <div style={{ color: "var(--muted)", fontSize: 12 }}>{item.name}</div>}
            </div>
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
              <select
                aria-label={`What happened to ${name}`}
                value={value.issueCode}
                // A filed item keeps its choice: that claim exists on Amazon.
                disabled={Boolean(disabledTitle) || saving || Boolean(item.claimId)}
                title={disabledTitle || (item.claimId ? `SAFE-T claim ${item.claimId} is filed for this item.` : "")}
                onChange={(e) => edit(item.asin, { issueCode: e.target.value })}
                style={{ flex: "1 1 240px", minWidth: 0 }}
              >
                <option value="">Do not claim</option>
                {codes.map((code) => <option key={code} value={code}>{ISSUE_LABELS[code]}</option>)}
              </select>
              {item.maxQuantity > 1 && (
                <input
                  type="number"
                  aria-label={`Quantity of ${name}`}
                  min={1}
                  max={item.maxQuantity}
                  value={Number.isNaN(value.quantity) ? "" : value.quantity}
                  disabled={Boolean(disabledTitle) || saving || Boolean(item.claimId)}
                  title={disabledTitle}
                  onChange={(e) => edit(item.asin, { quantity: e.target.value === "" ? NaN : Number(e.target.value) })}
                  style={{ width: 80 }}
                />
              )}
              <input
                type="text"
                aria-label={`SAFE-T Claim ID of ${name}`}
                placeholder="SAFE-T Claim ID, only if already filed"
                maxLength={40}
                value={value.claimId}
                disabled={Boolean(disabledTitle) || saving}
                title={disabledTitle}
                onChange={(e) => edit(item.asin, { claimId: e.target.value.trim() })}
                style={{ flex: "1 1 220px", minWidth: 0 }}
              />
            </div>
          </div>
        )
      })}
      <div style={{ display: "flex", gap: 12, alignItems: "center", flexWrap: "wrap" }}>
        <button type="button" className="btn primary" disabled={Boolean(blocked) || saving} title={blocked || "Save what is claimed for each item"} onClick={() => void save()}>
          {saving ? "Saving…" : "Save items"}
        </button>
        {message && <span role="status" style={{ fontSize: 13, color: "#065f46" }}>{message}</span>}
        {error && <span className="form-error" role="alert">{error}</span>}
      </div>
    </div>
  )
}
