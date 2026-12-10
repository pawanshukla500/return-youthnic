import type { BaseWindow, WebContentsView } from "electron"
import type { WorkerViewHost } from "../desktop-agent/src/native-browser-view.js"

/** The page size a job works at while nobody sees it. */
const WORKER_SIZE = { width: 1280, height: 800 }

/**
 * A window for the supplier pages of jobs nobody is looking at. Electron draws a view only inside a displayed window,
 * so this one is displayed but cannot be seen or touched: transparent, click-through, never focused, not on the
 * taskbar. It exists only while a job needs it (no idle cost, AGENTS rule 13).
 */
export function createWorkerViewHost(Window: typeof BaseWindow): WorkerViewHost {
  let window: BaseWindow | null = null
  const views = new Set<WebContentsView>()
  return {
    addView(view) {
      if (!window || window.isDestroyed()) {
        window = new Window({ ...WORKER_SIZE, show: false, frame: false, skipTaskbar: true, focusable: false, opacity: 0, type: "toolbar" })
        window.setIgnoreMouseEvents(true)
        window.showInactive()
      }
      views.add(view)
      window.contentView.addChildView(view)
      view.setBounds({ x: 0, y: 0, ...WORKER_SIZE })
    },
    removeView(view) {
      if (!views.delete(view) || !window || window.isDestroyed()) return
      window.contentView.removeChildView(view)
      if (views.size) return
      window.destroy()
      window = null
    },
  }
}
