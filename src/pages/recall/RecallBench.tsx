// Recall receiving, on the Return Scan bench: scan the Recall ID, a box label, then each item's WSN or FSN. One scan is
// one unit, and the issue buttons apply to the unit just scanned (or one picked from the list). Photos and videos are
// kept with the open box. The server decides what a scan is.
import { type FormEvent, type ReactNode, useCallback, useEffect, useRef, useState } from "react"
import { isSupervisorOrAdminUser } from "../../access"
import { ApiError, api } from "../../api"
import type { IssueCategory, LookupShipment, SubIssue } from "../../types"
import { Icon } from "../../ui"
import { useWorkspace } from "../../workspace"
import { ImageDialog, IssueDetailDialog } from "../scan/dialogs"
import { chipLabel, recordIssueUsage } from "../scan/issue-themes"
import { IssueTray } from "../scan/IssueTray"
import { ScanAlert, ScanBar, type AlertTone } from "../scan/ScanBar"
import { ScanDialog } from "../scan/ScanDialog"
import { type LineForm, sizeFromSku } from "../scan/scan-logic"
import { playScanChime, type ChimeKind } from "../scan/scan-sound"
import { useEvidenceCamera } from "../scan/useEvidenceCamera"
import { useScannerWedge } from "../scan/useScannerWedge"
import { ZoomImage, catalogImageSrc } from "../scan/ZoomImage"
import { ProductProgress, RecallBoxes } from "./RecallBoxes"
import { queueUpload, sendUpload, useRecallUploads, type BoxTarget } from "./recall-uploads"

export type ReceiptLine = {
  id: number
  skuId: string
  masterSku: string
  imageUrl: string
  fsn: string
  wsn: string
  orderId: string
  productName: string
  size: string
  color: string
  expected: number
}
export type ReceiptUnit = {
  id: number
  code: string
  lineId: number | null
  scannedLineId: number | null
  extra: boolean
  categoryCode: string | null
  subIssueId: number | null
  subIssueLabel: string
  notes: string
  receivedByName: string | null
  boxId: number | null
}
export type ReceiptBox = {
  id: number
  code: string
  createdByName: string | null
  media: Array<{ id: number; mimeType: string; filename: string }>
}
export type ReceiptProduct = {
  key: string
  fsn: string
  skuId: string
  productName: string
  lineIds: number[]
  expected: number
  scanned: number
  remaining: number
}
export type Receipt = {
  recall: {
    id: number
    recallId: string
    account: string
    status: string
    warehouseId: string
    itemsAt: string | null
    itemsError: string
    closedAt: string | null
    closedBy: string | null
  }
  lines: ReceiptLine[]
  units: ReceiptUnit[]
  boxes: ReceiptBox[]
  products: ReceiptProduct[]
  totals: { expected: number; received: number; pending: number; missing: number; extra: number; issues: number; ironSend: number }
}
type ScanResult =
  | { kind: "counted" | "extra" | "duplicate"; unitId: number }
  | { kind: "unknown" }
  | { kind: "other_recall"; recallId: number }
  | { kind: "box"; boxId: number }
type BoxReply = { result: Extract<ScanResult, { kind: "box" | "other_recall" }>; view: Receipt }

// A recording is cut into parts of this length, so each uploads on its own and a crash loses little.
const SEGMENT_SECONDS = 120

type Dialog = { kind: "issue"; categoryCode: string } | { kind: "complete" } | { kind: "remove" } | { kind: "image"; src: string; alt: string } | null
type Alert = { tone: AlertTone; eyebrow: string; title: string; code: string; detail: string; wrongItem?: boolean }
type ListView = "products" | "items" | "boxes"

const RECALL_ID = /^(SP[_-]?)?\d+$/

function send<T>(path: string, body: unknown): Promise<T> {
  return api<T>(path, { method: "POST", body: JSON.stringify(body) })
}

export function RecallBench({ tabs }: { tabs: ReactNode }) {
  const { user } = useWorkspace()
  const [view, setViewState] = useState<Receipt | null>(null)
  const viewRef = useRef<Receipt | null>(null)
  const setView = (next: Receipt | null) => {
    viewRef.current = next
    setViewState(next)
  }
  const [unitId, setUnitId] = useState<number | null>(null)
  const [showList, setShowList] = useState(false)
  const [list, setList] = useState<ListView>("products")
  // The open box. A ref too, because queued scans read it after the render that set it.
  const [boxId, setBoxState] = useState<number | null>(null)
  const boxRef = useRef<number | null>(null)
  const [loose, setLooseState] = useState(false)
  const looseRef = useRef(false)
  const uploads = useRecallUploads()
  const camera = useEvidenceCamera({
    storageKey: "recall_camera_enabled",
    videoBitsPerSecond: 1_000_000,
    onMedia: (blob, label) => queueUpload(JSON.parse(label) as BoxTarget, blob),
  })
  const recording = camera.status === "recording"
  const cameraOn = recording || camera.status === "ready"
  const [categories, setCategories] = useState<IssueCategory[]>([])
  const [subIssues, setSubIssues] = useState<SubIssue[]>([])
  const [alert, setAlert] = useState<Alert | null>(null)
  // A scan that did not reach the server stays listed until dismissed, so a later good scan never hides it.
  const [failed, setFailed] = useState<Array<{ code: string; message: string }>>([])
  const [notice, setNotice] = useState("")
  const [pending, setPending] = useState(0)
  const [dialog, setDialogState] = useState<Dialog>(null)
  const dialogRef = useRef<Dialog>(null)
  const setDialog = (next: Dialog) => {
    dialogRef.current = next
    setDialogState(next)
  }
  const issueSave = useRef<(() => void) | null>(null)
  const [tracking, setTracking] = useState("")
  const [sound, setSound] = useState(() => localStorage.getItem("scanner_sound_enabled") !== "false")
  const soundRef = useRef(sound)
  soundRef.current = sound
  const [focused, setFocused] = useState(true)
  const [fullscreen, setFullscreen] = useState(false)
  const scanInput = useRef<HTMLInputElement>(null)
  // Scans and changes run one after another, in the order they were made.
  const chain = useRef<Promise<void>>(Promise.resolve())

  const chime = (kind: ChimeKind) => {
    if (soundRef.current) playScanChime(kind)
  }
  const refocus = useCallback(() => {
    if (!document.querySelector("[data-scan-dialog]")) scanInput.current?.focus()
  }, [])

  useEffect(() => {
    api<{ issueCategories: IssueCategory[]; subIssues: SubIssue[] }>("/api/scan/session")
      .then((data) => {
        setCategories(data.issueCategories)
        setSubIssues(data.subIssues)
      })
      .catch((error: Error) => setNotice(`Could not load the issue choices: ${error.message}`))
    const onFullscreen = () => setFullscreen(Boolean(document.fullscreenElement))
    document.addEventListener("fullscreenchange", onFullscreen)
    return () => document.removeEventListener("fullscreenchange", onFullscreen)
  }, [])

  const run = (task: () => Promise<void>, onError: (error: Error) => void) => {
    setPending((n) => n + 1)
    chain.current = chain.current
      .then(task)
      .catch((error: Error) => {
        chime("error")
        onError(error)
      })
      .finally(() => setPending((n) => n - 1))
  }
  const sayError = (error: Error) => setNotice(error.message)

  // Leaving a box finishes its recording, so the video stays with the box it was started on.
  const setBox = (next: number | null) => {
    if (next !== boxRef.current) void camera.stopRecording()
    boxRef.current = next
    setBoxState(next)
  }
  const setLoose = (next: boolean) => {
    if (next) setBox(null)
    looseRef.current = next
    setLooseState(next)
  }
  const leaveRecall = () => {
    setBox(null)
    setLoose(false)
    setList("products")
  }

  const show = (next: Receipt, current: number | null) => {
    if (next.recall.id !== viewRef.current?.recall.id) leaveRecall()
    setView(next)
    setUnitId(current)
    setShowList(false)
  }

  async function open(code: string) {
    try {
      show(await send<Receipt>("/api/recall/receive", { code }), null)
      chime("success")
    } catch (error) {
      chime("error")
      setAlert({ tone: "notfound", eyebrow: "Recall", title: "Recall not opened", code, detail: (error as Error).message })
    }
  }

  function enterBox(next: Receipt, id: number) {
    setBox(id)
    setUnitId(null)
    setShowList(false)
    chime("success")
    setNotice(`Box ${next.boxes.find((b) => b.id === id)?.code ?? ""} is open. Scan its items.`)
  }

  async function openBox(code: string) {
    const current = viewRef.current
    if (!current) return
    setAlert(null)
    let reply: BoxReply
    try {
      reply = await send<BoxReply>(`/api/recall/${current.recall.id}/boxes`, { code })
    } catch (error) {
      if (!(error instanceof ApiError) || error.status >= 500) throw error
      chime("error")
      setAlert({ tone: "warning", eyebrow: "Box not opened", title: error.message, code, detail: "Nothing was counted." })
      return
    }
    if (reply.result.kind === "other_recall") {
      show(await api<Receipt>(`/api/recall/${reply.result.recallId}/receipt`), null)
      chime("success")
    } else {
      setView(reply.view)
      enterBox(reply.view, reply.result.boxId)
    }
  }

  async function scanItem(code: string, unlisted = false) {
    const current = viewRef.current
    setAlert(null)
    setNotice("")
    if (!current || (current.recall.closedAt && RECALL_ID.test(code))) return open(code)
    if (current.recall.closedAt) {
      chime("error")
      setAlert({ tone: "warning", eyebrow: "Completed", title: "This recall is marked complete", code, detail: "Not counted. A supervisor can reopen it." })
      return
    }
    // "Record as wrong item" is never a box label.
    if (boxRef.current === null && !looseRef.current && !unlisted) return openBox(code)
    const body = { code, clientScanKey: crypto.randomUUID(), unlisted, boxId: boxRef.current }
    const path = `/api/recall/${current.recall.id}/scan`
    let reply: { result: ScanResult; view: Receipt }
    try {
      reply = await send(path, body)
    } catch (error) {
      // The same key is resent once after a network or server error, so a lost reply never counts a unit twice.
      if (error instanceof ApiError && error.status < 500) throw error
      await new Promise((resolve) => setTimeout(resolve, 600))
      reply = await send(path, body)
    }
    const { result, view: next } = reply
    if (result.kind === "other_recall") {
      show(await api<Receipt>(`/api/recall/${result.recallId}/receipt`), null)
      chime("success")
    } else if (result.kind === "box") {
      setView(next)
      enterBox(next, result.boxId)
    } else if (result.kind === "unknown") {
      setView(next)
      chime("error")
      setAlert({ tone: "notfound", eyebrow: "Not on this recall", title: "This code is not in the expected items", code,
        detail: boxRef.current === null
          ? "Nothing was counted. If the item really came in this recall, record it as a wrong item."
          : "Nothing was counted. If this is the next box's label, open it as a new box. If the item came in this box, record it as a wrong item.",
        wrongItem: true })
    } else if (result.kind === "duplicate") {
      show(next, result.unitId)
      chime("error")
      const inBox = next.boxes.find((b) => b.id === next.units.find((u) => u.id === result.unitId)?.boxId)
      setAlert({ tone: "duplicate", eyebrow: "Already scanned", title: `This WSN is already counted${inBox ? ` in box ${inBox.code}` : ""}`, code,
        detail: "Nothing was counted twice." })
    } else {
      show(next, result.unitId)
      chime(result.kind === "extra" ? "warning" : unlisted ? "issue" : "success")
      if (result.kind === "extra") setNotice(unlisted ? `${code} is recorded as an EXTRA wrong item. Keep it aside.` : `${code} is EXTRA: more than the recall expects. Keep it aside.`)
    }
  }

  const scanFailed = (code: string) => (error: Error) => setFailed((list) => [...list, { code, message: error.message }])

  function handleCode(raw: string) {
    const code = raw.trim().toUpperCase()
    if (!code) return
    const openDialog = dialogRef.current
    if (openDialog?.kind === "image") setDialog(null)
    else if (openDialog?.kind === "issue" && issueSave.current) issueSave.current()
    else if (openDialog) {
      chime("error")
      setNotice(`${code} was NOT taken. Finish the open window, then scan it again.`)
      return
    }
    run(() => scanItem(code), scanFailed(code))
  }

  useScannerWedge(scanInput, setTracking, handleCode, refocus)

  // A saved file appears on its box.
  useEffect(() => {
    const id = viewRef.current?.recall.id
    if (!uploads.saved || !id) return
    run(async () => {
      const next = await api<Receipt>(`/api/recall/${id}/receipt`)
      if (viewRef.current?.recall.id === id) setView(next)
    }, sayError)
  }, [uploads.saved])

  useEffect(() => {
    // beginReturn stops the running part, which uploads it, and starts the next one.
    if (recording && camera.seconds >= SEGMENT_SECONDS) void camera.beginReturn(camera.activeAwb.current)
  }, [recording, camera.seconds])

  const submit = (event: FormEvent) => {
    event.preventDefault()
    const value = (scanInput.current?.value ?? tracking).trim()
    setTracking("")
    if (value) handleCode(value)
  }

  const unit = view?.units.find((u) => u.id === unitId) ?? null
  const line = view && unit ? (view.lines.find((l) => l.id === (unit.lineId ?? unit.scannedLineId)) ?? null) : null
  const closed = Boolean(view?.recall.closedAt)
  const box = view?.boxes.find((b) => b.id === boxId) ?? null
  const awaitingBox = Boolean(view) && !closed && !loose && !box
  const boxLabel = () => JSON.stringify({ orderId: view?.recall.id, boxId: box?.id, boxCode: box?.code })
  const describe = (u: ReceiptUnit) => {
    const item = view?.lines.find((l) => l.id === (u.lineId ?? u.scannedLineId))
    return [item?.skuId, labelOf(u.categoryCode), u.subIssueLabel, u.extra ? "EXTRA" : ""].filter(Boolean).join(" · ")
  }
  const failedUploads = uploads.items.filter((item) => item.error)
  const labelOf = (code: string | null) => {
    const category = categories.find((c) => c.code === code)
    return category ? chipLabel(category) : code ? code : "Healthy"
  }

  const saveIssue = (target: number, categoryCode: string, subIssueId = "", notes = "") => {
    const recall = viewRef.current?.recall.id
    run(async () => {
      setView(await send<Receipt>(`/api/recall/${recall}/units/${target}/issue`, { categoryCode, subIssueId: Number(subIssueId) || null, notes }))
    }, sayError)
  }
  const change = (path: string, after: () => void = () => {}) => {
    const recall = viewRef.current?.recall.id
    run(async () => {
      setView(await send<Receipt>(`/api/recall/${recall}/${path}`, {}))
      after()
    }, sayError)
  }

  const lineForm = (target: ReceiptUnit, categoryCode = target.categoryCode ?? ""): LineForm => ({
    verified: true,
    received: "1",
    issues: categoryCode
      ? [{ uid: `unit-${target.id}`, categoryCode, subIssueId: categoryCode === target.categoryCode ? String(target.subIssueId ?? "") : "", qty: "1", ticketCode: "", notes: target.notes }]
      : [],
  })

  const tapIssue = (category: IssueCategory) => {
    if (!unit) return
    recordIssueUsage(category.code)
    if (category.isClear) saveIssue(unit.id, "")
    else if (category.requiresSubIssue) setDialog({ kind: "issue", categoryCode: category.code })
    else saveIssue(unit.id, category.code, "", unit.notes)
  }

  const supervisor = isSupervisorOrAdminUser(user)
  const totals = view?.totals
  // Short = never scanned. A unit that arrived with a part missing is counted under Missing part, not here.
  const short = totals?.pending ?? 0
  const issueCategory = dialog?.kind === "issue" ? categories.find((c) => c.code === dialog.categoryCode) : undefined

  return (
    <div className="page-content scan-page bench recall-bench">
      <section className="bench-main">
        <ScanBar
          inputRef={scanInput}
          value={tracking}
          onChange={(value) => {
            setTracking(value)
            setNotice("")
          }}
          onSubmit={submit}
          onFocusChange={setFocused}
          fixedAccount={view?.recall.account ?? "Flipkart"}
          formLabel="Scan a recall"
          inputLabel={awaitingBox ? "Box ID" : view ? "Item WSN or FSN" : "Recall ID"}
          placeholder={awaitingBox ? "Scan the box label, then Enter" : view ? "Scan each item's WSN (or FSN), then Enter" : "Scan the Recall ID, then Enter"}
          sound={sound}
          onSoundChange={(value) => {
            setSound(value)
            localStorage.setItem("scanner_sound_enabled", String(value))
          }}
          fullscreen={fullscreen}
          onFullscreen={() => {
            if (!document.fullscreenElement) document.documentElement.requestFullscreen().catch(() => {})
            else document.exitFullscreen().catch(() => {})
          }}
        />

        <div className="bench-strip" role="status" aria-live="polite">
          <span className="bench-state">{pending ? "Saving…" : view ? (closed ? "Recall completed" : awaitingBox ? "Scan a box" : "Scan items") : "Ready to scan"}</span>
          <button
            type="button"
            className={`bench-beacon${focused ? " on" : ""}`}
            onClick={() => scanInput.current?.focus()}
            title={focused ? "The scan box is listening for barcodes" : "The scan box is not focused — click to listen again"}
          >
            <i aria-hidden="true" /> {focused ? "Listening" : "Not listening — click"}
          </button>
          {notice ? (
            <span className={`bench-notice${/NOT taken|EXTRA/.test(notice) ? " danger" : ""}`}>{notice}</span>
          ) : (
            <span className="bench-hint">
              {closed ? "No more items are taken. Scan another Recall ID, or reopen this one." : awaitingBox ? "Scan the label of the box you are opening. For loose items, choose Without a box." : view ? "Scan one code per item: its WSN if it has one, otherwise its FSN. Tap an issue only if it is not healthy." : "Scan the Recall ID on the consignment."}
            </span>
          )}
        </div>

        <div className="bench-stage">
          {view && (
            <div className="recall-box-bar" role="group" aria-label="Box, photo and video">
              <strong>{box ? `Box ${box.code}` : loose ? "Without a box" : "No box open"}</strong>
              <span>{box ? `${view.units.filter((u) => u.boxId === box.id).length} unit(s) · ${box.media.length} file(s)` : ""}</span>
              {!cameraOn ? (
                <button type="button" className="bench-btn" disabled={camera.status === "connecting"}
                  onClick={() => { camera.setEnabled(true); void camera.connect() }}>
                  {camera.status === "error" ? "Camera blocked: try again" : "Turn on camera"}
                </button>
              ) : (
                <>
                  <button type="button" className="bench-btn" disabled={!box} title={box ? "Save a photo to this box" : "Scan a box label first"}
                    onClick={() => camera.capturePhoto(boxLabel())}>
                    Take photo
                  </button>
                  {recording ? (
                    <button type="button" className="bench-btn recall-rec" onClick={() => void camera.stopRecording()}>Stop video {camera.recordingTime}</button>
                  ) : (
                    <button type="button" className="bench-btn" disabled={!box} title={box ? "Record a video of this box" : "Scan a box label first"}
                      onClick={() => void camera.beginReturn(boxLabel())}>
                      Record video
                    </button>
                  )}
                  <button type="button" className="bench-btn" onClick={() => void camera.disconnect()}>Camera off</button>
                </>
              )}
              {box && (
                <button type="button" className="bench-btn primary" disabled={pending > 0} title={pending ? "A scan is still saving" : "Close this box and scan the next label"}
                  onClick={() => { setBox(null); setUnitId(null); setAlert(null); setNotice("") }}>
                  Next box
                </button>
              )}
              {!closed && !box && (
                <button type="button" className="bench-btn" disabled={pending > 0} onClick={() => setLoose(!loose)}>
                  {loose ? "Scan boxes" : "Without a box"}
                </button>
              )}
            </div>
          )}
          {uploads.items.length > 0 && (
            <div className={`bench-banner recall-failed${failedUploads.length ? " danger" : ""}`} role="status">
              {failedUploads.length ? (
                <>
                  <span>{failedUploads.length} photo/video file(s) NOT saved ({failedUploads.map((f) => `box ${f.boxCode}: ${f.error}`).join(", ")}). Keep this tab open.</span>
                  <button type="button" className="bench-btn" onClick={() => failedUploads.forEach((f) => void sendUpload(f))}>Retry</button>
                </>
              ) : (
                <span>Saving {uploads.items.length} photo/video file(s)… keep this tab open.</span>
              )}
            </div>
          )}
          {failed.length > 0 && (
            <div className="bench-banner danger recall-failed" role="alert">
              <span>NOT saved, scan again: {failed.map((f) => `${f.code} (${f.message})`).join(", ")}</span>
              <button type="button" className="bench-btn" onClick={() => setFailed([])}>Dismiss</button>
            </div>
          )}
          {view && !view.recall.itemsAt && (
            <div className="bench-banner danger" role="alert">
              This recall's items have not been collected yet. {view.recall.itemsError} Use Sync now under Register, then scan the Recall ID again.
            </div>
          )}
          {alert && (
            <ScanAlert
              tone={alert.tone}
              eyebrow={alert.eyebrow}
              title={alert.title}
              awb={alert.code}
              detail={alert.detail}
              actions={
                <>
                  {alert.wrongItem && boxId !== null && (
                    <button type="button" className="bench-btn" onClick={() => run(() => openBox(alert.code), scanFailed(alert.code))}>
                      Open as a new box
                    </button>
                  )}
                  {alert.wrongItem && (
                    <button type="button" className="bench-btn primary" onClick={() => run(() => scanItem(alert.code, true), scanFailed(alert.code))}>
                      Record as wrong item
                    </button>
                  )}
                  <button type="button" className="bench-btn" onClick={() => setAlert(null)}>
                    Clear
                  </button>
                </>
              }
            />
          )}
          {!view ? (
            <div className="bench-empty">
              <Icon name="box" size={34} />
              <strong>Waiting for a Recall ID</strong>
              <span>The recall's expected items appear here. Then scan a box label, and each item in it.</span>
            </div>
          ) : unit && !showList ? (
            <UnitPanel
              view={view}
              unit={unit}
              line={line}
              condition={labelOf(unit.categoryCode)}
              closed={closed}
              onRemove={() => setDialog({ kind: "remove" })}
              onOpenImage={(src, alt) => setDialog({ kind: "image", src, alt })}
            />
          ) : (
            <div className="recall-expected">
              <div className="recall-tabs" role="group" aria-label="Recall contents">
                {([["products", "By FSN"], ["items", "All lines"], ["boxes", `Boxes (${view.boxes.length})`]] as const).map(([id, label]) => (
                  <button key={id} type="button" aria-pressed={list === id} className={`bench-btn${list === id ? " primary" : ""}`} onClick={() => setList(id)}>
                    {label}
                  </button>
                ))}
              </div>
              {list === "products" ? (
                <ProductProgress view={view} boxId={boxId} />
              ) : list === "boxes" ? (
                <RecallBoxes view={view} boxId={boxId} busy={pending > 0} describe={describe}
                  onOpen={(target) => { setLoose(false); enterBox(view, target.id) }}
                  onRemove={(target) => change(`boxes/${target.id}/remove`, () => { if (boxRef.current === target.id) setBox(null) })} />
              ) : (
              <table className="data-table">
                <thead><tr>{["SKU", "Product", "Size", "WSN", "Expected", "Scanned"].map((h) => <th key={h}>{h}</th>)}</tr></thead>
                <tbody>
                  {view.lines.map((row) => {
                    const scanned = view.units.filter((u) => u.lineId === row.id)
                    return (
                      <tr key={row.id} className={scanned.length >= row.expected ? "done" : undefined}>
                        <td>
                          {scanned.length ? (
                            <button type="button" className="btn-row-details" onClick={() => { setUnitId(scanned[scanned.length - 1].id); setShowList(false) }}>
                              {row.skuId || row.fsn}
                            </button>
                          ) : (
                            <strong>{row.skuId || row.fsn || "—"}</strong>
                          )}
                          <small>{row.masterSku}</small>
                        </td>
                        <td>{row.productName}</td>
                        <td>{row.size || "—"}</td>
                        <td className="mono">{row.wsn || "—"}</td>
                        <td>{row.expected}</td>
                        <td>{scanned.length}</td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
              )}
            </div>
          )}
        </div>

        <IssueTray
          categories={categories}
          shipment={unit && !closed ? { items: [{ expectedQty: 1 }] } : null}
          line={unit ? lineForm(unit) : undefined}
          saved={Boolean(unit)}
          busy={pending > 0}
          onTap={tapIssue}
          onDetails={() => unit?.categoryCode && setDialog({ kind: "issue", categoryCode: unit.categoryCode })}
          onEditVerification={() => {}}
          emptyReason={closed ? "This recall is marked complete" : "Scan an item first"}
        />
      </section>

      <aside className="bench-side" aria-label="Recall being received">
        {tabs}
        <section className="bench-card shift">
          <div className="bench-card-head">
            <h3>{view ? view.recall.recallId : "No recall open"}</h3>
            <small>{view ? `Flipkart: ${view.recall.status.replaceAll("_", " ").toLowerCase()}` : ""}</small>
          </div>
          <div className="bench-shift-main">
            <b>{totals ? totals.received : "—"}</b>
            <span>of {totals ? totals.expected : "—"} received</span>
          </div>
          <div className="bench-progress" aria-hidden="true">
            <i style={{ width: `${totals?.expected ? Math.min(100, (totals.received / totals.expected) * 100) : 0}%` }} />
          </div>
          <dl className="bench-mini-grid">
            {([
              [closed ? "Short" : "Pending", totals?.pending],
              ["Extra", totals?.extra],
              ["Issues", totals?.issues],
              ["Missing part", totals?.missing],
              ["Iron Send", totals?.ironSend],
            ] as const).map(([label, value]) => (
              <div key={label}>
                <dt>{label}</dt>
                <dd className={label === "Iron Send" ? "iron" : label === "Issues" ? "issue" : undefined}>{value ?? "—"}</dd>
              </div>
            ))}
          </dl>
          {view && (
            <div className="recall-actions">
              {closed ? (
                <button type="button" className="bench-btn" disabled={!supervisor || pending > 0} title={supervisor ? "Reopen to scan more" : "Only a supervisor or an Admin can reopen"} onClick={() => change("reopen")}>
                  Reopen
                </button>
              ) : (
                <button type="button" className="bench-btn" disabled={!supervisor || !view.recall.itemsAt || pending > 0}
                  title={!supervisor ? "Only a supervisor or an Admin can complete a recall" : !view.recall.itemsAt ? "Its items have not been collected yet" : "Everything that will arrive has arrived"}
                  onClick={() => setDialog({ kind: "complete" })}>
                  Mark complete
                </button>
              )}
              <button type="button" className="bench-btn" onClick={() => setShowList((v) => !v)} disabled={!unit} title={unit ? "Expected items or the last item" : "The expected items are showing"}>
                {showList ? "Item" : "All items"}
              </button>
              <button type="button" className="bench-btn" disabled={pending > 0} onClick={() => { leaveRecall(); setView(null); setUnitId(null); setAlert(null); setNotice("") }}
                title={pending ? "A scan is still saving" : "Scans are kept; scan the Recall ID again to continue"}>
                Close
              </button>
            </div>
          )}
          {view?.recall.closedAt && <p className="recall-closed">Completed{view.recall.closedBy ? ` by ${view.recall.closedBy}` : ""}.</p>}
        </section>
        {/* Always in the page, so the camera has a video element to attach to when it is turned on. */}
        <section className="bench-card" hidden={!cameraOn && camera.status !== "connecting"}>
          <div className="bench-camera">
            <video ref={camera.videoRef} muted playsInline aria-label="Camera preview" />
            {recording && <span className="bench-rec">REC {camera.recordingTime}</span>}
          </div>
        </section>
        <section className="bench-card recent">
          <div className="bench-card-head">
            <h3>Scanned units</h3>
            <small>{view ? view.units.length : ""}</small>
          </div>
          {view && view.units.length ? (
            <ul className="bench-recent">
              {[...view.units].reverse().map((u) => {
                const tone = !u.categoryCode ? (u.extra ? "problem" : "") : u.categoryCode === "iron_send" ? "iron" : "issue"
                return (
                  <li key={u.id} className={`${tone}${u.id === unitId ? " current" : ""}`}>
                    <i />
                    <button type="button" onClick={() => { setUnitId(u.id); setShowList(false) }}>
                      <b>{u.code}</b>
                      <span>{[view.boxes.find((b) => b.id === u.boxId)?.code, describe(u)].filter(Boolean).join(" · ")}</span>
                    </button>
                  </li>
                )
              })}
            </ul>
          ) : (
            <p className="bench-empty-note">Nothing scanned yet.</p>
          )}
        </section>
      </aside>

      {dialog?.kind === "issue" && unit && issueCategory && (
        <IssueDetailDialog
          item={{ marketplaceSku: line?.skuId || unit.code, productName: line?.productName ?? "" }}
          // A recall raises no claim ticket, so none is asked for.
          category={{ ...issueCategory, requiresTicket: false }}
          line={lineForm(unit, issueCategory.code)}
          subIssues={subIssues}
          notes=""
          claimNote={false}
          saving={false}
          saveRef={issueSave}
          onSave={(next) => {
            const issue = next.issues[0]
            setDialog(null)
            saveIssue(unit.id, issueCategory.code, issue.subIssueId, issue.notes)
          }}
          onCancel={() => setDialog(null)}
        />
      )}
      {(dialog?.kind === "complete" || dialog?.kind === "remove") && view && (
        <ScanDialog
          tone="warning"
          icon="alert"
          size="sm"
          title={dialog.kind === "complete" ? `Complete ${view.recall.recallId}?` : "Remove this scan?"}
          onClose={() => setDialog(null)}
          footer={
            <div className="bench-foot-actions">
              <button type="button" className="bench-btn" onClick={() => setDialog(null)}>Cancel</button>
              <button
                type="button"
                className="bench-btn primary"
                onClick={() => {
                  setDialog(null)
                  if (dialog.kind === "complete") change("complete")
                  else if (unit) change(`units/${unit.id}/remove`, () => setUnitId(null))
                }}
              >
                {dialog.kind === "complete" ? "Mark complete" : "Remove scan"}
              </button>
            </div>
          }
        >
          <p>
            {dialog.kind === "complete"
              ? `${short} unit(s) never scanned will be recorded as short. ${view.totals.missing} with a part missing, ${view.totals.extra} extra. No more scans are taken unless it is reopened.`
              : `${unit?.code ?? ""} will no longer count. The record of the scan is kept.`}
          </p>
        </ScanDialog>
      )}
      {dialog?.kind === "image" && <ImageDialog src={dialog.src} alt={dialog.alt} onClose={() => setDialog(null)} />}
    </div>
  )
}

// The unit just scanned, laid out as Return Scan's product panel.
function UnitPanel({ view, unit, line, condition, closed, onRemove, onOpenImage }: {
  view: Receipt
  unit: ReceiptUnit
  line: ReceiptLine | null
  condition: string
  closed: boolean
  onRemove: () => void
  onOpenImage: (src: string, alt: string) => void
}) {
  const product = view.products.find((p) => line && p.lineIds.includes(line.id))
  const alt = `Catalog photo of ${line?.productName || unit.code}`
  return (
    <section className="bench-product" aria-label="Recall item">
      <div className="bench-product-media">
        <ZoomImage
          imageUrl={line?.imageUrl ?? ""}
          alt={alt}
          onOpenLarge={line && catalogImageSrc(line.imageUrl) ? () => onOpenImage(catalogImageSrc(line.imageUrl), alt) : undefined}
        />
      </div>
      <div className="bench-product-info">
        <div className="bench-sku-block">
          <span className="bench-label">Marketplace SKU</span>
          <strong className="bench-sku">{line?.skuId || (line ? "Not in the file" : "Not on this recall")}</strong>
        </div>
        <div className={`bench-sku-block master${line?.masterSku ? "" : " unresolved"}`}>
          <span className="bench-label">Master SKU</span>
          <strong className="bench-sku">{line?.masterSku || "Not resolved — check before accepting"}</strong>
        </div>
        <p className="bench-product-name">{line?.productName || unit.code}</p>
        {line && (
          <div className="bench-qty-row">
            <div className="bench-qty size"><span>Size</span><b>{line.size || sizeFromSku(line.skuId) || "—"}</b></div>
            <div className="bench-qty"><span>FSN expected</span><b>{product?.expected ?? "—"}</b></div>
            <div className="bench-qty"><span>Scanned</span><b>{product?.scanned ?? "—"}</b></div>
            <div className={`bench-qty ${product && product.remaining <= 0 ? "full" : "short"}`}><span>Remaining</span><b>{product?.remaining ?? "—"}</b></div>
          </div>
        )}
        <dl className="bench-facts">
          <div><dt>Recall ID</dt><dd className="mono">{view.recall.recallId}</dd></div>
          <div><dt>Box ID</dt><dd className="mono">{view.boxes.find((b) => b.id === unit.boxId)?.code ?? "—"}</dd></div>
          <div><dt>Scanned code</dt><dd className="mono">{unit.code}</dd></div>
          <div><dt>WSN</dt><dd className="mono">{line?.wsn || "—"}</dd></div>
          <div><dt>FSN</dt><dd className="mono">{line?.fsn || "—"}</dd></div>
          <div><dt>Order ID</dt><dd className="mono">{line?.orderId || "—"}</dd></div>
          <div><dt>Colour</dt><dd>{line?.color || "—"}</dd></div>
        </dl>
        <div className="bench-status-row">
          <span className={`bench-condition ${unit.categoryCode || unit.extra ? "issue" : "ok"}`}>
            <Icon name={unit.categoryCode || unit.extra ? "alert" : "check"} size={14} />
            {[condition, unit.subIssueLabel, unit.extra ? "Extra unit" : ""].filter(Boolean).join(" · ")}
          </span>
          <span className="bench-save saved">Saved{unit.receivedByName ? ` · ${unit.receivedByName}` : ""}</span>
          <button type="button" className="bench-btn" onClick={onRemove} disabled={closed} title={closed ? "This recall is marked complete" : "Scanned by mistake"}>
            Remove scan
          </button>
        </div>
      </div>
    </section>
  )
}
