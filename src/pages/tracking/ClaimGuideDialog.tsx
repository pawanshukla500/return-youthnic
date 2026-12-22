import { useEffect, useState } from "react"
import { api } from "../../api"
import type { ReturnTrackingGuideEntry } from "../../types"
import { Modal } from "../../ui"

const messageOf = (error: unknown) => error instanceof Error ? error.message : "Request failed."

/** What a person needs to file a claim on each account's marketplace. The content lives in server/return-tracking-marketplaces.ts. */
export function ClaimGuideDialog({ startWith, onClose, onDownload, downloading }: {
  startWith: string
  onClose: () => void
  onDownload: (marketplaceId: number) => void
  downloading: boolean
}) {
  const [entries, setEntries] = useState<ReturnTrackingGuideEntry[] | null>(null)
  const [error, setError] = useState("")
  const [selected, setSelected] = useState(startWith)
  useEffect(() => {
    let active = true
    api<{ guides: ReturnTrackingGuideEntry[] }>("/api/returns/tracking/marketplace-guides")
      .then((res) => { if (active) setEntries(res.guides) })
      .catch((err) => { if (active) setError(messageOf(err)) })
    return () => { active = false }
  }, [])
  const entry = entries?.find((item) => String(item.marketplaceId) === selected) ?? entries?.find((item) => item.guide) ?? entries?.[0]
  const guide = entry?.guide
  return <Modal wide label="Claim guide" onClose={onClose}>
    <div className="trk-guide">
      <h3>Claim guide</h3>
      {error ? <div className="form-error" role="alert">{error}</div> : !entries ? <p className="boot-copy">Loading the claim guide…</p> : !entries.length ? <p className="muted-text">No account is available to you.</p> : <>
        <div className="trk-guide-tabs" role="group" aria-label="Account">
          {entries.map((item) => <button key={item.marketplaceId} aria-pressed={entry?.marketplaceId === item.marketplaceId}
            className={`status-tab-btn ${entry?.marketplaceId === item.marketplaceId ? "active" : ""}`} onClick={() => setSelected(String(item.marketplaceId))}>{item.marketplaceName}</button>)}
        </div>
        {entry && !guide && <div className="trk-note" role="note">No claim rules are written for {entry.marketplaceName} yet. They are added in <code>server/return-tracking-marketplaces.ts</code>.</div>}
        {entry && guide && <>
          <p className="trk-guide-lead"><strong>{guide.title}.</strong> {guide.filedBy}</p>
          <div className="trk-guide-grid">
            <section><h4>Report to upload</h4><p>{guide.report.what}</p><p className="muted-text">{guide.report.format}</p><p>{guide.report.monthRule}</p></section>
            <section><h4>Claim window</h4><p>Opens on day {guide.window.opensDay}, closes after day {guide.window.closesDay}.</p><p>{guide.window.note}</p></section>
            <section><h4>Where to file</h4><p><strong>{guide.portal.name}</strong></p><p>{guide.portal.where}</p></section>
            <section><h4>Coverage now ({entry.marketplaceName})</h4>
              <p>{guide.coverageRule}</p>
              <ul>
                <li>{entry.coverage.claimed.length ? `Claimed: ${entry.coverage.claimed.map((scope) => `${scope.model}${scope.warehouseId ? ` warehouse ${scope.warehouseId}` : ""} (${scope.open} open)`).join(", ")}` : "Nothing is on Claim."}</li>
                <li>Tracked only: {entry.coverage.trackedOnly} {entry.coverage.trackedOnly === 1 ? "warehouse" : "warehouses"}</li>
                <li>Not decided: {entry.coverage.undecided} {entry.coverage.undecided === 1 ? "warehouse" : "warehouses"}</li>
              </ul></section>
          </div>
          <section><h4>Claim categories and evidence</h4>
            <table className="data-table"><thead><tr><th>Category</th><th>When</th><th>Evidence</th></tr></thead>
              <tbody>{guide.categories.map((category) => <tr key={category.label}><td>{category.label}</td><td>{category.when}</td><td><ul>{category.evidence.map((line) => <li key={line}>{line}</li>)}</ul></td></tr>)}</tbody></table></section>
          <div className="trk-guide-grid">
            <section><h4>Number formats</h4><ul>{guide.identifiers.map((id) => <li key={id.label}><strong>{id.label}:</strong> {id.format}</li>)}</ul></section>
            <section><h4>Steps</h4><ol>{guide.steps.map((step) => <li key={step}>{step}</li>)}</ol></section>
          </div>
          <section><h4>Check before filing</h4><ul>{guide.checks.map((line) => <li key={line}>{line}</li>)}</ul></section>
          {guide.unconfirmed.length > 0 && <section className="trk-note" role="note"><h4>Not confirmed yet</h4><ul>{guide.unconfirmed.map((line) => <li key={line}>{line}</li>)}</ul></section>}
          <details><summary>Columns of the claim file (policy {guide.claimFile.policyVersion})</summary><p className="trk-columns">{guide.claimFile.columns.join(" · ")}</p></details>
        </>}
      </>}
      <div className="modal-actions">
        {entry?.guide && <button className="btn secondary" disabled={downloading} title={downloading ? "Export in progress." : `Download the claim file for ${entry.marketplaceName}. An empty file means no returns can be claimed now.`}
          onClick={() => onDownload(entry.marketplaceId)}>Download claim file for {entry.marketplaceName}</button>}
        <button className="btn primary" onClick={onClose}>Close</button>
      </div>
    </div>
  </Modal>
}
