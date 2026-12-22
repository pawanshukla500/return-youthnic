import { useEffect, useState } from "react"
import { api } from "../../api"
import { isAdminUser } from "../../access"
import { DateField } from "../../date-field"
import type { AccountOption, ReturnTrackingImportJob, ReturnTrackingProfile } from "../../types"
import { useWorkspace } from "../../workspace"
import { istDate, monthLabel, PORTAL_NAMES } from "./tracking-logic"

const messageOf = (error: unknown) => error instanceof Error ? error.message : "Request failed."
const RUNNING = ["pending", "parsing", "validating", "committing", "reconciling"]
const RUNNING_LABELS: Record<string, string> = {
  pending: "Waiting to start", parsing: "Reading the file", validating: "Checking the lines", committing: "Saving", reconciling: "Matching warehouse scans",
}
const RESULT_LABELS: [string, string][] = [
  ["inserted", "New returns"], ["updated", "Updated"], ["unchanged", "Unchanged"], ["review", "Need review"], ["quarantine", "Refused"],
  ["skippedZero", "Skipped (quantity 0)"], ["outsideRange", "Not in this month"], ["duplicate", "Repeated in file"],
  ["olderSnapshot", "Older than saved"], ["snapshotConflict", "Order unknown, not applied"], ["zeroQuantityConflicts", "Now quantity 0"], ["matchedScans", "Linked to bench scans"],
]

/**
 * An AJIO or Flipkart workbook: the server keeps the file and reads it in the background, shows what it found, and saves
 * only on Import. Closing the dialog does not stop a job; opening it again shows the account's newest one.
 */
export function WorkbookImport({ account, profile, months, initialMonth, onClose, onImported }: {
  account: AccountOption
  profile: ReturnTrackingProfile
  months: string[]
  initialMonth: string
  onClose: () => void
  onImported: () => void
}) {
  const { user } = useWorkspace()
  const [month, setMonth] = useState(initialMonth)
  const [file, setFile] = useState<File | null>(null)
  const [exportDate, setExportDate] = useState("")
  const [exportTime, setExportTime] = useState("")
  const [job, setJob] = useState<ReturnTrackingImportJob | null>(null)
  const [error, setError] = useState("")
  const [busy, setBusy] = useState(false)
  const [repeated, setRepeated] = useState(false)
  const portal = PORTAL_NAMES[profile]

  // An import left running or waiting when the dialog was closed is picked up again.
  useEffect(() => {
    let active = true
    api<{ jobs: ReturnTrackingImportJob[] }>("/api/returns/tracking/imports")
      .then((res) => {
        const open = res.jobs?.find((entry) => entry.marketplaceId === account.id && !["completed", "cancelled"].includes(entry.status))
        if (active && open) setJob((current) => current ?? open)
      })
      .catch(() => { /* A new upload still works. */ })
    return () => { active = false }
  }, [account.id])

  const running = job !== null && RUNNING.includes(job.status)
  useEffect(() => {
    if (!job || !running) return
    const timer = setTimeout(() => {
      api<{ job: ReturnTrackingImportJob }>(`/api/returns/tracking/imports/${job.id}`)
        .then((res) => {
          setJob(res.job)
          setError("")
          if (res.job.status === "completed") onImported()
        })
        .catch((err) => { setError(messageOf(err)); setJob({ ...job }) })
    }, 1500)
    return () => clearTimeout(timer)
  }, [job, running, onImported])

  const call = async (path: string, body?: FormData) => {
    setBusy(true)
    setError("")
    try {
      const res = await api<{ job: ReturnTrackingImportJob; repeated?: boolean }>(path, { method: "POST", body })
      setRepeated(Boolean(res.repeated))
      setJob(res.job)
    } catch (err) { setError(messageOf(err)) }
    finally { setBusy(false) }
  }
  const upload = () => {
    if (!file || !month) return
    const body = new FormData()
    body.append("file", file)
    body.append("marketplaceId", String(account.id))
    body.append("reportMonth", month)
    if (exportDate) body.append("exportAt", exportTime ? `${exportDate}T${exportTime}+05:30` : exportDate)
    void call("/api/returns/tracking/imports", body)
  }

  const preview = job?.preview
  const needsSeller = profile === "ajio" && job?.status === "ready" && preview?.sellerConfirmed === false
  const uploadBlock = busy || running ? "Wait for the current step to finish." : !month ? "Choose the month this report belongs to first." : !file ? "Choose an .xlsx file first." : undefined
  const importBlock = busy ? "Wait for the current step to finish." : job?.status !== "ready" ? "Preview a file first." : needsSeller ? "An administrator has to confirm the seller first." : undefined

  return <>
    <p className="policy-note-banner">A report belongs to one month. {profile === "ajio"
      ? "The month is the month of Return Created Date. Lines with quantity 0 are skipped."
      : "The month is the month of return_approval_date. Only the Returns sheet is read, and the file is saved to the account chosen above."}</p>
    {error && <div className="form-error" role="alert">{error}</div>}
    <div className="trk-upload-form">
      <label className="form-field">Month this report is for
        <select value={month} disabled={running} title={running ? "An import is running." : undefined} onChange={(event) => { setMonth(event.target.value); setJob(null) }}>
          <option value="">Choose a month…</option>
          {months.map((value) => <option key={value} value={value}>{monthLabel(value)}</option>)}
        </select>
      </label>
      <label className="form-field">{portal} returns report (.xlsx)
        <input type="file" accept=".xlsx" disabled={running} title={running ? "An import is running." : undefined} onChange={(event) => { setFile(event.target.files?.[0] || null); setJob(null) }} />
      </label>
      <fieldset className="form-field" disabled={running} title={running ? "An import is running." : undefined}>
        <legend>Download date (optional)</legend><DateField label="Day the report was downloaded" value={exportDate} onChange={(value) => { setExportDate(value); setJob(null) }} />
      </fieldset>
      <label className="form-field">Download time (optional, IST)
        <input type="time" value={exportTime} disabled={running || !exportDate} title={running ? "An import is running." : !exportDate ? "Choose the download date first." : undefined}
          onChange={(event) => { setExportTime(event.target.value); setJob(null) }} />
      </label>
    </div>
    <div className="modal-actions trk-upload-preview-bar">
      <button className="btn secondary" disabled={Boolean(uploadBlock)} title={uploadBlock} onClick={upload}>Preview</button>
    </div>
    {job && <div className="trk-preview">
      <h4>{job.filename} · {monthLabel(job.reportMonth)}</h4>
      {running && <p role="status">{RUNNING_LABELS[job.status]}…{job.rowsDone ? ` ${job.rowsDone.toLocaleString("en-IN")} lines` : ""}</p>}
      {job.status === "failed" && <div className="form-error" role="alert"><strong>Import failed.</strong> {job.error}</div>}
      {job.status === "cancelled" && <p role="status">Cancelled. Nothing was saved.</p>}
      {job.status === "completed" && job.result && <div className="upload-success-panel" role="status">
        <h4>{repeated || job.result.idempotent ? "Already imported. This upload made no changes." : `Import complete for ${account.name}`}</h4>
        <dl className="success-details-grid">{RESULT_LABELS.filter(([key]) => job.result!.counts[key] !== undefined).map(([key, label]) => <div key={key}><dt>{label}</dt><dd>{job.result!.counts[key]}</dd></div>)}</dl>
      </div>}
      {preview && job.status !== "completed" && <>
        <p>Account: <strong>{account.name}</strong> · Sheet {preview.sheet}{preview.sellerName ? ` · Seller ${preview.sellerName} (${preview.sellerId})` : ""} · Dates {preview.reportFrom ? istDate(preview.reportFrom) : "—"} to {preview.reportTo ? istDate(preview.reportTo) : "—"}</p>
        <dl className="success-details-grid">{([
          ["Lines in file", preview.counts.total], ["Ready to import", preview.counts.accepted], ["Need review", preview.counts.review], ["Refused", preview.counts.quarantine],
          ["Skipped (quantity 0)", preview.stats.skippedZero], ["Not in this month", preview.counts.outside_range], ["Repeated in file", preview.counts.duplicate],
          ["Units", preview.stats.units], ["Reported delivered", preview.stats.delivered], ["Virtual", preview.stats.virtual], ["No delivery signal", preview.stats.noSignal],
          ["Cancelled", preview.stats.cancelled], ["Completed, delivery unverified", preview.stats.completionUnverified], ["Lost", preview.stats.lost],
          ...Object.entries(preview.stats.types), ...Object.entries(preview.stats.fulfilment),
        ] as [string, number][]).map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{(value ?? 0).toLocaleString("en-IN")}</dd></div>)}</dl>
        {preview.samples.length > 0 && <details><summary>First lines, with the SKU as written and as matched</summary>
          <div className="table-container"><table className="data-table"><thead><tr>{["Line", "SKU in file", "SKU", "Return type", "Fulfilment", "Delivered"].map((label) => <th key={label}>{label}</th>)}</tr></thead>
            <tbody>{preview.samples.map((row) => <tr key={row.line}><td>{row.line}</td><td>{row.rawSku}</td><td>{row.sku}</td><td>{row.returnType}</td><td>{row.fulfilment}</td><td>{row.delivered ? "Yes" : "No"}</td></tr>)}</tbody></table></div>
        </details>}
        {preview.errors.length > 0 && <details><summary>Lines refused or to review (first {preview.errors.length})</summary>
          <ul>{preview.errors.map((row) => <li key={row.line}>Line {row.line}: {row.reasons.join("; ")}</li>)}</ul></details>}
        {needsSeller && <div className="trk-warn" role="alert">
          <p>This is the first report from POB ID <strong>{preview.sellerId}</strong>. An administrator confirms once that it belongs to {account.name}.</p>
          <button className="btn secondary" disabled={busy || !isAdminUser(user)} title={!isAdminUser(user) ? "Only an administrator can confirm a seller." : busy ? "Saving." : undefined}
            onClick={() => void call(`/api/returns/tracking/imports/${job.id}/confirm-seller`)}>Confirm: {preview.sellerId} is {account.name}</button>
        </div>}
      </>}
      <div className="modal-actions">
        {job.status === "failed" && <button className="btn secondary" disabled={busy} title={busy ? "Please wait." : undefined} onClick={() => void call(`/api/returns/tracking/imports/${job.id}/retry`)}>Try again</button>}
        {["pending", "parsing", "validating", "ready", "failed"].includes(job.status) && <button className="btn secondary" disabled={busy} title={busy ? "Please wait." : undefined}
          onClick={() => void call(`/api/returns/tracking/imports/${job.id}/cancel`)}>Cancel import</button>}
      </div>
    </div>}
    <div className="modal-actions">
      <button className="btn secondary" onClick={onClose}>Close</button>
      {job?.status !== "completed" && <button className="btn primary" disabled={Boolean(importBlock)} title={importBlock} onClick={() => void call(`/api/returns/tracking/imports/${job!.id}/commit`)}>
        Import into {job ? monthLabel(job.reportMonth) : month ? monthLabel(month) : "the chosen month"}</button>}
    </div>
  </>
}
