import { Fragment, useEffect, useMemo, useRef, useState } from "react"
import { api, ApiError, downloadFile } from "../api"
import { DateField } from "../date-field"
import { useLiveChanges, type LiveChange } from "../live"
import { Loading, PageError } from "../shell"
import type {
  AccountOption, ReturnTrackingItem, ReturnTrackingResponse, ReturnTrackingStatus, ReturnTrackingSummary,
  ReturnTrackingOrderCountsResponse, ReturnTrackingUpload, ReturnTrackingUploadsResponse,
} from "../types"
import { Icon, MarketplaceBadge, Modal } from "../ui"
import { isAdminUser } from "../access"
import { useWorkspace } from "../workspace"
import { ReturnTrackingCoverage } from "./ReturnTrackingCoverage"
import { ClaimGuideDialog } from "./tracking/ClaimGuideDialog"
import { ReportCoverage } from "./tracking/ReportCoverage"
import { UploadReportDialog } from "./tracking/UploadReportDialog"
import { buildAlerts, deliveryView, isoDay, istDate, monthLabel, reportIsOld, trackingMonths } from "./tracking/tracking-logic"

const STATUS_LABELS: Record<ReturnTrackingStatus, string> = {
  awaiting_receipt: "Awaiting receipt", eligible_rnr: "Eligible RNR", expired_unclaimed: "Expired unclaimed",
  portal_delivered_discrepancy: "Portal delivered, verify date", received: "Delivered", received_late: "Delivered after 60 days",
  delayed_rts_eligible: "Delayed RTS eligible", delayed_rts_expired: "Delayed RTS expired",
  needs_verification: "Needs verification", claim_draft: "Claim draft", claim_submitted: "Claim submitted",
  received_after_filing: "Received after filing",
}
const CLAIM_LABELS: Partial<Record<ReturnTrackingStatus, string>> = {
  eligible_rnr: "Undelivered / RNR", delayed_rts_eligible: "Delayed RTS/RTO >120 days", claim_draft: "Draft saved",
}
const KPIS: { label: string; count: keyof ReturnTrackingSummary; status: string; note: string; tone: string }[] = [
  { label: "Not delivered", count: "inTransit", status: "tracking", note: "no delivery or bench receipt yet", tone: "warn" },
  { label: "Claim now", count: "claimDemand", status: "claimable", note: "not delivered, day 60 to 120", tone: "bad" },
  { label: "Closing in 7 days", count: "claimDueSoon", status: "claim_due_soon", note: "file before the window closes", tone: "bad" },
  { label: "Opens in 7 days", count: "opensSoon", status: "opens_soon", note: "reach day 60 within a week", tone: "info" },
  { label: "Delivered", count: "deliveredRecords", status: "delivered", note: "kept as record, not highlighted", tone: "ok" },
]
const TABS: [string, string, keyof ReturnTrackingSummary][] = [
  ["tracking", "Not delivered", "inTransit"], ["claimable", "Claim now", "claimDemand"], ["claim_draft", "Drafts", "claimDrafts"],
  ["submitted", "Submitted", "claimsSubmitted"], ["delivered", "Delivered", "deliveredRecords"], ["", "All records", "totalLines"],
]
const VIEWS: { label: string; count: keyof ReturnTrackingSummary; status?: string; receiptState?: string }[] = [
  { label: "Actively eligible", count: "activelyEligible", status: "eligible" },
  { label: "Expiring soon", count: "expiringSoon", status: "expiring_soon" },
  { label: "Delayed delivery", count: "delayedDelivery", status: "delayed" },
  { label: "Awaiting receipt", count: "awaitingReceipt", status: "awaiting_receipt" },
  { label: "Portal-delivered discrepancies", count: "portalDeliveredDiscrepancies", receiptState: "discrepancy" },
  { label: "Received after 60 days", count: "receivedAfter60", status: "received_late" },
  { label: "Expired", count: "expired", status: "expired_unclaimed" },
  { label: "Needs verification", count: "needsVerification", status: "needs_verification" },
]
const DEFAULT_FILTERS = {
  marketplaceId: "", reportMonth: "", returnType: "", warehouse: "", model: "",
  receiptState: "", status: "tracking", dateFrom: "", dateTo: "", search: "",
}
const ALERTS_SHOWN = 3
const SPF_WINDOW_OPENS = 60
const SPF_WINDOW_CLOSES = 120
const messageOf = (error: unknown) => error instanceof Error ? error.message : "Request failed."
const eligible = (row: ReturnTrackingItem) => row.spfStatus === "eligible_rnr" || row.spfStatus === "delayed_rts_eligible"
const claimDemand = (row: ReturnTrackingItem & { spfClaimDemand?: boolean }) => row.spfClaimDemand ?? (eligible(row) || (row.spfStatus === "claim_draft" &&
  row.ageDays !== null && row.ageDays >= 60 && row.ageDays <= 120 && !row.actualDeliveredAt && !row.firstReceiptAt &&
  !["delivered", "ret delivered", "return delivered", "dls"].includes(row.portalStatus.trim().toLowerCase())))

function SpfWindow({ row }: { row: ReturnTrackingItem }) {
  const created = <small className="muted-text">Created <span>{row.returnCreationDate || "—"}</span></small>
  if (row.deliveryState !== "not_delivered" || row.ageDays === null) return <div className="spf-window-cell"><span className="muted-text">{row.deliveryState === "not_delivered" ? "No return date" : "Not needed"}</span>{created}</div>
  const marker = `${Math.min(row.ageDays, SPF_WINDOW_CLOSES) / SPF_WINDOW_CLOSES * 100}%`
  return <div className="spf-window-cell">
    <div className="spf-window-bar" role="img" aria-label={`Day ${row.ageDays} of the ${SPF_WINDOW_CLOSES}-day SPF window; claims open on day ${SPF_WINDOW_OPENS}`}>
      <span className="spf-window-zone" /><span className={`spf-window-marker ${row.ageDays > SPF_WINDOW_CLOSES ? "closed" : ""}`} style={{ left: marker }} />
    </div>
    <small>Day {row.ageDays} of {SPF_WINDOW_CLOSES}</small>{created}
  </div>
}

function FileBy({ row }: { row: ReturnTrackingItem }) {
  if (row.claimState === "submitted") return <span className="muted-text">Filed</span>
  if (row.spfStatus === "awaiting_receipt" && row.returnCreationDate && row.ageDays !== null && row.ageDays < SPF_WINDOW_OPENS) {
    return <div className="file-by-cell"><span>Opens {isoDay(row.returnCreationDate, SPF_WINDOW_OPENS)}</span><small>in {SPF_WINDOW_OPENS - row.ageDays} days</small></div>
  }
  if (!row.deadline || row.daysRemaining === null || row.daysRemaining < 0) return <span className="muted-text">{row.deadline ? "Window closed" : "—"}</span>
  return <div className="file-by-cell"><strong className={row.daysRemaining <= 7 ? "file-by-urgent" : undefined}>{isoDay(row.deadline)}</strong>
    <small>{row.daysRemaining} days left</small></div>
}

type Action = "prepare" | "ticket" | "filed" | "note"

export function ReturnTracking() {
  const { user } = useWorkspace()
  const [accounts, setAccounts] = useState<AccountOption[]>([])
  const [accountError, setAccountError] = useState("")
  const [filters, setFilters] = useState(DEFAULT_FILTERS)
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
  const [uploads, setUploads] = useState<ReturnTrackingUpload[]>([])
  const [uploadsLoading, setUploadsLoading] = useState(true)
  const [uploadsError, setUploadsError] = useState("")
  const [exporting, setExporting] = useState(false)
  const [actionError, setActionError] = useState("")
  const [action, setAction] = useState<{ kind: Action; row: ReturnTrackingItem } | null>(null)
  const [actionValue, setActionValue] = useState("")
  const [filedOn, setFiledOn] = useState("")
  const [confirmable, setConfirmable] = useState(false)
  const [coverageOpen, setCoverageOpen] = useState(false)
  const [guideOpen, setGuideOpen] = useState(false)
  const [upload, setUpload] = useState<{ marketplaceId: string; month: string } | null>(null)
  const [liveNote, setLiveNote] = useState("")
  const [allAlerts, setAllAlerts] = useState(false)
  const title = useRef<HTMLHeadingElement>(null)
  const coverageWasOpen = useRef(false)
  // Deciding the coverage can remove the banner and its button: then focus goes to the page title, not nowhere.
  useEffect(() => {
    if (coverageOpen) { coverageWasOpen.current = true; return }
    if (coverageWasOpen.current && (!document.activeElement || document.activeElement === document.body)) title.current?.focus()
    coverageWasOpen.current = false
  }, [coverageOpen])
  const [saving, setSaving] = useState(false)
  const [openRow, setOpenRow] = useState<number | null>(null)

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
      .then((res) => {
        if (!active) return
        setData(res)
        // The last row of the last page was filed or moved: show the page that is now the last one.
        if (!res.records.length && page > 1) setPage(Math.max(1, Math.ceil(res.total / res.limit)))
      })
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
  useEffect(() => {
    let active = true
    api<ReturnTrackingUploadsResponse>("/api/returns/tracking/uploads")
      .then((res) => { if (active) { setUploads(res.uploads); setUploadsError("") } })
      .catch((err) => { if (active) setUploadsError(messageOf(err)) })
      .finally(() => { if (active) setUploadsLoading(false) })
    return () => { active = false }
  }, [refresh])
  // Any change another screen or person made reloads this one through the scoped routes; a new report also says what it left undelivered.
  useLiveChanges((change: LiveChange) => {
    if (["upload.activated", "claim.updated", "tracking.report", "resync"].includes(change.kind)) setRefresh((value) => value + 1)
    if (change.kind === "tracking.report") {
      const name = accounts.find((account) => account.id === change.marketplaceId)?.name || "A Myntra account"
      setLiveNote(`${name}: a new report was imported. ${(change.notDelivered ?? 0).toLocaleString("en-IN")} returns are not delivered; ${(change.claimNow ?? 0).toLocaleString("en-IN")} can be claimed now.`)
    }
  })

  const openAction = (kind: Action, row: ReturnTrackingItem) => {
    setAction({ kind, row })
    setFiledOn(data?.refDay || "")
    setConfirmable(false)
    setActionValue(kind === "note" ? row.operatorNote : "")
    setActionError("")
  }
  const saveAction = async (confirmed = false) => {
    if (!action) return
    setSaving(true)
    setActionError("")
    try {
      const { kind, row } = action
      const path = kind === "note" ? `/api/returns/tracking/${row.id}/note`
        : kind === "ticket" ? `/api/returns/tracking/claims/${row.claimId}/submit` : "/api/returns/tracking/claim"
      const result = await api<{ created?: boolean; claimId?: number }>(path, {
        method: kind === "note" ? "PATCH" : "POST",
        body: JSON.stringify(kind === "note" ? { note: actionValue } : kind === "prepare" ? { trackingRecordId: row.id }
          : { ticketNumber: actionValue.trim(), filedOn, ...(confirmed && { confirmed }), ...(kind === "filed" && { trackingRecordId: row.id }) }),
      })
      if (kind === "prepare" && result?.created === false) {
        setActionError(`This order already has claim #${result.claimId}; no new draft was made.`)
        setRefresh((value) => value + 1)
        return
      }
      setAction(null)
      setRefresh((value) => value + 1)
    } catch (err) {
      setActionError(messageOf(err))
      setConfirmable(err instanceof ApiError && err.body.confirmable === true)
    } finally { setSaving(false) }
  }
  const releaseBenchScan = async (row: ReturnTrackingItem) => {
    if (!window.confirm(`Did you check that the parcel scanned on ${istDate(row.benchSeenAt!)} is not return ${row.returnId || row.orderId}? It can then be claimed as not received.`)) return
    setActionError("")
    try {
      await api(`/api/returns/tracking/${row.id}/not-at-bench`, { method: "POST" })
      setRefresh((value) => value + 1)
    } catch (err) { setActionError(messageOf(err)) }
  }
  const download = async (path: string, name: string) => {
    setExporting(true); setActionError("")
    try { await downloadFile(path, name) }
    catch (err) { setActionError(messageOf(err)) }
    finally { setExporting(false) }
  }
  const summary = data?.summary
  const myntraAccounts = accounts.filter((account) => /myntra/i.test(account.name))
  const combinedAccountName = myntraAccounts.map((account) => account.name).join(" & ") || "Accessible Myntra accounts"
  const accountName = myntraAccounts.find((account) => String(account.id) === filters.marketplaceId)?.name || combinedAccountName
  const recordsTicket = action?.kind === "ticket" || action?.kind === "filed"
  const corrects = recordsTicket && action?.row.claimState === "submitted"
  const badTicket = recordsTicket && !/^\d{7,8}$/.test(actionValue.trim())
  const actionDisabled = saving || badTicket || (recordsTicket && !filedOn)
  const actionTitle = action?.kind === "note" ? "Edit operator note" : corrects ? "Correct SPF ticket" : recordsTicket ? "Record SPF ticket" : "Prepare SPF claim"
  const disabledReason = saving ? "Saving, please wait." : badTicket ? "Enter the 7–8 digit SPF ticket number." : "Enter the day you filed the claim on Myntra."
  const reports = (data?.reports || []).filter((report) => report.reportAt)
  const refDay = data?.refDay || summary?.refDay || new Date().toISOString().slice(0, 10)
  const months = useMemo(() => trackingMonths(refDay), [refDay])
  const admin = isAdminUser(user)
  const alerts = useMemo(() => buildAlerts({ summary, reports, refDay, uploads, accounts: myntraAccounts, admin }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [summary, data?.reports, refDay, uploads, accounts, admin])
  const countOf = (key: keyof ReturnTrackingSummary) => loading || !summary ? "—" : String(summary[key] ?? 0)
  const setView = (status: string, receiptState = "") => { setFilters((old) => ({ ...old, status, receiptState })); setPage(1) }
  const extraFilters = [filters.returnType, filters.warehouse, filters.model, filters.receiptState, filters.dateFrom, filters.dateTo].filter(Boolean).length
  const openUpload = (marketplaceId = filters.marketplaceId, month = filters.reportMonth) => setUpload({ marketplaceId, month })
  const claimFileQuery = (marketplaceId = filters.marketplaceId) => new URLSearchParams(Object.entries({ ...filters, marketplaceId }).filter(([, value]) => value)).toString()
  const selectedView = filters.status === "claimable" && !filters.receiptState

  return (
    <div className="page-content tracking-page">
      <div className="tracking-header-row">
        <div>
          <h2 ref={title} tabIndex={-1}>Return tracking</h2>
          <p className="subtitle">{accountName} · {filters.reportMonth ? monthLabel(filters.reportMonth) : "All months"} · SPF v5.1 · Reference day {summary?.refDay || "—"} (IST)</p>
          {reports.length > 0 && <p className="subtitle">{reports.map((report) => `${report.marketplaceName}: report of ${istDate(report.reportAt!)}`).join(" · ")}</p>}
        </div>
        <div className="tracking-header-actions">
          <button className="btn primary" onClick={() => openUpload()}><Icon name="upload" />Upload Returns Report</button>
          <button className="btn secondary" onClick={() => setGuideOpen(true)} title="What you need to file a claim on each marketplace"><Icon name="claim" />Claim guide</button>
          {admin && <button className="btn secondary" onClick={() => setCoverageOpen(true)}>Claim coverage</button>}
          <button className="btn secondary" disabled={exporting} title={exporting ? "Export in progress." : "Export filtered records to CSV"}
            onClick={() => void download(`/api/returns/tracking/export?${query}`, "return-tracking.csv")}><Icon name="file" />Export CSV</button>
          <button className="btn secondary tracking-claim-file-btn" disabled={exporting}
            title={exporting ? "Export in progress." : "Download SPF candidates for the selected account, month and search, regardless of record view. Review evidence before filing; an empty file means no candidates."}
            onClick={() => void download(`/api/returns/tracking/export?${query}&format=spf`, "myntra-spf-claims.csv")}><Icon name="file" />Download SPF claim file</button>
        </div>
      </div>
      {accountError && <PageError message={`Account list: ${accountError}`} />}
      {actionError && !action && <PageError message={actionError} />}
      {liveNote && <div className="trk-live-note" role="status"><Icon name="bell" size={16} /><span>{liveNote}</span>
        <button className="btn-row-details" onClick={() => { setLiveNote(""); setView("tracking") }}>Show not delivered</button>
        <button className="btn-row-details" aria-label="Dismiss" onClick={() => setLiveNote("")}><Icon name="close" size={14} /></button></div>}

      <div className="tracking-kpi-grid">
        {KPIS.map((card) => {
          const active = filters.status === card.status && !filters.receiptState
          return <button type="button" key={card.count} aria-pressed={active} className={`stat-card kpi-${card.tone} ${active ? "active-kpi" : ""}`}
            title={`Show: ${card.label}`} onClick={() => setView(card.status)}>
            <span className="stat-label">{card.label}</span>
            <span className="stat-value">{countOf(card.count)}</span>
            <span className="stat-subtext">{card.note}</span>
          </button>
        })}
      </div>

      <div className="trk-split">
      {alerts.length > 0 && <section className="trk-alerts" aria-label="Needs attention">
        <div className="trk-section-head"><h3>Needs attention</h3><span className="muted-text">{alerts.length}</span></div>
        <ul>{(allAlerts ? alerts : alerts.slice(0, ALERTS_SHOWN)).map((alert) => <li key={alert.key} className={`trk-alert trk-alert-${alert.tone}`}>
          <Icon name={alert.tone === "info" ? "bell" : "alert"} size={16} /><span>{alert.text}</span>
          {alert.view && <button className="btn-row-details" onClick={() => setView(alert.view!)}>Show them</button>}
          {alert.action === "upload" && <button className="btn-row-details" onClick={() => openUpload()}>Upload report</button>}
          {alert.action === "coverage" && <button className="btn-row-details" onClick={() => setCoverageOpen(true)}>Set claim coverage</button>}
        </li>)}</ul>
        {alerts.length > ALERTS_SHOWN && <button className="btn-row-details trk-more" aria-expanded={allAlerts} onClick={() => setAllAlerts(!allAlerts)}>
          {allAlerts ? "Show fewer" : `Show ${alerts.length - ALERTS_SHOWN} more`}</button>}
      </section>}

      <ReportCoverage accounts={myntraAccounts} months={months} uploads={uploads} loading={uploadsLoading} error={uploadsError} onUpload={openUpload} />
      </div>

      <div className="tracking-queue-card">
        <div className="trk-filter-row">
          <div className="tracking-account-bar" role="group" aria-label="Marketplace account">
            {myntraAccounts.length > 1 && <button aria-pressed={!filters.marketplaceId} className={`account-pill ${!filters.marketplaceId ? "active" : ""}`} onClick={() => changeFilter("marketplaceId", "")}>All Myntra</button>}
            {myntraAccounts.map((account) => <button key={account.id} aria-label={account.name} aria-pressed={filters.marketplaceId === String(account.id)} className={`account-pill ${filters.marketplaceId === String(account.id) ? "active" : ""}`}
              onClick={() => changeFilter("marketplaceId", String(account.id))}><MarketplaceBadge name={account.name} /></button>)}
          </div>
          <label className="trk-month-filter">Month
            <select aria-label="Month" value={filters.reportMonth} onChange={(event) => changeFilter("reportMonth", event.target.value)} title="Returns created in this month">
              <option value="">All months</option>{months.map((month) => <option key={month} value={month}>{monthLabel(month)}</option>)}
            </select>
          </label>
        </div>
        <div className="tracking-status-tabs" role="group" aria-label="Record view">
          {TABS.map(([key, label, count]) => (
            <button key={key} aria-pressed={filters.status === key && !filters.receiptState} className={`status-tab-btn ${filters.status === key && !filters.receiptState ? "active" : ""}`}
              onClick={() => setView(key)}>{label}<span className="tab-count">{countOf(count)}</span></button>
          ))}
        </div>
        <div className="tracking-filter-box">
          <form className="tracking-search-form" onSubmit={(event) => { event.preventDefault(); changeFilter("search", search.trim()) }}>
            <div className="search-input-wrap"><Icon name="search" />
              <input aria-label="Search returns" placeholder="AWB, Return ID, Order ID, Order Line ID or SKU" value={search} onChange={(event) => setSearch(event.target.value)} />
            </div>
            <button className="btn secondary" type="submit">Search</button>
          </form>
          <details className="tracking-more-filters">
            <summary>More filters{extraFilters ? ` (${extraFilters})` : ""}</summary>
            <div className="tracking-secondary-filters">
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
                <option value="claimable">SPF claim demand</option><option value="claim_due_soon">Claim due in 7 days</option><option value="opens_soon">Window opens in 7 days</option><option value="tracking">Not delivered</option>
                <option value="delivered">Delivered records</option><option value="submitted">Submitted (any)</option><option value="">All records</option>
                <option value="eligible">Actively eligible</option><option value="expiring_soon">Expiring soon</option><option value="delayed">Delayed delivery</option>
                <option value="claim_blocked">Claim coverage not decided</option>
                {Object.entries(STATUS_LABELS).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
              </select></label>
              <div className="filter-group">Creation date from<DateField label="Creation date from" value={filters.dateFrom} onChange={(value) => changeFilter("dateFrom", value)} /></div>
              <div className="filter-group">Creation date to<DateField label="Creation date to" value={filters.dateTo} onChange={(value) => changeFilter("dateTo", value)} /></div>
              <button className="btn-reset-filters" onClick={() => { setFilters(DEFAULT_FILTERS); setSearch(""); setPage(1) }}>Reset Filters</button>
            </div>
            <div className="tracking-view-chips" role="group" aria-label="Other views">
              {VIEWS.map((view) => {
                const active = view.status ? filters.status === view.status : filters.receiptState === view.receiptState
                return <button type="button" key={view.count} aria-pressed={active} className={`tracking-view-chip ${active ? "active" : ""}`}
                  onClick={() => setView(view.status || "", view.receiptState || "")}>{view.label} <strong>{countOf(view.count)}</strong></button>
              })}
            </div>
          </details>
        </div>
        {loading ? <Loading label="Loading return tracking records…" /> : error ? <div className="trk-error"><PageError message={error} /><button className="btn secondary" onClick={() => setRefresh((value) => value + 1)}>Try again</button></div> : !data?.records.length ?
          <div className="empty-state tracking-empty-box"><Icon name="box" />
            {selectedView ? <>
              <h3>{(summary?.claimBlocked || 0) > 0 ? "No return can be claimed until its coverage is decided" : "No return needs an SPF claim right now"}</h3>
              <p>A return enters Claim now on day 60 without delivery, or when an RTS/RTO is delivered after day 120. The first returns reach day 60 on 31 Dec 2026.</p>
              <button className="btn secondary" onClick={() => setView("tracking")}>Show not delivered</button>
            </> : !uploads.length && !uploadsLoading ? <>
              <h3>No report has been imported yet</h3>
              <p>Upload the Myntra returns report for a month to start tracking its returns.</p>
              <button className="btn primary" onClick={() => openUpload()}>Upload Returns Report</button>
            </> : <><h3>No Return Tracking Records Found</h3><p>Try broadening the filters or upload a returns report.</p></>}
          </div> :
          <div className="tracking-table-wrapper">
            <table className="data-table tracking-table">
              <thead><tr>{["Order / return", "Account", "Type", "Delivery", "SPF window", "Claim", "File by", "Action"].map((label) => <th key={label}>{label}</th>)}</tr></thead>
              <tbody>{data.records.map((row) => {
                const demand = claimDemand(row)
                const open = openRow === row.id
                const ready = eligible(row) && !row.otherClaimId
                const trackedOnly = row.claimsOff && row.spfStatus === "needs_verification"
                const delivery = deliveryView(row)
                return <Fragment key={row.id}>
                  <tr className={`${demand ? "row-spf-demand" : ""} trk-row-${row.deliveryState}`}>
                    <td><strong className="tracking-order-id">{row.orderId || "—"}</strong>
                      <small className="muted-text">Return {row.returnId || "—"} · AWB {row.returnTrackingNumber || "—"}</small></td>
                    <td><MarketplaceBadge name={row.marketplaceName} /></td>
                    <td><span className={`return-type-badge ${row.returnType === "Courier Return" ? "badge-rto" : "badge-return"}`}>{row.returnType === "Courier Return" ? "Courier RTO" : "Customer"}</span></td>
                    <td><div className="trk-delivery"><span className={`trk-chip trk-chip-${delivery.tone}`}>{delivery.label}</span><small>{delivery.detail}</small></div></td>
                    <td><SpfWindow row={row} /></td>
                    <td>{row.claimState === "submitted" ? <span className="claim-ticket-label">SPF ticket: {row.ticketNumber}</span>
                      : <>{demand && <strong className="spf-demand-label">SPF claim demand</strong>}
                        <span className={`spf-claim-chip ${demand ? "demand" : ""}`}>{(demand && CLAIM_LABELS[row.spfStatus]) || (trackedOnly ? "Tracked only" : STATUS_LABELS[row.spfStatus])}</span>
                        {row.otherClaimId && <small>Order already has claim #{row.otherClaimId}</small>}
                        {demand && reportIsOld(row.portalSnapshotAt, data.refDay) && <small className="tracking-report-old">{row.portalSnapshotAt ? `Last in the Myntra report of ${istDate(row.portalSnapshotAt)}` : "Myntra report date not known"}</small>}</>}</td>
                    <td><FileBy row={row} /></td>
                    <td><div className="tracking-row-actions">
                      {row.claimState === "submitted" ? null
                        : row.claimId && (row.claimState === "draft" || (row.claimState === "invalidated" && !ready)) ? <button className="btn-action-claim secondary"
                          title={row.claimState === "draft" ? "Record the ticket filed in Myntra SPF." : "The return came back after this draft was saved. Record the ticket if the claim was already filed on Myntra."} onClick={() => openAction("ticket", row)}>Record SPF ticket</button>
                        : <button className="btn-action-claim" disabled={!ready} title={ready ? "Save a local SPF draft; this does not file it." : row.otherClaimId ? `Myntra pays one claim per order, and this one already has claim #${row.otherClaimId}.` : `Not eligible for preparation: ${STATUS_LABELS[row.spfStatus]}.`}
                          onClick={() => openAction("prepare", row)}>Prepare SPF claim</button>}
                      <button className="btn-row-details" aria-expanded={open} aria-controls={`tracking-detail-${row.id}`} onClick={() => setOpenRow(open ? null : row.id)}>{open ? "Hide details" : "Details"}</button>
                    </div></td>
                  </tr>
                  {open && <tr className="tracking-detail-row" id={`tracking-detail-${row.id}`}><td colSpan={8}>
                    <dl className="tracking-detail-grid">
                      {[["Order Line ID", row.orderLineId], ["Forward AWB", row.forwardTrackingNumber], ["SKU", row.myntraSkuCode ? `${row.sku} (Myntra: ${row.myntraSkuCode})` : row.sku],
                        ["Qty", String(row.quantity)], ["Model / warehouse", `${row.model || "—"} · ${row.warehouseId || "—"}`], ["Date source", row.effectiveDateSource],
                        ["Portal status", [row.portalStatus, row.portalSubStatus].filter(Boolean).join(" · ")], ["Portal last modified", row.portalLastModifiedAt ? istDate(row.portalLastModifiedAt) : ""],
                        ["Last in Myntra report of", row.portalSnapshotAt ? istDate(row.portalSnapshotAt) : "Not recorded"],
                        ["First verified receipt", row.firstReceiptAt ? istDate(row.firstReceiptAt) : "Not received"], ["SPF status", STATUS_LABELS[row.spfStatus]],
                        ["Delivery remark", row.deliveryRemark], ["Review reasons", row.reviewReasons.join("; ")]].map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value || "—"}</dd></div>)}
                      <div className="tracking-detail-note"><dt>Operator note</dt><dd>{row.operatorNote || "—"} <button className="btn secondary" onClick={() => openAction("note", row)}>Edit note</button></dd></div>
                      {row.benchSeenAt && <div className="tracking-detail-note"><dt>Bench scan</dt><dd>A parcel scanned on {istDate(row.benchSeenAt)} may be this return, so it is not offered for a claim. <button className="btn secondary" onClick={() => void releaseBenchScan(row)}>It is not this return</button></dd></div>}
                      {row.claimState !== "submitted" && row.claimState !== "draft" && <div className="tracking-detail-note"><dt>Already filed on Myntra?</dt>
                        <dd><button className="btn secondary" onClick={() => openAction("filed", row)}>Record its ticket</button></dd></div>}
                      {row.claimState === "submitted" && row.claimId && <div className="tracking-detail-note"><dt>Ticket number wrong?</dt>
                        <dd><button className="btn secondary" onClick={() => openAction("ticket", row)}>Correct it</button></dd></div>}
                    </dl>
                  </td></tr>}
                </Fragment>
              })}</tbody>
            </table>
            <div className="table-pagination"><span>{data.total} return lines · Page {data.page}</span><div className="pagination-buttons">
              <button className="btn secondary" disabled={page <= 1} title={page <= 1 ? "Already on the first page." : "Previous page"} onClick={() => setPage((value) => value - 1)}>Previous</button>
              <button className="btn secondary" disabled={page * data.limit >= data.total} title={page * data.limit >= data.total ? "Already on the last page." : "Next page"} onClick={() => setPage((value) => value + 1)}>Next</button>
            </div></div>
          </div>}
      </div>
      <details className="tracking-volume-details">
      <summary>Return volume by type, day and month (all statuses)</summary>
      {!loading && !error && summary && <div className="table-container">
        <h3>Distinct order counts by return type</h3>
        <table className="data-table"><thead><tr><th>Return type</th><th>Orders (distinct)</th><th>Return lines</th><th>Units</th></tr></thead>
          <tbody>{summary.orders.map((row) => <tr key={row.returnType}><td>{row.returnType}</td><td>{row.orders}</td><td>{row.lines}</td><td>{row.units}</td></tr>)}</tbody></table>
        <p className="muted-text">Counts are return lines, not distinct orders, unless labelled. Reference day: {summary.refDay}</p>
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
      {action && <Modal label={actionTitle} onClose={() => { if (!saving) setAction(null) }}>
        <div className="claim-confirm-modal">
          <h3>{actionTitle}</h3>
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
          {recordsTicket && <><label className="form-field">SPF ticket number
            <p>Use the 7–8 digit number from Myntra Partner Portal → Seller Protection Fund, after filing there.</p>
            <input inputMode="numeric" value={actionValue} onChange={(event) => setActionValue(event.target.value)} disabled={saving} title={saving ? "Saving, please wait." : undefined} />
          </label>
          {!corrects && <fieldset className="form-field" disabled={saving} title={saving ? "Saving, please wait." : undefined} style={{ border: 0, padding: 0, margin: 0 }}>
            <legend>Filed on Myntra on</legend><DateField label="Day the claim was filed on Myntra" value={filedOn} max={data?.refDay} onChange={setFiledOn} />
          </fieldset>}</>}
          {action.kind === "note" && <label className="form-field">Operator note<textarea maxLength={2000} value={actionValue} onChange={(event) => setActionValue(event.target.value)} disabled={saving} title={saving ? "Saving, please wait." : undefined} /></label>}
          {actionError && <div className="form-error" role="alert">{actionError}{confirmable && " Did Myntra give you this ticket for this order? Then save it anyway."}</div>}
          <div className="modal-actions">
            {confirmable && <button className="btn secondary" disabled={Boolean(actionDisabled)} title={actionDisabled ? disabledReason : undefined} onClick={() => void saveAction(true)}>Myntra gave me this ticket</button>}
            <button className="btn secondary" disabled={saving} title={saving ? "Saving, please wait." : undefined} onClick={() => setAction(null)}>Cancel</button>
            <button className="btn primary" disabled={Boolean(actionDisabled)} title={actionDisabled ? disabledReason : undefined} onClick={() => void saveAction()}>
              {saving ? "Saving…" : action.kind === "prepare" ? "Save Draft" : recordsTicket ? "Save SPF ticket" : "Save note"}
            </button>
          </div>
        </div>
      </Modal>}
      {coverageOpen && <ReturnTrackingCoverage onClose={() => setCoverageOpen(false)} onSaved={() => setRefresh((value) => value + 1)} />}
      {guideOpen && <ClaimGuideDialog startWith={filters.marketplaceId} downloading={exporting} onClose={() => setGuideOpen(false)}
        onDownload={(marketplaceId) => void download(`/api/returns/tracking/export?${claimFileQuery(String(marketplaceId))}&format=spf`, "myntra-spf-claims.csv")} />}
      {upload && <UploadReportDialog accounts={accounts} months={months} uploads={uploads} initial={upload} onClose={() => setUpload(null)} onImported={() => setRefresh((value) => value + 1)} />}
    </div>
  )
}
