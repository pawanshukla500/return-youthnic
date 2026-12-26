import { Fragment, useCallback, useEffect, useState, type FormEvent, type ReactNode } from "react"
import { isSupervisorOrAdminUser } from "../access"
import { api } from "../api"
import { Loading, PageError } from "../shell"
import { RecallBench } from "./recall/RecallBench"
import { RecallSheet } from "./recall/RecallSheet"
import { useWorkspace } from "../workspace"

type Run = {
  id: number
  trigger: "schedule" | "manual"
  status: "queued" | "running" | "needs_login" | "partial" | "failed" | "success"
  createdAt: string
  startedAt: string | null
  finishedAt: string | null
  eligibleRows: number | null
  skippedRecalls: number | null
  importedRecalls: number
  importedLines: number
  failed: Array<{ recallId: string; reason: string }>
  warning: string
  error: string
  requestedBy: string | null
}
type Recall = {
  id: number
  recallId: string
  status: string
  recallType: string
  warehouseId: string
  requestedUnits: number | null
  actionAt: string | null
  detailImportedAt: string | null
  detailError: string
  scannedUnits: number
  completedAt: string | null
  eligible: boolean
  lines: number
  dispatchedUnits: number | null
  deliveredUnits: number | null
}
type Line = {
  id: number
  skuId: string
  wsn: string
  orderId: string
  productName: string
  size: string
  color: string
  requestedQty: number | null
  dispatchedQty: number | null
  deliveredQty: number | null
}
type Overview = {
  account: string
  nextRunAt: string
  totals: { recalls: number; imported: number; pending: number }
  statuses: string[]
  runs: Run[]
  recalls: Recall[]
  total: number
  page: number
  pageSize: number
}

const RUN_LABELS: Record<Run["status"], [string, string]> = {
  queued: ["Queued", ""],
  running: ["Running", "warning"],
  needs_login: ["Needs login", "danger"],
  partial: ["Partly done", "warning"],
  failed: ["Failed", "danger"],
  success: ["Done", "success"],
}
const when = (value: string | null) =>
  value ? new Date(value).toLocaleString("en-GB", { timeZone: "Asia/Kolkata", day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit" }) : "—"
const words = (value: string) => value.replaceAll("_", " ").toLowerCase().replace(/^./, (c) => c.toUpperCase()).replace(/^(Pl|Qc) /, (c) => c.toUpperCase())
const count = (value: number | null) => value ?? "—"

// Scan is the bench; Register is what the desktop app collected, with Sync now; Sheet is the item rows. The bench fills
// the screen, so App is told which.
export function RecallScan({ bench, onBenchChange }: { bench: boolean; onBenchChange: (bench: boolean) => void }) {
  const [sheet, setSheet] = useState(false)
  const view = bench ? "Scan" : sheet ? "Sheet" : "Register"
  const tabs = (
    <div className="recall-tabs" role="group" aria-label="Recall view">
      {(["Scan", "Register", "Sheet"] as const).map((label) => (
        <button key={label} type="button" aria-pressed={view === label} className={`btn ${view === label ? "primary" : "secondary"}`}
          onClick={() => { setSheet(label === "Sheet"); onBenchChange(label === "Scan") }}>
          {label}
        </button>
      ))}
    </div>
  )
  if (bench) return <RecallBench tabs={tabs} />
  return sheet ? <RecallSheet tabs={tabs} /> : <RecallRegister tabs={tabs} />
}

function RecallRegister({ tabs }: { tabs: ReactNode }) {
  const { user } = useWorkspace()
  const [data, setData] = useState<Overview | null>(null)
  const [error, setError] = useState("")
  const [notice, setNotice] = useState("")
  const [typed, setTyped] = useState("")
  const [query, setQuery] = useState({ search: "", status: "", page: 1 })
  const [open, setOpen] = useState<{ id: number; lines: Line[] | null } | null>(null)
  const [sending, setSending] = useState(false)

  const load = useCallback(async () => {
    try {
      const params = new URLSearchParams({ search: query.search, status: query.status, page: String(query.page) })
      setData(await api<Overview>(`/api/recall?${params}`))
      setError("")
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Recall data could not be loaded.")
    }
  }, [query])

  const latest = data?.runs[0]
  const active = latest?.status === "queued" || latest?.status === "running"
  useEffect(() => {
    void load()
    // A collection in progress moves every minute or so.
    const timer = window.setInterval(() => void load(), active ? 15_000 : 120_000)
    return () => window.clearInterval(timer)
  }, [load, active])

  async function syncNow() {
    setSending(true)
    setNotice("")
    try {
      await api("/api/recall/sync", { method: "POST" })
      setNotice("Queued. The desktop app picks it up within 30 minutes.")
      await load()
    } catch (failure) {
      setNotice(failure instanceof Error ? failure.message : "Sync could not be queued.")
    } finally {
      setSending(false)
    }
  }

  async function toggle(id: number) {
    if (open?.id === id) return setOpen(null)
    setOpen({ id, lines: null })
    try {
      const { lines } = await api<{ lines: Line[] }>(`/api/recall/${id}/lines`)
      setOpen((current) => (current?.id === id ? { id, lines } : current))
    } catch (failure) {
      setNotice(failure instanceof Error ? failure.message : "The recall's items could not be loaded.")
      setOpen(null)
    }
  }

  function search(event: FormEvent) {
    event.preventDefault()
    setQuery((current) => ({ ...current, search: typed.trim(), page: 1 }))
  }

  if (!data) return error ? <PageError message={error} /> : <Loading label="Loading recall data…" />

  const allowed = isSupervisorOrAdminUser(user)
  const blocked = !allowed ? "Only a supervisor or an Admin can start a sync." : active ? "A collection is already queued or running." : ""
  const pages = Math.max(1, Math.ceil(data.total / data.pageSize))
  return (
    <div className="page-content recall-page">
      {tabs}
      {error && <div className="form-error" role="alert">{error}</div>}
      <section className="panel">
        <div className="panel-head">
          <div>
            <h2>{data.account} FBF recall sync</h2>
            <p>
              The desktop app collects recall reports every night from 03:00, or as soon as it is back. Next: {when(data.nextRunAt)}.
              {" "}{data.totals.recalls} recalls, {data.totals.imported} with items, {data.totals.pending} waiting.
            </p>
          </div>
          <button className="btn primary" onClick={() => void syncNow()} disabled={sending || Boolean(blocked)} title={blocked || "Ask the desktop app to collect now"}>
            Sync now
          </button>
        </div>
        {notice && <p className="recall-note" role="status">{notice}</p>}
        {latest?.status === "needs_login" && (
          <p className="recall-note form-error" role="alert">
            The Flipkart panel on the desktop app is signed out. Sign in from its Browsers tab; the collection retries on its own.
          </p>
        )}
        <div className="table-wrap">
          <table className="data-table">
            <thead><tr>{["Started", "Run", "Status", "Eligible", "Already had", "Recalls added", "Item lines", "Problems"].map((h) => <th key={h}>{h}</th>)}</tr></thead>
            <tbody>
              {data.runs.map((run) => (
                <tr key={run.id}>
                  <td>{when(run.startedAt ?? run.createdAt)}<small className="recall-sub">{run.finishedAt ? `ended ${when(run.finishedAt)}` : ""}</small></td>
                  <td>{run.trigger === "manual" ? `Manual${run.requestedBy ? ` · ${run.requestedBy}` : ""}` : "Nightly"}</td>
                  <td><span className={`badge ${RUN_LABELS[run.status][1]}`}>{RUN_LABELS[run.status][0]}</span></td>
                  <td>{count(run.eligibleRows)}</td>
                  <td>{count(run.skippedRecalls)}</td>
                  <td>{run.importedRecalls}</td>
                  <td>{run.importedLines}</td>
                  <td className="recall-problems">
                    {[run.error, run.warning].filter(Boolean).join(" ")}
                    {run.failed.length > 0 && (
                      <details>
                        <summary>{run.failed.length} recall(s) failed</summary>
                        {run.failed.map((f) => <div key={f.recallId}>SP_{f.recallId}: {f.reason}</div>)}
                      </details>
                    )}
                  </td>
                </tr>
              ))}
              {!data.runs.length && <tr><td colSpan={8}>No collection has run yet. The first one starts when the updated desktop app is signed in.</td></tr>}
            </tbody>
          </table>
        </div>
      </section>

      <section className="panel">
        <div className="panel-head">
          <div>
            <h2>Recalls</h2>
            <p>Expected items from Flipkart. “Completed” is Flipkart’s word, not proof that the warehouse has checked the units.</p>
          </div>
          <form className="recall-filters" onSubmit={search}>
            <input aria-label="Search recall, order, return, WSN, SKU or FSN" placeholder="Recall, order, return, WSN, SKU or FSN" value={typed} onChange={(e) => setTyped(e.target.value)} />
            <select aria-label="Flipkart status" value={query.status} onChange={(e) => setQuery((current) => ({ ...current, status: e.target.value, page: 1 }))}>
              <option value="">All statuses</option>
              {data.statuses.map((status) => <option key={status} value={status}>{words(status)}</option>)}
            </select>
            <button className="btn secondary" type="submit">Search</button>
          </form>
        </div>
        <div className="table-wrap">
          <table className="data-table">
            <thead><tr>{["Recall", "Flipkart status", "Type / warehouse", "Last action", "Requested", "Dispatched", "Delivered", "Scanned here", "Items"].map((h) => <th key={h}>{h}</th>)}</tr></thead>
            <tbody>
              {data.recalls.map((recall) => (
                <Fragment key={recall.id}>
                  <tr>
                    <td><strong>{recall.recallId}</strong></td>
                    <td>{words(recall.status)}</td>
                    <td>{words(recall.recallType) || "—"}<small className="recall-sub">{recall.warehouseId}</small></td>
                    <td>{when(recall.actionAt)}</td>
                    <td>{count(recall.requestedUnits)}</td>
                    <td>{count(recall.dispatchedUnits)}</td>
                    <td>{count(recall.deliveredUnits)}</td>
                    <td>{recall.scannedUnits || "—"}{recall.completedAt && <small className="recall-sub">Completed</small>}</td>
                    <td className="recall-wrap">
                      {recall.lines > 0 ? (
                        <button className="btn-row-details" aria-expanded={open?.id === recall.id} onClick={() => void toggle(recall.id)}>
                          {recall.lines} line(s)
                        </button>
                      ) : recall.detailError || (recall.eligible ? "Waiting" : <span title="Items are collected for completed, ready for pick up and PL dispatched recalls only">Not needed</span>)}
                    </td>
                  </tr>
                  {open?.id === recall.id && (
                    <tr>
                      <td colSpan={9}>
                        {!open.lines ? "Loading items…" : (
                          <table className="data-table">
                            <thead><tr>{["SKU", "Product", "Size / colour", "WSN", "Order", "Requested", "Dispatched", "Delivered"].map((h) => <th key={h}>{h}</th>)}</tr></thead>
                            <tbody>
                              {open.lines.map((line) => (
                                <tr key={line.id}>
                                  <td><strong>{line.skuId || "—"}</strong></td>
                                  <td className="recall-wrap">{line.productName}</td>
                                  <td>{[line.size, line.color].filter(Boolean).join(" · ") || "—"}</td>
                                  <td>{line.wsn || "—"}</td>
                                  <td>{line.orderId || "—"}</td>
                                  <td>{count(line.requestedQty)}</td>
                                  <td>{count(line.dispatchedQty)}</td>
                                  <td>{count(line.deliveredQty)}</td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        )}
                      </td>
                    </tr>
                  )}
                </Fragment>
              ))}
              {!data.recalls.length && <tr><td colSpan={9}>{query.search || query.status ? "No recall matches." : "No recalls collected yet."}</td></tr>}
            </tbody>
          </table>
        </div>
        {pages > 1 && (
          <div className="pagination">
            <span>Page {data.page} of {pages} · {data.total} recalls</span>
            <div>
              <button onClick={() => setQuery((c) => ({ ...c, page: c.page - 1 }))} disabled={data.page <= 1} title={data.page <= 1 ? "This is the first page" : "Previous page"}>Previous</button>
              <button onClick={() => setQuery((c) => ({ ...c, page: c.page + 1 }))} disabled={data.page >= pages} title={data.page >= pages ? "This is the last page" : "Next page"}>Next</button>
            </div>
          </div>
        )}
      </section>
    </div>
  )
}
