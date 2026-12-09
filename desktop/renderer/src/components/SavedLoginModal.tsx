import { useEffect, useState } from 'react'
import { apiGet, EngineApiError } from '../services/engineApi'
import { useSession } from '../state/SessionContext'
import { Modal } from './ui/Modal'
import { Spinner } from './ui/Spinner'
import type { SavedPortalLogin } from '../types/engine'

const FIELD_CLASS =
  'mt-1 block w-full rounded-lg border border-line bg-surface-2 px-3 py-2 font-mono text-sm text-ink outline-none'
const BUTTON_CLASS =
  'rounded-lg border border-line bg-surface px-3 py-2 text-xs font-medium text-ink hover:bg-surface-2'

/**
 * The saved supplier ID and password for one marketplace (web: Marketplace accounts), to copy into the portal's
 * sign-in page. The values live only in this component's state: closing the dialog unmounts it and drops them. The
 * password is copied by the desktop shell (desktopApp.copySecret), which clears it a minute later if it is still on
 * the clipboard. Not on close: the dialog hides the supplier page, so the operator closes it to paste.
 */
export function SavedLoginModal({ marketplace, onClose }: { marketplace: string; onClose: () => void }) {
  const { handleAuthError } = useSession()
  const [login, setLogin] = useState<SavedPortalLogin | null>(null)
  const [error, setError] = useState('')
  const [showPassword, setShowPassword] = useState(false)
  const [note, setNote] = useState('')

  useEffect(() => {
    let cancelled = false
    apiGet<SavedPortalLogin>(`/api/portal-logins/secret?marketplace=${encodeURIComponent(marketplace)}`)
      .then((value) => {
        if (!cancelled) setLogin(value)
      })
      .catch((cause: unknown) => {
        if (cancelled || handleAuthError(cause)) return
        setError(cause instanceof EngineApiError ? cause.message : 'Could not read the saved login.')
      })
    return () => {
      cancelled = true
    }
  }, [marketplace, handleAuthError])

  const copy = async (label: string, value: string) => {
    try {
      const copySecret = window.desktopApp?.copySecret
      if (label === 'Password' && copySecret) {
        if (!(await copySecret(value))) throw new Error('copy refused')
        setNote(`Password copied. Paste it into the ${marketplace} sign-in page within a minute; then it is cleared from the clipboard.`)
        return
      }
      await navigator.clipboard.writeText(value)
      setNote(`${label} copied. Paste it into the ${marketplace} sign-in page.`)
    } catch {
      setNote(`Could not copy the ${label.toLowerCase()}. Select it and copy it by hand.`)
    }
  }

  return (
    <Modal title={`Saved ${marketplace} login`} onClose={onClose}>
      {error ? (
        <p role="alert" className="text-sm text-red">
          {error}
        </p>
      ) : !login ? (
        <Spinner label="Reading the saved login" />
      ) : (
        <div className="flex flex-col gap-3">
          <p className="text-xs text-muted">
            From Marketplace accounts on the web. Copy each value into the {marketplace} sign-in page. A copied password
            is cleared from the clipboard a minute later.
          </p>
          <div className="flex items-end gap-2">
            <label className="flex-1 text-xs font-semibold text-ink">
              Supplier ID
              <input readOnly type="text" value={login.username} className={FIELD_CLASS} />
            </label>
            <button type="button" onClick={() => void copy('ID', login.username)} className={BUTTON_CLASS}>
              Copy ID
            </button>
          </div>
          <div className="flex items-end gap-2">
            <label className="flex-1 text-xs font-semibold text-ink">
              Password
              <input readOnly type={showPassword ? 'text' : 'password'} value={login.password} className={FIELD_CLASS} />
            </label>
            <button type="button" onClick={() => setShowPassword((shown) => !shown)} className={BUTTON_CLASS}>
              {showPassword ? 'Hide' : 'Show'}
            </button>
            <button type="button" onClick={() => void copy('Password', login.password)} className={BUTTON_CLASS}>
              Copy password
            </button>
          </div>
          <p aria-live="polite" role="status" className="min-h-5 text-xs text-green-dark">
            {note}
          </p>
        </div>
      )}
    </Modal>
  )
}
