/**
 * Real-Electron check (npm run desktop:check-views; the Windows build job runs it): a job's supplier page is drawn
 * wherever the operator is. Fake windows cannot show this: undrawn, a page loads and runs but never lists a Meesho
 * ticket or shows a Myntra upload, which stopped claims 1058 and 824 (2026-12-10). SYN pages only, no network.
 */
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import * as electron from "electron"
import { createWorkerViewHost } from "./worker-window.js"

const { app, BaseWindow, BrowserWindow, WebContentsView } = electron
const html = (body: string) => `data:text/html,${encodeURIComponent(`<!doctype html><body>${body}</body>`)}`
const JOB_PAGE = html(`<h3>SYN job</h3><script>window.frames_ = 0; (function tick() { frames_++; requestAnimationFrame(tick) })()</script>`)
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

async function check(): Promise<string[]> {
  process.env.AGENT_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "SYN-worker-window-"))
  const views = await import("../desktop-agent/src/native-browser-view.js")
  const failures: string[] = []
  const win = new BrowserWindow({ width: 1200, height: 800, show: false })
  await win.loadURL(html("<h3>SYN dashboard</h3>"))
  win.showInactive()
  views.setWorkerViewHost(createWorkerViewHost(BaseWindow))
  views.setSupplierViewHost({
    addView: (view) => win.contentView.addChildView(view),
    removeView: (view) => win.contentView.removeChildView(view),
    contentBounds: () => ({ ...win.getContentBounds(), x: 0, y: 0 }),
    showWindow: () => win.show(),
    focusWindow: () => undefined,
    isWindowDestroyed: () => win.isDestroyed(),
    isDisplayed: () => win.isVisible() && !win.isMinimized(),
  })
  for (const change of ["minimize", "restore", "show", "hide"] as const) win.on(change as "show", () => views.placeDrivenViews())
  const workspace = { x: 240, y: 120, width: 900, height: 600 }
  views.setBrowserWorkspaceRect(workspace)
  const operatorView = new WebContentsView()
  await operatorView.webContents.loadURL(html("<h3>SYN operator tab</h3>"))
  views.registerSupplierView("myntra_vb", operatorView)
  views.openSupplierTab("myntra_vb")

  const job = new views.NativeSupplierBrowser(electron as never, { panelKey: "meesho", profileDir: os.tmpdir(), background: true })
  await job.open()
  const page = (job as unknown as { view: Electron.WebContentsView }).view.webContents
  await page.loadURL(JOB_PAGE)
  const expectDrawn = async (where: string) => {
    await wait(500)
    const before = (await page.executeJavaScript("frames_")) as number
    await wait(1000)
    const now = (await page.executeJavaScript("({ frames: frames_, width: innerWidth })")) as { frames: number; width: number }
    const ok = now.frames - before > 5 && now.width > 0
    console.log(`${ok ? "ok" : "NOT DRAWN"} - ${where}: ${now.frames - before} frames in 1 s, page ${now.width} px wide`)
    if (!ok) failures.push(where)
  }
  await expectDrawn("the operator is on another account's tab")
  views.openSupplierTab("meesho")
  await expectDrawn("the operator opens the job's tab")
  views.setBrowserWorkspaceRect(null)
  await expectDrawn("the operator leaves the Browsers page")
  views.setBrowserWorkspaceRect(workspace)
  views.openSupplierTab("meesho")
  win.minimize()
  await wait(300)
  // A minimised Windows window measures 0x0: neither a display change nor the next job may size the page to it.
  views.notifyWindowGeometryChanged("display-metrics-changed")
  views.attachSupplierViewForBackground("meesho")
  await expectDrawn("the app is minimised on the job's tab")
  win.restore()
  await expectDrawn("the app is restored")
  win.hide()
  await expectDrawn("the app is in the tray")
  win.showInactive()
  await expectDrawn("the app comes back from the tray")
  await job.close()
  await wait(200)
  if (BaseWindow.getAllWindows().length !== 1) failures.push("the worker window is gone after the job")
  return failures
}

const deadline = setTimeout(() => { console.error("NOT DRAWN - the check did not finish"); app.exit(1) }, 60_000)
void app.whenReady().then(check).then(
  (failures) => { clearTimeout(deadline); console.log(failures.length ? `FAILED: ${failures.join("; ")}` : "Every job page was drawn."); app.exit(failures.length ? 1 : 0) },
  (error: unknown) => { console.error(error); app.exit(1) },
)
