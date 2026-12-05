// Claims > Overview & Analytics: one period against the period before it, a monthly trend, the outcome split and the
// marketplace split, with an Excel summary. Data: GET /api/claims/analytics (server/claim-analytics.ts).
import { useEffect, useState, type CSSProperties } from "react"
import { api, downloadFile } from "../../api"
import { DateField } from "../../date-field"
import { useLiveChanges } from "../../live"
import { Loading, PageError } from "../../shell"
import type { AccountOption, ClaimAnalytics, ClaimMetrics } from "../../types"
import { DataTable, MarketplaceBadge } from "../../ui"
import {
  chartScale,
  formatCount,
  formatInr,
  formatRange,
  formatRate,
  metricChange,
  monthLabel,
  OUTCOMES,
  PERIOD_PRESETS,
  presetRange,
  todayIst,
  type MetricKey,
  type PeriodPreset,
} from "./overview-logic"

type Tile = { key: MetricKey; label: string; hint: string; value: (m: ClaimMetrics) => string; raw: (m: ClaimMetrics) => number | null }

const TILES: Tile[] = [
  { key: "raised", label: "Claims raised", hint: "Claims raised in this period", value: (m) => formatCount(m.raised), raw: (m) => m.raised },
  { key: "submitted", label: "Claim submitted", hint: "Filed with the marketplace and still waiting for its decision", value: (m) => formatCount(m.submitted), raw: (m) => m.submitted },
  { key: "approved", label: "Approved", hint: "Approved, reconciled or paid", value: (m) => formatCount(m.approved), raw: (m) => m.approved },
  { key: "rejected", label: "Rejected", hint: "Rejected by the marketplace", value: (m) => formatCount(m.rejected), raw: (m) => m.rejected },
  { key: "open", label: "Open (not filed)", hint: "Not filed yet: with the bot, or a person must file it", value: (m) => formatCount(m.open), raw: (m) => m.open },
  { key: "approvalRate", label: "Approval rate", hint: "Approved out of the claims the marketplace approved or rejected", value: (m) => formatRate(m.approvalRate), raw: (m) => m.approvalRate },
  { key: "claimValue", label: "Claim value", hint: "Total value claimed", value: (m) => formatInr(m.claimValue), raw: (m) => m.claimValue },
  { key: "recoveredValue", label: "Amount recovered", hint: "Paid out on claims marked paid", value: (m) => formatInr(m.recoveredValue), raw: (m) => m.recoveredValue },
]

const ARROWS = { up: "▲", down: "▼", flat: "●" }

export function ClaimsOverview() {
  const [preset, setPreset] = useState<PeriodPreset>("this_month")
  const [customFrom, setCustomFrom] = useState("")
  const [customTo, setCustomTo] = useState("")
  const [marketplaceId, setMarketplaceId] = useState("")
  const [months, setMonths] = useState<6 | 12>(6)
  const [accounts, setAccounts] = useState<AccountOption[]>([])
  const [data, setData] = useState<ClaimAnalytics | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState("")
  const [downloading, setDownloading] = useState(false)

  const range = preset === "custom" ? { from: customFrom, to: customTo } : presetRange(preset, todayIst())
  const customProblem =
    preset !== "custom" ? "" : !customFrom || !customTo ? "Choose both dates." : customFrom > customTo ? "The start date must be on or before the end date." : ""
  const params = new URLSearchParams({ from: range.from, to: range.to, months: String(months) })
  if (marketplaceId) params.set("marketplaceId", marketplaceId)
  const query = params.toString()

  useEffect(() => {
    api<{ accounts: AccountOption[] }>("/api/accounts")
      .then((d) => setAccounts(d.accounts))
      .catch(() => {})
  }, [])

  const load = () => {
    if (customProblem) return
    setLoading(true)
    api<ClaimAnalytics>(`/api/claims/analytics?${query}`)
      .then((d) => {
        setData(d)
        setError("")
      })
      .catch((err: Error) => setError(err.message))
      .finally(() => setLoading(false))
  }
  useEffect(load, [query, customProblem])
  useLiveChanges((change) => {
    if (change.kind === "claim.updated") load()
  }, 1500)

  const download = async () => {
    setDownloading(true)
    try {
      await downloadFile(`/api/claims/analytics/export?${query}`, `claims-summary-${range.from}-to-${range.to}.xlsx`)
      setError("")
    } catch (err) {
      setError(err instanceof Error ? err.message : "The summary download failed.")
    } finally {
      setDownloading(false)
    }
  }

  if (!data && error) return <PageError message={error} />

  return (
    <div className="ov">
      <div className="ov-head">
        <div>
          <h2>Claims overview</h2>
          <p>
            {data ? (
              <>
                <strong>{formatRange(data.range.from, data.range.to)}</strong> compared with {formatRange(data.range.previousFrom, data.range.previousTo)}.
              </>
            ) : (
              "Loading…"
            )}{" "}
            Claims count on the day they were raised; outcomes are as of now.
          </p>
        </div>
        <div className="ov-actions">
          <button type="button" className="btn secondary" onClick={load} disabled={loading || Boolean(customProblem)}>
            {loading ? "Refreshing…" : "↻ Refresh"}
          </button>
          <button
            type="button"
            className="btn primary"
            onClick={() => void download()}
            disabled={downloading || Boolean(customProblem) || !data}
            title={customProblem || "Excel workbook: summary against the previous period, month by month, and by marketplace"}
          >
            {downloading ? "Preparing…" : "⬇ Download summary (Excel)"}
          </button>
        </div>
      </div>

      {/* Filters: one row above everything they change */}
      <div className="ov-filters">
        <div className="ov-presets" role="group" aria-label="Period">
          {PERIOD_PRESETS.map((p) => (
            <button
              key={p.key}
              type="button"
              aria-pressed={preset === p.key}
              className={preset === p.key ? "active" : ""}
              onClick={() => {
                if (p.key === "custom" && !customFrom) {
                  setCustomFrom(range.from)
                  setCustomTo(range.to)
                }
                setPreset(p.key)
              }}
            >
              {p.label}
            </button>
          ))}
        </div>
        {preset === "custom" && (
          <div className="ov-custom">
            <DateField label="From date" value={customFrom} onChange={setCustomFrom} />
            <DateField label="To date" value={customTo} onChange={setCustomTo} />
            {customProblem && <span className="ov-problem" role="alert">{customProblem}</span>}
          </div>
        )}
        <select aria-label="Marketplace" value={marketplaceId} onChange={(e) => setMarketplaceId(e.target.value)}>
          <option value="">All marketplaces</option>
          {accounts.map((a) => (
            <option key={a.id} value={a.id}>{a.name}</option>
          ))}
        </select>
      </div>
      {error && <div className="form-error">{error}</div>}

      {!data ? (
        <Loading label="Loading claims overview…" />
      ) : (
        <>
          <section className="ov-tiles" aria-label="This period against the previous period">
            {TILES.map((tile) => {
              const change = metricChange(tile.key, tile.raw(data.current), tile.raw(data.previous))
              return (
                <article className="ov-tile" key={tile.key} title={tile.hint}>
                  <span className="ov-tile-label">{tile.label}</span>
                  <strong className="ov-tile-value">{tile.value(data.current)}</strong>
                  <span className={`ov-change ${change.tone}`}>
                    <span aria-hidden="true">{ARROWS[change.direction]}</span> {change.text}
                  </span>
                  <span className="ov-tile-prev">Previous: {tile.value(data.previous)}</span>
                </article>
              )
            })}
          </section>

          <section className="ov-grid">
            <TrendPanel data={data} months={months} onMonths={setMonths} />
            <OutcomePanel metrics={data.current} />
          </section>

          <section className="panel ov-panel">
            <div className="panel-head">
              <div>
                <h2>Month by month</h2>
                <p>The last {months} months, each month counted by the day its claims were raised</p>
              </div>
            </div>
            <DataTable
              columns={[
                { key: "month", header: "Month", render: (row) => <strong>{row.month === "total" ? `Total, ${months} months` : monthLabel(row.month)}</strong> },
                ...metricColumns<ClaimMetrics & { month: string }>(),
              ]}
              rows={[...data.months].reverse().concat([{ month: "total", ...sumMetrics(data.months) }])}
              rowKey={(row) => row.month}
            />
          </section>

          <section className="panel ov-panel">
            <div className="panel-head">
              <div>
                <h2>By marketplace</h2>
                <p>{formatRange(data.range.from, data.range.to)}, with claims raised in the previous period for comparison</p>
              </div>
            </div>
            <DataTable
              columns={[
                { key: "name", header: "Marketplace", render: (row) => <MarketplaceBadge name={row.name} /> },
                ...metricColumns<ClaimAnalytics["marketplaces"][number]>(),
                {
                  key: "previousRaised",
                  header: "Raised before",
                  render: (row) => {
                    const change = metricChange("raised", row.raised, row.previousRaised)
                    return (
                      <span title={`Raised in ${formatRange(data.range.previousFrom, data.range.previousTo)}`}>
                        {formatCount(row.previousRaised)} <small className={`ov-change ${change.tone}`}>{change.direction === "flat" ? "" : change.text}</small>
                      </span>
                    )
                  },
                },
              ]}
              rows={data.marketplaces}
              rowKey={(row) => String(row.marketplaceId)}
              empty="No marketplaces in your accounts."
            />
          </section>
        </>
      )}
    </div>
  )
}

function sumMetrics(rows: ClaimMetrics[]): ClaimMetrics {
  const total = rows.reduce(
    (acc, m) => ({
      raised: acc.raised + m.raised,
      open: acc.open + m.open,
      submitted: acc.submitted + m.submitted,
      approved: acc.approved + m.approved,
      rejected: acc.rejected + m.rejected,
      claimValue: acc.claimValue + m.claimValue,
      approvedValue: acc.approvedValue + m.approvedValue,
      recoveredValue: acc.recoveredValue + m.recoveredValue,
    }),
    { raised: 0, open: 0, submitted: 0, approved: 0, rejected: 0, claimValue: 0, approvedValue: 0, recoveredValue: 0 },
  )
  const decided = total.approved + total.rejected
  return { ...total, approvalRate: decided ? Math.round((total.approved / decided) * 1000) / 10 : null }
}

function metricColumns<T extends ClaimMetrics>() {
  return [
    { key: "raised", header: "Raised", render: (row: T) => <strong>{formatCount(row.raised)}</strong> },
    { key: "submitted", header: "Submitted", render: (row: T) => formatCount(row.submitted) },
    { key: "approved", header: "Approved", render: (row: T) => formatCount(row.approved), cellClassName: "green-text" },
    { key: "rejected", header: "Rejected", render: (row: T) => formatCount(row.rejected), cellClassName: "red-text" },
    { key: "open", header: "Open", render: (row: T) => formatCount(row.open) },
    {
      key: "approvalRate",
      header: "Approval rate",
      render: (row: T) =>
        row.approvalRate === null ? (
          <span title="Nothing approved or rejected yet">—</span>
        ) : (
          <div className="rate-cell">
            <i><b style={{ width: `${row.approvalRate}%` }} /></i>
            <span>{formatRate(row.approvalRate)}</span>
          </div>
        ),
    },
    { key: "claimValue", header: "Claim value", render: (row: T) => formatInr(row.claimValue) },
    { key: "recoveredValue", header: "Recovered", render: (row: T) => formatInr(row.recoveredValue) },
  ]
}

function Legend() {
  return (
    <div className="ov-legend">
      {OUTCOMES.map((o) => (
        <span key={o.key} title={o.hint}>
          <i style={{ background: o.color }} /> {o.label}
        </span>
      ))}
    </div>
  )
}

function TrendPanel({ data, months, onMonths }: { data: ClaimAnalytics; months: 6 | 12; onMonths: (value: 6 | 12) => void }) {
  const [hover, setHover] = useState<number | null>(null)
  const { max, ticks } = chartScale(Math.max(...data.months.map((m) => m.raised)))
  const active = hover === null ? null : data.months[hover]
  return (
    <article className="panel ov-panel">
      <div className="panel-head">
        <div>
          <h2>Monthly trend</h2>
          <p>Claims raised each month, split by where they stand now</p>
        </div>
        <div className="ov-toggle" role="group" aria-label="Months shown">
          {([6, 12] as const).map((n) => (
            <button key={n} type="button" aria-pressed={months === n} className={months === n ? "active" : ""} onClick={() => onMonths(n)}>
              {n} months
            </button>
          ))}
        </div>
      </div>
      <div className="ov-chart-wrap">
        <Legend />
        <div className="ov-chart" role="group" aria-label="Claims raised per month" style={{ "--cols": data.months.length } as CSSProperties}>
          <div className="ov-yaxis" aria-hidden="true">
            {ticks.map((t) => (
              <span key={t} style={{ bottom: `${(t / max) * 100}%` }}>{formatCount(t)}</span>
            ))}
          </div>
          <div className="ov-plot" onMouseLeave={() => setHover(null)}>
            <div className="ov-grid-layer" aria-hidden="true">
              {ticks.map((t) => (
                <i key={t} className="ov-grid-line" style={{ bottom: `${(t / max) * 100}%` }} />
              ))}
            </div>
            {data.months.map((m, i) => (
              <div
                key={m.month}
                className={`ov-col${hover === i ? " hover" : ""}`}
                tabIndex={0}
                role="img"
                aria-label={`${monthLabel(m.month)}: ${m.raised} raised, ${m.approved} approved, ${m.submitted} submitted, ${m.open} open, ${m.rejected} rejected`}
                onMouseEnter={() => setHover(i)}
                onFocus={() => setHover(i)}
                onBlur={() => setHover(null)}
              >
                <div className="ov-bar-area">
                  {m.raised > 0 && <span className="ov-cap" style={{ bottom: `${(m.raised / max) * 100}%` }}>{formatCount(m.raised)}</span>}
                  <div className="ov-stack" style={{ height: `${(m.raised / max) * 100}%` }}>
                    {OUTCOMES.map((o) => (m[o.key] > 0 ? <i key={o.key} style={{ flexGrow: m[o.key], background: o.color }} /> : null))}
                  </div>
                </div>
                <span className="ov-xlabel">{monthLabel(m.month, true)}</span>
              </div>
            ))}
            {active && hover !== null && (
              <div className="ov-tooltip" style={tooltipPosition(hover, data.months.length)} role="status">
                <strong>{monthLabel(active.month)}</strong>
                <span className="ov-tooltip-row"><span>Raised</span><b>{formatCount(active.raised)}</b></span>
                {[...OUTCOMES].reverse().map((o) => (
                  <span key={o.key} className="ov-tooltip-row">
                    <span><i style={{ background: o.color }} /> {o.label}</span>
                    <b>{formatCount(active[o.key])}</b>
                  </span>
                ))}
                <span className="ov-tooltip-row"><span>Approval rate</span><b>{formatRate(active.approvalRate)}</b></span>
                <span className="ov-tooltip-row"><span>Claim value</span><b>{formatInr(active.claimValue)}</b></span>
              </div>
            )}
          </div>
        </div>
      </div>
    </article>
  )
}

// Months in the first third open the tooltip to the right, the last third to the left, so it never leaves the panel.
function tooltipPosition(index: number, count: number): CSSProperties {
  if (index < count / 3) return { left: `${(index / count) * 100}%`, transform: "none" }
  if (index >= (2 * count) / 3) return { left: `${((index + 1) / count) * 100}%`, transform: "translateX(-100%)" }
  return { left: `${((index + 0.5) / count) * 100}%` }
}

function OutcomePanel({ metrics }: { metrics: ClaimMetrics }) {
  let cursor = 0
  const stops = OUTCOMES.filter((o) => metrics[o.key] > 0).map((o) => {
    const start = cursor
    cursor += (metrics[o.key] / metrics.raised) * 100
    return `${o.color} ${start}% ${cursor}%`
  })
  return (
    <article className="panel ov-panel">
      <div className="panel-head">
        <div>
          <h2>Where this period's claims stand</h2>
          <p>Every claim raised in the period, by its outcome now</p>
        </div>
      </div>
      <div className="ov-outcome">
        <div
          className="ov-donut"
          style={{ background: stops.length ? `conic-gradient(${stops.join(", ")})` : "#e7eeeb" }}
          role="img"
          aria-label={OUTCOMES.map((o) => `${o.label} ${metrics[o.key]}`).join(", ")}
        >
          <div>
            <strong>{formatCount(metrics.raised)}</strong>
            <span>claims raised</span>
          </div>
        </div>
        <ul className="ov-outcome-list">
          {OUTCOMES.map((o) => (
            <li key={o.key} title={o.hint}>
              <i style={{ background: o.color }} />
              <span>{o.label}</span>
              <strong>{formatCount(metrics[o.key])}</strong>
              <small>{metrics.raised ? `${Math.round((metrics[o.key] / metrics.raised) * 100)}%` : "—"}</small>
            </li>
          ))}
        </ul>
      </div>
    </article>
  )
}
