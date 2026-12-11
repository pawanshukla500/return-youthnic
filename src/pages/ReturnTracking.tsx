import { useEffect, useState } from "react"
import { api, downloadFile } from "../api"
import { DateField } from "../date-field"
import { Loading, PageError } from "../shell"
import type {
  AccountOption, ReturnTrackingItem, ReturnTrackingResponse, ReturnTrackingSummary,
  ReturnTrackingOrderCountsResponse, ReturnTrackingPreview, ReturnTrackingImportResult, ReturnTrackingStatus,
} from "../types"
import { Badge, Icon, MarketplaceBadge, Modal } from "../ui"

const STATUS_LABELS: Record<ReturnTrackingStatus, string> = {
  awaiting_receipt: "Awaiting receipt", eligible_rnr: "Eligible RNR", expired_unclaimed: "Expired unclaimed",
  portal_delivered_discrepancy: "Portal delivered, verify date", received: "Delivered", received_late: "Delivered after 60 days",
  delayed_rts_eligible: "Delayed RTS eligible", delayed_rts_expired: "Delayed RTS expired",
  needs_verification: "Needs verification", claim_draft: "Claim draft", claim_submitted: "Claim submitted",
  received_after_filing: "Received after filing",
}
const CARDS: { label: string; count: keyof ReturnTrackingSummary; status?: string; receiptState?: string }[] = [
  { label: "Actively eligible", count: "activelyEligible", status: "eligible" },
  { label: "Expiring soon", count: "expiringSoon", status: "expiring_soon" },
  { label: "Delayed delivery", count: "delayedDelivery", status: "delayed" },
  { label: "Portal-delivered discrepancies", count: "portalDeliveredDiscrepancies", receiptState: "discrepancy" },
  { label: "Received after 60 days", count: "receivedAfter60", status: "received_late" },
  { label: "Expired", count: "expired", status: "expired_unclaimed" },
  { label: "Needs verification", count: "needsVerification", status: "needs_verification" },
]
const messageOf = (error: unknown) => error instanceof Error ? error.message : "Request failed."
const istDate = (value: string) => new Intl.DateTimeFormat("en-GB", { dateStyle: "medium", timeZone: "Asia/Kolkata" }).format(new Date(value))
const eligible = (row: ReturnTrackingItem) => row.spfStatus === "eligible_rnr" || row.spfStatus === "delayed_rts_eligible"
const claimDemand = (row: ReturnTrackingItem & { spfClaimDemand?: boolean }) => row.spfClaimDemand ?? (eligible(row) || (row.spfStatus === "claim_draft" &&
  row.ageDays !== null && row.ageDays >= 60 && row.ageDays <= 120 && !row.actualDeliveredAt && !row.firstReceiptAt &&
  !["delivered", "ret delivered", "return delivered", "dls"].includes(row.portalStatus.trim().toLowerCase())))

export function ReturnTracking() {
  const [accounts, setAccounts] = useState<AccountOption[]>([])
  const [accountError, setAccountError] = useState("")
  const [filters, setFilters] = useState({
    marketplaceId: "", reportMonth: "", returnType: "", warehouse: "", model: "",
    receiptState: "", status: "tracking", dateFrom: "", dateTo: "", search: "",
  })
  const [search, setSearch] = useState("")
  const [page, setPage] = useState(1)
  const [refresh, setRefresh] = useState(0)
  const [data, setData] = useState<ReturnTrackingResponse | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState("")
  const [groupBy, setGroupBy] = useState<"day" | "month">("day")
  const [counts, setCounts] = useState<ReturnTrackingOrderCountsResponse | null>(null)
  const [countsLoading, setCountsLoading] = useState(true)
  const [countsError, setCountsError] = useState("")
  const [exporting, setExporting] = useState(false)
  const [actionError, setActionError] = useState("")
  const [action, setAction] = useState<{ kind: "prepare" | "ticket" | "note"; row: ReturnTrackingItem } | null>(null)
  const [actionValue, setActionValue] = useState("")
  const [saving, setSaving] = useState(false)
  const [uploadOpen, setUploadOpen] = useState(false)
  const [file, setFile] = useState<File | null>(null)
  const [uploadAccount, setUploadAccount] = useState("auto")
  const [exportDate, setExportDate] = useState("")
  const [exportTime, setExportTime] = useState("")
  const [slashConfirmed, setSlashConfirmed] = useState(false)
  const [preview, setPreview] = useState<ReturnTrackingPreview | null>(null)
  const [importResult, setImportResult] = useState<ReturnTrackingImportResult | null>(null)
  const [uploadError, setUploadError] = useState("")
  const [uploading, setUploading] = useState(false)

  const query = new URLSearchParams(Object.entries(filters).filter(([, value]) => value)).toString()
  const changeFilter = (key: keyof typeof filters, value: string) => {
    setFilters((previous) => ({ ...previous, [key]: value }))
    setPage(1)
  }
  useEffect(() => {
    let active = true
    api<{ accounts: AccountOption[] }>("/api/accounts")
      .then((res) => { if (active) setAccounts(res.accounts) })
      .catch((err) => { if (active) setAccountError(messageOf(err)) })
    return () => { active = false }
  }, [])
  useEffect(() => {
    let active = true
    setLoading(true)
    setError("")
    api<ReturnTrackingResponse>(`/api/returns/tracking?${query}&page=${page}&limit=50`)
      .then((res) => { if (active) setData(res) })
      .catch((err) => { if (active) setError(messageOf(err)) })
      .finally(() => { if (active) setLoading(false) })
    return () => { active = false }
  }, [query, page, refresh])
  useEffect(() => {
    let active = true
    setCountsLoading(true)
    setCountsError("")
    api<ReturnTrackingOrderCountsResponse>(`/api/returns/tracking/order-counts?${query}&groupBy=${groupBy}`)
      .then((res) => { if (active) setCounts(res) })
      .catch((err) => { if (active) setCountsError(messageOf(err)) })
      .finally(() => { if (active) setCountsLoading(false) })
    return () => { active = false }
  }, [query, groupBy, refresh])

  const openAction = (kind: "prepare" | "ticket" | "note", row: ReturnTrackingItem) => {
    setAction({ kind, row })
    setActionValue(kind === "note" ? row.operatorNote : "")
    setActionError("")
  }
  const saveAction = async () => {
    if (!action) return
    setSaving(true)
    setActionError("")
    try {
      const { kind, row } = action
      const path = kind === "note" ? `/api/returns/tracking/${row.id}/note`
        : kind === "ticket" ? `/api/returns/tracking/claims/${row.claimId}/submit` : "/api/returns/tracking/claim"
      const result = await api<{ created?: boolean; claimId?: number }>(path, {
        method: kind === "note" ? "PATCH" : "POST",
        body: JSON.stringify(kind === "note" ? { note: actionValue } : kind === "ticket"
          ? { ticketNumber: actionValue.trim() } : { trackingRecordId: row.id }),
      })
      if (kind === "prepare" && result?.created === false) {
        setActionError(`This order already has claim #${result.claimId}; no new draft was made.`)
        setRefresh((value) => value + 1)
        return
      }
      setAction(null)
      setRefresh((value) => value + 1)
    } catch (err) { setActionError(messageOf(err)) }
    finally { setSaving(false) }
  }
  const resetPreview = () => { setPreview(null); setImportResult(null); setUploadError("") }
  const upload = async (commit: boolean) => {
    if (!file || (commit && (!preview || preview.blocked))) return
    setUploading(true)
    setUploadError("")
    try {
      const body = new FormData()
      body.append("file", file)
      body.append("marketplaceId", uploadAccount)
      if (slashConfirmed) body.append("slashFormat", "mdy")
      if (exportDate) body.append("exportAt", exportTime ? `${exportDate}T${exportTime}` : exportDate)
      if (commit) {
        body.append("fileHash", preview!.fileHash)
        setImportResult(await api<ReturnTrackingImportResult>("/api/returns/tracking/upload/commit", { method: "POST", body }))
        setRefresh((value) => value + 1)
      } else {
        setPreview(await api<ReturnTrackingPreview>("/api/returns/tracking/upload/preview", { method: "POST", body }))
      }
    } catch (err) { setUploadError(messageOf(err)) }
    finally { setUploading(false) }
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
  const summary = data?.summary
  const myntraAccounts = accounts.filter((account) => /myntra/i.test(account.name))
  const combinedAccountName = myntraAccounts.map((account) => account.name).join(" & ") || "Accessible Myntra accounts"
  const accountName = myntraAccounts.find((account) => String(account.id) === filters.marketplaceId)?.name || combinedAccountName
  const actionDisabled = saving || (action?.kind === "ticket" && (!action.row.claimId || !/^\d{7,8}$/.test(actionValue.trim())))
  const disabledReason = saving ? "Saving, please wait." : "Enter the 7–8 digit SPF ticket number."

  return (
    <div className="page-content tracking-page">
      <div className="tracking-header-row">
        <div>
          <h2>Return Tracking & SPF Claim Aging</h2>
          <p className="subtitle">Reconcile {accountName} return reports with verified warehouse receipts and monitor SPF deadlines.</p>
        </div>
        <div className="tracking-header-actions">
          <button className="btn primary" disabled={exporting}
            title={exporting ? "Export in progress." : "Download SPF candidates for the selected account, dates and search, regardless of record view. Review evidence before filing; an empty file means no candidates."}
            onClick={async () => {
              setExporting(true); setActionError("")
              try { await downloadFile(`/api/returns/tracking/export?${query}&format=spf`, "myntra-spf-claims.csv") }
              catch (err) { setActionError(messageOf(err)) }
              finally { setExporting(false) }
            }}><Icon name="file" />Download SPF claim file</button>
          <button className="btn secondary" disabled={exporting} title={exporting ? "Export in progress." : "Export filtered records to CSV"}
            onClick={async () => {
              setExporting(true); setActionError("")
              try { await downloadFile(`/api/returns/tracking/export?${query}`, "return-tracking.csv") }
              catch (err) { setActionError(messageOf(err)) }
              finally { setExporting(false) }
            }}><Icon name="file" />Export CSV</button>
          <button className="btn primary" onClick={() => { resetPreview(); setFile(null); setUploadOpen(true) }}><Icon name="upload" />Upload Returns Report</button>
        </div>
      </div>
      {accountError && <PageError message={`Account list: ${accountError}`} />}
      {actionError && !action && <PageError message={actionError} />}
      <div className="stats-grid tracking-kpi-grid">
        {CARDS.map((card) => (
          <button type="button" key={card.count} className={`stat-card ${(card.status ? filters.status === card.status : filters.receiptState === card.receiptState) ? "active-kpi" : ""}`}
            onClick={() => { setFilters((old) => ({ ...old, status: card.status || "", receiptState: card.receiptState || "" })); setPage(1) }}>
            <span className="stat-label">{card.label}</span>
            <div className="stat-value">{loading ? "—" : String(summary?.[card.count] ?? 0)}</div>
          </button>
        ))}
      </div>
      <p className="muted-text">Expiring soon is part of Actively eligible (plus prepared drafts), with ≤20 days left. Counts are return lines, not distinct orders.</p>
      <p className="policy-note-banner">{accountName}: delivered returns stay in Delivered records, not the default tracking queue. Only SPF claim candidates are highlighted. Undelivered: days 60–120; delayed RTS/RTO beyond 120 days: file within 7 days of delivery. A dated LMDO proves Myntra delivery for PPMP and FBM, not warehouse receipt.</p>
      <div className="tracking-account-bar">
        <span className="account-bar-label">Account:</span>
        {myntraAccounts.length > 1 && <button aria-pressed={!filters.marketplaceId} className={`account-pill ${!filters.marketplaceId ? "active" : ""}`} onClick={() => changeFilter("marketplaceId", "")}>{combinedAccountName}</button>}
        {myntraAccounts.map((account) => <button key={account.id} aria-label={account.name} aria-pressed={filters.marketplaceId === String(account.id)} className={`account-pill ${filters.marketplaceId === String(account.id) ? "active" : ""}`}
          onClick={() => changeFilter("marketplaceId", String(account.id))}><MarketplaceBadge name={account.name} /></button>)}
      </div>
      <div className="tracking-status-tabs">
        {[["tracking", "Tracking queue"], ["claimable", "SPF claim demand"], ["delivered", "Delivered records"], ["", "All records"], ["eligible", "Actively eligible"], ["expiring_soon", "Expiring soon"], ["delayed", "Delayed delivery"],
          ["awaiting_receipt", "Awaiting receipt"], ["claim_draft", "Drafts"], ["claim_submitted", "Submitted"]].map(([key, label]) => (
          <button key={key} aria-pressed={filters.status === key} className={`status-tab-btn ${filters.status === key ? "active" : ""}`} onClick={() => {
            setFilters((old) => ({ ...old, status: key, receiptState: "" })); setPage(1)
          }}>{label}</button>
        ))}
      </div>
      <div className="filters-card tracking-filter-box">
        <form className="tracking-search-form" onSubmit={(event) => { event.preventDefault(); changeFilter("search", search.trim()) }}>
          <div className="search-input-wrap"><Icon name="search" />
            <input aria-label="Search returns" placeholder="AWB, Return ID, Order ID, Order Line ID or SKU" value={search} onChange={(event) => setSearch(event.target.value)} />
          </div>
          <button className="btn secondary" type="submit">Search</button>
        </form>
        <div className="tracking-secondary-filters">
          <label className="filter-group">Report month<input type="month" value={filters.reportMonth} onChange={(event) => changeFilter("reportMonth", event.target.value)} /></label>
          <label className="filter-group">Return type<select value={filters.returnType} onChange={(event) => changeFilter("returnType", event.target.value)}>
            <option value="">All</option><option>Courier Return</option><option>Customer Return</option>
          </select></label>
          <label className="filter-group">Warehouse<input value={filters.warehouse} onChange={(event) => changeFilter("warehouse", event.target.value)} /></label>
          <label className="filter-group">Model<input value={filters.model} onChange={(event) => changeFilter("model", event.target.value)} /></label>
          <label className="filter-group">Delivery / receipt state<select value={filters.receiptState} onChange={(event) => {
            setFilters((old) => ({ ...old, receiptState: event.target.value, status: "" })); setPage(1)
          }}>
            <option value="">All</option><option value="received">Delivered or received</option><option value="not_received">Not delivered or received</option>
            <option value="late">Late</option><option value="discrepancy">Discrepancy</option>
          </select></label>
          <label className="filter-group">SPF status<select value={filters.status} onChange={(event) => changeFilter("status", event.target.value)}>
            <option value="tracking">Tracking queue</option><option value="claimable">SPF claim demand</option><option value="delivered">Delivered records</option>
            <option value="">All records</option><option value="eligible">Actively eligible</option><option value="expiring_soon">Expiring soon</option><option value="delayed">Delayed delivery</option>
            {Object.entries(STATUS_LABELS).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
          </select></label>
          <div className="filter-group">Creation date from<DateField label="Creation date from" value={filters.dateFrom} onChange={(value) => changeFilter("dateFrom", value)} /></div>
          <div className="filter-group">Creation date to<DateField label="Creation date to" value={filters.dateTo} onChange={(value) => changeFilter("dateTo", value)} /></div>
          <button className="btn-reset-filters" onClick={() => {
            setFilters({ marketplaceId: "", reportMonth: "", returnType: "", warehouse: "", model: "", receiptState: "", status: "tracking", dateFrom: "", dateTo: "", search: "" })
            setSearch(""); setPage(1)
          }}>Reset Filters</button>
        </div>
      </div>
      <details className="tracking-volume-details">
      <summary>Return volume by type, day and month (all statuses)</summary>
      {!loading && !error && summary && <div className="table-container">
        <h3>Distinct order counts by return type</h3>
        <table className="data-table"><thead><tr><th>Return type</th><th>Orders (distinct)</th><th>Return lines</th><th>Units</th></tr></thead>
          <tbody>{summary.orders.map((row) => <tr key={row.returnType}><td>{row.returnType}</td><td>{row.orders}</td><td>{row.lines}</td><td>{row.units}</td></tr>)}</tbody></table>
        <p className="muted-text">Reference day: {summary.refDay}</p>
      </div>}
      <div className="table-container">
        <h3>Orders by {groupBy === "day" ? "day" : "month"}</h3>
        <div className="tracking-status-tabs">{([["day", "Daily"], ["month", "Monthly"]] as const).map(([key, label]) => (
          <button key={key} className={`status-tab-btn ${groupBy === key ? "active" : ""}`} aria-pressed={groupBy === key} onClick={() => setGroupBy(key)}>{label}</button>
        ))}</div>
        {countsLoading ? <Loading label="Loading order counts…" /> : countsError ? <PageError message={countsError} /> :
          <table className="data-table"><thead><tr><th>Period</th><th>Return type</th><th>Orders (distinct)</th><th>Return lines</th><th>Units</th></tr></thead>
            <tbody>{counts?.rows.map((row) => <tr key={`${row.period}-${row.returnType}`}><td>{row.period}</td><td>{row.returnType}</td><td>{row.orders}</td><td>{row.lines}</td><td>{row.units}</td></tr>)}</tbody></table>}
      </div>
      </details>
      {loading ? <Loading label="Loading return tracking records…" /> : error ? <PageError message={error} /> : !data?.records.length ?
        <div className="empty-state tracking-empty-box"><Icon name="box" /><h3>No Return Tracking Records Found</h3><p>Try broadening the filters or upload a returns report.</p></div> :
        <div className="table-container tracking-table-wrapper" style={{ overflowX: "auto" }}>
          <table className="data-table tracking-table">
            <thead><tr>{["Account", "Return type", "Return Creation Date", "Date source", "Order ID", "Order Line ID", "Return ID", "Return AWB", "Forward AWB", "SKU", "Qty",
              "Portal status / Last modified", "Delivery date (IST) / source", "First verified receipt", "Delivery remark", "SPF status / Deadline", "Review reasons", "Operator note", "Action"].map((label) => <th key={label}>{label}</th>)}</tr></thead>
            <tbody>{data.records.map((row) => <tr key={row.id} className={claimDemand(row) ? "row-spf-demand" : undefined}>
              <td><MarketplaceBadge name={row.marketplaceName} /></td>
              <td><span className={`return-type-badge ${row.returnType === "Courier Return" ? "badge-rto" : "badge-return"}`}>{row.returnType}</span></td>
              <td style={{ whiteSpace: "nowrap" }}>{row.returnCreationDate || "—"}</td><td>{row.effectiveDateSource || "—"}</td>
              {[row.orderId, row.orderLineId, row.returnId, row.returnTrackingNumber, row.forwardTrackingNumber].map((value, index) => <td key={index} style={{ whiteSpace: "nowrap" }}>{value || "—"}</td>)}
              <td><strong>{row.sku || "—"}</strong>{row.myntraSkuCode && <small className="muted-text">Myntra: {row.myntraSkuCode}</small>}</td><td>{row.quantity}</td>
              <td><span className="portal-status-badge">{row.portalStatus || "—"}</span><small>{row.portalSubStatus}</small><small className="muted-text">{row.portalLastModifiedAt || "—"}</small></td>
              <td>{row.actualDeliveredAt ? <>{istDate(row.actualDeliveredAt)}<small>{row.actualDeliverySource === "lmdo_last_modified_on" ? "Myntra LMDO" : row.actualDeliverySource || "Source not recorded"}</small></> : "—"}</td>
              <td>{row.firstReceiptAt || "Not received"}</td><td>{row.deliveryRemark || "—"}</td>
              <td>{claimDemand(row) && <strong className="spf-demand-label">SPF claim demand</strong>}<Badge>{STATUS_LABELS[row.spfStatus]}</Badge><div>{row.deadline || "—"}</div>{row.daysRemaining !== null && <small>{row.daysRemaining} days remaining</small>}</td>
              <td><small>{row.reviewReasons.join("; ") || "—"}</small></td>
              <td><small>{row.operatorNote || "—"}</small><button className="btn secondary" onClick={() => openAction("note", row)}>Edit note</button></td>
              <td>{row.claimState === "submitted" ? <span className="claim-ticket-label">SPF ticket: {row.ticketNumber}</span>
                : row.claimState === "draft" ? <button className="btn-action-claim" disabled={!row.claimId} title={!row.claimId ? "Draft claim ID is missing." : "Record the ticket filed in Myntra SPF."} onClick={() => openAction("ticket", row)}>Record SPF ticket</button>
                : <button className="btn-action-claim" disabled={!eligible(row)} title={eligible(row) ? "Save a local SPF draft; this does not file it." : `Not eligible for preparation: ${STATUS_LABELS[row.spfStatus]}.`}
                  onClick={() => openAction("prepare", row)}>Prepare SPF claim</button>}</td>
            </tr>)}</tbody>
          </table>
          <div className="table-pagination"><span>{data.total} return lines · Page {data.page}</span><div className="pagination-buttons">
            <button className="btn secondary" disabled={page <= 1} title={page <= 1 ? "Already on the first page." : "Previous page"} onClick={() => setPage((value) => value - 1)}>Previous</button>
            <button className="btn secondary" disabled={page * data.limit >= data.total} title={page * data.limit >= data.total ? "Already on the last page." : "Next page"} onClick={() => setPage((value) => value + 1)}>Next</button>
          </div></div>
        </div>}
      {action && <Modal onClose={() => { if (!saving) setAction(null) }}>
        <div className="claim-confirm-modal">
          <h3>{action.kind === "note" ? "Edit operator note" : action.kind === "ticket" ? "Record SPF ticket" : "Prepare SPF claim"}</h3>
          <div className="claim-item-summary">
            <div><strong>Account:</strong> {action.row.marketplaceName}</div>
            {[["Order ID", action.row.orderId], ["Order Line ID", action.row.orderLineId], ["Return ID", action.row.returnId],
              ["Return AWB", action.row.returnTrackingNumber], ["Forward AWB", action.row.forwardTrackingNumber], ["Deadline", action.row.deadline]].map(([label, value]) => <div key={label}><strong>{label}:</strong> {value || "—"}</div>)}
          </div>
          {action.kind === "prepare" && <>
            <p>Category: {action.row.spfStatus === "delayed_rts_eligible" ? "Delayed RTS/RTO" : "Undelivered/RNR"}</p>
            <p className="policy-reminder">Forward QC video in Myntra VMS required for RNR.</p>
            <p>This saves a local <strong>Draft</strong>. It does not file or submit a claim to Myntra.</p>
          </>}
          {action.kind === "ticket" && <label className="form-field">SPF ticket number
            <p>Use the 7–8 digit number from Myntra Partner Portal → Seller Protection Fund, after filing there.</p>
            <input inputMode="numeric" value={actionValue} onChange={(event) => setActionValue(event.target.value)} disabled={saving} title={saving ? "Saving, please wait." : undefined} />
          </label>}
          {action.kind === "note" && <label className="form-field">Operator note<textarea maxLength={2000} value={actionValue} onChange={(event) => setActionValue(event.target.value)} disabled={saving} title={saving ? "Saving, please wait." : undefined} /></label>}
          {actionError && <div className="form-error" role="alert">{actionError}</div>}
          <div className="modal-actions">
            <button className="btn secondary" disabled={saving} title={saving ? "Saving, please wait." : undefined} onClick={() => setAction(null)}>Cancel</button>
            <button className="btn primary" disabled={Boolean(actionDisabled)} title={actionDisabled ? disabledReason : undefined} onClick={() => void saveAction()}>
              {saving ? "Saving…" : action.kind === "prepare" ? "Save Draft" : action.kind === "ticket" ? "Save SPF ticket" : "Save note"}
            </button>
          </div>
        </div>
      </Modal>}
      {uploadOpen && <Modal wide onClose={() => { if (!uploading) setUploadOpen(false) }}>
        <div className="tracking-upload-modal-content">
          <h3>Upload Returns Report</h3>
          <p className="policy-note-banner">Preview the report before importing. Dated LMDO values become delivery dates for PPMP and FBM, not warehouse receipts. Confirm the source format before accepting slash dates. Changing any upload setting requires a new preview.</p>
          {uploadError && <div className="form-error" role="alert">{uploadError}</div>}
          {importResult ? <div className="upload-success-panel" role="status">
            <h4>{importResult.idempotent ? "Already imported — this re-upload made no changes." : "Import complete"}</h4>
            <p>{importResult.marketplaceName} · Batch {importResult.batchId}</p>
            <dl className="success-details-grid">{Object.entries(importResult.counts).map(([key, value]) => <div key={key}><dt>{key}</dt><dd>{value}</dd></div>)}</dl>
            <button className="btn primary" onClick={() => setUploadOpen(false)}>View records</button>
          </div> : <>
            <div className="upload-form">
              <label className="form-field">Account<select value={uploadAccount} disabled={uploading} title={uploading ? "Upload in progress." : undefined} onChange={(event) => { setUploadAccount(event.target.value); resetPreview() }}>
                <option value="auto">Auto-detect from seller ID</option>{accounts.map((account) => <option key={account.id} value={account.id}>{account.name}</option>)}
              </select></label>
              <label className="form-field">Returns report CSV<input type="file" accept=".csv" disabled={uploading} title={uploading ? "Upload in progress." : undefined} onChange={(event) => { setFile(event.target.files?.[0] || null); resetPreview() }} /></label>
              <label className="form-field"><input type="checkbox" checked={slashConfirmed} disabled={uploading}
                title={uploading ? "Upload in progress." : undefined}
                onChange={event => { setSlashConfirmed(event.target.checked); resetPreview() }} />Source profile confirmed as M/D/YYYY</label>
              <fieldset className="form-field" disabled={uploading} title={uploading ? "Upload in progress." : undefined} style={{ border: 0, padding: 0, margin: 0 }}>
                <legend>Export date (optional)</legend><DateField label="Report export date" value={exportDate} onChange={(value) => { setExportDate(value); resetPreview() }} />
              </fieldset>
              <label className="form-field">Export time (optional, IST)<input type="time" value={exportTime} disabled={uploading || !exportDate} title={uploading ? "Upload in progress." : !exportDate ? "Choose an export date first." : undefined}
                onChange={(event) => { setExportTime(event.target.value); resetPreview() }} /></label>
              <button className="btn secondary" disabled={uploading || !file} title={uploading ? "Upload in progress." : !file ? "Choose a CSV file first." : undefined} onClick={() => void upload(false)}>{uploading ? "Processing…" : "Preview"}</button>
            </div>
            {preview && <div>
              <h4>Preview: {preview.filename}</h4>
              <p>Account: {preview.marketplaceName || "Not detected"} · Seller: {preview.sellerId || "Not detected"}</p>
              <p>Cohort months: {preview.cohortMonths.join(", ") || "—"} · Range: {preview.reportFrom || "—"} to {preview.reportTo || "—"}</p>
              <p>Export time: {preview.exportAt || "Not supplied"} · Precision: {preview.exportPrecision}</p>
              <dl className="success-details-grid">{Object.entries(preview.counts).map(([key, value]) => <div key={key}><dt>{key}</dt><dd>{value}</dd></div>)}</dl>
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
              <button className="btn secondary" disabled={uploading} title={uploading ? "Upload in progress." : undefined} onClick={() => setUploadOpen(false)}>Cancel</button>
              <button className="btn primary" disabled={uploading || !preview || preview.blocked} title={uploading ? "Upload in progress." : !preview ? "Preview a file first." : preview.blocked ? preview.fatal.join("; ") || "Resolve fatal errors before importing." : undefined}
                onClick={() => void upload(true)}>Confirm import</button>
            </div>
          </>}
        </div>
      </Modal>}
    </div>
  )
}
