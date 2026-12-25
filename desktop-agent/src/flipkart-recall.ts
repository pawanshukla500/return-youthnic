// Flipkart FBF recall collection (docs/RECALL.md). It only downloads Flipkart's own recall reports, with the signed-in
// Flipkart panel's session, and hands the files to the server unchanged. It never creates a recall or requests a report.

import type { SupplierBrowserApi } from "./browser-adapter.js"

export const FLIPKART_RECALL_PAGE_URL = "https://seller.flipkart.com/index.html#dashboard/fa/newRecall?state=COMPLETED"
const BULK_PATH = "/napi/fbf/recall/downloadRecallV2Report"
const DETAIL_PATH = "/napi/inventory-rest/recall/bulk/download"
/** Between two detail files, so Flipkart sees an unhurried reader. */
const DETAIL_GAP_MS = 3_000
/** Waits before a rate-limited or failed download is tried again. */
const RETRY_DELAYS_MS = [5_000, 20_000]
/** This many recalls failing in a row means the portal or the report layout is the problem, not one recall. */
const FAILURES_IN_A_ROW = 3

export type RecallWork = { id: number; needsBulk: boolean; pending: string[] }
export type RecallFailure = { recallKey: string; reason: string }
export type RecallOutcome = "batch" | "needs_login" | "failed"

/** The server refused what was sent (a wrong or changed report): a failure to record, not one to retry at once. */
export class RecallRejected extends Error {}

export type RecallApi = {
  /** Returns the recalls still waiting for a detail file. */
  bulk(runId: number, csv: string, sellerId: string): Promise<string[]>
  detail(runId: number, key: string, file: Buffer): Promise<void>
  /** Returns how many recalls are still waiting. */
  report(runId: number, outcome: RecallOutcome, error: string, failures: RecallFailure[]): Promise<number>
}

type PageDownload =
  | { kind: "ok"; sellerId: string; disposition: string; data: string }
  | { kind: "signed_out" }
  | { kind: "error"; reason: string; retry: boolean }

type Download =
  | { kind: "ok"; sellerId: string; disposition: string; file: Buffer }
  | Exclude<PageDownload, { kind: "ok" }>

/** Time to the next 03:00 India time (21:30 UTC) and a minute more, so a turn starts then and the server agrees it is due. */
export function msUntilRecallStart(now: Date): number {
  const next = new Date(now)
  next.setUTCHours(21, 31, 0, 0)
  if (next <= now) next.setUTCDate(next.getUTCDate() + 1)
  return next.getTime() - now.getTime()
}

/** A GET made by the panel's own page, so it carries the panel's cookies and nothing has to leave the browser. */
export function downloadScript(path: string, params: Record<string, string>): string {
  return `(async () => {
    const seller = /(?:^|;\\s*)sellerId=([^;]+)/.exec(document.cookie)
    if (location.hostname !== "seller.flipkart.com" || !seller) return { kind: "signed_out" }
    const sellerId = decodeURIComponent(seller[1])
    try {
      const query = new URLSearchParams({ ...${JSON.stringify(params)}, sellerId })
      const res = await fetch(${JSON.stringify(path)} + "?" + query, { credentials: "include", redirect: "manual", signal: AbortSignal.timeout(45000) })
      if (res.type === "opaqueredirect" || res.status === 401 || res.status === 403) return { kind: "signed_out" }
      if (!res.ok) return { kind: "error", reason: "Flipkart answered HTTP " + res.status + ".", retry: res.status === 429 || res.status >= 500 }
      const bytes = new Uint8Array(await res.arrayBuffer())
      let binary = ""
      for (let i = 0; i < bytes.length; i += 32768) binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 32768))
      return { kind: "ok", sellerId, disposition: res.headers.get("content-disposition") || "", data: btoa(binary) }
    } catch {
      return { kind: "error", reason: "The download did not finish.", retry: true }
    }
  })()`
}

async function download(browser: SupplierBrowserApi, path: string, params: Record<string, string>): Promise<Download> {
  for (let attempt = 0; ; attempt++) {
    const read = await browser.evaluate<PageDownload | undefined>(downloadScript(path, params), 60_000).catch(() => undefined)
    let result: Download = read?.kind === "ok"
      ? { kind: "ok", sellerId: read.sellerId, disposition: read.disposition, file: Buffer.from(read.data, "base64") }
      : read ?? { kind: "error", reason: "The Flipkart page did not answer.", retry: true }
    if (result.kind === "ok") {
      // A web page where a report belongs is the sign-in page, whatever status it came with.
      if (result.file.subarray(0, 512).toString("utf8").trimStart().startsWith("<")) result = { kind: "signed_out" }
      else if (!result.file.length) result = { kind: "error", reason: "Flipkart sent an empty file.", retry: true }
    }
    if (result.kind !== "error" || !result.retry || attempt >= RETRY_DELAYS_MS.length) return result
    await browser.delay(RETRY_DELAYS_MS[attempt])
  }
}

/**
 * One turn of a recall run: the bulk report when the run still needs it, then the detail files the server asked for.
 * `signIn` is tried once if Flipkart turns out to be signed out. A server that cannot be reached throws; the run stays
 * open and a later turn carries on.
 */
export async function collectRecalls(input: {
  work: RecallWork
  browser: SupplierBrowserApi
  api: RecallApi
  signIn: () => Promise<boolean>
  /** True once the engine's watchdog has given up on this turn. */
  abandoned: () => boolean
}): Promise<{ outcome: RecallOutcome | "abandoned"; remaining: number; failures: number }> {
  const { work, browser, api } = input
  const failures: RecallFailure[] = []
  const finish = async (outcome: RecallOutcome, error = "") => ({
    outcome,
    remaining: await api.report(work.id, outcome, error, failures),
    failures: failures.length,
  })
  const signedOut = "Flipkart is signed out. Sign in on the Flipkart tab."
  const openPage = async () => {
    await browser.navigate(FLIPKART_RECALL_PAGE_URL)
    await browser.delay(3_000)
  }

  // A page already on the seller panel is used as it is, so a person working there is not moved.
  const host = await browser.evaluate<string>("location.hostname").catch(() => "")
  if (host !== "seller.flipkart.com") await openPage()

  let triedSignIn = false
  const get = async (path: string, params: Record<string, string>): Promise<Download> => {
    const first = await download(browser, path, params)
    if (first.kind !== "signed_out" || triedSignIn) return first
    triedSignIn = true
    if (!(await input.signIn())) return first
    await openPage()
    return download(browser, path, params)
  }

  let pending = work.pending
  if (work.needsBulk) {
    const bulk = await get(BULK_PATH, {})
    if (bulk.kind === "signed_out") return finish("needs_login", signedOut)
    if (bulk.kind === "error") return finish("failed", bulk.reason)
    try {
      pending = await api.bulk(work.id, bulk.file.toString("utf8"), bulk.sellerId)
    } catch (error) {
      if (!(error instanceof RecallRejected)) throw error
      return finish("failed", error.message)
    }
  }

  let inARow = 0
  for (const key of pending) {
    await browser.delay(DETAIL_GAP_MS)
    if (input.abandoned()) return { outcome: "abandoned", remaining: pending.length, failures: failures.length }
    const file = await get(DETAIL_PATH, { seller_return_id: key })
    if (file.kind === "signed_out") return finish("needs_login", signedOut)
    let reason = file.kind === "error" ? file.reason : ""
    if (file.kind === "ok") {
      const name = /filename\*?="?([^";]+)/i.exec(file.disposition)?.[1] ?? ""
      if (name && !name.includes(key)) reason = "Flipkart sent the file of another recall."
      else {
        try {
          await api.detail(work.id, key, file.file)
        } catch (error) {
          if (!(error instanceof RecallRejected)) throw error
          reason = error.message
        }
      }
    }
    if (!reason) {
      inARow = 0
      continue
    }
    failures.push({ recallKey: key, reason })
    if (++inARow >= FAILURES_IN_A_ROW) return finish("failed", reason)
  }
  return finish("batch")
}
