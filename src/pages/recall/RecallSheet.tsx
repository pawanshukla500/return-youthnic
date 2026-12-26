import { useEffect, useState, type FormEvent, type ReactNode } from "react"
import { api, downloadFile } from "../../api"
import { Loading, PageError } from "../../shell"

type Sheet = { headers: string[]; rows: Array<Array<string | number>>; recalls: number; page: number; pageSize: number }

// The team's Flipkart Recall sheet, built from what the desktop app collected and the bench scanned.
export function RecallSheet({ tabs }: { tabs: ReactNode }) {
  const [data, setData] = useState<Sheet | null>(null)
  const [error, setError] = useState("")
  const [typed, setTyped] = useState("")
  const [query, setQuery] = useState({ search: "", page: 1 })
  const [downloading, setDownloading] = useState(false)

  useEffect(() => {
    let stale = false
    const load = async () => {
      try {
        const next = await api<Sheet>(`/api/recall/sheet?${new URLSearchParams({ search: query.search, page: String(query.page) })}`)
        if (!stale) { setData(next); setError("") }
      } catch (failure) {
        if (!stale) setError(failure instanceof Error ? failure.message : "The recall sheet could not be loaded.")
      }
    }
    void load()
    // The bench may be scanning on another PC.
    const timer = window.setInterval(() => void load(), 60_000)
    return () => { stale = true; window.clearInterval(timer) }
  }, [query])

  async function download() {
    setDownloading(true)
    try {
      await downloadFile(`/api/recall/sheet/export?${new URLSearchParams({ search: query.search })}`, "flipkart-recall.xlsx")
      setError("")
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Download failed.")
    } finally {
      setDownloading(false)
    }
  }

  function search(event: FormEvent) {
    event.preventDefault()
    setQuery({ search: typed.trim(), page: 1 })
  }

  if (!data) return error ? <PageError message={error} /> : <Loading label="Loading recall sheet…" />

  const pages = Math.max(1, Math.ceil(data.recalls / data.pageSize))
  return (
    <div className="page-content recall-page">
      {tabs}
      {error && <div className="form-error" role="alert">{error}</div>}
      <section className="panel">
        <div className="panel-head">
          <div>
            <h2>Recall sheet</h2>
            <p>One row per item line, newest recall first. The last four columns fill in from Scan. Download has every match, oldest first.</p>
          </div>
          <form className="recall-filters" onSubmit={search}>
            <input aria-label="Search Recall ID, WSN or FSN" placeholder="Recall ID, WSN or FSN" value={typed} onChange={(e) => setTyped(e.target.value)} />
            <button className="btn secondary" type="submit">Search</button>
          </form>
          <button className="btn primary" onClick={() => void download()} disabled={downloading || !data.recalls}
            title={downloading ? "The file is being built" : data.recalls ? "Download these rows as Excel" : "There are no rows to download"}>
            Download Excel
          </button>
        </div>
        <div className="table-wrap recall-sheet" tabIndex={0} role="region" aria-label="Recall sheet rows">
          <table className="data-table">
            <thead><tr>{data.headers.map((header) => <th key={header}>{header}</th>)}</tr></thead>
            <tbody>
              {data.rows.map((row, i) => (
                <tr key={i}>{row.map((cell, column) => <td key={column} title={String(cell)}>{cell}</td>)}</tr>
              ))}
              {!data.rows.length && <tr><td colSpan={data.headers.length}>{query.search ? "Nothing matches that Recall ID, WSN or FSN." : "No recall items collected yet."}</td></tr>}
            </tbody>
          </table>
        </div>
        {pages > 1 && (
          <div className="pagination">
            <span>Page {data.page} of {pages} · {data.recalls} recalls</span>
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
