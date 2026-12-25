// The recall collector against a fake Flipkart page and a fake server. Synthetic SYN- data only.

import assert from "node:assert/strict"
import test from "node:test"
import vm from "node:vm"
import type { SupplierBrowserApi } from "./src/browser-adapter.js"
import {
  collectRecalls, downloadScript, msUntilRecallStart, RecallRejected, type RecallApi, type RecallWork,
} from "./src/flipkart-recall.js"

type Page = (path: string, key: string) => unknown

const ok = (text: string, disposition = "") => ({ kind: "ok", sellerId: "SYN-SELLER", disposition, data: Buffer.from(text).toString("base64") })
const file = (key: string) => ok("SYN-XLSX", `attachment; filename=${key}.xlsx`)
const answers: Page = (path, key) => (path.endsWith("downloadRecallV2Report") ? ok("SYN-CSV") : file(key))

function setup(page: Page, options: { work?: Partial<RecallWork>; host?: string; signIn?: () => boolean; api?: Partial<RecallApi> } = {}) {
  const log: string[] = []
  const reports: Array<{ outcome: string; error: string; failures: Array<{ recallKey: string; reason: string }> }> = []
  const browser = {
    evaluate: async (script: string) => {
      if (script === "location.hostname") return options.host ?? "seller.flipkart.com"
      const path = /fetch\("([^"]+)"/.exec(script)![1]
      const key = /"seller_return_id":"(\d+)"/.exec(script)?.[1] ?? ""
      log.push(key || "bulk")
      return page(path, key)
    },
    navigate: async () => void log.push("navigate"),
    delay: async () => undefined,
  } as unknown as SupplierBrowserApi
  const api: RecallApi = {
    bulk: async () => ["900001", "900002"],
    detail: async (_run, key) => void log.push(`sent ${key}`),
    report: async (_run, outcome, error, failures) => {
      reports.push({ outcome, error, failures })
      return 0
    },
    ...options.api,
  }
  const run = () =>
    collectRecalls({
      work: { id: 1, needsBulk: true, pending: [], ...options.work },
      browser,
      api,
      signIn: async () => options.signIn?.() ?? false,
      abandoned: () => false,
    })
  return { run, log, reports }
}

test("downloads the bulk report, then each recall the server asks for", async () => {
  const { run, log, reports } = setup(answers)
  assert.equal((await run()).outcome, "batch")
  assert.deepEqual(log, ["bulk", "900001", "sent 900001", "900002", "sent 900002"])
  assert.deepEqual(reports, [{ outcome: "batch", error: "", failures: [] }])
})

test("a continued run skips the bulk report, and opens the recall page only from somewhere else", async () => {
  const { run, log } = setup(answers, { work: { needsBulk: false, pending: ["900003"] }, host: "" })
  await run()
  assert.deepEqual(log, ["navigate", "900003", "sent 900003"])
})

test("a signed-out panel is signed in once, then the download is tried again", async () => {
  let signedIn = false
  const { run, log } = setup((path, key) => (signedIn ? answers(path, key) : { kind: "signed_out" }), {
    signIn: () => (signedIn = true),
  })
  assert.equal((await run()).outcome, "batch")
  assert.deepEqual(log.slice(0, 3), ["bulk", "navigate", "bulk"])
})

test("signed out with no way in stops the run, and a web page is never taken for a report", async () => {
  for (const answer of [{ kind: "signed_out" }, ok("  <!doctype html><title>SYN login</title>")]) {
    const { run, log, reports } = setup(() => answer)
    assert.equal((await run()).outcome, "needs_login")
    assert.deepEqual(log, ["bulk"])
    assert.equal(reports[0].outcome, "needs_login")
  }
})

test("a rate limit is waited out", async () => {
  let asked = 0
  const { run } = setup((path, key) => (++asked === 1 ? { kind: "error", reason: "SYN 429", retry: true } : answers(path, key)))
  assert.equal((await run()).failures, 0)
  assert.equal(asked, 4)
})

test("one bad recall is recorded and the rest still download", async () => {
  const { run, log, reports } = setup((path, key) => (key === "900001" ? file("111111") : answers(path, key)))
  await run()
  assert.ok(!log.includes("sent 900001"))
  assert.ok(log.includes("sent 900002"))
  assert.equal(reports[0].outcome, "batch")
  assert.deepEqual(reports[0].failures, [{ recallKey: "900001", reason: "Flipkart sent the file of another recall." }])
})

test("three failures in a row stop the run", async () => {
  const { run, log, reports } = setup(answers, {
    work: { needsBulk: false, pending: ["1", "2", "3", "4"] },
    api: {
      detail: async () => {
        throw new RecallRejected("SYN bad columns")
      },
    },
  })
  assert.equal((await run()).outcome, "failed")
  assert.deepEqual(log, ["1", "2", "3"])
  assert.equal(reports[0].failures.length, 3)
})

test("a refused bulk report fails the run; an unreachable server leaves it open", async () => {
  const refused = setup(answers, {
    api: {
      bulk: async () => {
        throw new RecallRejected("SYN another seller")
      },
    },
  })
  assert.equal((await refused.run()).outcome, "failed")
  assert.equal(refused.reports[0].error, "SYN another seller")
  const down = setup(answers, {
    api: {
      bulk: async () => {
        throw new Error("SYN offline")
      },
    },
  })
  await assert.rejects(down.run(), /SYN offline/)
  assert.equal(down.reports.length, 0)
})

test("the in-page download sends the panel's cookies, follows no redirect and reads the seller from the page", async () => {
  const run = async (cookie: string, response: Record<string, unknown>) => {
    const calls: Array<[string, RequestInit]> = []
    const result = await vm.runInNewContext(downloadScript("/SYN/path", { seller_return_id: "7" }), {
      document: { cookie },
      location: { hostname: "seller.flipkart.com" },
      URLSearchParams,
      Uint8Array,
      AbortSignal,
      btoa,
      fetch: async (url: string, init: RequestInit) => {
        calls.push([url, init])
        return response
      },
    })
    return { result: { ...result }, calls }
  }
  const good = await run("a=1; sellerId=SYN-SELLER", {
    ok: true,
    status: 200,
    type: "basic",
    headers: { get: () => null },
    arrayBuffer: async () => new TextEncoder().encode("SYN").buffer,
  })
  assert.equal(good.result.data, Buffer.from("SYN").toString("base64"))
  assert.equal(good.calls[0][0], "/SYN/path?seller_return_id=7&sellerId=SYN-SELLER")
  assert.equal(good.calls[0][1].credentials, "include")
  assert.equal(good.calls[0][1].redirect, "manual")
  assert.equal((await run("", {})).result.kind, "signed_out")
  assert.equal((await run("sellerId=SYN-SELLER", { type: "opaqueredirect", status: 0 })).result.kind, "signed_out")
  assert.equal((await run("sellerId=SYN-SELLER", { type: "basic", status: 429, ok: false })).result.retry, true)
})

test("the next turn is never later than 03:01 India time", () => {
  assert.equal(msUntilRecallStart(new Date("2026-01-10T21:00:00Z")), 31 * 60_000)
  assert.equal(msUntilRecallStart(new Date("2026-01-10T21:31:00Z")), 24 * 60 * 60_000)
})
