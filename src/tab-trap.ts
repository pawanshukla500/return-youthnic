import { type RefObject, useEffect } from "react"

const FOCUSABLE = 'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])'

/** Tab and Shift+Tab stay inside the open dialog: focus never reaches what is behind it. */
export function useTabTrap(panel: RefObject<HTMLElement | null>, active = true) {
  useEffect(() => {
    if (!active) return
    const onKey = (event: KeyboardEvent) => {
      const box = panel.current
      if (event.key !== "Tab" || !box) return
      const focusable = [...box.querySelectorAll<HTMLElement>(FOCUSABLE)]
      const focused = document.activeElement as HTMLElement | null
      if (!focusable.length) {
        event.preventDefault()
        box.focus({ preventScroll: true })
        return
      }
      const first = focusable[0]
      const last = focusable[focusable.length - 1]
      if (!focused || !box.contains(focused)) {
        event.preventDefault()
        ;(event.shiftKey ? last : first).focus()
      } else if (event.shiftKey && (focused === first || focused === box)) {
        event.preventDefault()
        last.focus()
      } else if (!event.shiftKey && focused === last) {
        event.preventDefault()
        first.focus()
      }
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [panel, active])
}
