import { Icon } from "../../ui"
import type { ShiftCard } from "../../types"
import type { EvidenceCamera } from "./useEvidenceCamera"

export type SessionOutcome = "clear" | "issue" | "iron"

export type RecentScan = {
  scanId: number
  awb: string
  sku: string
  outcome: SessionOutcome | "problem"
  label: string
  time: string
  obdWarning: boolean
}

// The bench's right column: today's shift (all benches), this workstation, its recent saves, and the unboxing camera.
// The camera collapses to one line while recording is off.
export function ScanSidebar({
  shift,
  outcomes,
  misses,
  recent,
  camera,
}: {
  shift: ShiftCard | null
  outcomes: Record<number, SessionOutcome>
  misses: { notFound: number; duplicate: number }
  recent: RecentScan[]
  camera: EvidenceCamera
}) {
  const values = Object.values(outcomes)
  const count = (kind: SessionOutcome) => values.filter((value) => value === kind).length
  const cameraBadge = !camera.enabled
    ? "Off"
    : camera.status === "recording"
      ? `REC ${camera.recordingTime}`
      : camera.status === "ready"
        ? "Ready"
        : camera.status === "connecting"
          ? "Connecting"
          : camera.status === "error"
            ? "Blocked"
            : "Not connected"

  return (
    <aside className="bench-side" aria-label="Shift and workstation">
      <section className="bench-card shift">
        <div className="bench-card-head">
          <h3>Today’s shift</h3>
          <small>{shift?.targetLabel || "Loading…"}</small>
        </div>
        <div className="bench-shift-main">
          <b>{shift?.scanned || "—"}</b>
          <span>returns scanned</span>
        </div>
        <div className="bench-progress" aria-hidden="true">
          <i style={{ width: `${shift?.progress || 0}%` }} />
        </div>
        <dl className="bench-mini-grid">
          <div>
            <dt>Correct</dt>
            <dd>{shift?.correct || "—"}</dd>
          </div>
          <div>
            <dt>Issues</dt>
            <dd className="issue">{shift?.issues || "—"}</dd>
          </div>
          <div>
            <dt>Iron Send</dt>
            <dd className="iron">{shift?.ironSend ?? "—"}</dd>
          </div>
          <div>
            <dt>Clear rate</dt>
            <dd>{shift?.accuracy || "—"}</dd>
          </div>
        </dl>
      </section>

      <section className="bench-card">
        <div className="bench-card-head">
          <h3>This workstation</h3>
        </div>
        <dl className="bench-counter-grid">
          <div>
            <dd>{values.length}</dd>
            <dt>Saved</dt>
          </div>
          <div className="ok">
            <dd>{count("clear")}</dd>
            <dt>Normal</dt>
          </div>
          <div className="issue">
            <dd>{count("issue")}</dd>
            <dt>Issues</dt>
          </div>
          <div className="iron">
            <dd>{count("iron")}</dd>
            <dt>Iron Send</dt>
          </div>
          <div className="miss">
            <dd>{misses.notFound}</dd>
            <dt>Not found</dt>
          </div>
          <div className="dup">
            <dd>{misses.duplicate}</dd>
            <dt>Duplicates</dt>
          </div>
        </dl>
      </section>

      <section className="bench-card recent">
        <div className="bench-card-head">
          <h3>Recent scans</h3>
          <small>this workstation</small>
        </div>
        {recent.length === 0 ? (
          <p className="bench-empty-note">Saved returns appear here.</p>
        ) : (
          <ol className="bench-recent">
            {recent.map((scan) => (
              <li key={scan.scanId} className={scan.outcome}>
                <i aria-hidden="true" />
                <div>
                  <b className="mono">{scan.awb}</b>
                  <span className="mono">{scan.sku}</span>
                  <small>
                    {scan.label}
                    {scan.obdWarning ? " · OBD not verified" : ""}
                  </small>
                </div>
                <time>{scan.time}</time>
              </li>
            ))}
          </ol>
        )}
      </section>

      <section className={`bench-card camera${camera.enabled ? " on" : ""}`}>
        <div className="bench-card-head">
          <h3>
            <Icon name="video" size={15} /> Unboxing evidence
          </h3>
          <span className={`bench-pill ${camera.status === "recording" ? "danger" : camera.status === "ready" ? "ok" : ""}`}>{cameraBadge}</span>
          <label className="bench-switch" title={camera.enabled ? "Turn unboxing recording off" : "Turn unboxing recording on"}>
            <input type="checkbox" checked={camera.enabled} onChange={(event) => camera.setEnabled(event.target.checked)} aria-label="Unboxing video recording" />
            <span />
          </label>
        </div>
        {camera.enabled && (
          <>
            <div className={`bench-camera ${camera.status}`}>
              <video ref={camera.videoRef} muted playsInline />
              {camera.status !== "ready" && camera.status !== "recording" && (
                <span className="bench-camera-note">
                  {camera.status === "connecting"
                    ? "Connecting webcam…"
                    : camera.status === "error"
                      ? "Camera permission blocked"
                      : "Connect the webcam. Recording starts after each valid scan."}
                </span>
              )}
              {camera.status === "recording" && <span className="bench-rec">● {camera.activeAwb.current}</span>}
            </div>
            <div className="bench-camera-actions">
              {camera.status === "idle" || camera.status === "error" || camera.status === "connecting" ? (
                <button type="button" className="bench-btn primary" onClick={() => void camera.connect()} disabled={camera.status === "connecting"}>
                  Connect webcam
                </button>
              ) : (
                <>
                  <button
                    type="button"
                    className="bench-btn"
                    onClick={() => camera.capturePhoto()}
                    disabled={camera.status !== "recording"}
                    title={camera.status === "recording" ? "Capture a photo of this return" : "Photos are captured while a return is recording"}
                  >
                    Photo{camera.photos.length ? ` (${camera.photos.length})` : ""}
                  </button>
                  {camera.status === "recording" ? (
                    <button type="button" className="bench-btn danger" onClick={() => void camera.stopRecording()}>
                      Stop
                    </button>
                  ) : (
                    <button type="button" className="bench-btn" onClick={() => void camera.disconnect()}>
                      Disconnect
                    </button>
                  )}
                </>
              )}
            </div>
            <small className="bench-camera-foot">
              {camera.savedCount} recording{camera.savedCount === 1 ? "" : "s"} this session
              {camera.hasLastVideo ? ` · last ${camera.lastAwb}, kept on this workstation` : " · only counts are saved with the return"}
            </small>
          </>
        )}
      </section>
    </aside>
  )
}
