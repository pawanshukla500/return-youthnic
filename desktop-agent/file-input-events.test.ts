import assert from "node:assert/strict"
import fs from "node:fs"
import { test } from "node:test"
import { type HTMLInputElement, Window } from "happy-dom"
import { BrowserRunner } from "./src/browser-runner.ts"
import { announceFilesIfSilentScript, watchNativeFileChangeScript } from "./src/file-input-events.ts"

const SELECTOR = "#SYN-upload"

// An upload box that appends the files of every change event, as Flipkart's SPF form does.
// The listener sits on the document, the way React delegates change events.
function appendingUploadBox(maxTimeout = -1) {
  const window = new Window({ settings: { timer: { maxTimeout } } })
  const document = window.document
  document.body.innerHTML = '<input type="file" id="SYN-upload" multiple>'
  const input = document.querySelector(SELECTOR) as HTMLInputElement
  const attached: string[] = []
  document.addEventListener("change", (event) => {
    for (const file of Array.from((event.target as HTMLInputElement).files)) attached.push(file.name)
  })
  const run = (script: string): unknown => (window as unknown as { eval(code: string): unknown }).eval(script)
  // What CDP DOM.setFileInputFiles does: set the list, then fire the input's own input and change.
  const cdpSetFiles = (names: string[], { fireEvents }: { fireEvents: boolean }): void => {
    const list = new window.DataTransfer()
    for (const name of names) list.items.add(new window.File(["SYN-bytes"], name, { type: "image/jpeg" }))
    input.files = list.files as unknown as typeof input.files // happy-dom types DataTransfer.files as File[]
    if (!fireEvents) return
    input.dispatchEvent(new window.Event("input", { bubbles: true }))
    input.dispatchEvent(new window.Event("change", { bubbles: true }))
  }
  return { window, input, attached, run, cdpSetFiles }
}

test("an attach whose change event fired is not announced again, so each photo is attached once", () => {
  const box = appendingUploadBox()
  assert.equal(box.run(watchNativeFileChangeScript(SELECTOR)), true)
  box.cdpSetFiles(["SYN-photo-1.jpg", "SYN-photo-2.jpg"], { fireEvents: true })
  assert.equal(box.run(announceFilesIfSilentScript(SELECTOR)), "native")
  assert.deepEqual(box.attached, ["SYN-photo-1.jpg", "SYN-photo-2.jpg"])
})

test("a page that stops the change event on the input still counts as the attach's own event", () => {
  const box = appendingUploadBox()
  box.input.addEventListener("change", (event) => event.stopImmediatePropagation())
  box.run(watchNativeFileChangeScript(SELECTOR))
  box.cdpSetFiles(["SYN-photo-1.jpg"], { fireEvents: true })
  assert.equal(box.run(announceFilesIfSilentScript(SELECTOR)), "native")
})

test("an attach that fired no change event is announced exactly once", () => {
  const box = appendingUploadBox()
  box.run(watchNativeFileChangeScript(SELECTOR))
  box.cdpSetFiles(["SYN-photo-1.jpg", "SYN-photo-2.jpg"], { fireEvents: false })
  assert.equal(box.run(announceFilesIfSilentScript(SELECTOR)), "dispatched")
  assert.deepEqual(box.attached, ["SYN-photo-1.jpg", "SYN-photo-2.jpg"])
})

test("an input holding no files gets no events, and a missing input is reported", () => {
  const box = appendingUploadBox()
  box.run(watchNativeFileChangeScript(SELECTOR))
  assert.equal(box.run(announceFilesIfSilentScript(SELECTOR)), "empty")
  assert.deepEqual(box.attached, [])
  assert.equal(box.run(watchNativeFileChangeScript("#SYN-missing")), false)
})

test("a watch the adapter never announces (no node, a CDP error) removes itself", async () => {
  const box = appendingUploadBox(10) // happy-dom cuts the 30 s expiry to 10 ms
  box.run(watchNativeFileChangeScript(SELECTOR))
  assert.equal(box.run("typeof window.__returnAppFileWatch"), "object")
  await box.window.happyDOM.waitUntilComplete()
  assert.equal(box.run("'__returnAppFileWatch' in window"), false)
})

// The CDP adapter with its browser calls stubbed: `watch` and `announce` are what the two page scripts return.
function stubbedRunner(watch: unknown, announce: unknown) {
  const runner = new BrowserRunner()
  const sent: string[] = []
  Object.assign(runner, {
    delay: async () => undefined,
    send: async (method: string) => {
      sent.push(method)
      return method === "DOM.getDocument" ? { root: { nodeId: 1 } } : { nodeId: 7 }
    },
    evaluate: async (script: string) => {
      const result = script.includes("__returnAppFileWatch = watch") ? watch : announce
      if (result instanceof Error) throw result
      return result
    },
  })
  return { runner, sent }
}

test("the CDP adapter attaches nothing to an input its watch did not find", async () => {
  const { runner, sent } = stubbedRunner(false, "native")
  assert.equal(await runner.setFileInputFiles(SELECTOR, ["SYN-photo-1.jpg"]), false)
  assert.ok(!sent.includes("DOM.setFileInputFiles"))
})

test("the CDP adapter reports an upload only when the page heard about the files", async () => {
  for (const [announce, expected] of [["native", true], ["dispatched", true], ["empty", false], [new Error("SYN-context-gone"), false]] as const) {
    const { runner } = stubbedRunner(true, announce)
    assert.equal(await runner.setFileInputFiles(SELECTOR, ["SYN-photo-1.jpg"]), expected, `announce=${String(announce)}`)
  }
})

test("neither browser adapter re-fires upload events or calls the page's React onChange itself", () => {
  for (const file of ["src/native-browser-view.ts", "src/browser-runner.ts"]) {
    const source = fs.readFileSync(new URL(file, import.meta.url), "utf8")
    assert.ok(source.includes("watchNativeFileChangeScript(selector)"), `${file} must watch for the attach's change event`)
    assert.ok(source.includes("announceFilesIfSilentScript(selector)"), `${file} must announce files only when that event never came`)
    assert.doesNotMatch(source, /__reactProps|__reactEventHandlers|prototype\.dispatchEvent/, `${file} must not call React handlers directly`)
  }
})
