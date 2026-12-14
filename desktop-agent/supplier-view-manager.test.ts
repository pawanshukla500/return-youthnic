import { describe, it } from "node:test"
import assert from "node:assert/strict"
import {
  activeSupplierTabPanelKey,
  addSupplierPopupForTests,
  attachSupplierViewForBackground,
  dockSupplierTab,
  detachSupplierTab,
  placeDrivenViews,
  setDetachedViewHost,
  setWorkerViewHost,
  ensureSupplierView,
  getBrowserWorkspaceRect,
  hasSupplierView,
  hideSupplierViews,
  closeSupplierTab,
  isSupplierTabClosed,
  layoutSupplierViews,
  NativeSupplierBrowser,
  notifyWindowGeometryChanged,
  openSupplierTab,
  registerSupplierView,
  resetSupplierTabsForTests,
  setBrowserWorkspaceRect,
  setFullscreenSupplierView,
  setSupplierViewHost,
  showSupplierView,
  supplierViewBounds,
  supplierTabRegistry,
  supplierViewStatus,
  unregisterSupplierView,
  workerMayShowTab,
  type SupplierViewHost,
} from "./src/native-browser-view.js"
import type { SupplierBrowserOptions } from "./src/browser-adapter.js"

type FakeView = { bounds: unknown; setBounds(bounds: unknown): void }

function fakeView(): FakeView {
  return {
    bounds: null,
    setBounds(bounds: unknown) {
      this.bounds = bounds
    },
  }
}

function toView(fake: FakeView) {
  return fake as unknown as Parameters<typeof registerSupplierView>[1]
}

function fakeHost() {
  const calls: string[] = []
  const host: SupplierViewHost = {
    addView: () => {
      calls.push("add")
    },
    removeView: () => {
      calls.push("remove")
    },
    contentBounds: () => ({ x: 0, y: 0, width: 1600, height: 900 }),
    showWindow: () => {
      calls.push("show")
    },
    focusWindow: () => {
      calls.push("focus")
    },
    isWindowDestroyed: () => false,
  }
  return { host, calls }
}

describe("main-window supplier view manager", () => {
  it("reports no views and hides nothing when empty", () => {
    setSupplierViewHost(null)
    assert.deepEqual(supplierViewStatus(), [])
    assert.deepEqual(hideSupplierViews(), [])
    assert.equal(showSupplierView("meesho"), false)
  })

  it("shows, hides and re-shows a registered view inside the shell host", () => {
    const { host, calls } = fakeHost()
    const view = fakeView()
    setSupplierViewHost(host)
    setBrowserWorkspaceRect({ x: 240, y: 150, width: 980, height: 520 })
    registerSupplierView("meesho", toView(view))
    assert.deepEqual(supplierViewStatus(), [{ panelKey: "meesho", visible: false }])

    assert.equal(showSupplierView("meesho"), true)
    // Focus discipline (VAL-WIN-004): low-level showSupplierView attaches the
    // view without touching OS focus. Explicit user actions use
    // showSupplierViewForUser(..., { focus: true }) instead.
    assert.deepEqual(calls, ["remove", "add"])
    assert.deepEqual(view.bounds, { x: 240, y: 150, width: 980, height: 520 })
    assert.deepEqual(supplierViewStatus(), [{ panelKey: "meesho", visible: true }])

    layoutSupplierViews()
    assert.deepEqual(view.bounds, { x: 240, y: 150, width: 980, height: 520 })

    assert.deepEqual(hideSupplierViews(), ["meesho"])
    assert.equal(calls[calls.length - 1], "remove")
    assert.deepEqual(supplierViewStatus(), [{ panelKey: "meesho", visible: false }])

    assert.equal(showSupplierView("meesho"), true)
    assert.deepEqual(supplierViewStatus(), [{ panelKey: "meesho", visible: true }])

    unregisterSupplierView("meesho", toView(view))
    assert.deepEqual(supplierViewStatus(), [])
    setBrowserWorkspaceRect(null)
    setSupplierViewHost(null)
  })

  it("refuses to show when the host window is gone", () => {
    const { host } = fakeHost()
    setSupplierViewHost({ ...host, isWindowDestroyed: () => true })
    const view = fakeView()
    registerSupplierView("flipkart", toView(view))
    assert.equal(showSupplierView("flipkart"), false)
    layoutSupplierViews()
    unregisterSupplierView("flipkart", toView(view))
    setSupplierViewHost(null)
  })
})

describe("ensureSupplierView for manually opened tabs", () => {
  it("reports no view for an unknown panel and a view after registration", () => {
    assert.equal(hasSupplierView("syn-unknown-panel"), false)
    const view = fakeView()
    registerSupplierView("syn-manual", toView(view))
    assert.equal(hasSupplierView("syn-manual"), true)
    assert.equal(hasSupplierView("tab-syn-manual"), true)
    unregisterSupplierView("syn-manual", toView(view))
    assert.equal(hasSupplierView("syn-manual"), false)
  })

  it("keeps an existing view without opening a second browser", async () => {
    const view = fakeView()
    registerSupplierView("syn-alive", toView(view))
    const created = await ensureSupplierView("syn-alive", "https://syn.example/portal")
    assert.deepEqual(created, { kind: "exists" })
    // The registered view is untouched (a second open would have thrown in plain node).
    assert.equal(hasSupplierView("syn-alive"), true)
    unregisterSupplierView("syn-alive", toView(view))
  })

  it("reports unavailable instead of launching a browser when the native adapter is missing", async () => {
    // Plain-node test process: no Electron, so there is no in-window view to
    // create. The route keeps its metadata-only behaviour on those engines
    // and must never spawn an external system browser from here.
    const created = await ensureSupplierView("syn-headless", "https://syn.example/portal")
    assert.deepEqual(created, { kind: "unavailable" })
    assert.equal(hasSupplierView("syn-headless"), false)
    assert.deepEqual(supplierViewStatus(), [])
  })
})

type FakeElectron = ConstructorParameters<typeof NativeSupplierBrowser>[0]

/** Minimal Electron main-process surface for exercising NativeSupplierBrowser in plain node. */
function fakeElectronApi(): FakeElectron {
  class FakeContents {
    url = ""
    loading = false
    downloadListeners = 0
    flushes = 0
    session = {
      cookies: { flushStore: async (): Promise<void> => { this.flushes++ } },
      setUserAgent: (): void => undefined,
      on: (event: string): void => {
        if (event === "will-download") this.downloadListeners++
      },
      removeListener: (event: string): void => {
        if (event === "will-download") this.downloadListeners--
      },
    }
    navigationHistory = { canGoBack: (): boolean => false, canGoForward: (): boolean => false }
    on(_event: string, _handler: () => void): void {}
    setUserAgent(): void {}
    openHandler: ((details: { url: string }) => unknown) | null = null
    setWindowOpenHandler(handler: (details: { url: string }) => unknown): void {
      this.openHandler = handler
    }
    once(_event: string, _handler: () => void): void {}
    async loadURL(next: string): Promise<void> {
      this.url = next
    }
    async executeJavaScript(): Promise<null> {
      return null
    }
    getURL(): string {
      return this.url
    }
    getTitle(): string {
      return ""
    }
    isLoading(): boolean {
      return this.loading
    }
    sendInputEvent(): void {}
    throttled: boolean[] = []
    setBackgroundThrottling(allowed: boolean): void {
      this.throttled.push(allowed)
    }
    closed = 0
    close(): void {
      this.closed++
    }
    isDestroyed(): boolean {
      return this.closed > 0
    }
  }
  class FakeView {
    webContents = new FakeContents()
    setBounds(_bounds: unknown): void {}
  }
  class FakeWindow {
    contentView = {
      addChildView: (_view: unknown): void => undefined,
      removeChildView: (_view: unknown): void => undefined,
    }
    on(_event: string, _handler: () => void): void {}
    isDestroyed(): boolean {
      return false
    }
    show(): void {}
    focus(): void {}
    close(): void {}
  }
  return {
    app: { getPath: () => "/tmp" },
    BrowserWindow: FakeWindow,
    WebContentsView: FakeView,
  } as unknown as FakeElectron
}

describe("native browser view ownership", () => {
  it("a background open (idle session check) keeps the operator's tab active and on screen and leaves no tab row", async () => {
    resetSupplierTabsForTests()
    const { host } = fakeHost()
    setSupplierViewHost(host)
    setBrowserWorkspaceRect({ x: 240, y: 150, width: 980, height: 520 })
    const operatorView = fakeView()
    registerSupplierView("syn-operator", toView(operatorView))
    openSupplierTab("syn-operator")
    const operatorVisible = () => supplierViewStatus().find((view) => view.panelKey === "syn-operator")?.visible
    assert.equal(operatorVisible(), true)

    const check = new NativeSupplierBrowser(fakeElectronApi(), { panelKey: "syn-check", profileDir: "/tmp/syn-profile-4", background: true })
    await check.open()
    assert.equal(activeSupplierTabPanelKey(), "syn-operator", "the operator's tab stays active")
    assert.equal(operatorVisible(), true, "and stays on screen")
    // The Browsers page reads the registry while the check runs, which creates a row for the check's view.
    assert.ok(supplierTabRegistry().some((tab) => tab.panelKey === "syn-check"))
    await check.close()
    assert.equal(supplierTabRegistry().some((tab) => tab.panelKey === "syn-check"), false, "no tab row is left behind")
    assert.equal(activeSupplierTabPanelKey(), "syn-operator")

    unregisterSupplierView("syn-operator", toView(operatorView))
    resetSupplierTabsForTests()
    setBrowserWorkspaceRect(null)
    setSupplierViewHost(null)
  })

  it("adopts the registered view on a second open; only the owner destroys it", async () => {
    const { host, calls } = fakeHost()
    setSupplierViewHost(host)
    const electron = fakeElectronApi()
    const options: SupplierBrowserOptions = {
      panelKey: "syn-adopt",
      profileDir: "/tmp/syn-profile",
      headless: false,
      port: 9333,
    }

    const first = new NativeSupplierBrowser(electron, options)
    await first.open()
    assert.equal(hasSupplierView("syn-adopt"), true)
    assert.equal(supplierViewStatus().filter((s) => s.panelKey === "syn-adopt").length, 1)
    const firstView = (first as unknown as { view: unknown }).view
    assert.ok(firstView)
    assert.equal((first as unknown as { ownsView: boolean }).ownsView, true)
    // Snapshot the call log length instead of clearing it (assigning 0 to
    // .length would narrow calls to never[] for the rest of the test).
    const baseline = calls.length

    const second = new NativeSupplierBrowser(electron, options)
    await second.open()
    // ONE registered view: the second open adopted the same WebContentsView
    // instead of constructing a second one on the same partition.
    assert.equal(supplierViewStatus().filter((s) => s.panelKey === "syn-adopt").length, 1)
    assert.equal((second as unknown as { view: unknown }).view, firstView)
    assert.equal((second as unknown as { ownsView: boolean }).ownsView, false)

    // Closing the adopter must not destroy or unregister the shared view.
    await second.close()
    assert.equal(hasSupplierView("syn-adopt"), true)
    assert.equal(supplierViewStatus().filter((s) => s.panelKey === "syn-adopt").length, 1)
    assert.equal(calls.length, baseline)

    // Closing the owner destroys it, unregisters it, and detaches it.
    await first.close()
    assert.equal(hasSupplierView("syn-adopt"), false)
    assert.equal(calls.length, baseline + 1)
    assert.equal(calls[calls.length - 1], "remove")
    setSupplierViewHost(null)
  })

  it("turns background throttling off while a worker drives the view and back on when it closes", async () => {
    // A detached view is a background page: throttled, it reports hidden and Meesho's My Tickets never loads its list.
    const { host } = fakeHost()
    setSupplierViewHost(host)
    const electron = fakeElectronApi()
    const options: SupplierBrowserOptions = { panelKey: "syn-throttle", profileDir: "/tmp/syn-profile-3", headless: false, port: 9333 }
    const owner = new NativeSupplierBrowser(electron, options)
    await owner.open()
    const contents = (owner as unknown as { view: { webContents: { throttled: boolean[] } } }).view.webContents
    assert.deepEqual(contents.throttled, [false], "rendered like a visible page while the worker uses it")
    const adopter = new NativeSupplierBrowser(electron, options)
    await adopter.open()
    await adopter.close()
    assert.deepEqual(contents.throttled, [false, false, true], "an adopter turns it off for its run and back on after")
    await owner.close()
    assert.deepEqual(contents.throttled.at(-1), true, "idle again once the worker is done")
    setSupplierViewHost(null)
  })

  it("a run's own view is closed with its page when the run ends (cookies flushed first); an adopted view lives on", async () => {
    // Removed-but-open pages kept running on persist:supplier-meesho, one per claim and ticket check (rule 13).
    const { host } = fakeHost()
    setSupplierViewHost(host)
    const electron = fakeElectronApi()
    const options: SupplierBrowserOptions = { panelKey: "syn-closing", profileDir: "/tmp/syn-profile-5", headless: false, port: 9334 }
    const owner = new NativeSupplierBrowser(electron, options)
    await owner.open()
    const contents = (owner as unknown as { view: { webContents: { closed: number; flushes: number } } }).view.webContents
    const adopter = new NativeSupplierBrowser(electron, options)
    await adopter.open()
    await adopter.close()
    assert.equal(contents.closed, 0, "an adopter never closes the page it borrowed")
    await owner.close()
    assert.equal(contents.closed, 1, "the owner closes its page")
    assert.ok(contents.flushes >= 1, "after writing the partition's cookies to disk")
    setSupplierViewHost(null)
  })

  it("an owner whose watchdog fired leaves the page to the newer run that adopted it; the last one closes it", async () => {
    const { host } = fakeHost()
    setSupplierViewHost(host)
    const electron = fakeElectronApi()
    const options: SupplierBrowserOptions = { panelKey: "syn-stale", profileDir: "/tmp/syn-profile-6", headless: false, port: 9335 }
    const staleOwner = new NativeSupplierBrowser(electron, options)
    await staleOwner.open()
    const contents = (staleOwner as unknown as { view: { webContents: { closed: number; throttled: boolean[] } } }).view.webContents
    const newer = new NativeSupplierBrowser(electron, options)
    await newer.open()
    await staleOwner.close()
    assert.equal(contents.closed, 0, "the newer run still drives the page")
    assert.equal(hasSupplierView("syn-stale"), true, "and it stays registered and shown for that run (a sign-in carries on)")
    assert.equal(contents.throttled.at(-1), false, "and still drawn unthrottled for it")
    await newer.close()
    assert.equal(contents.throttled.at(-1), true, "throttled again once nobody drives it")
    assert.equal(contents.closed, 1, "closed once nobody drives it")
    assert.equal(hasSupplierView("syn-stale"), false, "and unregistered by the last driver")
    setSupplierViewHost(null)
  })

  it("a closed tab keeps its page loaded but reads as closed until it is opened again", () => {
    resetSupplierTabsForTests()
    const { host } = fakeHost()
    setSupplierViewHost(host)
    const view = fakeView()
    registerSupplierView("syn-signin", toView(view))
    openSupplierTab("syn-signin")
    assert.equal(isSupplierTabClosed("syn-signin"), false)
    assert.equal(closeSupplierTab("tab-syn-signin").ok, true)
    assert.equal(hasSupplierView("syn-signin"), true, "the page stays loaded off screen")
    assert.equal(isSupplierTabClosed("syn-signin"), true, "so a sign-in left on it is not read as one in progress")
    assert.equal(workerMayShowTab("syn-signin"), false, "and a claim or check on it runs in the background, leaving it closed")
    openSupplierTab("syn-signin")
    assert.equal(isSupplierTabClosed("syn-signin"), false)
    assert.equal(workerMayShowTab("syn-signin"), true)
    unregisterSupplierView("syn-signin", toView(view))
    resetSupplierTabsForTests()
    setSupplierViewHost(null)
  })

  it("closing the active tab never falls back to a tab the person already closed", () => {
    resetSupplierTabsForTests()
    const { host } = fakeHost()
    setSupplierViewHost(host)
    const first = fakeView()
    const second = fakeView()
    registerSupplierView("syn-closed-first", toView(first))
    registerSupplierView("syn-closed-second", toView(second))
    openSupplierTab("syn-closed-first")
    assert.equal(closeSupplierTab("tab-syn-closed-first").ok, true)
    openSupplierTab("syn-closed-second")
    assert.equal(closeSupplierTab("tab-syn-closed-second").ok, true)
    assert.equal(activeSupplierTabPanelKey(), null, "no closed tab becomes the active one")
    assert.equal(supplierViewStatus().some((view) => view.visible), false, "and none is put back on screen")
    unregisterSupplierView("syn-closed-first", toView(first))
    unregisterSupplierView("syn-closed-second", toView(second))
    resetSupplierTabsForTests()
    setSupplierViewHost(null)
  })

  it("ensureSupplierView agrees with an adopted view: one view, reported as existing", async () => {
    const { host } = fakeHost()
    setSupplierViewHost(host)
    const electron = fakeElectronApi()
    const options: SupplierBrowserOptions = {
      panelKey: "syn-adopt-ensure",
      profileDir: "/tmp/syn-profile-2",
      headless: false,
      port: 9333,
    }
    const owner = new NativeSupplierBrowser(electron, options)
    await owner.open()
    const result = await ensureSupplierView("syn-adopt-ensure", "https://syn.example/portal")
    assert.deepEqual(result, { kind: "exists" })
    assert.equal(supplierViewStatus().filter((s) => s.panelKey === "syn-adopt-ensure").length, 1)
    await owner.close()
    assert.equal(hasSupplierView("syn-adopt-ensure"), false)
    setSupplierViewHost(null)
  })
})

describe("dashboard browser workspace rect", () => {
  it("stays hidden when no workspace rect is set instead of filling the window", () => {
    const { host } = fakeHost()
    setSupplierViewHost(host)
    setBrowserWorkspaceRect(null)
    assert.equal(getBrowserWorkspaceRect(), null)
    assert.equal(supplierViewBounds(), null)
    // The null rect must also hide visible views instead of re-fitting them.
    const view = fakeView()
    registerSupplierView("SYN-meesho", toView(view))
    assert.equal(showSupplierView("SYN-meesho"), false)
    unregisterSupplierView("SYN-meesho", toView(view))
    setSupplierViewHost(null)
  })

  it("stays hidden when the workspace rect is smaller than 120x120", () => {
    const { host } = fakeHost()
    setSupplierViewHost(host)
    setBrowserWorkspaceRect({ x: 240, y: 150, width: 119, height: 500 })
    assert.equal(supplierViewBounds(), null)
    setBrowserWorkspaceRect({ x: 240, y: 150, width: 980, height: 119 })
    assert.equal(supplierViewBounds(), null)
    setBrowserWorkspaceRect({ x: 240, y: 150, width: 0, height: 0 })
    assert.equal(supplierViewBounds(), null)
    setBrowserWorkspaceRect(null)
    setSupplierViewHost(null)
  })

  it("confines a visible view to the dashboard workspace rect", () => {
    const { host } = fakeHost()
    const view = fakeView()
    setSupplierViewHost(host)
    registerSupplierView("meesho", toView(view))
    setBrowserWorkspaceRect({ x: 10, y: 200, width: 800, height: 500 })
    assert.deepEqual(supplierViewBounds(), { x: 10, y: 200, width: 800, height: 500 })
    assert.equal(showSupplierView("meesho"), true)
    assert.deepEqual(view.bounds, { x: 10, y: 200, width: 800, height: 500 })
    layoutSupplierViews()
    assert.deepEqual(view.bounds, { x: 10, y: 200, width: 800, height: 500 })
    unregisterSupplierView("meesho", toView(view))
    setBrowserWorkspaceRect(null)
    setSupplierViewHost(null)
  })

  it("clamps an oversized rect into the window instead of overflowing", () => {
    const { host } = fakeHost()
    setSupplierViewHost(host)
    setBrowserWorkspaceRect({ x: -50, y: 850, width: 5000, height: 5000 })
    assert.deepEqual(supplierViewBounds(), { x: 0, y: 850, width: 1600, height: 50 })
    setBrowserWorkspaceRect(null)
    setSupplierViewHost(null)
  })

  it("detaches visible views when the rect becomes null (sidebar tab switch)", () => {
    const { host, calls } = fakeHost()
    const view = fakeView()
    setSupplierViewHost(host)
    registerSupplierView("SYN-meesho", toView(view))
    setBrowserWorkspaceRect({ x: 240, y: 150, width: 980, height: 520 })
    assert.equal(showSupplierView("SYN-meesho"), true)
    assert.deepEqual(supplierViewStatus(), [{ panelKey: "SYN-meesho", visible: true }])

    // Switching away from Browsers reports desktop:browser-rect = null.
    setBrowserWorkspaceRect(null)
    assert.equal(supplierViewBounds(), null)
    assert.ok(calls.includes("remove"), "expected the view to detach from the window")
    assert.deepEqual(supplierViewStatus(), [{ panelKey: "SYN-meesho", visible: false }])

    // Switching back re-attaches at the exact bounded coordinates.
    setBrowserWorkspaceRect({ x: 240, y: 150, width: 980, height: 520 })
    assert.equal(showSupplierView("SYN-meesho"), true)
    assert.deepEqual(view.bounds, { x: 240, y: 150, width: 980, height: 520 })
    unregisterSupplierView("SYN-meesho", toView(view))
    setBrowserWorkspaceRect(null)
    setSupplierViewHost(null)
  })

  it("expands to the full window only through explicit fullscreen mode", () => {
    const { host } = fakeHost()
    setSupplierViewHost(host)
    setBrowserWorkspaceRect(null)
    setFullscreenSupplierView(true)
    assert.deepEqual(supplierViewBounds(), { x: 0, y: 0, width: 1600, height: 900 })
    setFullscreenSupplierView(false)
    assert.equal(supplierViewBounds(), null)
    setSupplierViewHost(null)
  })

  it("escape exits fullscreen back to bounded coordinates", () => {
    const { host } = fakeHost()
    const view = fakeView()
    setSupplierViewHost(host)
    registerSupplierView("SYN-meesho", toView(view))
    setBrowserWorkspaceRect({ x: 240, y: 150, width: 980, height: 520 })
    setFullscreenSupplierView(true)
    assert.deepEqual(supplierViewBounds(), { x: 0, y: 0, width: 1600, height: 900 })
    setFullscreenSupplierView(false)
    assert.deepEqual(supplierViewBounds(), { x: 240, y: 150, width: 980, height: 520 })
    assert.equal(showSupplierView("SYN-meesho"), true)
    assert.deepEqual(view.bounds, { x: 240, y: 150, width: 980, height: 520 })
    unregisterSupplierView("SYN-meesho", toView(view))
    setBrowserWorkspaceRect(null)
    setSupplierViewHost(null)
  })

  it("re-syncs bounds after window resize, move, maximize and DPI changes", () => {
    const { host } = fakeHost()
    const view = fakeView()
    setSupplierViewHost(host)
    registerSupplierView("SYN-meesho", toView(view))
    setBrowserWorkspaceRect({ x: 240, y: 150, width: 980, height: 520 })
    assert.equal(showSupplierView("SYN-meesho"), true)
    for (const event of ["resize", "move", "maximize", "unmaximize", "display-metrics-changed"] as const) {
      notifyWindowGeometryChanged(event)
      assert.deepEqual(view.bounds, { x: 240, y: 150, width: 980, height: 520 }, `stale bounds after ${event}`)
    }
    unregisterSupplierView("SYN-meesho", toView(view))
    setBrowserWorkspaceRect(null)
    setSupplierViewHost(null)
  })
})

describe("two accounts of one marketplace (Myntra VB and EJ)", () => {
  it("a worker shows its tab only when the operator is not on another panel's docked tab", () => {
    resetSupplierTabsForTests()
    const { host } = fakeHost()
    setSupplierViewHost(host)
    setBrowserWorkspaceRect({ x: 240, y: 150, width: 980, height: 520 })
    assert.equal(workerMayShowTab("syn-myntra_ej"), true, "no tab open: the worker may show its own")
    const vb = fakeView()
    registerSupplierView("syn-myntra_vb", toView(vb))
    openSupplierTab("syn-myntra_vb")
    assert.equal(workerMayShowTab("syn-myntra_vb"), true, "its own tab")
    assert.equal(workerMayShowTab("syn-myntra_ej"), false, "the operator is working in the other account's tab")
    detachSupplierTab("syn-myntra_vb")
    assert.equal(workerMayShowTab("syn-myntra_ej"), true, "VB moved to its own window: the main window is free")
    unregisterSupplierView("syn-myntra_vb", toView(vb))
    resetSupplierTabsForTests()
    setBrowserWorkspaceRect(null)
    setSupplierViewHost(null)
  })

  it("a worker's view in a detached window stays there after the job, and the next job drives that same view", async () => {
    resetSupplierTabsForTests()
    const { host } = fakeHost()
    setSupplierViewHost(host)
    const electron = fakeElectronApi()
    const options: SupplierBrowserOptions = { panelKey: "syn-detached", profileDir: "/tmp/syn-profile-5", headless: false }
    const job = new NativeSupplierBrowser(electron, options)
    await job.open()
    const view = (job as unknown as { view: unknown }).view
    detachSupplierTab("syn-detached")
    await job.close()
    assert.equal(hasSupplierView("syn-detached"), true, "the detached window's view is still known")
    const contents = (view as { webContents: { downloadListeners: number } }).webContents
    assert.equal(contents.downloadListeners, 1, "and keeps its download handler for the next job")
    const next = new NativeSupplierBrowser(electron, options)
    await next.open()
    assert.equal((next as unknown as { view: unknown }).view, view, "adopted, not a second view on the partition")
    await next.close()
    resetSupplierTabsForTests()
    setSupplierViewHost(null)
  })

  it("a background job's portal popup never covers the operator's other tab, and shows with its own tab", async () => {
    resetSupplierTabsForTests()
    const { host, calls } = fakeHost()
    setSupplierViewHost(host)
    setBrowserWorkspaceRect({ x: 240, y: 150, width: 980, height: 520 })
    const vb = fakeView()
    registerSupplierView("syn-pop-vb", toView(vb))
    openSupplierTab("syn-pop-vb")
    const job = new NativeSupplierBrowser(fakeElectronApi(), { panelKey: "syn-pop-ej", profileDir: "/tmp/syn-profile-7", headless: false, background: true })
    await job.open()
    const contents = (job as unknown as { view: { webContents: { openHandler: (d: { url: string }) => unknown } } }).view.webContents
    const before = calls.filter((call) => call === "add").length
    contents.openHandler({ url: "https://syn.example/otp" })
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(calls.filter((call) => call === "add").length, before, "nothing is put over the operator's tab")
    assert.equal(activeSupplierTabPanelKey(), "syn-pop-vb")
    openSupplierTab("syn-pop-ej")
    assert.ok(calls.filter((call) => call === "add").length >= before + 2, "its tab brings the view and the tracked popup")
    await job.close()
    unregisterSupplierView("syn-pop-vb", toView(vb))
    resetSupplierTabsForTests()
    setBrowserWorkspaceRect(null)
    setSupplierViewHost(null)
  })

  it("keeps a job's page in a displayed window wherever the operator is, and leaves nothing behind", async () => {
    // Real drawing is checked in Electron (npm run desktop:check-views); this pins which window holds the page.
    resetSupplierTabsForTests()
    const { host } = fakeHost()
    const worker = new Set<unknown>()
    let mainDisplayed = true
    let detachedDisplayed = true
    let detachedAttaches = 0
    const settle = () => new Promise((resolve) => setImmediate(resolve))
    setWorkerViewHost({ addView: (view) => void worker.add(view), removeView: (view) => void worker.delete(view) })
    setSupplierViewHost({ ...host, isDisplayed: () => mainDisplayed })
    setDetachedViewHost({
      openDetachedWindow() {}, attachDetachedView() { detachedAttaches++ }, detachDetachedView() {}, attachDetachedPopups() {}, detachDetachedPopups() {},
      closeDetachedWindow() {}, focusDetachedWindow() {}, isDetachedWindowOpen: () => true, destroyDetachedWindow() {}, isDisplayed: () => detachedDisplayed,
    })
    setBrowserWorkspaceRect({ x: 240, y: 150, width: 980, height: 520 })
    const operator = fakeView()
    registerSupplierView("syn-op", toView(operator))
    openSupplierTab("syn-op")

    const job = new NativeSupplierBrowser(fakeElectronApi(), { panelKey: "syn-job", profileDir: "/tmp/syn-profile-8", background: true })
    await job.open()
    assert.equal(worker.size, 1, "another account's tab is on screen: drawn in the worker window")
    openSupplierTab("syn-job")
    await settle()
    assert.equal(worker.size, 0, "the operator opened the job's tab")
    mainDisplayed = false
    placeDrivenViews()
    assert.equal(worker.size, 1, "the app was minimised or sent to the tray")
    mainDisplayed = true
    placeDrivenViews()
    assert.equal(worker.size, 0, "and shown again")
    setBrowserWorkspaceRect(null)
    await settle()
    assert.equal(worker.size, 1, "the operator left the Browsers page")
    setBrowserWorkspaceRect({ x: 240, y: 150, width: 980, height: 520 })
    detachSupplierTab("syn-job")
    await settle()
    assert.equal(worker.size, 0, "detached into its own window")
    detachedDisplayed = false
    placeDrivenViews()
    assert.equal(worker.size, 1, "that window was minimised")
    const attaches = detachedAttaches
    detachedDisplayed = true
    placeDrivenViews()
    assert.equal(worker.size, 0)
    assert.equal(detachedAttaches, attaches + 1, "and takes its page back when restored")
    detachedDisplayed = false
    placeDrivenViews()
    await job.close()
    assert.equal(worker.size, 0, "nothing stays in the worker window after the job")

    unregisterSupplierView("syn-op", toView(operator))
    resetSupplierTabsForTests()
    setBrowserWorkspaceRect(null)
    setDetachedViewHost(null)
    setWorkerViewHost(null)
    setSupplierViewHost(null)
  })

  it("a job's page survives docking and a minimised 0x0 window, its popup stays on top, and drawing ends with the job", async () => {
    resetSupplierTabsForTests()
    const order: unknown[] = []
    const worker = new Set<unknown>()
    let size = { x: 0, y: 0, width: 1600, height: 900 }
    const settle = () => new Promise((resolve) => setImmediate(resolve))
    setWorkerViewHost({ addView: (view) => { worker.add(view); view.setBounds({ x: 0, y: 0, width: 1280, height: 800 }) }, removeView: (view) => void worker.delete(view) })
    setSupplierViewHost({
      addView: (view) => void order.push(view), removeView: (view) => { order.splice(0, order.length, ...order.filter((v) => v !== view)) },
      contentBounds: () => size, showWindow() {}, focusWindow() {}, isWindowDestroyed: () => false, isDisplayed: () => size.width > 0,
    })
    const rect = { x: 240, y: 150, width: 980, height: 520 }
    setBrowserWorkspaceRect(rect)
    const job = new NativeSupplierBrowser(fakeElectronApi(), { panelKey: "syn-job2", profileDir: "/tmp/syn-profile-9" })
    await job.open()
    const view = (job as unknown as { view: { bounds?: unknown; setBounds(bounds: unknown): void } }).view
    let bounds: unknown = null
    view.setBounds = (next) => { bounds = next }
    const popup = fakeView()
    addSupplierPopupForTests("syn-job2", toView(popup))
    openSupplierTab("syn-job2")
    await settle()

    size = { x: 0, y: 0, width: 0, height: 0 }
    placeDrivenViews()
    notifyWindowGeometryChanged("display-metrics-changed")
    attachSupplierViewForBackground("syn-job2")
    assert.equal(worker.size, 1)
    assert.deepEqual(bounds, { x: 0, y: 0, width: 1280, height: 800 }, "a minimised Windows window (0x0) never sizes the job's page")
    size = { x: 0, y: 0, width: 1600, height: 900 }
    placeDrivenViews()
    assert.deepEqual(order.slice(-2), [view, popup], "restored with its OTP popup still on top")

    detachSupplierTab("syn-job2")
    await settle()
    setBrowserWorkspaceRect(null)
    dockSupplierTab("syn-job2")
    await settle()
    assert.equal(worker.size, 1, "docked while the Browsers page reports no workspace: still drawn")
    assert.equal(supplierViewStatus().find((v) => v.panelKey === "syn-job2")?.visible, false, "and not claimed to be on screen")

    job.keepRendering(false)
    assert.equal(worker.size, 0, "the job ended but its page stays open: not drawn while unseen")
    setBrowserWorkspaceRect(rect)
    setBrowserWorkspaceRect(null)
    await settle()
    assert.equal(worker.size, 0)
    await job.close()
    resetSupplierTabsForTests()
    setBrowserWorkspaceRect(null)
    setWorkerViewHost(null)
    setSupplierViewHost(null)
  })

  it("removes its download handler from the partition session when the view closes", async () => {
    const { host } = fakeHost()
    setSupplierViewHost(host)
    const browser = new NativeSupplierBrowser(fakeElectronApi(), { panelKey: "syn-downloads", profileDir: "/tmp/syn-profile-6", headless: false })
    await browser.open()
    const contents = (browser as unknown as { view: { webContents: { downloadListeners: number } } }).view.webContents
    assert.equal(contents.downloadListeners, 1)
    await browser.close()
    assert.equal(contents.downloadListeners, 0, "the session outlives the view; its listener must not")
    setSupplierViewHost(null)
  })
})

describe("native browser page reads", () => {
  it("a page read that times out names the page state after the unchanged message", async () => {
    const { host } = fakeHost()
    setSupplierViewHost(host)
    const browser = new NativeSupplierBrowser(fakeElectronApi(), { panelKey: "syn-hung", profileDir: "/tmp/syn-profile-10", headless: false })
    await browser.open()
    const contents = (browser as unknown as { view: { webContents: { url: string; loading: boolean; executeJavaScript: () => Promise<never>; isCrashed?: () => boolean } } }).view.webContents
    contents.executeJavaScript = () => new Promise<never>(() => undefined)
    const timeoutOf = async () => (await browser.evaluate("1", 5).then(() => "", (error: Error) => error.message))
    contents.url = ""
    assert.equal(await timeoutOf(), "Page evaluate timed out after 0s. (no page is open)")
    contents.url = "https://syn.example/SYN-page"
    contents.loading = true
    assert.equal(await timeoutOf(), "Page evaluate timed out after 0s. (the page is still loading)")
    contents.loading = false
    assert.equal(await timeoutOf(), "Page evaluate timed out after 0s. (the page did not respond)")
    contents.isCrashed = () => true
    assert.equal(await timeoutOf(), "Page evaluate timed out after 0s. (the page crashed)")
    await browser.close()
    setSupplierViewHost(null)
  })
})
