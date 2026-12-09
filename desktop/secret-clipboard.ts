/** A copied supplier password is wiped from the clipboard this long after the copy. */
export const SECRET_CLIPBOARD_MS = 60_000
/** Longest value desktop:copy-secret accepts; a supplier password is far shorter. */
const MAX_SECRET_LENGTH = 1024

/** The part of Electron's (promise-based, Electron 44) clipboard module this uses. */
export type ClipboardLike = { writeText(text: string): Promise<void>; readText(): Promise<string>; clear(): void }

let clearTimer: ReturnType<typeof setTimeout> | undefined

/**
 * Copies a saved supplier password from the main process and clears it SECRET_CLIPBOARD_MS later, but only if the
 * clipboard still holds it: anything the operator copied since is left alone. Electron's clipboard needs no page focus,
 * unlike navigator.clipboard in the renderer, so the clear still runs while the operator pastes into the supplier view.
 * A newer copy restarts the timer. The value is never logged.
 */
export async function copySecretToClipboard(clipboard: ClipboardLike, text: unknown, delayMs = SECRET_CLIPBOARD_MS): Promise<boolean> {
  if (typeof text !== "string" || text.length === 0 || text.length > MAX_SECRET_LENGTH) return false
  await clipboard.writeText(text)
  clearTimeout(clearTimer)
  clearTimer = setTimeout(() => {
    clipboard
      .readText()
      .then((current) => {
        if (current === text) clipboard.clear()
      })
      .catch(() => undefined)
  }, delayMs)
  return true
}
