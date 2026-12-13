import { after, afterEach, beforeEach, describe, it } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

// Registration saves the issued key under AGENT_DATA_DIR: keep it in a temp folder, never the real profile.
process.env.AGENT_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "SYN-agent-client-"))

const { AgentBackendClient, evidenceDownloadTimeoutMs, scrubLocalPaths, setHeartbeatJob } = await import("./src/agent-client.ts")
const { markPanelResult, resetPanelRuntime } = await import("./src/panel-queue.ts")
const { recordSessionCheck, supplierSessionDir, writeSessionMarker } = await import("./src/supplier-session.ts")
const { resolveBrowserAdapterKind } = await import("./src/browser-adapter.ts")

type Call = { url: string; method: string; headers: Record<string, string>; body: any; signal?: AbortSignal | null }
const realFetch = globalThis.fetch
let calls: Call[] = []

/** Answers each request with the first matching route; a thrown Error stands for a network failure. */
function serve(routes: Array<[RegExp, (call: Call) => Response | Error]>): void {
  globalThis.fetch = (async (input: string | URL, init: RequestInit = {}) => {
    const call: Call = {
      url: String(input),
      method: String(init.method || "GET"),
      headers: Object.fromEntries(new Headers(init.headers).entries()),
      body: typeof init.body === "string" ? JSON.parse(init.body) : null,
      signal: init.signal ?? null,
    }
    calls.push(call)
    const route = routes.find(([pattern]) => pattern.test(call.url))
    const answer = route ? route[1](call) : new Response("SYN-not-found", { status: 404 })
    if (answer instanceof Error) throw answer
    return answer
  }) as typeof fetch
}

const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "SYN-agent-client-work-"))
after(() => {
  for (const dir of [workDir, String(process.env.AGENT_DATA_DIR)]) fs.rmSync(dir, { recursive: true, force: true })
})

const client = () =>
  new AgentBackendClient({
    agentUuid: "SYN-agent",
    agentName: "SYN-agent",
    backendUrl: "http://127.0.0.1:1",
    apiKey: "SYN-key",
    pollIntervalMs: 1000,
    heartbeatIntervalMs: 1000,
    followUpCheckIntervalMs: 1000,
    browserMode: "headless",
    browserPath: "",
    userDataDir: path.join(workDir, "browser-profiles"),
    workDir,
    logLevel: "error",
  })
const registered = (): [RegExp, () => Response] => [/\/agent\/register$/, () => Response.json({ agentId: 1, apiKey: "SYN-key", authorized: true })]

beforeEach(() => {
  calls = []
  resetPanelRuntime()
  setHeartbeatJob(null)
})
afterEach(() => {
  globalThis.fetch = realFetch
})

describe("heartbeat (contract C1)", () => {
  it("sends the job being filed, every panel without its folder, and the build", async () => {
    serve([registered(), [/\/agent\/heartbeat$/, () => Response.json({ ok: true })]])
    markPanelResult("flipkart", "failed", "ENOENT: open 'C:\\Users\\SYN\\evidence-cache\\claim-9\\photo.jpg'")
    const agent = client()
    setHeartbeatJob({ activeJobId: 7, marketplace: "Flipkart" })
    await agent.sendHeartbeat("busy")
    const busy = calls.find((call) => call.url.endsWith("/heartbeat"))!.body.currentTaskInfo
    assert.equal(busy.status, "busy")
    assert.equal(busy.activeJobId, 7)
    assert.equal(busy.marketplace, "Flipkart")
    assert.equal(typeof busy.version, "string")
    assert.equal(busy.panels.length, 6)
    assert.deepEqual(Object.keys(busy.panels[0]).sort(), ["automated", "consecutiveErrors", "key", "lastResult", "lastResultAt", "name", "reloginRequired", "sessionCheckedAt", "sessionSavedAt", "sessionValid", "state"])
    const flipkart = busy.panels.find((panel: { key: string }) => panel.key === "flipkart")
    assert.equal(flipkart.lastResult, "ENOENT: open '[local path]'")
    assert.equal(flipkart.consecutiveErrors, 1)
    assert.equal(JSON.stringify(busy).includes(workDir), false, "no local folder leaves this PC")

    calls = []
    setHeartbeatJob(null)
    await agent.sendHeartbeat("online", { uptime: 5 })
    const idle = calls.find((call) => call.url.endsWith("/heartbeat"))!.body.currentTaskInfo
    assert.equal(idle.status, "idle")
    assert.equal(idle.uptime, 5)
    assert.equal("activeJobId" in idle, false)
    assert.equal("marketplace" in idle, false)
  })

  it("sends what the last session check found, and null for a panel never checked", async () => {
    serve([registered(), [/\/agent\/heartbeat$/, () => Response.json({ ok: true })]])
    const amazonDir = supplierSessionDir(path.join(workDir, "browser-profiles"), "Amazon", resolveBrowserAdapterKind())
    writeSessionMarker(amazonDir, "Amazon")
    recordSessionCheck(amazonDir, false)
    await client().sendHeartbeat("online")
    const panels = calls.find((call) => call.url.endsWith("/heartbeat"))!.body.currentTaskInfo.panels
    const amazon = panels.find((panel: { key: string }) => panel.key === "amazon")
    assert.equal(amazon.sessionValid, false, "the web chip turns Signed out from this")
    assert.match(amazon.sessionCheckedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/)
    const ajio = panels.find((panel: { key: string }) => panel.key === "ajio")
    assert.equal(ajio.sessionValid, null)
    assert.equal(ajio.sessionCheckedAt, null)
    fs.rmSync(amazonDir, { recursive: true, force: true })
  })

  it("reports a failed job poll as lastError until a poll gets through", async () => {
    let pollStatus = 503
    serve([
      registered(),
      [/\/agent\/heartbeat$/, () => Response.json({ ok: true })],
      [/\/agent\/poll\?/, () => (pollStatus === 200 ? Response.json({ hasJob: false }) : new Response("SYN-down", { status: pollStatus }))],
    ])
    const agent = client()
    await agent.pollJob()
    await agent.sendHeartbeat("online")
    const failed = calls.filter((call) => call.url.endsWith("/heartbeat")).at(-1)!.body.currentTaskInfo
    assert.match(failed.lastError.message, /HTTP 503/)
    assert.ok(!Number.isNaN(Date.parse(failed.lastError.at)))

    pollStatus = 200
    await agent.pollJob()
    await agent.sendHeartbeat("online")
    assert.equal("lastError" in calls.filter((call) => call.url.endsWith("/heartbeat")).at(-1)!.body.currentTaskInfo, false)
  })

  it("replaces local paths only where a path starts, never inside a web address", () => {
    assert.equal(scrubLocalPaths("Saved /home/syn/.taskflow-claim-agent/x.png and \\\\pc\\share\\y"), "Saved [local path] and [local path]")
    assert.equal(scrubLocalPaths("Filed · ref SYN-123 at https://seller.flipkart.com/tmp/spf"), "Filed · ref SYN-123 at https://seller.flipkart.com/tmp/spf")
  })

  it("replaces a path with a space in the Windows profile folder whole, quoted or in the home folder", () => {
    const spaced = "C:\\Users\\SYN User\\.taskflow-claim-agent\\work\\claim-9\\photo.jpg"
    assert.equal(scrubLocalPaths(`ENOENT: no such file or directory, open '${spaced}'`), "ENOENT: no such file or directory, open '[local path]'")
    const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE }
    process.env.HOME = process.env.USERPROFILE = "C:\\Users\\SYN User"
    try {
      assert.equal(scrubLocalPaths(`stat ${spaced} failed`), "stat [local path] failed")
    } finally {
      for (const [key, value] of Object.entries(saved)) value === undefined ? delete process.env[key] : (process.env[key] = value)
    }
  })
})

describe("evidence download (contract C4)", () => {
  const file = { id: 11, fieldKey: "photo", fieldType: "image", originalFilename: "SYN-photo.jpg", mimeType: "image/jpeg", sizeBytes: 9, contentHash: "", storageObjectPath: "SYN" }

  it("uses the agent's route for the leased job", async () => {
    serve([[/\/api\/automation\/jobs\/5\/media\/11$/, () => new Response("SYN-bytes")]])
    const saved = await client().downloadEvidenceFiles(91, [file], 5)
    assert.equal(fs.readFileSync(saved.get("photo")![0], "utf8"), "SYN-bytes")
    assert.equal(calls.length, 1)
    assert.equal(calls[0].headers["x-agent-key"], "SYN-key")
  })

  it("falls back to the operator route when the server has no agent route", async () => {
    serve([
      [/\/api\/automation\/jobs\/5\/media\/11$/, () => new Response("SYN-none", { status: 404 })],
      [/\/api\/claims\/92\/media\/11$/, () => new Response("SYN-bytes")],
    ])
    const saved = await client().downloadEvidenceFiles(92, [file], 5)
    assert.equal(fs.readFileSync(saved.get("photo")![0], "utf8"), "SYN-bytes")
    assert.deepEqual(calls.map((call) => new URL(call.url).pathname), ["/api/automation/jobs/5/media/11", "/api/claims/92/media/11"])
  })

  it("gives both routes one deadline, so a slow 404 cannot double the time a file may take", async () => {
    serve([
      [/\/api\/automation\/jobs\/5\/media\/11$/, () => new Response("SYN-none", { status: 404 })],
      [/\/api\/claims\/93\/media\/11$/, () => new Response("SYN-bytes")],
    ])
    await client().downloadEvidenceFiles(93, [file], 5)
    assert.equal(calls.length, 2)
    assert.ok(calls[0].signal, "the download has a time limit")
    assert.equal(calls[1].signal, calls[0].signal, "the fallback shares the first route's deadline")
  })
})

describe("completeJob", () => {
  const ticket = { marketplaceClaimId: "SYN-TICKET-1" }

  it("tries again after a network error or a 5xx, sending the same ticket", async () => {
    const answers: Array<Response | Error> = [new Error("SYN network down"), new Response("SYN", { status: 502 }), Response.json({ ok: true })]
    serve([[/\/complete$/, () => answers.shift()!]])
    await client().completeJob(5, ticket, [0, 0, 0])
    assert.equal(calls.length, 3)
    assert.ok(calls.every((call) => call.body.marketplaceClaimId === "SYN-TICKET-1"))
  })

  it("gives up after three retries, and at once on a 4xx", async () => {
    serve([[/\/complete$/, () => new Response("SYN", { status: 503 })]])
    await assert.rejects(client().completeJob(5, ticket, [0, 0, 0]), /HTTP 503/)
    assert.equal(calls.length, 4)

    calls = []
    serve([[/\/complete$/, () => new Response("SYN", { status: 409 })]])
    await assert.rejects(client().completeJob(5, ticket, [0, 0, 0]), /HTTP 409/)
    assert.equal(calls.length, 1)
  })
})

describe("evidence download time limit", () => {
  it("is 90 s for a photo, grows with a video's size and stays inside the job lease", () => {
    assert.equal(evidenceDownloadTimeoutMs(0), 90_000)
    assert.equal(evidenceDownloadTimeoutMs(320_788), 90_642, "a 0.3 MB photo: about 90 s")
    assert.equal(evidenceDownloadTimeoutMs(19_120_625), 128_242, "claim 824's 19 MB video: about 2 minutes")
    assert.equal(evidenceDownloadTimeoutMs(200 * 1024 * 1024), 509_431, "a 200 MB video: about 8.5 minutes")
    assert.equal(evidenceDownloadTimeoutMs(2 * 1024 * 1024 * 1024), 600_000, "never past 10 minutes")
  })
})

describe("evidence prune", () => {
  it("removes a day-old claim folder and a day-old ticket-check folder, and keeps a fresh one", async () => {
    const make = (name: string, hoursOld: number) => {
      const dir = path.join(workDir, name)
      fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(path.join(dir, "SYN.jpg"), "SYN")
      const when = new Date(Date.now() - hoursOld * 60 * 60_000)
      fs.utimesSync(dir, when, when)
      return dir
    }
    const oldClaim = make("claim-990001", 30)
    const oldCheck = make("follow-up-990002", 30)
    const freshClaim = make("claim-990003", 1)
    await client().pruneOldEvidenceFiles()
    assert.equal(fs.existsSync(oldClaim), false, "a day-old claim folder goes")
    assert.equal(fs.existsSync(oldCheck), false, "a day-old ticket-check folder goes")
    assert.equal(fs.existsSync(freshClaim), true, "a running claim's folder stays")
  })
})
