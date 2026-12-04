import type { FormEvent, ReactNode, RefObject } from "react"
import { Icon } from "../../ui"
import type { AccountOption, IconName } from "../../types"

function accountDot(name: string): string {
  const lower = name.toLowerCase()
  if (lower === "auto detect") return "#10b981"
  if (lower.includes("amazon")) return "#f59e0b"
  if (lower.includes("flipkart")) return "#2563eb"
  if (lower.includes("meesho")) return "#db2777"
  if (lower.includes("myntra")) return "#e11d48"
  if (lower.includes("ajio")) return "#0d9488"
  if (lower.includes("shopify")) return "#10b981"
  return "#136c57"
}

// The scan line: account, the scan box, and the bench switches (continuous scan, sound, fullscreen).
export function ScanBar({
  inputRef,
  value,
  onChange,
  onSubmit,
  onFocusChange,
  accounts,
  account,
  onAccountChange,
  continuous,
  onContinuousChange,
  sound,
  onSoundChange,
  fullscreen,
  onFullscreen,
}: {
  inputRef: RefObject<HTMLInputElement | null>
  value: string
  onChange: (value: string) => void
  onSubmit: (event: FormEvent) => void
  onFocusChange: (focused: boolean) => void
  accounts: AccountOption[]
  account: string
  onAccountChange: (value: string) => void
  continuous: boolean
  onContinuousChange: (value: boolean) => void
  sound: boolean
  onSoundChange: (value: boolean) => void
  fullscreen: boolean
  onFullscreen: () => void
}) {
  return (
    <form className="bench-bar" onSubmit={onSubmit} aria-label="Scan a return">
      <label className="bench-account">
        <i style={{ background: accountDot(account) }} aria-hidden="true" />
        <select aria-label="Marketplace account" value={account} onChange={(event) => onAccountChange(event.target.value)}>
          <option value="Auto detect">Auto detect</option>
          {accounts.map((entry) => (
            <option key={entry.id} value={entry.name}>
              {entry.name}
            </option>
          ))}
        </select>
      </label>
      <div className="bench-input">
        <Icon name="scan" size={20} />
        <input
          ref={inputRef}
          autoFocus
          value={value}
          autoComplete="off"
          spellCheck={false}
          aria-label="Tracking ID, AWB or Order ID"
          placeholder="Scan tracking ID / AWB or Order ID, then Enter"
          onFocus={() => onFocusChange(true)}
          onBlur={() => onFocusChange(false)}
          onChange={(event) => onChange(event.target.value)}
        />
        <button type="submit" className="bench-lookup">
          Look up <Icon name="arrow" size={15} />
        </button>
      </div>
      <label
        className={`bench-toggle${continuous ? " on" : ""}`}
        title={continuous ? "Continuous scan on: the bench moves to the next parcel after each save" : "Continuous scan off: the bench pauses on each saved parcel"}
      >
        <input type="checkbox" role="switch" checked={continuous} onChange={(event) => onContinuousChange(event.target.checked)} />
        <span className="bench-toggle-track" aria-hidden="true" />
        Continuous
      </label>
      <button
        type="button"
        className={`bench-icon-btn${sound ? " on" : ""}`}
        onClick={() => onSoundChange(!sound)}
        aria-pressed={sound}
        aria-label={sound ? "Sound on — mute" : "Sound muted — turn on"}
        title={sound ? "Sound on — click to mute" : "Sound muted — click to turn on"}
      >
        {sound ? "🔊" : "🔇"}
      </button>
      <button
        type="button"
        className="bench-icon-btn"
        onClick={onFullscreen}
        aria-label={fullscreen ? "Exit fullscreen" : "Fullscreen bench"}
        title={fullscreen ? "Exit fullscreen" : "Fullscreen bench"}
      >
        {fullscreen ? "🗗" : "⛶"}
      </button>
    </form>
  )
}

export type AlertTone = "duplicate" | "notfound" | "error" | "warning"

const ALERT_ICON: Record<AlertTone, IconName> = { duplicate: "alert", notfound: "search", error: "alert", warning: "alert" }

// A problem with the last scan, in the same frame as the dialogs but not blocking: the next barcode replaces it.
export function ScanAlert({
  tone,
  eyebrow,
  title,
  awb,
  detail,
  actions,
}: {
  tone: AlertTone
  eyebrow: string
  title: string
  awb: string
  detail: string
  actions?: ReactNode
}) {
  return (
    <div className={`bench-alert tone-${tone}`} role="alert" aria-live="assertive">
      <span className="bench-alert-icon" aria-hidden="true">
        <Icon name={ALERT_ICON[tone]} size={26} />
      </span>
      <div className="bench-alert-body">
        <span className="bench-dialog-eyebrow">{eyebrow}</span>
        <strong>{title}</strong>
        <b className="mono">{awb}</b>
        <p>{detail}</p>
      </div>
      {actions && <div className="bench-alert-actions">{actions}</div>}
    </div>
  )
}
