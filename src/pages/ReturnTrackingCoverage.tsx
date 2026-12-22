import { useEffect, useState } from "react"
import { api } from "../api"
import { Loading, PageError } from "../shell"
import type { ReturnTrackingScope } from "../types"
import { Modal } from "../ui"
import { profileOfAccount } from "./tracking/tracking-logic"

const messageOf = (error: unknown) => error instanceof Error ? error.message : "Request failed."

/** Admin only: which account, model and warehouse the SPF claims are raised for. Every change is audited on the server. */
export function ReturnTrackingCoverage({ onClose, onSaved }: { onClose: () => void; onSaved: () => void }) {
  const [scopes, setScopes] = useState<ReturnTrackingScope[] | null>(null)
  const [error, setError] = useState("")
  const [saving, setSaving] = useState(false)
  const load = () => api<{ scopes: ReturnTrackingScope[] }>("/api/returns/tracking/policy-scopes").then((res) => setScopes(res.scopes))
  useEffect(() => { load().catch((err) => setError(messageOf(err))) }, [])

  const decide = async (scope: ReturnTrackingScope, active: boolean) => {
    setSaving(true)
    setError("")
    try {
      await api("/api/returns/tracking/policy-scopes", {
        method: "POST", body: JSON.stringify({ marketplaceId: scope.marketplaceId, model: scope.model, warehouseId: scope.warehouseId, active }),
      })
      await load()
      onSaved()
    } catch (err) { setError(messageOf(err)) }
    finally { setSaving(false) }
  }

  return <Modal wide label="SPF claim coverage" onClose={() => { if (!saving) onClose() }}>
    <div className="tracking-upload-modal-content">
      <h3>SPF claim coverage</h3>
      <p className="policy-note-banner">Choose which returns are claimed. “Track only” returns stay in the records and are never offered for a claim. An undecided warehouse is not claimed either, until you choose.</p>
      {error && <PageError message={error} />}
      {!scopes ? !error && <Loading label="Loading claim coverage…" /> : !scopes.length ? <p>No return report has been imported yet.</p> :
        <div className="table-container"><table className="data-table">
          <thead><tr>{["Account", "Model", "Warehouse", "Return lines", "Not back yet", "SPF claims"].map((label) => <th key={label}>{label}</th>)}</tr></thead>
          <tbody>{scopes.map((scope) => {
            const name = `${scope.marketplace} ${scope.model} ${scope.warehouseId || "without a warehouse"}`
            // A Flipkart report names no warehouse, so its coverage is per fulfilment type.
            const needsWarehouse = profileOfAccount(scope.marketplace) !== "flipkart"
            const blocked = saving ? "Saving, please wait." : !scope.model || (needsWarehouse && !scope.warehouseId)
              ? "The report gives no model or warehouse for these lines, so they cannot be claimed." : ""
            return <tr key={name}>
              <td>{scope.marketplace}</td><td>{scope.model || "—"}</td><td>{scope.warehouseId || "—"}</td><td>{scope.lines}</td><td>{scope.open}</td>
              <td><div className="tracking-coverage-choice" role="group" aria-label={`SPF claims for ${name}`}>
                {([[true, "Claim"], [false, "Track only"]] as const).map(([active, label]) => <button key={label} type="button" aria-pressed={scope.active === active}
                  className={`tracking-view-chip ${scope.active === active ? "active" : ""}`} disabled={Boolean(blocked)} title={blocked || undefined}
                  onClick={() => { if (scope.active !== active) void decide(scope, active) }}>{label}</button>)}
                {scope.active === null && <span className="spf-claim-chip demand">Not decided</span>}
              </div></td>
            </tr>
          })}</tbody>
        </table></div>}
      <div className="modal-actions"><button className="btn primary" disabled={saving} title={saving ? "Saving, please wait." : undefined} onClick={onClose}>Done</button></div>
    </div>
  </Modal>
}
