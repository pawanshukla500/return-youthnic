import { useEffect, useState } from "react"
import { api } from "../../api"
import { Loading, PageError } from "../../shell"
import type { ReturnTrackingDeliveredCounts, ReturnTrackingDeliveredSnapshot } from "../../types"
import { istDate, monthLabel } from "./tracking-logic"

const COLUMNS: [keyof ReturnTrackingDeliveredCounts, string][] = [
  ["events", "Returns"], ["orders", "Orders / items"], ["lines", "Lines"], ["units", "Units"], ["matched", "Scanned and portal delivered"],
  ["scannedOnly", "Scanned only"], ["portalOnly", "Portal only"], ["virtual", "Virtual"], ["scanMissing", "Scan missing (claimed scope)"],
  ["portalOnlyTracked", "Portal only, tracked"], ["review", "To review"],
]
const number = (value: number) => value.toLocaleString("en-IN")
const typeLabel = (type: string) => (type === "Courier Return" ? "Courier RTO" : type === "Customer Return" ? "Customer" : type)

/** The delivered returns as counts. No return rows are loaded until a person asks for them. */
export function DeliveredSnapshot({ query, refresh, accountName, onShowRows }: {
  query: string
  refresh: number
  accountName: (marketplaceId: number) => string
  onShowRows: () => void
}) {
  // Kept with the filters it was counted for, so counts of other filters are never shown under new ones.
  const [loaded, setLoaded] = useState<{ query: string; counts: ReturnTrackingDeliveredSnapshot } | null>(null)
  const [error, setError] = useState("")
  useEffect(() => {
    let active = true
    setError("")
    api<ReturnTrackingDeliveredSnapshot>(`/api/returns/tracking/delivered-snapshot?${query}`)
      .then((res) => { if (active) setLoaded({ query, counts: res }) })
      .catch((err) => { if (active) setError(err instanceof Error ? err.message : "Request failed.") })
    return () => { active = false }
  }, [query, refresh])

  const data = loaded?.query === query ? loaded.counts : null

  if (error) return <div className="trk-error"><PageError message={error} /><button className="btn secondary" onClick={onShowRows}>Show the returns instead</button></div>
  if (!data) return <Loading label="Counting delivered returns…" />
  const cells = (counts: ReturnTrackingDeliveredCounts) => COLUMNS.map(([key]) => <td key={key} className={key === "scanMissing" && counts[key] ? "file-by-urgent" : undefined}>{number(counts[key] as number)}</td>)
  return <div className="trk-delivered">
    <p className="muted-text">Delivered means virtual, scanned at the warehouse, or reported delivered by the marketplace. Counted now ({istDate(data.asOf)}).
      {data.byAccount.filter((row) => row.reportAt).map((row) => ` ${accountName(row.marketplaceId)}: report of ${istDate(row.reportAt!)}.`).join("")}</p>
    {!data.total || !data.total.lines ? <p>No delivered returns yet.</p> : <div className="tracking-table-wrapper"><table className="data-table">
      <thead><tr><th>Account</th><th>Month</th><th>Type</th><th>Fulfilment</th>{COLUMNS.map(([key, label]) => <th key={key}>{label}</th>)}</tr></thead>
      <tbody>
        {data.rows.map((row) => <tr key={`${row.marketplaceId}-${row.month}-${row.returnType}-${row.model}`}>
          <td>{accountName(row.marketplaceId)}</td><td>{monthLabel(row.month)}</td><td>{typeLabel(row.returnType)}</td><td>{row.model || "—"}</td>{cells(row)}
        </tr>)}
        {data.byType.map((row) => <tr key={`type-${row.returnType}`}><th scope="row" colSpan={4}>All {typeLabel(row.returnType)}</th>{cells(row)}</tr>)}
        <tr><th scope="row" colSpan={4}>Total</th>{cells(data.total)}</tr>
      </tbody>
    </table></div>}
    <button className="btn secondary" onClick={onShowRows}>Show the delivered returns</button>
  </div>
}
