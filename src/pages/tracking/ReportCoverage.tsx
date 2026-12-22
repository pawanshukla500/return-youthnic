import type { AccountOption, ReturnTrackingUpload } from "../../types"
import { Icon } from "../../ui"
import { istDate, monthLabel } from "./tracking-logic"

const SHOWN_MONTHS = 6

/** Which month has a report for which account. A hole here is why returns of that month look undelivered. */
export function ReportCoverage({ accounts, months, uploads, loading, error, onUpload }: {
  accounts: AccountOption[]
  months: string[]
  uploads: ReturnTrackingUpload[]
  loading: boolean
  error: string
  onUpload: (marketplaceId: string, month: string) => void
}) {
  if (error) return <div className="form-error" role="alert">Reports by month: {error}</div>
  if (!accounts.length) return null
  const shown = months.slice(0, SHOWN_MONTHS)
  return <section className="trk-coverage" aria-label="Reports by month">
    <div className="trk-section-head"><h3>Reports by month</h3><span className="muted-text">{loading ? "Loading…" : "The newest report imported for each account and month."}</span></div>
    <div className="trk-coverage-scroll">
      <table className="trk-coverage-table">
        <thead><tr><th scope="col">Account</th>{shown.map((month) => <th scope="col" key={month}>{monthLabel(month)}</th>)}</tr></thead>
        <tbody>{accounts.map((account) => <tr key={account.id}>
          <th scope="row">{account.name}</th>
          {shown.map((month) => {
            const upload = uploads.find((entry) => entry.marketplaceId === account.id && entry.month === month)
            return <td key={month} className={upload ? "trk-cell-ok" : "trk-cell-missing"}>
              {upload ? <>
                <span className="trk-cell-state"><Icon name="check" size={14} />Imported {istDate(upload.uploadedAt)}</span>
                <small title={upload.filename}>{upload.rows.toLocaleString("en-IN")} lines{upload.uploadedBy ? ` · ${upload.uploadedBy}` : ""}{upload.monthChosen ? "" : " · month read from dates"}{upload.exportAt ? ` · exported ${istDate(upload.exportAt)}` : ""}</small>
                <button className="btn-row-details" onClick={() => onUpload(String(account.id), month)} aria-label={`Upload a newer ${account.name} report for ${monthLabel(month)}`} title={`Import a newer ${account.name} report for ${monthLabel(month)}`}>Upload again</button>
              </> : <>
                <span className="trk-cell-state"><Icon name="alert" size={14} />No report</span>
                <button className="btn-row-details" onClick={() => onUpload(String(account.id), month)} aria-label={`Upload the ${account.name} report for ${monthLabel(month)}`} title={`Upload the ${account.name} report for ${monthLabel(month)}`}>Upload</button>
              </>}
            </td>
          })}
        </tr>)}</tbody>
      </table>
    </div>
  </section>
}
