// Desktop EXE Automation tab of the Claims page: which PC runs the claim bot, its marketplace sign-ins, the job queue,
// ticket follow-ups and open operator tasks. Each feed loads on its own, so one refused or failed request never blanks the rest.
import { useEffect, useRef, useState } from "react"
import { ApiError, api } from "../../api"
import { LiveSyncBadge, useLiveChanges } from "../../live"
import { Loading } from "../../shell"
import {
  CLAIM_STATUS_LABELS,
  CLAIM_STATUS_TONES,
  type AutomationAgent,
  type AutomationJob,
  type AutomationPanelStatus,
  type ClaimStatus,
  type FollowUpSummary,
  type MarketplaceCredential,
  type OperatorTask,
} from "../../types"
import { Badge, DataTable, Icon, MarketplaceBadge, Modal } from "../../ui"

type JobFilter = "all" | "active" | "manual" | "not_eligible" | "completed"
type Feed = "agents" | "jobs" | "followUps" | "tasks" | "credentials"

const JOB_FILTERS: { id: JobFilter; label: string }[] = [
  { id: "all", label: "All" },
  { id: "active", label: "In progress" },
  { id: "manual", label: "Needs manual action" },
  { id: "not_eligible", label: "Not eligible" },
  { id: "completed", label: "Filed" },
]

const FORBIDDEN: Partial<Record<Feed, string>> = {
  agents: "Only a supervisor or administrator can see the claim bots.",
  tasks: "Only a supervisor or administrator can see operator tasks.",
}

const STALE_AGENT_MS = 7 * 24 * 60 * 60 * 1000
const MUTED = { display: "block", color: "var(--muted)", fontSize: 12 } as const

function jobMatchesFilter(job: AutomationJob, filter: JobFilter): boolean {
  if (filter === "all") return true
  if (filter === "not_eligible") return job.stage === "not_eligible"
  if (filter === "manual") return job.stage === "manual_intervention_required" || job.stage === "failed"
  if (filter === "completed") return job.stage === "completed"
  return !["not_eligible", "manual_intervention_required", "failed", "completed"].includes(job.stage)
}

// A claim the marketplace refused under its own policy is Rejected already: nobody has to act on it.
function jobStageLabel(job: AutomationJob): string {
  if (job.stage === "not_eligible") return job.claimStatus === "rejected" ? "refused · rejected" : "not eligible · manual"
  return job.stage
}

// "just now", "5m ago", "3h ago", "2d ago"; a future time reads "in 5m".
function ago(iso: string | null | undefined, now: number): string {
  const then = iso ? new Date(iso).getTime() : Number.NaN
  if (!Number.isFinite(then)) return "—"
  const minutes = Math.round((then - now) / 60000)
  const abs = Math.abs(minutes)
  if (abs < 1) return "just now"
  const amount = abs < 60 ? `${abs}m` : abs < 2880 ? `${Math.round(abs / 60)}h` : `${Math.round(abs / 1440)}d`
  return minutes > 0 ? `in ${amount}` : `${amount} ago`
}

function agentState(agent: AutomationAgent): { label: string; tone: string } {
  if (agent.status === "offline") return { label: "Offline", tone: "neutral" }
  if (agent.status === "error") return { label: "Error", tone: "danger" }
  const info = agent.currentTaskInfo || {}
  if (agent.status === "busy" || info.status === "busy" || info.activeJobId) return { label: "Busy", tone: "warning" }
  return { label: "Online", tone: "success" }
}

const SESSION_CHECK_FRESH_MS = 24 * 60 * 60 * 1000
// The check time comes from the PC's clock; one stamped further ahead than this (a fast clock) is not fresh.
const SESSION_CHECK_CLOCK_SKEW_MS = 5 * 60 * 1000

// K2: green only for a real check that found the panel signed in within 24 h. A saved session marker alone
// (all an older desktop sends) proves nothing, because the portal may have signed it out since.
// The tab shows the cookie/session detail as its own columns (session, cookies saved, last check),
// so each panel reads in full without hunting through a tooltip.
function panelSession(panel: AutomationPanelStatus, now: number): { tone: string; text: string } {
  if (panel.reloginRequired) return { tone: "warning", text: "Needs sign-in" }
  if (panel.consecutiveErrors > 0) return { tone: "danger", text: panel.lastResult || `${panel.consecutiveErrors} failed in a row` }
  if (panel.sessionValid === false) {
    // "when it next files": an automated panel whose marketplace the server does not queue (Myntra today) never files.
    return { tone: "warning", text: panel.automated ? "Signed out · bot signs in when it next files" : "Signed out · sign in again" }
  }
  const age = now - (panel.sessionCheckedAt ? new Date(panel.sessionCheckedAt).getTime() : Number.NaN)
  if (panel.sessionValid === true && age >= -SESSION_CHECK_CLOCK_SKEW_MS && age < SESSION_CHECK_FRESH_MS) {
    return { tone: "success", text: "Signed in" }
  }
  if (panel.sessionSavedAt) return { tone: "neutral", text: "Not checked" }
  return { tone: "neutral", text: "Not set up" }
}

function panelCheckText(panel: AutomationPanelStatus, now: number): string {
  if (!panel.sessionCheckedAt) return "Never checked"
  const verdict = panel.sessionValid === true ? "Signed in" : panel.sessionValid === false ? "Signed out" : "Checked"
  return `${verdict} · ${ago(panel.sessionCheckedAt, now)}`
}

// An in-flight job whose lease ran out: the PC that took it stopped reporting.
function leaseExpired(job: AutomationJob, now: number): boolean {
  return jobMatchesFilter(job, "active") && Boolean(job.leaseExpiresAt) && new Date(job.leaseExpiresAt as string).getTime() <= now
}

function AgentCard({ agent, now, active, primary }: { agent: AutomationAgent; now: number; active?: boolean; primary?: boolean }) {
  const info = agent.currentTaskInfo || {}
  const state = agentState(agent)
  return (
    <div style={{ border: primary ? "2px solid var(--blue)" : "1px solid var(--border)", borderRadius: 8, padding: 14, background: state.label === "Offline" ? "#fff" : "#f0fdf4", display: "grid", gap: 6 }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
        <strong>{agent.agentName}</strong>
        <span style={{ display: "flex", gap: 6 }}>
          {primary && <span className="badge" style={{ background: "var(--blue)", color: "#fff" }}>Primary agent</span>}
          {active && <span className="badge" style={{ background: "var(--green)", color: "#fff" }}>Active PC</span>}
          <Badge tone={state.tone}>{state.label}</Badge>
        </span>
      </div>
      <div style={{ fontSize: 12, color: "var(--muted)" }}>
        Host: {agent.hostname || "—"} · v{info.version || agent.version} · last seen {ago(agent.lastHeartbeatAt, now)}
      </div>
      {info.activeJobId ? (
        <div style={{ fontSize: 12 }}>Working on job #{info.activeJobId}{info.marketplace ? ` (${info.marketplace})` : ""}</div>
      ) : null}
      {info.panels?.length ? (
        <table aria-label={`Marketplace sign-ins on ${agent.agentName}`} style={{ borderCollapse: "collapse", width: "100%", fontSize: 12 }}>
          <thead>
            <tr style={{ textAlign: "left", color: "var(--muted)" }}>
              <th style={{ fontWeight: 600, padding: "2px 6px 2px 0" }}>Marketplace</th>
              <th style={{ fontWeight: 600, padding: "2px 6px 2px 0" }}>Session</th>
              <th style={{ fontWeight: 600, padding: "2px 6px 2px 0" }}>Cookies saved</th>
              <th style={{ fontWeight: 600, padding: "2px 0" }}>Last check</th>
            </tr>
          </thead>
          <tbody>
            {info.panels.map((panel) => {
              const session = panelSession(panel, now)
              const cookies = panel.sessionSavedAt ? ago(panel.sessionSavedAt, now) : "Not saved"
              const check = panelCheckText(panel, now)
              const detail = panel.lastResultAt ? `Last result ${ago(panel.lastResultAt, now)}` : undefined
              return (
                <tr key={panel.key} title={detail}>
                  <td style={{ padding: "3px 6px 3px 0", verticalAlign: "top" }}><strong>{panel.name}</strong></td>
                  <td style={{ padding: "3px 6px 3px 0", verticalAlign: "top" }}>
                    <span className={`badge ${session.tone}`} style={{ whiteSpace: "normal" }}>{session.text}</span>
                  </td>
                  <td style={{ padding: "3px 6px 3px 0", verticalAlign: "top", whiteSpace: "normal" }}>{cookies}</td>
                  <td style={{ padding: "3px 0", verticalAlign: "top", whiteSpace: "normal" }}>{check}</td>
                </tr>
              )
            })}
          </tbody>
        </table>
      ) : null}
      {info.lastError?.message && (
        <div className="form-error">Last error ({ago(info.lastError.at, now)}): {info.lastError.message}</div>
      )}
    </div>
  )
}

export function DesktopAutomationTab() {
  const [agents, setAgents] = useState<AutomationAgent[]>([])
  const [jobs, setJobs] = useState<AutomationJob[]>([])
  const [jobTotal, setJobTotal] = useState(0)
  const [followUps, setFollowUps] = useState<FollowUpSummary | null>(null)
  const [tasks, setTasks] = useState<OperatorTask[]>([])
  const [credentials, setCredentials] = useState<MarketplaceCredential[]>([])
  const [errors, setErrors] = useState<Partial<Record<Feed, string>>>({})
  const [loaded, setLoaded] = useState(false)
  // The row picked for Inspect; the modal shows its newest copy from each poll, so stage and logs keep updating.
  const [pickedJob, setSelectedJob] = useState<AutomationJob | null>(null)
  const [jobFilter, setJobFilter] = useState<JobFilter>("all")
  const [resolvingTask, setResolvingTask] = useState(0)
  const [taskError, setTaskError] = useState("")
  // A poll already in flight when a task is resolved still lists it open; never let it back in.
  const resolvedTasks = useRef(new Set<number>())
  // Polls that overlap can answer out of order: a feed keeps only answers newer than the one it shows.
  const pollSeq = useRef(0)
  const shownSeq = useRef<Partial<Record<Feed, number>>>({})
  const selectedJob = pickedJob ? jobs.find((job) => job.id === pickedJob.id) ?? pickedJob : null
  const shownJobs = jobs.filter((job) => jobMatchesFilter(job, jobFilter))
  const now = Date.now()

  const loadData = () => {
    const seq = ++pollSeq.current
    const load = <T,>(feed: Feed, path: string, apply: (data: T) => void) =>
      api<T>(path)
        .then((data) => {
          if (seq < (shownSeq.current[feed] ?? 0)) return
          shownSeq.current[feed] = seq
          apply(data)
          setErrors((e) => ({ ...e, [feed]: "" }))
        })
        .catch((err: unknown) => {
          if (seq < (shownSeq.current[feed] ?? 0)) return
          shownSeq.current[feed] = seq
          const forbidden = err instanceof ApiError && err.status === 403 ? FORBIDDEN[feed] : undefined
          setErrors((e) => ({ ...e, [feed]: forbidden || (err instanceof Error ? err.message : "Request failed.") }))
        })
    void Promise.all([
      load<{ agents: AutomationAgent[] }>("agents", "/api/automation/agents", (d) => setAgents(d.agents)),
      load<{ rows: AutomationJob[]; total?: number }>("jobs", "/api/automation/jobs?pageSize=100", (d) => {
        setJobs(d.rows)
        setJobTotal(Number(d.total ?? d.rows.length))
      }),
      load<{ summary: FollowUpSummary }>("followUps", "/api/automation/follow-ups?pageSize=1", (d) => setFollowUps(d.summary)),
      load<{ tasks: OperatorTask[] }>("tasks", "/api/tasks?status=open", (d) => setTasks(d.tasks.filter((t) => !resolvedTasks.current.has(t.id)))),
      load<{ credentials: MarketplaceCredential[] }>("credentials", "/api/automation/credentials", (d) => setCredentials(d.credentials)),
    ]).then(() => setLoaded(true))
  }

  useEffect(() => {
    loadData()
    // Heartbeats arrive on this poll (the desktop does not write audit rows for them);
    // server changes below refresh instantly instead of waiting up to 8 seconds.
    const timer = setInterval(loadData, 8000)
    return () => clearInterval(timer)
  }, [])
  useLiveChanges(() => loadData(), 800)

  const resolveTask = async (task: OperatorTask) => {
    const resolution = window.prompt(`Resolve "${task.title}"? Write what was done.`)?.trim()
    if (!resolution) return
    setResolvingTask(task.id)
    setTaskError("")
    try {
      await api(`/api/tasks/${task.id}/resolve`, { method: "PATCH", body: JSON.stringify({ resolution }) })
      resolvedTasks.current.add(task.id)
      setTasks((current) => current.filter((t) => t.id !== task.id))
    } catch (err) {
      setTaskError(err instanceof Error ? err.message : "Failed to resolve the task.")
    } finally {
      setResolvingTask(0)
    }
  }

  if (!loaded) return <Loading label="Loading desktop automation dashboard…" />

  const liveAgents = agents.filter((agent) => agent.status !== "offline").length
  // Before any PC has leased a job the server marks every live PC active; a badge then would name no one.
  const oneActive = agents.filter((agent) => agent.active).length === 1
  const recentAgents = agents.filter((agent) => agent.status !== "offline" || now - new Date(agent.lastHeartbeatAt).getTime() < STALE_AGENT_MS)
  const staleAgents = agents.filter((agent) => !recentAgents.includes(agent))
  // One PC is the primary agent: the single active filer when the server has picked one, else the most
  // recently seen PC that is not offline (the server lists newest first). Every other PC folds away
  // below it, so a second registration never sits beside the warehouse PC as an equal card.
  const primaryAgent =
    (oneActive ? agents.find((agent) => agent.active) : undefined) ??
    recentAgents.find((agent) => agent.status !== "offline") ??
    recentAgents[0] ??
    staleAgents[0]
  const otherRecentAgents = recentAgents.filter((agent) => agent !== primaryAgent)
  const otherStaleAgents = staleAgents.filter((agent) => agent !== primaryAgent)
  const tickets = followUps?.active ?? 0

  return (
    <div style={{ display: "grid", gap: 24 }}>
      {/* Claim bot PCs */}
      <section className="panel">
        <div className="panel-head" style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
          <div>
            <h2>Connected 24/7 Desktop Claim Processing Bots</h2>
            <p>Always-on background automation bot running on the server PC processing marketplace claims. Updates live on server changes, plus every 8 seconds for PC heartbeats.</p>
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
            <LiveSyncBadge compact />
            <button className="btn secondary small" onClick={loadData}>↻ Refresh</button>
          </div>
        </div>

        <div style={{ display: "grid", gap: 12, padding: "16px 0" }}>
          {liveAgents > 1 && (
            <div role="alert" className="form-error" style={{ fontSize: 13, fontWeight: 700 }}>
              {liveAgents} PCs are online. Only one should run the claim bot.
            </div>
          )}

          {errors.agents ? (
            <div style={{ padding: 20, textAlign: "center", background: "#f8fafc", borderRadius: 8 }}>
              <p style={{ margin: 0, color: "var(--muted)" }}>{errors.agents}</p>
            </div>
          ) : agents.length === 0 ? (
            <div style={{ padding: 20, textAlign: "center", background: "#f8fafc", borderRadius: 8 }}>
              <p style={{ margin: 0, color: "var(--muted)" }}>
                No desktop bots currently connected. Run the 24/7 claim bot on the server PC (<code>npm run bot</code> or double-click <code>START-BOT.bat</code>).
              </p>
            </div>
          ) : (
            <>
              {primaryAgent && <AgentCard agent={primaryAgent} now={now} active={primaryAgent.active && oneActive} primary />}
              {otherRecentAgents.length > 0 && (
                <details>
                  <summary style={{ cursor: "pointer", color: "var(--muted)", fontSize: 13 }}>
                    {otherRecentAgents.length} other PC{otherRecentAgents.length === 1 ? "" : "s"} — {oneActive ? "only the primary agent files claims" : "the primary agent is the card above"}
                  </summary>
                  <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(280px, 1fr))", gap: 16, marginTop: 12 }}>
                    {otherRecentAgents.map((agent) => <AgentCard key={agent.id} agent={agent} now={now} active={agent.active && oneActive} />)}
                  </div>
                </details>
              )}
              {otherStaleAgents.length > 0 && (
                <details>
                  <summary style={{ cursor: "pointer", color: "var(--muted)", fontSize: 13 }}>
                    {otherStaleAgents.length} PC{otherStaleAgents.length === 1 ? "" : "s"} offline for more than 7 days
                  </summary>
                  <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(280px, 1fr))", gap: 16, marginTop: 12 }}>
                    {otherStaleAgents.map((agent) => <AgentCard key={agent.id} agent={agent} now={now} active={agent.active && oneActive} />)}
                  </div>
                </details>
              )}
            </>
          )}

          <div style={{ padding: "10px 14px", border: "1px solid var(--border)", borderRadius: 8, background: "#f8fafc", fontSize: 13 }}>
            🎫{" "}
            {errors.followUps
              ? `Ticket follow-ups could not load: ${errors.followUps}`
              : followUps
                ? `Tracking ${tickets} ticket${tickets === 1 ? "" : "s"}, ${followUps.due} due. ${followUps.withErrors} ticket check${followUps.withErrors === 1 ? "" : "s"} with errors, stopped ones included.`
                : "Ticket follow-ups not loaded yet."}
          </div>
        </div>
      </section>

      {/* Work the bot handed to a person */}
      <section className="panel">
        <div className="panel-head">
          <div>
            <h2>Open operator tasks</h2>
            <p>Sign-ins that expired, approvals and other steps the bot left for a person. Resolve a task once it is done.</p>
          </div>
        </div>
        {taskError && <div className="form-error" role="alert" style={{ margin: "12px 0" }}>{taskError}</div>}
        {errors.tasks ? (
          <p style={{ color: "var(--muted)", padding: "12px 0", margin: 0 }}>{errors.tasks}</p>
        ) : (
          <DataTable
            columns={[
              { key: "title", header: "Task", render: (row) => <div><strong>{row.title}</strong>{row.note && <small style={MUTED}>{row.note}</small>}</div> },
              { key: "marketplace", header: "Marketplace", render: (row) => (row.marketplace ? <MarketplaceBadge name={row.marketplace} /> : "—") },
              { key: "claimId", header: "Claim", render: (row) => (row.claimId ? `#${row.claimId}` : "—") },
              { key: "createdAt", header: "Raised", render: (row) => ago(row.createdAt, now) },
              {
                key: "actions",
                header: "",
                render: (row) => (
                  <button
                    className="btn secondary small"
                    disabled={resolvingTask === row.id}
                    title={resolvingTask === row.id ? "Saving the resolution…" : "Resolve this task with a note on what was done"}
                    onClick={() => void resolveTask(row)}
                  >
                    {resolvingTask === row.id ? "Resolving…" : "Resolve"}
                  </button>
                ),
              },
            ]}
            rows={tasks}
            rowKey={(row) => String(row.id)}
            empty="No open tasks."
          />
        )}
      </section>

      {/* Marketplace Credentials & Settings */}
      <section className="panel">
        <div className="panel-head">
          <div>
            <h2>Marketplace Portals & Automation Configuration</h2>
            <p>Seller portal login endpoints, automation modes, and submission approval rules</p>
          </div>
        </div>
        {errors.credentials ? (
          <div className="form-error" style={{ margin: "12px 0" }}>{errors.credentials}</div>
        ) : (
          <DataTable
            columns={[
              { key: "marketplaceName", header: "Marketplace", render: (row) => <MarketplaceBadge name={row.marketplaceName} /> },
              { key: "accountName", header: "Account Name", render: (row) => <strong>{row.accountName}</strong> },
              { key: "portalUrl", header: "Portal Endpoint", render: (row) => <span style={{ fontSize: 12, fontFamily: "monospace" }}>{row.portalUrl}</span> },
              { key: "usernameMasked", header: "Portal Username", render: (row) => row.usernameMasked || "—" },
              { key: "automationMode", header: "Browser Mode", render: (row) => <span className="badge neutral">{row.automationMode}</span> },
              {
                key: "requireApprovalBeforeSubmit",
                header: "Approval Required",
                render: (row) => (
                  <Badge tone={row.requireApprovalBeforeSubmit ? "warning" : "neutral"}>
                    {row.requireApprovalBeforeSubmit ? "Yes (Pre-Approval)" : "Direct Submit"}
                  </Badge>
                ),
              },
            ]}
            rows={credentials}
            rowKey={(row) => String(row.id)}
          />
        )}
      </section>

      {/* Automation Jobs Queue */}
      <section className="panel">
        <div className="panel-head">
          <div>
            <h2>Automated Claims Processing Queue</h2>
            <p>
              Live marketplace submission tasks and execution status. A claim the marketplace refuses under its own policy is marked Rejected; other orders it does not accept wait under “Not eligible” for a manual check.
              {" "}Showing {jobs.length} of {jobTotal} job{jobTotal === 1 ? "" : "s"}{jobTotal > jobs.length ? " (newest first; the filter counts cover these only)" : ""}.
            </p>
          </div>
        </div>

        {errors.jobs ? (
          <div className="form-error" style={{ margin: "12px 0" }}>{errors.jobs}</div>
        ) : (
          <>
            <div role="tablist" aria-label="Filter claim bot jobs" style={{ display: "flex", flexWrap: "wrap", gap: 8, margin: "4px 0 12px" }}>
              {JOB_FILTERS.map((filter) => {
                const count = jobs.filter((job) => jobMatchesFilter(job, filter.id)).length
                return (
                  <button
                    key={filter.id}
                    type="button"
                    role="tab"
                    aria-selected={jobFilter === filter.id}
                    className={jobFilter === filter.id ? "btn primary small" : "btn secondary small"}
                    onClick={() => setJobFilter(filter.id)}
                  >
                    {filter.label} ({count})
                  </button>
                )
              })}
            </div>

            <DataTable
              columns={[
                {
                  key: "stage",
                  header: "Stage",
                  render: (row) => (
                    <div style={{ display: "grid", gap: 4 }}>
                      <Badge
                        tone={
                          row.stage === "completed"
                            ? "success"
                            : row.stage === "failed"
                              ? "danger"
                              : row.stage === "not_eligible" || row.stage === "manual_intervention_required"
                                ? "warning"
                                : row.stage === "prepared"
                                  ? "purple"
                                  : "blue"
                        }
                      >
                        {jobStageLabel(row)}
                      </Badge>
                      {leaseExpired(row, now) && <Badge tone="danger">Lease expired, worker offline</Badge>}
                    </div>
                  ),
                },
                { key: "marketplace", header: "Marketplace", render: (row) => <MarketplaceBadge name={row.marketplace} /> },
                { key: "trackingId", header: "AWB / Order", render: (row) => <div><strong>{row.trackingId}</strong><small style={MUTED}>{row.orderNumber}</small></div> },
                { key: "claimReason", header: "Reason", render: (row) => row.claimReason },
                { key: "agentName", header: "PC", render: (row) => row.agentName || "—" },
                {
                  key: "checkpoint",
                  header: "Step",
                  render: (row) => (
                    <div>
                      {row.checkpoint || "—"}
                      {(row.failureReason || row.manualActionReason) && <small style={MUTED}>{row.failureReason || row.manualActionReason}</small>}
                    </div>
                  ),
                },
                {
                  key: "updatedAt",
                  header: "Updated",
                  render: (row) => (
                    <div>
                      {ago(row.updatedAt, now)}
                      {row.nextRetryAt && <small style={MUTED}>retry {ago(row.nextRetryAt, now)}</small>}
                    </div>
                  ),
                },
                {
                  key: "claimStatus",
                  header: "Claim status",
                  render: (row) =>
                    row.claimStatus ? (
                      <Badge tone={CLAIM_STATUS_TONES[row.claimStatus as ClaimStatus] || "neutral"}>
                        {CLAIM_STATUS_LABELS[row.claimStatus as ClaimStatus] || row.claimStatus}
                      </Badge>
                    ) : "—",
                },
                {
                  key: "marketplaceClaimId",
                  header: "Marketplace Ref ID",
                  render: (row) => (row.marketplaceClaimId ? <span style={{ fontFamily: "monospace", fontWeight: 700, color: "#065f46" }}>{row.marketplaceClaimId}</span> : "—"),
                },
                { key: "attempts", header: "Attempts", render: (row) => `${row.attempts}/${row.maxAttempts}` },
                {
                  key: "actions",
                  header: "",
                  render: (row) => (
                    <button className="btn secondary small" onClick={() => setSelectedJob(row)}>
                      Inspect Job
                    </button>
                  ),
                },
              ]}
              rows={shownJobs}
              rowKey={(row) => String(row.id)}
            />
          </>
        )}
      </section>

      {/* Job Details Modal */}
      {selectedJob && (
        <Modal onClose={() => setSelectedJob(null)} wide>
          <div className="modal-head" style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
            <h2>Automation Job #{selectedJob.id} · {selectedJob.marketplace}</h2>
            <button className="btn-icon" onClick={() => setSelectedJob(null)} title="Close"><Icon name="close" /></button>
          </div>
          <div className="modal-body" style={{ display: "grid", gap: 16 }}>
            <div style={{ background: "#f8fafc", padding: 14, borderRadius: 8, display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
              <div><strong>Stage:</strong> {selectedJob.stage}</div>
              <div><strong>Order:</strong> {selectedJob.orderNumber}</div>
              <div><strong>AWB:</strong> {selectedJob.trackingId}</div>
              <div><strong>Marketplace Claim ID:</strong> {selectedJob.marketplaceClaimId || "Pending"}</div>
            </div>

            {selectedJob.manualActionReason && (
              <div style={{ background: "#fef3c7", padding: 12, borderRadius: 6, color: "#92400e" }}>
                ⚠️ <strong>{selectedJob.stage === "not_eligible" ? "Refused:" : "Intervention reason:"}</strong> {selectedJob.manualActionReason}
              </div>
            )}

            <div>
              <h4>Execution Timeline & Agent Logs</h4>
              <div style={{ background: "#0f172a", color: "#e2e8f0", padding: 12, borderRadius: 6, maxHeight: 200, overflowY: "auto", fontFamily: "monospace", fontSize: 12 }}>
                {selectedJob.logs.map((l, i) => {
                  const level = l.level || "info"
                  const color = level === "error" ? "#f87171" : level === "warn" ? "#fbbf24" : undefined
                  return (
                    <div key={i} style={{ marginBottom: 4, color }} data-level={level}>
                      <span style={{ color: "#94a3b8" }}>[{l.timestamp?.split("T")[1]?.slice(0, 8) || "--:--:--"}]</span>{" "}
                      <span style={{ color: color || "#34d399" }}>[{level.toUpperCase()}]</span>{" "}
                      {l.message}
                    </div>
                  )
                })}
              </div>
            </div>
          </div>
        </Modal>
      )}
    </div>
  )
}
