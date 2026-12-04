import { type ReactNode, useEffect, useRef } from "react"
import { Icon } from "../../ui"
import type { IconName } from "../../types"

export type DialogTone = "neutral" | "success" | "warning" | "danger" | "info"

const FOCUSABLE = 'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])'

// The one dialog frame of the scan bench: a coloured header, a body that never scrolls the page, and a footer whose
// actions are always visible. The bench shows at most one at a time (ScanReturns keeps a single dialog state).
// The backdrop keeps the global "modal-backdrop" class: the bench's focus watchdog and Enter handlers look for it.
export function ScanDialog({
  tone = "neutral",
  icon,
  eyebrow,
  title,
  subtitle,
  size = "md",
  onClose,
  closeLabel = "Close",
  footer,
  children,
  labelledBy = "scan-dialog-title",
}: {
  tone?: DialogTone
  icon?: IconName
  eyebrow?: ReactNode
  title: ReactNode
  subtitle?: ReactNode
  size?: "sm" | "md" | "lg" | "full"
  onClose?: () => void
  closeLabel?: string
  footer?: ReactNode
  children?: ReactNode
  labelledBy?: string
}) {
  const panel = useRef<HTMLDivElement>(null)

  // Focus the panel itself (not a button) so Enter never clicks a button by accident, and keyboard shortcuts work.
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null
    // A field that focused itself on mount (the flyer box) keeps focus.
    if (!panel.current?.contains(document.activeElement)) panel.current?.focus({ preventScroll: true })
    return () => {
      if (previous && document.contains(previous) && previous.tagName === "INPUT") previous.focus({ preventScroll: true })
    }
  }, [])

  // Tab and Shift+Tab stay inside the open dialog: focus never reaches the scan box or buttons behind it.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const box = panel.current
      if (event.key !== "Tab" || !box) return
      const focusable = [...box.querySelectorAll<HTMLElement>(FOCUSABLE)]
      const active = document.activeElement as HTMLElement | null
      if (!focusable.length) {
        event.preventDefault()
        box.focus({ preventScroll: true })
        return
      }
      const first = focusable[0]
      const last = focusable[focusable.length - 1]
      if (!active || !box.contains(active)) {
        event.preventDefault()
        ;(event.shiftKey ? last : first).focus()
      } else if (event.shiftKey && (active === first || active === box)) {
        event.preventDefault()
        last.focus()
      } else if (!event.shiftKey && active === last) {
        event.preventDefault()
        first.focus()
      }
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [])

  useEffect(() => {
    if (!onClose) return
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return
      event.preventDefault()
      onClose()
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [onClose])

  return (
    <div className="modal-backdrop bench-dialog-backdrop" data-scan-dialog="">
      <div
        ref={panel}
        className={`bench-dialog size-${size} tone-${tone}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby={labelledBy}
        tabIndex={-1}
      >
        <header className="bench-dialog-head">
          {icon && (
            <span className="bench-dialog-icon" aria-hidden="true">
              <Icon name={icon} size={20} />
            </span>
          )}
          <div className="bench-dialog-titles">
            {eyebrow && <span className="bench-dialog-eyebrow">{eyebrow}</span>}
            <h2 id={labelledBy}>{title}</h2>
            {subtitle && <div className="bench-dialog-subtitle">{subtitle}</div>}
          </div>
          {onClose && (
            <button type="button" className="bench-dialog-close" onClick={onClose} aria-label={closeLabel} title={closeLabel}>
              <Icon name="close" />
            </button>
          )}
        </header>
        <div className="bench-dialog-body">{children}</div>
        {footer && <footer className="bench-dialog-foot">{footer}</footer>}
      </div>
    </div>
  )
}
