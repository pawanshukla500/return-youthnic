import { type FormEvent, useCallback, useEffect, useRef, useState } from "react"
import { ApiError, api } from "../api"
import type { AccountOption, IssueCategory, LookupResponse, LookupShipment, ScanReceipt, ShiftCard, SubIssue } from "../types"
import { Icon } from "../ui"
import { LiveSyncBadge, useLiveChanges } from "../live"
import { useWorkspace } from "../workspace"
import { ChooseShipmentDialog, FlyerDialog, IssueDetailDialog, ImageDialog, ObdDialog, SaveErrorDialog } from "./scan/dialogs"
import { chipLabel, recordIssueUsage } from "./scan/issue-themes"
import { IssueTray } from "./scan/IssueTray"
import { ProductPanel, type SaveStatus } from "./scan/ProductPanel"
import { type AlertTone, ScanAlert, ScanBar } from "./scan/ScanBar"
import {
  type LineForm,
  hasAnyIssue,
  issueCodesOf,
  normalLines,
  obdCheck,
  obdNeedsWarning,
  oneTapLines,
  submissionItems,
  verificationProblems,
} from "./scan/scan-logic"
import { ScanSidebar, type RecentScan, type SessionOutcome } from "./scan/ScanSidebar"
import { playScanChime, type ChimeKind } from "./scan/scan-sound"
import { useEvidenceCamera } from "./scan/useEvidenceCamera"
import { VerifyDialog, type VerifyStep } from "./scan/VerifyDialog"

export type ScannerState =
  | "READY"
  | "LOOKUP"
  | "VERIFYING"
  | "SAVING"
  | "LOOKUP_ERROR"
  | "SAVE_ERROR"
  | "DUPLICATE"
  | "AMBIGUOUS_MATCH"

const STATE_LABELS: Record<ScannerState, string> = {
  READY: "Ready to scan",
  LOOKUP: "Looking up…",
  VERIFYING: "Verifying items",
  SAVING: "Saving…",
  LOOKUP_ERROR: "Check the last scan",
  SAVE_ERROR: "Save failed — retry",
  DUPLICATE: "Duplicate scan",
  AMBIGUOUS_MATCH: "Choose account",
}

// Barcodes that arrive while a parcel is open wait here, in order. A full buffer refuses loudly, never silently.
const QUEUE_LIMIT = 10
// A hardware scanner types each character within this many ms of the previous one, then Enter right after.
const SCANNER_GAP_MS = 80
const SCANNER_ENTER_MS = 250

type Flyer = { id: string; state: "scanned" | "unavailable" }
type Failure = { message: string; details: string[] }
// The save being prepared: the lines, the endpoint, where it started, and the decisions already taken.
type Draft = { lines: Record<number, LineForm>; path: "complete" | "correct"; origin: "verify" | "tray" | "auto"; obdAck: boolean; flyer?: Flyer }
type DialogState =
  | { kind: "verify"; step: VerifyStep }
  | { kind: "choose" }
  | { kind: "issue"; categoryCode: string }
  | { kind: "obd" }
  | { kind: "flyer" }
  | { kind: "image"; src: string; alt: string }
  | { kind: "save-error" }
  | null
type BenchAlert = { tone: AlertTone; eyebrow: string; title: string; awb: string; detail: string; retry?: string; uploads?: boolean }
type Toast = { tone: "ok" | "iron" | "issue"; title: string; detail: string; at: number }

const IST_CLOCK = new Intl.DateTimeFormat("en-IN", { hour: "numeric", minute: "2-digit", hour12: true, timeZone: "Asia/Kolkata" })

function isMeesho(target: LookupShipment | null): boolean {
  return Boolean(target && target.marketplace.toLowerCase().includes("meesho"))
}

function storedFlag(key: string, fallback: boolean): boolean {
  try {
    const raw = localStorage.getItem(key)
    return raw === null ? fallback : raw === "true"
  } catch {
    return fallback
  }
}

function storeFlag(key: string, value: boolean) {
  try {
    localStorage.setItem(key, String(value))
  } catch {
    // Storage blocked: the choice lasts for this page only.
  }
}

export function ScanReturns() {
  const { openPage, setClaimsBadge, user } = useWorkspace()
  const camera = useEvidenceCamera()

  const [scannerState, setScannerState] = useState<ScannerState>("READY")
  const stateRef = useRef<ScannerState>("READY")
  const [queue, setQueue] = useState<string[]>([])
  const queueRef = useRef<string[]>([])
  const keyBuffer = useRef({ text: "", lastTime: 0 })
  const lookupSeq = useRef(0)

  const [tracking, setTracking] = useState("")
  const [scannedAwb, setScannedAwbState] = useState("")
  // The AWB as read, for the save body. A ref, because the auto-save starts in the same tick as the lookup answer.
  const scannedRef = useRef("")
  const setScannedAwb = (value: string) => {
    scannedRef.current = value
    setScannedAwbState(value)
  }
  const [accounts, setAccounts] = useState<AccountOption[]>([])
  const [account, setAccount] = useState("Auto detect")
  // Read by buffered lookups, so a parcel waiting in the queue is looked up in the account selected now.
  const accountRef = useRef(account)
  accountRef.current = account
  const [candidates, setCandidates] = useState<{ trackingId: string; list: Extract<LookupResponse, { status: "choose" }>["candidates"] } | null>(null)
  const [shipment, setShipment] = useState<LookupShipment | null>(null)
  const shipmentRef = useRef<LookupShipment | null>(null)
  shipmentRef.current = shipment
  const [lines, setLines] = useState<Record<number, LineForm>>({})
  // The lines as last saved, so a cancelled correction puts the screen back exactly as the register has it.
  const savedLines = useRef<Record<number, LineForm>>({})
  const [notes, setNotes] = useState("")
  const notesRef = useRef("")
  notesRef.current = notes
  const [activeItem, setActiveItem] = useState(0)
  const [receipt, setReceipt] = useState<ScanReceipt | null>(null)
  const bench = useRef<{ key: string; scanId: number } | null>(null)
  const clientKey = useRef("")
  const [saving, setSaving] = useState(false)
  const savingRef = useRef(false)
  const saveFlight = useRef<Promise<void> | null>(null)
  const draft = useRef<Draft | null>(null)
  const issueSave = useRef<(() => void) | null>(null)
  const [failure, setFailure] = useState<Failure | null>(null)
  const [dialog, setDialogState] = useState<DialogState>(null)
  // The open dialog, for event handlers. While any window is open the bench is busy: scanned barcodes wait in the buffer.
  const dialogRef = useRef<DialogState>(null)
  const setDialog = (next: DialogState) => {
    dialogRef.current = next
    setDialogState(next)
  }
  // The lines first sent with each new scan key. A repeated key returns that first save, whatever a later body says.
  const firstSent = useRef<{ key: string; lines: Record<number, LineForm> } | null>(null)
  const [alert, setAlert] = useState<BenchAlert | null>(null)
  const [toast, setToast] = useState<Toast | null>(null)
  const [notice, setNotice] = useState("")
  const [remoteSaved, setRemoteSaved] = useState("")

  const [sound, setSound] = useState(() => storedFlag("scanner_sound_enabled", true))
  const soundRef = useRef(sound)
  soundRef.current = sound
  const [inputFocused, setInputFocused] = useState(true)
  const [fullscreen, setFullscreen] = useState(false)

  const [shift, setShift] = useState<ShiftCard | null>(null)
  const [categories, setCategories] = useState<IssueCategory[]>([])
  const categoriesRef = useRef(categories)
  categoriesRef.current = categories
  const [subIssues, setSubIssues] = useState<SubIssue[]>([])
  const [outcomes, setOutcomes] = useState<Record<number, SessionOutcome>>({})
  const [misses, setMisses] = useState({ notFound: 0, duplicate: 0 })
  const [recent, setRecent] = useState<RecentScan[]>([])

  const scanInput = useRef<HTMLInputElement>(null)
  const flyerInputRef = useRef<HTMLInputElement>(null)
  // While the Meesho flyer step is open, the next barcode is the flyer ID, not a new return.
  const [flyerAwaiting, setFlyerAwaiting] = useState(false)
  const flyerAwaitingRef = useRef(false)
  flyerAwaitingRef.current = flyerAwaiting
  const [flyerInput, setFlyerInput] = useState("")
  const [flyerError, setFlyerError] = useState("")

  const chime = (kind: ChimeKind) => {
    if (soundRef.current) playScanChime(kind)
  }

  const focusScanInput = useCallback(() => {
    if (flyerAwaitingRef.current) {
      flyerInputRef.current?.focus()
      return
    }
    if (document.querySelector("[data-scan-dialog]")) return
    scanInput.current?.focus()
  }, [])

  const transitionTo = useCallback((next: ScannerState) => {
    stateRef.current = next
    setScannerState(next)
    if (next === "VERIFYING" || next === "SAVING") return
    window.requestAnimationFrame(() => {
      if (flyerAwaitingRef.current) flyerInputRef.current?.focus()
      else if (!document.querySelector("[data-scan-dialog]")) scanInput.current?.focus()
    })
  }, [])

  // Session data and accounts. The server enforces the account scope again on every lookup and save.
  useEffect(() => {
    window.requestAnimationFrame(() => scanInput.current?.focus())
    const onWindowFocus = () => focusScanInput()
    window.addEventListener("focus", onWindowFocus)
    api<{ shift: ShiftCard; issueCategories: IssueCategory[]; subIssues: SubIssue[] }>("/api/scan/session")
      .then((data) => {
        setShift(data.shift)
        setCategories(data.issueCategories)
        setSubIssues(data.subIssues)
      })
      .catch((err: Error) => setNotice(`Could not load the issue choices: ${err.message}`))
    api<{ accounts: AccountOption[] }>("/api/accounts")
      .then((data) => setAccounts(data.accounts))
      .catch((err: Error) => setNotice(`Could not load the accounts: ${err.message}`))
    return () => window.removeEventListener("focus", onWindowFocus)
  }, [focusScanInput])

  useEffect(() => {
    const onChange = () => setFullscreen(Boolean(document.fullscreenElement))
    document.addEventListener("fullscreenchange", onChange)
    return () => document.removeEventListener("fullscreenchange", onChange)
  }, [])

  // Scans saved on other benches and phones refresh today's figures. If the parcel on screen was saved elsewhere, say so
  // (the server refuses a second save in any case).
  useLiveChanges((change) => {
    api<{ shift: ShiftCard }>("/api/scan/session?only=shift")
      .then((data) => setShift(data.shift))
      .catch(() => {})
    const current = shipmentRef.current
    if (current && change.shipmentId === current.shipmentId && change.kind === "scan.saved" && change.scanId !== bench.current?.scanId && change.actorId !== user.id) {
      setRemoteSaved(`This return (${current.trackingId}) was just saved on another device. Scan the next parcel.`)
    }
  }, 300)

  // A click on an empty part of the page puts the cursor back in the scan box.
  useEffect(() => {
    const onPointerUp = (event: PointerEvent) => {
      const target = event.target as HTMLElement | null
      if (!target || target.closest("input, textarea, select, button, a, label, [role='dialog'], .modal-backdrop, video")) return
      if (window.getSelection()?.toString()) return
      focusScanInput()
    }
    document.addEventListener("pointerup", onPointerUp)
    return () => document.removeEventListener("pointerup", onPointerUp)
  }, [focusScanInput])

  // Focus watchdog: when the bench is idle and focus drifted to a button or the page, it goes back to the scan box.
  // Text fields, selects and open dialogs are never interrupted.
  useEffect(() => {
    const timer = window.setInterval(() => {
      if (!document.hasFocus()) return
      const active = document.activeElement as HTMLElement | null
      if (active && ["INPUT", "TEXTAREA", "SELECT"].includes(active.tagName)) return
      if (document.querySelector(".modal-backdrop")) return
      focusScanInput()
    }, 1000)
    return () => window.clearInterval(timer)
  }, [focusScanInput])

  useEffect(() => {
    if (!toast) return
    const timer = window.setTimeout(() => setToast(null), 4000)
    return () => window.clearTimeout(timer)
  }, [toast])

  useEffect(() => {
    if (!notice || /NOT taken/.test(notice)) return
    const timer = window.setTimeout(() => setNotice(""), 4000)
    return () => window.clearTimeout(timer)
  }, [notice])

  const setQueueBoth = (next: string[]) => {
    queueRef.current = next
    setQueue(next)
  }

  const clearFlyer = () => {
    setFlyerAwaiting(false)
    flyerAwaitingRef.current = false
    setFlyerInput("")
    setFlyerError("")
  }

  const clearBench = () => {
    setShipment(null)
    shipmentRef.current = null
    setLines({})
    savedLines.current = {}
    setReceipt(null)
    setCandidates(null)
    setNotes("")
    setActiveItem(0)
    setFailure(null)
    setDialog(null)
    setRemoteSaved("")
    bench.current = null
    clientKey.current = ""
    draft.current = null
    clearFlyer()
  }

  const pushRecent = (entry: RecentScan) => {
    setRecent((list) => [entry, ...list.filter((row) => row.scanId !== entry.scanId)].slice(0, 12))
  }

  const problemSeq = useRef(0)
  // Duplicates and not-found scans go into the recent list too, so a parcel to set aside is still listed after the
  // next buffered scan replaces the alert.
  const recordProblem = (tone: "duplicate" | "notfound", awb: string, label: string) => {
    problemSeq.current += 1
    setMisses((current) => (tone === "notfound" ? { ...current, notFound: current.notFound + 1 } : { ...current, duplicate: current.duplicate + 1 }))
    pushRecent({ scanId: -problemSeq.current, awb, sku: "", outcome: "problem", label, time: IST_CLOCK.format(new Date()), obdWarning: false })
  }

  // Moves to the next buffered parcel, or back to READY with the scanner focused.
  const processNextOrReady = () => {
    const [next, ...rest] = queueRef.current
    if (next) {
      setQueueBoth(rest)
      setNotice((current) => (/NOT taken/.test(current) ? "" : current))
      void runLookup(next, accountRef.current, null)
    } else {
      transitionTo("READY")
    }
  }

  const resetForNext = () => {
    // Never while a save is in flight: the save finishes first and then moves the bench on by itself.
    if (savingRef.current) return
    clearBench()
    setAlert(null)
    setScannedAwb("")
    processNextOrReady()
  }

  const outcomeOf = (result: ScanReceipt): SessionOutcome => (result.issueCount > 0 ? "issue" : (result.ironSendQty ?? 0) > 0 ? "iron" : "clear")

  const applySaved = (result: ScanReceipt, target: LookupShipment, ready: Record<number, LineForm>, key: string) => {
    bench.current = { key, scanId: result.scan.id }
    savedLines.current = ready
    setLines(ready)
    setReceipt(result)
    setShift(result.shift)
    setClaimsBadge(result.claimsBadge)
    setFailure(null)
    const outcome = outcomeOf(result)
    setOutcomes((current) => ({ ...current, [result.scan.id]: outcome }))
    const obdWarning = Boolean(result.obd && obdNeedsWarning(result.obd.check))
    const title = result.replayed
      ? "Already saved — nothing saved twice"
      : outcome === "issue"
        ? `Saved with ${result.issueCount} issue${result.issueCount === 1 ? "" : "s"}`
        : outcome === "iron"
          ? `Saved · ${result.ironSendQty} unit${result.ironSendQty === 1 ? "" : "s"} to Iron Send`
          : "Saved · normal return"
    const flyer = result.flyerId ? ` · flyer ${result.flyerId}` : result.flyerState === "unavailable" ? " · flyer unavailable" : ""
    setToast({
      tone: outcome === "issue" ? "issue" : outcome === "iron" ? "iron" : "ok",
      title,
      detail: `${result.scan.scannedTracking || result.scan.trackingId} · ${result.scan.marketplace} · ${result.scan.timeLabel}${flyer}${obdWarning ? " · OBD not verified" : ""}`,
      at: Date.now(),
    })
    pushRecent({
      scanId: result.scan.id,
      awb: result.scan.scannedTracking || result.scan.trackingId,
      sku: target.items.map((item) => item.marketplaceSku).filter(Boolean).join(", "),
      outcome,
      label: title.replace(/^Saved · /, ""),
      time: result.scan.timeLabel,
      obdWarning,
    })
    chime(outcome === "issue" ? "issue" : outcome === "iron" ? "iron" : "success")
  }

  // A save refused because another bench saved this AWB first: the lookup was stale. Treat it as a duplicate scan.
  const handleAlreadyReceived = (err: unknown, target: LookupShipment): boolean => {
    if (!(err instanceof ApiError) || err.status !== 409 || !/already been received/i.test(err.message)) return false
    const when = err.body.time ? ` at ${String(err.body.time)}` : ""
    const by = err.body.scannedBy ? ` by ${String(err.body.scannedBy)}` : ""
    const awb = scannedRef.current || target.scannedTracking || target.trackingId
    clearBench()
    chime("error")
    setAlert({ tone: "duplicate", eyebrow: "Duplicate scan", title: "Already received — set the parcel aside", awb, detail: `Received${when}${by}. No new return was created.` })
    recordProblem("duplicate", awb, "Duplicate — already received")
    transitionTo("DUPLICATE")
    processNextOrReady()
    return true
  }

  // Saves a draft through /api/scan/complete (new return) or /api/scan/correct (the same saved scan key).
  const commit = async (next: Draft) => {
    const target = shipmentRef.current
    if (!target || savingRef.current) return
    if (next.path === "correct" && !bench.current) return
    draft.current = next
    savingRef.current = true
    // Every save is tracked, so a lookup started meanwhile (a buffered parcel) waits for it to finish.
    let finished = () => {}
    const flight = new Promise<void>((resolve) => {
      finished = resolve
    })
    saveFlight.current = flight
    setSaving(true)
    setFailure(null)
    transitionTo("SAVING")
    try {
      const key = next.path === "correct" ? bench.current!.key : clientKey.current
      if (next.path === "complete" && firstSent.current?.key !== key) firstSent.current = { key, lines: next.lines }
      const evidence = camera.evidence()
      const body = JSON.stringify({
        shipmentId: target.shipmentId,
        clientScanKey: key,
        notes: notesRef.current.trim(),
        scannedTracking: scannedRef.current || target.scannedTracking,
        flyerId: next.flyer?.id ?? "",
        flyerState: next.flyer?.state ?? "not_required",
        photoCount: evidence.photoCount,
        hasVideo: evidence.hasVideo,
        items: submissionItems(target, next.lines),
      })
      let result: ScanReceipt | null = null
      for (let attempt = 0; attempt < 2 && !result; attempt++) {
        try {
          result = await api<ScanReceipt>(next.path === "complete" ? "/api/scan/complete" : "/api/scan/correct", { method: "POST", body })
        } catch (err) {
          // The same key is resent once after a network or server error, so a lost response never makes two scans.
          const transient = !(err instanceof ApiError) || err.status >= 500
          if (!transient || attempt >= 1) throw err
          await new Promise((resolve) => setTimeout(resolve, 600))
        }
      }
      if (!result) return
      if (shipmentRef.current?.shipmentId !== target.shipmentId) return
      if (next.origin === "verify") for (const issue of Object.values(next.lines).flatMap((line) => line.issues)) recordIssueUsage(issue.categoryCode)
      // A replayed key means the first body was saved; show what the register holds, not what was sent this time.
      const savedAs = result.replayed && next.path === "complete" && firstSent.current?.key === key ? firstSent.current.lines : next.lines
      applySaved(result, target, savedAs, key)
      if (savedAs !== next.lines) {
        setToast((current) => current && { ...current, title: "Already saved with the first check — use Update issues to change it" })
      }
      draft.current = null
      clearFlyer()
      setDialog(null)
      // Scanning is always continuous: the saved parcel stays on screen for an issue tap until the next barcode, and a
      // barcode buffered meanwhile runs now. There is no Next button to press at 2,000+ parcels a day.
      processNextOrReady()
    } catch (err) {
      if (shipmentRef.current?.shipmentId !== target.shipmentId) return
      if (handleAlreadyReceived(err, target)) return
      const message = err instanceof Error ? err.message : "Could not save this return"
      setFailure({ message, details: err instanceof ApiError ? err.details : [] })
      chime("error")
      transitionTo("SAVE_ERROR")
      // The draft keeps the flyer and the OBD answer, so a retry resends exactly what failed.
      if (next.origin === "verify") setDialog({ kind: "verify", step: "verify" })
      else setDialog({ kind: "save-error" })
    } finally {
      savingRef.current = false
      setSaving(false)
      finished()
      if (saveFlight.current === flight) saveFlight.current = null
    }
  }

  // The steps before a save: the Flipkart OBD warning, then the Meesho flyer, then the save itself.
  const proceed = (next: Draft) => {
    const target = shipmentRef.current
    if (!target) return
    draft.current = next
    const showStep = (step: "obd" | "flyer") => {
      if (next.origin === "verify") setDialog({ kind: "verify", step })
      else setDialog({ kind: step })
    }
    if (!next.obdAck && obdNeedsWarning(obdCheck(target.obd, issueCodesOf(next.lines)))) {
      chime("warning")
      showStep("obd")
      return
    }
    const realIssue = Object.values(next.lines).some((line) =>
      line.issues.some((issue) => {
        const category = categoriesRef.current.find((entry) => entry.code === issue.categoryCode)
        return Boolean(category && !category.isOperational)
      }),
    )
    if (!next.flyer && isMeesho(target) && realIssue) {
      setFlyerError("")
      setFlyerAwaiting(true)
      flyerAwaitingRef.current = true
      chime("warning")
      showStep("flyer")
      window.requestAnimationFrame(() => flyerInputRef.current?.focus())
      return
    }
    void commit(next)
  }

  // A single item with quantity 1 saves at once as a normal return; an issue tap then corrects the same scan.
  const autoSave = (target: LookupShipment) => {
    void commit({ lines: normalLines(target), path: "complete", origin: "auto", obdAck: true })
  }

  const submitFlyer = (state: "scanned" | "unavailable", typed?: string) => {
    const target = shipmentRef.current
    const pending = draft.current
    if (!target || !pending) return
    if (state === "scanned") {
      const value = (typed ?? flyerInput).trim().toUpperCase()
      if (typed !== undefined) setFlyerInput(value)
      if (value.length < 4) {
        setFlyerError("Scan the Meesho flyer barcode, or mark it unavailable.")
        flyerInputRef.current?.focus()
        return
      }
      if (value === (scannedRef.current || target.scannedTracking || target.trackingId).toUpperCase() || value === target.trackingId.toUpperCase()) {
        setFlyerError("That is the return label. Scan the Meesho flyer, not the return label again.")
        flyerInputRef.current?.focus()
        return
      }
      // The flyer is captured: the next barcode is a parcel again, even while this save runs or if it fails.
      clearFlyer()
      void commit({ ...pending, flyer: { id: value, state: "scanned" } })
      return
    }
    clearFlyer()
    void commit({ ...pending, flyer: { id: "", state: "unavailable" } })
  }

  // Looks up a scanned code. Responses for an older lookup are ignored, so a slow answer never replaces a newer parcel.
  const runLookup = async (value: string, chosenAccount: string, shipmentId: number | null) => {
    // LOOKUP is set before any await, so a barcode that arrives meanwhile is buffered instead of starting a second
    // lookup (which would make this one stale and lose its scan).
    transitionTo("LOOKUP")
    if (saveFlight.current) await saveFlight.current
    const seq = ++lookupSeq.current
    clearBench()
    setAlert(null)
    const scanned = value.trim().toUpperCase()
    setScannedAwb(scanned)
    try {
      const result = await api<LookupResponse>("/api/scan/lookup", {
        method: "POST",
        body: JSON.stringify({ tracking: value, marketplace: chosenAccount, shipmentId }),
      })
      if (seq !== lookupSeq.current) return
      if (result.status === "found") {
        const target = result.shipment
        clientKey.current = crypto.randomUUID()
        shipmentRef.current = target
        setShipment(target)
        // The previous parcel's photos and video flag are cleared before this return can be saved.
        await camera.beginReturn(target.trackingId)
        if (seq !== lookupSeq.current) return
        // Every parcel saves on its scan, multi-item ones too; an issue marked afterwards corrects the same scan.
        setLines(normalLines(target))
        autoSave(target)
      } else if (result.status === "duplicate") {
        chime("error")
        setAlert({
          tone: "duplicate",
          eyebrow: "Duplicate scan",
          title: "Already received — set the parcel aside",
          awb: result.trackingId,
          detail: `Scanned at ${result.time} by ${result.scannedBy} in ${result.marketplace}. No new return was created.`,
        })
        recordProblem("duplicate", result.trackingId, "Duplicate — already received")
        transitionTo("DUPLICATE")
        if (queueRef.current.length) processNextOrReady()
      } else if (result.status === "choose") {
        chime("warning")
        setCandidates({ trackingId: result.trackingId, list: result.candidates })
        setDialog({ kind: "choose" })
        transitionTo("AMBIGUOUS_MATCH")
      } else {
        chime("error")
        setAlert({
          tone: "notfound",
          eyebrow: "Not found",
          title: "No active return for this code",
          awb: result.trackingId,
          detail:
            chosenAccount === "Auto detect"
              ? "Not in any account you can use. Check the label, or load the latest return file for the account."
              : `Not in ${chosenAccount}. Check the account above, or load the latest return file for it.`,
          uploads: true,
        })
        recordProblem("notfound", result.trackingId, "Not found in return data")
        transitionTo("LOOKUP_ERROR")
        if (queueRef.current.length) processNextOrReady()
      }
    } catch (err) {
      if (seq !== lookupSeq.current) return
      chime("error")
      setAlert({
        tone: "error",
        eyebrow: "Lookup failed",
        title: "The lookup did not reach the server",
        awb: scanned,
        detail: err instanceof Error ? err.message : "Check the connection, then retry.",
        retry: scanned,
      })
      // Listed, so the scan is not forgotten; buffered parcels wait until Retry lookup or Clear.
      problemSeq.current += 1
      pushRecent({ scanId: -problemSeq.current, awb: scanned, sku: "", outcome: "problem", label: "Lookup failed — scan again", time: IST_CLOCK.format(new Date()), obdWarning: false })
      transitionTo("LOOKUP_ERROR")
    }
  }

  // Every barcode goes through here, from the scan box or from the scanner while focus is elsewhere.
  const handleBarcodeScan = (barcode: string) => {
    const clean = barcode.trim().toUpperCase()
    if (!clean) return
    if (flyerAwaitingRef.current && !savingRef.current) {
      setFlyerInput(clean)
      submitFlyer("scanned", clean)
      return
    }
    const state = stateRef.current
    const idle = !dialogRef.current && (state === "READY" || state === "LOOKUP_ERROR" || state === "DUPLICATE")
    if (idle && !queueRef.current.length) {
      void runLookup(clean, account, null)
      return
    }
    // A code already waiting is not queued twice: scanning it again is how the operator says "go on" after finishing.
    const waiting = queueRef.current.includes(clean)
    if (!waiting && queueRef.current.length >= QUEUE_LIMIT) {
      chime("error")
      setNotice(`Scan buffer full (${QUEUE_LIMIT} parcels). ${clean} was NOT taken — scan it again after this parcel.`)
      return
    }
    if (!waiting) setQueueBoth([...queueRef.current, clean])
    const hold = idle ? "" : saveOnScan()
    chime(hold ? "warning" : "success")
    if (hold) {
      setToast(null)
      setNotice(`${clean} is waiting. ${hold}`)
    }
    if (idle) processNextOrReady()
  }
  const handleBarcodeRef = useRef(handleBarcodeScan)
  handleBarcodeRef.current = handleBarcodeScan

  // The scan box is cleared only here, when it is submitted. Clearing it from a lookup or save callback would wipe the
  // first characters of the next barcode the scanner is already typing.
  const submitLookup = (event: FormEvent) => {
    event.preventDefault()
    const value = (scanInput.current?.value ?? tracking).trim()
    setTracking("")
    if (value) handleBarcodeScan(value)
  }

  // Hardware scanner input while focus is not in a text field. Runs in the capture phase so a scanner's Enter is taken
  // before any button or dialog sees it: a scan can never click a focused button or save a dialog.
  // A burst also survives focus moving mid-scan: characters typed outside the scan box just before focus reached it
  // are put in front of what the box gets, and characters typed in the box just before focus left it are carried on.
  const lastScanBoxKey = useRef(0)
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null
      const now = performance.now()
      const printable = event.key.length === 1 && !event.ctrlKey && !event.altKey && !event.metaKey
      const box = scanInput.current
      if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT" || target.isContentEditable)) {
        const buffered = keyBuffer.current
        const carry =
          target === box && box && buffered.text &&
          ((printable && now - buffered.lastTime < SCANNER_GAP_MS) || (event.key === "Enter" && now - buffered.lastTime <= SCANNER_ENTER_MS))
        if (carry && box) {
          // The native setter keeps React's value tracker in step, so onChange sees the carried characters too. On Enter
          // the form submit reads the box, so a scan typed before focus arrived is looked up whole.
          box.value = buffered.text + box.value
          setTracking(box.value)
        }
        if (target === box) lastScanBoxKey.current = now
        keyBuffer.current = { text: "", lastTime: 0 }
        return
      }
      if (event.key === "Enter") {
        const buffered = keyBuffer.current
        keyBuffer.current = { text: "", lastTime: 0 }
        // Focus left the scan box just before the Enter: the characters are still in the box.
        const typed = !buffered.text && box?.value && now - lastScanBoxKey.current <= SCANNER_ENTER_MS ? box.value : ""
        const code = buffered.text || typed
        if (code.length >= 4 && now - (buffered.text ? buffered.lastTime : lastScanBoxKey.current) <= SCANNER_ENTER_MS) {
          event.preventDefault()
          event.stopPropagation()
          if (typed && box) {
            box.value = ""
            setTracking("")
          }
          handleBarcodeRef.current(code)
        }
        return
      }
      if (printable) {
        const buffered = keyBuffer.current
        if (buffered.text === "" && box?.value && now - lastScanBoxKey.current < SCANNER_GAP_MS) {
          // Focus left the scan box in the middle of a scan (a dialog opened): carry its characters into the buffer.
          keyBuffer.current = { text: box.value + event.key, lastTime: now }
          box.value = ""
          setTracking("")
        } else if (buffered.text === "" || now - buffered.lastTime < SCANNER_GAP_MS) keyBuffer.current = { text: buffered.text + event.key, lastTime: now }
        else keyBuffer.current = { text: event.key, lastTime: now }
      }
    }
    window.addEventListener("keydown", onKeyDown, true)
    return () => window.removeEventListener("keydown", onKeyDown, true)
  }, [])

  // Enter without a text field: retry a failed save, or clear a duplicate. Returns whether it acted; otherwise Enter is
  // left alone for the open dialog (the verification dialog saves on Enter).
  const enterAction = useRef<() => boolean>(() => false)
  enterAction.current = () => {
    if (dialog?.kind === "save-error") {
      retrySave()
      return true
    }
    if (dialog) return false
    if (stateRef.current === "DUPLICATE") {
      setAlert(null)
      processNextOrReady()
      return true
    }
    return false
  }
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Enter" || event.defaultPrevented || event.ctrlKey || event.altKey || event.metaKey) return
      const target = event.target as HTMLElement | null
      if (target && ["INPUT", "TEXTAREA", "SELECT", "BUTTON"].includes(target.tagName)) return
      if (enterAction.current()) event.preventDefault()
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [])

  const retrySave = () => {
    const pending = draft.current
    if (!pending || savingRef.current) return
    setDialog(pending.origin === "verify" ? { kind: "verify", step: "verify" } : null)
    void commit(pending)
  }

  // Single-item issue tap: records the issue against the saved scan (one tap covers the whole quantity).
  const tapIssue = (category: IssueCategory) => {
    const target = shipmentRef.current
    if (!target || !bench.current || savingRef.current) return
    recordIssueUsage(category.code)
    if (category.isClear) {
      if (!hasAnyIssue(savedLines.current)) {
        setNotice("Already saved as a normal return.")
        return
      }
      proceed({ lines: normalLines(target), path: "correct", origin: "tray", obdAck: true })
      return
    }
    const next = oneTapLines(target, target.items[0], category)
    draft.current = { lines: next, path: "correct", origin: "tray", obdAck: false }
    if (category.requiresSubIssue || category.requiresTicket) {
      setLines(next)
      setDialog({ kind: "issue", categoryCode: category.code })
      return
    }
    setLines(next)
    proceed(draft.current)
  }

  const openIssueDetails = () => {
    const code = lines[shipment?.items[0]?.itemId ?? -1]?.issues[0]?.categoryCode
    if (!code) return
    draft.current = { lines, path: "correct", origin: "tray", obdAck: false }
    setDialog({ kind: "issue", categoryCode: code })
  }

  // Back from a step without saving: the screen returns to what is saved.
  const cancelPending = () => {
    const pending = draft.current
    clearFlyer()
    setFailure(null)
    if (pending?.origin === "verify") {
      setDialog({ kind: "verify", step: "verify" })
      transitionTo("VERIFYING")
      return
    }
    draft.current = null
    setLines(savedLines.current)
    setDialog(null)
    processNextOrReady()
  }

  const discardVerification = () => {
    draft.current = null
    clearFlyer()
    setFailure(null)
    setLines(savedLines.current)
    setDialog(null)
    processNextOrReady()
  }

  // A scan while an issue is being marked is the go-ahead to save it (it also answers the OBD warning), and the scanned
  // parcel runs right after. Returns why the parcel must wait instead: only an issue still missing a required detail.
  const saveOnScan = (): string => {
    const open = dialogRef.current
    const pending = draft.current
    const target = shipmentRef.current
    if (!open || !target || savingRef.current) return ""
    if (open.kind === "image") {
      setDialog(null)
      if (["READY", "LOOKUP_ERROR", "DUPLICATE"].includes(stateRef.current)) processNextOrReady()
    } else if ((open.kind === "obd" || (open.kind === "verify" && open.step === "obd")) && pending) {
      proceed({ ...pending, obdAck: true })
    } else if (open.kind === "verify" && open.step === "verify" && bench.current) {
      if (lines === savedLines.current) {
        discardVerification()
        return ""
      }
      const problems = verificationProblems(target, lines, categoriesRef.current)
      if (problems.length) return `${problems[0]} Then scan it again.`
      proceed({ lines, path: "correct", origin: "verify", obdAck: true })
    } else if (open.kind === "issue" && pending) {
      if (!issueSave.current) return "Finish this issue and scan it again, or Cancel."
      draft.current = { ...pending, obdAck: true }
      issueSave.current()
    }
    return ""
  }

  const toggleFullscreen = () => {
    if (!document.fullscreenElement) document.documentElement.requestFullscreen().catch(() => {})
    else document.exitFullscreen().catch(() => {})
  }

  const firstItem = shipment?.items[0]
  const saveStatus: SaveStatus = saving
    ? { kind: "saving" }
    : bench.current && receipt
      ? { kind: "saved", scanId: receipt.scan.id, time: receipt.scan.timeLabel, replayed: receipt.replayed }
      : failure
        ? { kind: "failed", message: failure.message }
        : { kind: "unsaved" }
  const pendingCodes = draft.current ? issueCodesOf(draft.current.lines) : []
  const pendingLabels = pendingCodes.map((code) => {
    const category = categories.find((entry) => entry.code === code)
    return category ? chipLabel(category) : code
  })
  const pendingObd = shipment ? obdCheck(shipment.obd, pendingCodes) : "not_applicable"
  const issueCategory = dialog?.kind === "issue" ? categories.find((entry) => entry.code === dialog.categoryCode) : undefined
  const flyerProps = {
    value: flyerInput,
    error: flyerError,
    inputRef: flyerInputRef,
    onChange: (value: string) => {
      setFlyerInput(value)
      setFlyerError("")
    },
    onSubmit: () => submitFlyer("scanned"),
    onUnavailable: () => submitFlyer("unavailable"),
  }

  return (
    <div className="page-content scan-page bench" data-state={scannerState.toLowerCase()}>
      <section className="bench-main">
        <ScanBar
          inputRef={scanInput}
          value={tracking}
          onChange={(value) => {
            setTracking(value)
            setNotice("")
          }}
          onSubmit={submitLookup}
          onFocusChange={setInputFocused}
          accounts={accounts}
          account={account}
          onAccountChange={(value) => {
            setAccount(value)
            scanInput.current?.focus()
          }}
          sound={sound}
          onSoundChange={(value) => {
            setSound(value)
            storeFlag("scanner_sound_enabled", value)
          }}
          fullscreen={fullscreen}
          onFullscreen={toggleFullscreen}
        />

        <div className="bench-strip" role="status" aria-live="polite">
          <span className={`bench-state state-${scannerState.toLowerCase()}`}>{STATE_LABELS[scannerState]}</span>
          <button
            type="button"
            className={`bench-beacon${inputFocused ? " on" : dialog ? " queued" : ""}`}
            onClick={() => scanInput.current?.focus()}
            title={
              inputFocused
                ? "The scan box is listening for barcodes"
                : dialog
                  ? "A window is open: scanned barcodes wait in the buffer and run after it"
                  : "The scan box is not focused — click to listen again"
            }
          >
            <i aria-hidden="true" /> {inputFocused ? "Listening" : dialog ? "Scans queue" : "Not listening — click"}
          </button>
          {queue.length > 0 && (
            <span className={`bench-queue${scannerState === "SAVE_ERROR" || alert?.retry ? " paused" : ""}`} title={queue.join(", ")}>
              {queue.length} buffered{scannerState === "SAVE_ERROR" || alert?.retry ? " · paused on error" : ""}
            </span>
          )}
          {toast ? (
            <span className={`bench-toast tone-${toast.tone}`} key={toast.at}>
              <Icon name={toast.tone === "issue" ? "alert" : toast.tone === "iron" ? "iron" : "check"} size={15} />
              <b>{toast.title}</b>
              <span>{toast.detail}</span>
            </span>
          ) : notice ? (
            <span className={`bench-notice${/NOT taken/.test(notice) ? " danger" : ""}`}>{notice}</span>
          ) : (
            <span className="bench-hint">{shipment ? "Tap an issue only if this parcel is not a normal return." : "Scan a label. A single item saves at once as a normal return."}</span>
          )}
          <LiveSyncBadge compact />
        </div>

        <div className="bench-stage">
          {remoteSaved && (
            <div className="bench-banner danger" role="alert">
              {remoteSaved}
            </div>
          )}
          {shipment ? (
            <ProductPanel
              shipment={shipment}
              itemIndex={activeItem}
              onSelectItem={(index) => setActiveItem(Math.max(0, Math.min(shipment.items.length - 1, index)))}
              lines={lines}
              categories={categories}
              scannedAwb={scannedAwb}
              saveStatus={saveStatus}
              onOpenImage={(src, alt) => setDialog({ kind: "image", src, alt })}
            />
          ) : alert ? (
            <ScanAlert
              tone={alert.tone}
              eyebrow={alert.eyebrow}
              title={alert.title}
              awb={alert.awb}
              detail={alert.detail}
              actions={
                <>
                  {alert.retry && (
                    <button type="button" className="bench-btn primary" onClick={() => void runLookup(alert.retry!, account, null)}>
                      Retry lookup
                    </button>
                  )}
                  {alert.uploads && (
                    <button type="button" className="bench-btn" onClick={() => openPage("uploads")}>
                      Open uploads
                    </button>
                  )}
                  <button
                    type="button"
                    className="bench-btn"
                    onClick={() => {
                      setAlert(null)
                      processNextOrReady()
                    }}
                  >
                    Clear
                  </button>
                </>
              }
            />
          ) : (
            <div className="bench-empty">
              <Icon name="box" size={34} />
              <strong>{scannerState === "LOOKUP" ? `Looking up ${scannedAwb}…` : "Waiting for a return"}</strong>
              <span>The product, both SKUs, quantities and order details appear here after a scan.</span>
            </div>
          )}
        </div>

        <IssueTray
          categories={categories}
          shipment={shipment}
          line={firstItem ? lines[firstItem.itemId] : undefined}
          saved={Boolean(bench.current)}
          busy={saving || scannerState === "LOOKUP" || Boolean(shipment && !bench.current)}
          onTap={tapIssue}
          onDetails={openIssueDetails}
          onEditVerification={() => {
            if (!shipment || !bench.current) return
            setDialog({ kind: "verify", step: "verify" })
            transitionTo("VERIFYING")
          }}
        />
      </section>

      <ScanSidebar shift={shift} outcomes={outcomes} misses={misses} recent={recent} camera={camera} />

      {dialog?.kind === "verify" && shipment && (
        <VerifyDialog
          shipment={shipment}
          scannedAwb={scannedAwb}
          step={dialog.step}
          lines={lines}
          categories={categories}
          subIssues={subIssues}
          notes={notes}
          saving={saving}
          failure={failure}
          obdCheck={pendingObd}
          flyer={flyerProps}
          onLinesChange={setLines}
          onNotesChange={setNotes}
          onConfirm={() => {
            if (dialog.step === "obd" && draft.current) proceed({ ...draft.current, obdAck: true })
            else if (failure && draft.current && dialog.step === "verify" && draft.current.lines === lines) retrySave()
            else proceed({ lines, path: "correct", origin: "verify", obdAck: false })
          }}
          onBack={cancelPending}
          onDiscard={discardVerification}
        />
      )}
      {dialog?.kind === "choose" && candidates && (
        <ChooseShipmentDialog
          trackingId={candidates.trackingId}
          candidates={candidates.list}
          onChoose={(candidate) => {
            setDialog(null)
            void runLookup(candidates.trackingId, candidate.accountName, candidate.shipmentId)
          }}
          onCancel={resetForNext}
        />
      )}
      {dialog?.kind === "issue" && shipment && firstItem && issueCategory && draft.current && (
        <IssueDetailDialog
          item={firstItem}
          category={issueCategory}
          line={draft.current.lines[firstItem.itemId] ?? lines[firstItem.itemId]}
          subIssues={subIssues}
          notes={notes}
          saving={saving}
          saveRef={issueSave}
          onSave={(line, claimNotes) => {
            const pending = draft.current
            if (!pending) return
            const next = { ...pending.lines, [firstItem.itemId]: line }
            // Nothing changed (Issue details only looked at): close without a save, which would rebuild the claim ticket.
            if (claimNotes === notesRef.current && JSON.stringify(next) === JSON.stringify(savedLines.current)) return cancelPending()
            setNotes(claimNotes)
            notesRef.current = claimNotes
            setLines(next)
            proceed({ ...pending, lines: next })
          }}
          onCancel={cancelPending}
        />
      )}
      {dialog?.kind === "obd" && shipment && draft.current && (
        <ObdDialog
          obd={shipment.obd}
          check={pendingObd}
          selected={pendingLabels}
          saving={saving}
          onRecord={() => draft.current && proceed({ ...draft.current, obdAck: true })}
          onCancel={cancelPending}
        />
      )}
      {dialog?.kind === "flyer" && shipment && (
        <FlyerDialog trackingId={shipment.trackingId} saving={saving} onCancel={cancelPending} {...flyerProps} />
      )}
      {dialog?.kind === "image" && (
        <ImageDialog
          src={dialog.src}
          alt={dialog.alt}
          onClose={() => {
            setDialog(null)
            if (!savingRef.current && stateRef.current === "READY") processNextOrReady()
          }}
        />
      )}
      {dialog?.kind === "save-error" && shipment && failure && (
        <SaveErrorDialog
          trackingId={scannedAwb || shipment.trackingId}
          message={failure.message}
          details={failure.details}
          saving={saving}
          queued={queue.length}
          alreadySaved={Boolean(bench.current)}
          onRetry={retrySave}
          onDiscard={() => (bench.current ? cancelPending() : resetForNext())}
        />
      )}
    </div>
  )
}
