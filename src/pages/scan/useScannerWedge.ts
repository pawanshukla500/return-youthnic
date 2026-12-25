import { type RefObject, useEffect, useRef } from "react"

// A hardware scanner types each character within this many ms of the previous one, then Enter right after.
const SCANNER_GAP_MS = 80
const SCANNER_ENTER_MS = 250

// Keeps a bench ready for a hardware scanner (Return Scan and Recall Scan): a code typed while focus is elsewhere still
// reaches `onCode`, and the cursor goes back to the scan box. `refocus` decides which field that is.
export function useScannerWedge(
  scanInput: RefObject<HTMLInputElement | null>,
  setValue: (value: string) => void,
  onCode: (code: string) => void,
  refocus: () => void,
) {
  const keyBuffer = useRef({ text: "", lastTime: 0 })
  const onCodeRef = useRef(onCode)
  onCodeRef.current = onCode

  // A click on an empty part of the page puts the cursor back in the scan box.
  useEffect(() => {
    const onPointerUp = (event: PointerEvent) => {
      const target = event.target as HTMLElement | null
      if (!target || target.closest("input, textarea, select, button, a, label, [role='dialog'], .modal-backdrop, video")) return
      if (window.getSelection()?.toString()) return
      refocus()
    }
    document.addEventListener("pointerup", onPointerUp)
    return () => document.removeEventListener("pointerup", onPointerUp)
  }, [refocus])

  // Focus watchdog: when the bench is idle and focus drifted to a button or the page, it goes back to the scan box.
  // Text fields, selects and open dialogs are never interrupted.
  useEffect(() => {
    const timer = window.setInterval(() => {
      if (!document.hasFocus()) return
      const active = document.activeElement as HTMLElement | null
      if (active && ["INPUT", "TEXTAREA", "SELECT"].includes(active.tagName)) return
      if (document.querySelector(".modal-backdrop")) return
      refocus()
    }, 1000)
    return () => window.clearInterval(timer)
  }, [refocus])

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
          setValue(box.value)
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
            setValue("")
          }
          onCodeRef.current(code)
        }
        return
      }
      if (printable) {
        const buffered = keyBuffer.current
        if (buffered.text === "" && box?.value && now - lastScanBoxKey.current < SCANNER_GAP_MS) {
          // Focus left the scan box in the middle of a scan (a dialog opened): carry its characters into the buffer.
          keyBuffer.current = { text: box.value + event.key, lastTime: now }
          box.value = ""
          setValue("")
        } else if (buffered.text === "" || now - buffered.lastTime < SCANNER_GAP_MS) keyBuffer.current = { text: buffered.text + event.key, lastTime: now }
        else keyBuffer.current = { text: event.key, lastTime: now }
      }
    }
    window.addEventListener("keydown", onKeyDown, true)
    return () => window.removeEventListener("keydown", onKeyDown, true)
  }, [scanInput, setValue])
}
