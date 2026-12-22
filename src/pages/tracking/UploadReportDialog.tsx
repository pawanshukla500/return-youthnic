import { useState } from "react"
import { api } from "../../api"
import { DateField } from "../../date-field"
import type { AccountOption, ReturnTrackingImportResult, ReturnTrackingPreview, ReturnTrackingUpload } from "../../types"
import { Modal } from "../../ui"
import { istDate, monthLabel, profileOfAccount } from "./tracking-logic"
import { WorkbookImport } from "./WorkbookImport"

const messageOf = (error: unknown) => error instanceof Error ? error.message : "Request failed."

const PREVIEW_LABELS: [keyof ReturnTrackingPreview["counts"], string][] = [
  ["total", "Lines in file"], ["accepted", "Ready to import"], ["review", "Need review"], ["quarantine", "Refused (bad line)"],
  ["outside_range", "Not in this month"], ["duplicate", "Repeated in file"], ["customerReturns", "Customer returns"], ["courierReturns", "Courier RTO"],
]
const RESULT_LABELS: [keyof ReturnTrackingImportResult["counts"], string][] = [
  ["inserted", "New returns"], ["updated", "Updated"], ["unchanged", "Unchanged"], ["review", "Need review"], ["quarantine", "Refused"],
  ["outsideRange", "Not in this month"], ["duplicate", "Repeated in file"], ["matchedScans", "Linked to bench scans"],
]

/** Upload of one returns report: a Myntra CSV here, an AJIO or Flipkart workbook through WorkbookImport. The month it belongs to is required, so one month's file cannot land in another. */
export function UploadReportDialog({ accounts, months, uploads, initial, onClose, onImported }: {
  accounts: AccountOption[]
  months: string[]
  uploads: ReturnTrackingUpload[]
  initial: { marketplaceId: string; month: string }
  onClose: () => void
  onImported: () => void
}) {
  const [file, setFile] = useState<File | null>(null)
  const [account, setAccount] = useState(initial.marketplaceId || "auto")
  const [month, setMonth] = useState(initial.month)
  const [exportDate, setExportDate] = useState("")
  const [exportTime, setExportTime] = useState("")
  const [slashConfirmed, setSlashConfirmed] = useState(false)
  const [preview, setPreview] = useState<ReturnTrackingPreview | null>(null)
  const [result, setResult] = useState<ReturnTrackingImportResult | null>(null)
  const [error, setError] = useState("")
  const [busy, setBusy] = useState(false)

  const reset = () => { setPreview(null); setResult(null); setError("") }
  const chosen = accounts.find((entry) => String(entry.id) === account)
  const profile = chosen ? profileOfAccount(chosen.name) : null
  const workbook = profile === "ajio" || profile === "flipkart"
  const targetId = account !== "auto" ? Number(account) : preview?.marketplaceId ?? null
  const earlier = targetId && month ? uploads.find((upload) => upload.marketplaceId === targetId && upload.month === month) : undefined
  const notApplied = result ? result.counts.olderSnapshot + result.counts.snapshotConflict : 0
  const failedScans = result?.counts.failedScans || 0
  const previewBlock = busy ? "Upload in progress." : !month ? "Choose the month this report belongs to first." : !file ? "Choose a CSV file first." : undefined
  const importBlock = busy ? "Upload in progress." : !preview ? "Preview a file first." : preview.blocked ? preview.fatal.join("; ") || "Resolve fatal errors before importing." : undefined

  const send = async (commit: boolean) => {
    if (!file || !month || (commit && (!preview || preview.blocked))) return
    setBusy(true)
    setError("")
    try {
      const body = new FormData()
      body.append("file", file)
      body.append("marketplaceId", account)
      body.append("reportMonth", month)
      if (slashConfirmed) body.append("slashFormat", "mdy")
      if (exportDate) body.append("exportAt", exportTime ? `${exportDate}T${exportTime}` : exportDate)
      if (commit) {
        body.append("fileHash", preview!.fileHash)
        setResult(await api<ReturnTrackingImportResult>("/api/returns/tracking/upload/commit", { method: "POST", body }))
        onImported()
      } else setPreview(await api<ReturnTrackingPreview>("/api/returns/tracking/upload/preview", { method: "POST", body }))
    } catch (err) { setError(messageOf(err)) }
    finally { setBusy(false) }
  }
  const downloadErrors = () => {
    if (!preview) return
    const url = URL.createObjectURL(new Blob([preview.errorCsv], { type: "text/csv;charset=utf-8" }))
    const link = document.createElement("a")
    link.href = url
    link.download = "return-tracking-errors.csv"
    link.click()
    URL.revokeObjectURL(url)
  }
  const otherMonths = preview ? Object.entries(preview.monthCounts).filter(([key]) => key !== preview.reportMonth).sort(([a], [b]) => a.localeCompare(b)) : []

  return <Modal wide label="Upload returns report" onClose={() => { if (!busy) onClose() }}>
    <div className="trk-upload">
      <h3>Upload returns report</h3>
      {workbook && !result ? <>
        <label className="form-field">Account
          <select value={account} onChange={(event) => { setAccount(event.target.value); reset() }}>
            <option value="auto">Myntra CSV (auto-detect from seller ID)</option>{accounts.map((entry) => <option key={entry.id} value={entry.id}>{entry.name}</option>)}
          </select>
        </label>
        <WorkbookImport key={account} account={chosen!} profile={profile} months={months} initialMonth={month} onClose={onClose} onImported={onImported} />
      </> : result ? <div className="upload-success-panel" role="status">
        <h4>{result.idempotent ? "Already imported. This re-upload made no changes." : `Import complete for ${monthLabel(month)}`}</h4>
        <p>{result.marketplaceName} · Batch {result.batchId}</p>
        <dl className="success-details-grid">{RESULT_LABELS.map(([key, label]) => <div key={key}><dt>{label}</dt><dd>{result.counts[key] ?? 0}</dd></div>)}</dl>
        {notApplied > 0 && <div className="form-error" role="alert">
          <p><strong>{notApplied} changed {notApplied === 1 ? "return was" : "returns were"} not updated.</strong> This report does not look newer than the last one imported.</p>
          <p>If it is newer, upload the same file again and enter the date and time it was downloaded from Myntra.</p>
          <button className="btn secondary" onClick={reset}>Enter the export time</button>
        </div>}
        {failedScans > 0 && <div className="form-error" role="alert">
          <strong>{failedScans} saved {failedScans === 1 ? "scan" : "scans"} could not be matched to this report.</strong> The next import tries again. Until then those returns show as not received.
        </div>}
        <button className="btn primary" onClick={onClose}>View records</button>
      </div> : <>
        <p className="policy-note-banner">A report belongs to one month. Choose it first: lines dated in another month are kept in upload history and never imported into it. Dated LMDO values become delivery dates, not warehouse receipts.</p>
        {error && <div className="form-error" role="alert">{error}</div>}
        <div className="trk-upload-form">
          <label className="form-field">1. Month this report is for
            <select value={month} disabled={busy} title={busy ? "Upload in progress." : "The month the returns in this file were created in"} onChange={(event) => { setMonth(event.target.value); reset() }}>
              <option value="">Choose a month…</option>
              {months.map((value) => <option key={value} value={value}>{monthLabel(value)}</option>)}
            </select>
          </label>
          <label className="form-field">2. Account
            <select value={account} disabled={busy} title={busy ? "Upload in progress." : undefined} onChange={(event) => { setAccount(event.target.value); reset() }}>
              <option value="auto">Auto-detect from seller ID</option>{accounts.map((entry) => <option key={entry.id} value={entry.id}>{entry.name}</option>)}
            </select>
          </label>
          <label className="form-field">3. Returns report CSV
            <input type="file" accept=".csv" disabled={busy} title={busy ? "Upload in progress." : undefined} onChange={(event) => { setFile(event.target.files?.[0] || null); reset() }} />
          </label>
        </div>
        <details className="trk-optional"><summary>Export time and date format (optional)</summary>
          <div className="trk-upload-form">
          <fieldset className="form-field" disabled={busy} title={busy ? "Upload in progress." : undefined}>
            <legend>Export date (optional)</legend><DateField label="Report export date" value={exportDate} onChange={(value) => { setExportDate(value); reset() }} />
          </fieldset>
          <label className="form-field">Export time (optional, IST)
            <input type="time" value={exportTime} disabled={busy || !exportDate} title={busy ? "Upload in progress." : !exportDate ? "Choose an export date first." : undefined}
              onChange={(event) => { setExportTime(event.target.value); reset() }} />
          </label>
          <label className="form-field trk-check"><input type="checkbox" checked={slashConfirmed} disabled={busy} title={busy ? "Upload in progress." : undefined}
            onChange={(event) => { setSlashConfirmed(event.target.checked); reset() }} />Source profile confirmed as M/D/YYYY</label>
          </div>
        </details>
        {earlier && <p className="trk-note" role="note">A report for {earlier.marketplaceName} {monthLabel(month)} was already imported on {istDate(earlier.uploadedAt)} ({earlier.filename}). A new file only updates returns that changed in a newer report.</p>}
        <div className="modal-actions trk-upload-preview-bar">
          <button className="btn secondary" disabled={Boolean(previewBlock)} title={previewBlock} onClick={() => void send(false)}>{busy ? "Processing…" : "Preview"}</button>
        </div>
        {preview && <div className="trk-preview">
          <h4>Preview: {preview.filename}</h4>
          <p>Account: {preview.marketplaceName || "Not detected"} · Seller: {preview.sellerId || "Not detected"} · Month chosen: <strong>{monthLabel(preview.reportMonth)}</strong></p>
          <p>Return dates in the file: {preview.reportFrom || "—"} to {preview.reportTo || "—"} · Export time: {preview.exportAt || "Not supplied"} ({preview.exportPrecision})</p>
          <dl className="success-details-grid">{PREVIEW_LABELS.map(([key, label]) => <div key={key}><dt>{label}</dt><dd>{preview.counts[key]}</dd></div>)}</dl>
          {preview.otherMonthRows > 0 && <div className="trk-warn" role="alert">
            <strong>{preview.otherMonthRows} {preview.otherMonthRows === 1 ? "line is" : "lines are"} dated in another month</strong> ({otherMonths.map(([key, count]) => `${monthLabel(key)}: ${count}`).join(", ")}).
            They stay in upload history and are not imported into {monthLabel(preview.reportMonth)}. Upload the report for that month to bring them in.
          </div>}
          {preview.fatal.length > 0 && <div className="form-error" role="alert"><strong>Import blocked</strong><ul>{preview.fatal.map((reason, index) => <li key={index}>{reason}</li>)}</ul></div>}
          <p>Unknown columns: {preview.unknownColumns.join(", ") || "None"}</p>
          <details><summary>Header mapping</summary><table className="data-table"><thead><tr><th>Header</th><th>Canonical field</th></tr></thead>
            <tbody>{preview.headerMap.map((entry, index) => <tr key={index}><td>{entry.header}</td><td>{entry.canonical || "Unmapped"}</td></tr>)}</tbody></table></details>
          <button className="btn secondary" disabled={!preview.errorCsv} title={!preview.errorCsv ? "No error list available." : undefined} onClick={downloadErrors}>Download error list</button>
          <p className="muted-text">First {preview.rows.length} rows (up to 200).</p>
          <div className="table-container"><table className="data-table"><thead><tr>{["Line", "Status", "Reasons", "Return type", "Creation date", "Date source", "Order ID", "Order Line ID", "Return ID", "Return AWB", "Forward AWB", "Qty"].map((label) => <th key={label}>{label}</th>)}</tr></thead>
            <tbody>{preview.rows.map((row) => <tr key={row.lineNo}><td>{row.lineNo}</td><td>{row.status}</td><td>{row.reasons.join("; ")}</td><td>{row.returnType}</td><td>{row.returnCreationDate || "—"}</td><td>{row.dateSource}</td>
              <td>{row.orderId}</td><td>{row.orderLineId}</td><td>{row.returnId}</td><td>{row.returnAwb}</td><td>{row.forwardAwb}</td><td>{row.quantity ?? "—"}</td></tr>)}</tbody></table></div>
        </div>}
        <div className="modal-actions">
          <button className="btn secondary" disabled={busy} title={busy ? "Upload in progress." : undefined} onClick={onClose}>Cancel</button>
          <button className="btn primary" disabled={Boolean(importBlock)} title={importBlock} onClick={() => void send(true)}>Import into {month ? monthLabel(month) : "the chosen month"}</button>
        </div>
      </>}
    </div>
  </Modal>
}
