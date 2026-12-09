import { afterEach, beforeEach, describe, it, mock } from "node:test"
import assert from "node:assert/strict"
import { copySecretToClipboard, SECRET_CLIPBOARD_MS, type ClipboardLike } from "./secret-clipboard.js"

function fakeClipboard(): ClipboardLike & { value: string; clears: number } {
  return {
    value: "",
    clears: 0,
    async writeText(text) {
      this.value = text
    },
    async readText() {
      return this.value
    },
    clear() {
      this.value = ""
      this.clears += 1
    },
  }
}

/** Runs the timer's pending readText().then() (setImmediate is not mocked). */
const settle = () => new Promise((resolve) => setImmediate(resolve))

describe("copySecretToClipboard", () => {
  beforeEach(() => mock.timers.enable({ apis: ["setTimeout"] }))
  afterEach(() => mock.timers.reset())

  it("clears the copied password a minute later while it is still on the clipboard", async () => {
    const clipboard = fakeClipboard()
    assert.equal(await copySecretToClipboard(clipboard, "SYN-pass"), true)
    assert.equal(clipboard.value, "SYN-pass")
    mock.timers.tick(SECRET_CLIPBOARD_MS - 1)
    await settle()
    assert.equal(clipboard.value, "SYN-pass")
    mock.timers.tick(1)
    await settle()
    assert.equal(clipboard.value, "")
    assert.equal(clipboard.clears, 1)
  })

  it("leaves a value the operator copied since alone", async () => {
    const clipboard = fakeClipboard()
    await copySecretToClipboard(clipboard, "SYN-pass")
    await clipboard.writeText("SYN-awb-123")
    mock.timers.tick(SECRET_CLIPBOARD_MS)
    await settle()
    assert.equal(clipboard.value, "SYN-awb-123")
    assert.equal(clipboard.clears, 0)
  })

  it("restarts the timer on a newer copy and clears once", async () => {
    const clipboard = fakeClipboard()
    await copySecretToClipboard(clipboard, "SYN-pass-a")
    mock.timers.tick(SECRET_CLIPBOARD_MS - 10)
    await copySecretToClipboard(clipboard, "SYN-pass-b")
    mock.timers.tick(10)
    await settle()
    assert.equal(clipboard.value, "SYN-pass-b", "the first timer no longer runs")
    mock.timers.tick(SECRET_CLIPBOARD_MS)
    await settle()
    assert.equal(clipboard.value, "")
    assert.equal(clipboard.clears, 1)
  })

  it("refuses anything but a non-empty string of sane length and leaves the clipboard untouched", async () => {
    const clipboard = fakeClipboard()
    await clipboard.writeText("SYN-keep")
    for (const bad of [undefined, null, 42, "", "x".repeat(1025), { text: "SYN-pass" }]) {
      assert.equal(await copySecretToClipboard(clipboard, bad), false)
    }
    assert.equal(clipboard.value, "SYN-keep")
  })

  it("rejects when the clipboard write fails, so the dialog says the copy failed", async () => {
    const clipboard = fakeClipboard()
    clipboard.writeText = async () => {
      throw new Error("SYN-clipboard-busy")
    }
    await assert.rejects(copySecretToClipboard(clipboard, "SYN-pass"), /SYN-clipboard-busy/)
  })
})
