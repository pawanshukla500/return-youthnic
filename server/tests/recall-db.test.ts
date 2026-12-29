import { after, before, test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync, statSync } from "node:fs"
import { Readable } from "node:stream"
import express from "express"
import pg from "pg"
import * as XLSX from "xlsx"
import { applySchema, connectionSettingsFor, getPool } from "../db.js"
import { ensureReferenceData } from "../reference-data.js"
import { scopeFor } from "../access.js"
import { BULK_HEADERS, DETAIL_HEADERS } from "../recall-parse.js"
import { nextRecallWork, recallLines, recallOverview, reportRecallRun, requestRecallSync } from "../recall.js"
import { boxMediaMeta, receiptView } from "../recall-receive.js"
import { mountRecallRoutes } from "../recall-routes.js"
import { recallSheetPage, SHEET_HEADERS } from "../recall-sheet.js"
import { registerOrUpdateAgent } from "../claim-automation-service.js"

const url = process.env.TEST_DATABASE_URL || ""
const skip = !url || !/test/i.test(new URL(url).pathname) ? "Requires a dedicated TEST_DATABASE_URL" : false
if (!skip) process.env.DATABASE_URL = url

const stamp = Date.now()
const SELLER = `SYN-SELLER-${stamp}`
const uuid = `SYN-RECALL-${stamp}`
const key = "SYN-RECALL-AGENT-KEY-0123456789"
const first = `${stamp}1`
const second = `${stamp}2`
let pool: pg.Pool
let server: ReturnType<express.Express["listen"]>
let base = ""
let flipkart = 0
let actor = 0
const stored: string[] = []
const contents = new Map<string, Buffer>()

before(async () => {
  if (skip) return
  const settings = connectionSettingsFor(url)
  pool = new pg.Pool({ connectionString: settings.connectionString, ssl: settings.ssl })
  await applySchema(pool)
  await ensureReferenceData(pool)
  // The first test expects no earlier run: earlier runs of this file on this database stay, under another adapter name.
  await pool.query("UPDATE recall_sync_runs SET adapter = 'syn_old' WHERE adapter = 'flipkart_fbf' AND seller_id LIKE 'SYN-%'")
  await pool.query("UPDATE recall_orders SET adapter = 'syn_old_' || id WHERE adapter = 'flipkart_fbf' AND source_row->>'Seller Id' LIKE 'SYN-%'")
  // Earlier test files leave desktops that still hold a lease; this file's desktop must be the active one.
  await pool.query("UPDATE claim_automation_agents SET last_heartbeat_at = now() - interval '1 day'")
  await pool.query("UPDATE claim_automation_jobs SET lease_expires_at = now() - interval '1 second' WHERE lease_expires_at > now()")
  flipkart = Number((await pool.query("SELECT id FROM marketplaces WHERE code = 'FLIP'")).rows[0].id)
  actor = Number((await pool.query(`INSERT INTO users (initials,name,email,password_hash,role,sidebar_label,has_all_marketplaces)
    VALUES ('SY','SYN-Recall Admin',$1,'SYN-HASH','Admin','SYN',true) RETURNING id`, [`syn-recall-${stamp}@example.test`])).rows[0].id)
  await registerOrUpdateAgent(pool, { agentUuid: uuid, agentName: "SYN-PC", hostname: "SYN", platform: "win32",
    version: "0.0.0", apiKey: key, registeredByUserId: actor })
  const app = express()
  app.use(express.json())
  // A stand-in session: the header names the role of a signed-in user with every account.
  mountRecallRoutes(app, (req, res, next) => {
    const role = req.header("x-syn-role")
    if (!role) { res.status(401).json({ error: "no session" }); return }
    Object.assign(req, { user: { id: actor, name: "SYN-User", role, scope: scopeFor({ role, hasAllMarketplaces: true, marketplaceIds: [] }) } })
    next()
  }, {
    // Evidence storage without Firebase: the path is remembered, the file's own size is reported.
    configured: () => true,
    upload: async (objectPath, filePath) => {
      stored.push(objectPath)
      contents.set(objectPath, readFileSync(filePath))
      return { url: objectPath, size: statSync(filePath).size }
    },
    open: async (objectPath) => {
      const file = contents.get(objectPath)
      return file ? { status: 200, contentLength: String(file.length), contentRange: null, body: Readable.from([file]) } : null
    },
  })
  server = app.listen(0)
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`
})
after(async () => {
  if (!pool) return
  server.close()
  await getPool().end()
  await pool.end()
})

async function post(path: string, body?: string | Buffer, headers: Record<string, string> = {}) {
  const res = await fetch(`${base}/api/automation/recall/${path}`, {
    method: "POST",
    headers: { "x-agent-uuid": uuid, "x-agent-key": key, ...headers },
    body: body as BodyInit | undefined,
  })
  return { status: res.status, body: await res.json() as any }
}
const json = (path: string, body: unknown) => post(path, JSON.stringify(body), { "content-type": "application/json" })
const csv = (rows: Array<[string, string]>, seller = SELLER) => [BULK_HEADERS.join(","), ...rows.map(([id, status]) =>
  BULK_HEADERS.map((h) => ({ "Recall Id": `SP_${id}`, "Seller Id": seller, "Current Status": status,
    "Last Action Taken On": "2026-12-01T10:00:00.000", "Requested Units": "3", "Recall Creation Date": "2026-12-01 09:00:00" } as Record<string, string>)[h] ?? "").join(","))].join("\n")
const sendBulk = (runId: number, text: string, seller = SELLER) =>
  post(`runs/${runId}/bulk`, text, { "content-type": "text/csv", "x-seller-id": seller, "x-file-name": "SYN-report.csv" })
function workbook(wsns: string[], over: Record<string, string> = {}): Buffer {
  const book = XLSX.utils.book_new()
  const rows = wsns.map((wsn) => DETAIL_HEADERS.map((h) => ({ "Product Name": "SYN-Kurta", "SKU Id": "SYN-SKU_M", WSN: wsn,
    "Requested Quantity": "1", "Dispatched Quantity": "1", "Delivered Quantity": "0", ...over } as Record<string, string>)[h] ?? ""))
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([DETAIL_HEADERS, ...rows]), "Sheet1")
  return XLSX.write(book, { type: "buffer", bookType: "xlsx" }) as Buffer
}
const sendDetail = (runId: number, id: string, file: Buffer) =>
  post(`runs/${runId}/details/${id}`, file, { "content-type": "application/octet-stream" })
const all = () => scopeFor({ role: "Admin", hasAllMarketplaces: true, marketplaceIds: [] })
const none = () => scopeFor({ role: "Scanner", hasAllMarketplaces: false, marketplaceIds: [] })

test("a run collects the report, then each eligible recall once, and closes", { skip }, async () => {
  const work = (await post("next")).body.run
  assert.equal(work.needsBulk, true)
  const report = csv([[first, "COMPLETED"], [second, "PL_DISPATCHED"], [`${stamp}3`, "CANCELLED"]])
  assert.deepEqual((await sendBulk(work.id, report)).body.pending.sort(), [first, second])

  const file = workbook(["SYN-W1", "SYN-W2"])
  assert.deepEqual((await sendDetail(work.id, first, file)).body, { lines: 2, duplicate: false })
  assert.deepEqual((await sendDetail(work.id, first, file)).body, { lines: 2, duplicate: true })
  assert.equal((await sendDetail(work.id, `${stamp}3`, file)).status, 404) // cancelled: not eligible
  assert.equal((await sendDetail(work.id, second, Buffer.from("<html>Login</html>"))).status, 422)

  const batch = await json(`runs/${work.id}/report`, { outcome: "batch", failures: [{ recallKey: second, reason: "SYN-refused" }] })
  assert.deepEqual(batch.body, { status: "partial", remaining: 0 })
  assert.equal((await sendDetail(work.id, second, file)).status, 409) // the run is closed
  assert.deepEqual((await post("next")).body, { run: null }) // done for today

  const overview = await recallOverview(pool, all(), {})
  const run = overview.runs[0]
  assert.deepEqual([run.importedRecalls, run.importedLines, run.eligibleRows, run.bulkRows, run.failed.length], [1, 2, 2, 3, 1])
  const recall = overview.recalls.find((r: any) => r.recallId === `SP_${first}`)
  assert.deepEqual([recall.lines, recall.dispatchedUnits, recall.requestedUnits], [2, 2, 3])
  assert.equal((await recallLines(pool, all(), recall.id)).length, 2)
  assert.equal((await recallOverview(pool, all(), { search: `SP_${first}` })).total, 1)
})

test("the next manual run skips what is imported, retries the failure and follows a status change", { skip }, async () => {
  await requestRecallSync(pool, all(), actor)
  await assert.rejects(requestRecallSync(pool, all(), actor), /already queued/)
  const work = (await post("next")).body.run
  assert.equal(work.needsBulk, true)
  assert.equal((await sendBulk(work.id, csv([[first, "COMPLETED"]], "SYN-OTHER"), "SYN-OTHER")).status, 409)
  const pending = (await sendBulk(work.id, csv([[first, "COMPLETED"], [second, "COMPLETED"]]))).body.pending
  assert.deepEqual(pending, [second])
  assert.equal((await sendDetail(work.id, second, workbook(["SYN-W3"]))).status, 200)
  assert.deepEqual((await json(`runs/${work.id}/report`, { outcome: "batch" })).body, { status: "success", remaining: 0 })
  assert.equal((await recallOverview(pool, all(), {})).runs[0].skippedRecalls, 1)
  const events = await pool.query(
    "SELECT e.status FROM recall_status_events e JOIN recall_orders o ON o.id = e.recall_order_id WHERE o.recall_key = $1 ORDER BY e.id", [second])
  assert.deepEqual(events.rows.map((r) => r.status), ["PL_DISPATCHED", "COMPLETED"])
})

test("a retried run tries the recalls that failed in it again", { skip }, async () => {
  const third = `${stamp}4`
  await requestRecallSync(pool, all(), actor)
  const work = (await post("next")).body.run
  await sendBulk(work.id, csv([[third, "COMPLETED"]]))
  const failures = [{ recallKey: third, reason: "SYN-refused" }]
  await reportRecallRun(pool, { runId: work.id, scope: all(), outcome: "needs_login", failures })
  const agentId = Number((await pool.query("SELECT id FROM claim_automation_agents WHERE agent_uuid = $1", [uuid])).rows[0].id)
  const later = new Date(Date.now() + 2 * 60 * 60_000)
  const retry = (await nextRecallWork(pool, agentId, all(), later)).run
  assert.ok(retry)
  // After 03:00 India time the retry is the next day's new run; either way the failed recall is asked for again.
  const pending = retry.needsBulk ? (await sendBulk(retry.id, csv([[third, "COMPLETED"]]))).body.pending : retry.pending
  assert.ok(pending.includes(third))
  assert.equal((await sendDetail(retry.id, third, workbook(["SYN-W4"]))).status, 200)
  await json(`runs/${retry.id}/report`, { outcome: "batch" })
})

test("an account outside the scope and a wrong agent key see nothing", { skip }, async () => {
  await assert.rejects(recallOverview(pool, none(), {}), /do not have access/)
  await assert.rejects(requestRecallSync(pool, none(), actor), /do not have access/)
  const order = Number((await pool.query("SELECT id FROM recall_orders WHERE marketplace_id = $1 LIMIT 1", [flipkart])).rows[0].id)
  await assert.rejects(recallLines(pool, none(), order), /not found/)
  assert.equal((await post("next", undefined, { "x-agent-key": "SYN-WRONG" })).status, 401)
})

async function web(path: string, body?: unknown, role = "Admin") {
  const res = await fetch(`${base}/api/recall/${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { "x-syn-role": role, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  return { status: res.status, body: await res.json() as any }
}

test("receiving a recall: WSN once, FSN up to the expected quantity, issues, reversal and completion", { skip }, async () => {
  const opened = await web("receive", { code: `sp-${first}` })
  assert.equal(opened.status, 200)
  const id = opened.body.recall.id
  assert.deepEqual([opened.body.totals.expected, opened.body.totals.pending, opened.body.units.length], [2, 2, 0])
  assert.equal((await web("receive", { code: "SYN-NOT-AN-ID" })).status, 400)
  assert.equal((await web("receive", { code: `SP_${stamp}999` })).status, 404)

  let n = 0
  const scan = async (code: string, extra: Record<string, unknown> = {}) =>
    web(`${id}/scan`, { code, clientScanKey: `SYN-KEY-${stamp}-${++n}`, ...extra })
  const one = await scan("syn-w1")
  assert.equal(one.body.result.kind, "counted")
  // The same request sent again saves nothing new; the same WSN scanned again is refused.
  const retried = await web(`${id}/scan`, { code: "SYN-W1", clientScanKey: `SYN-KEY-${stamp}-1` })
  assert.deepEqual([retried.body.result.unitId, retried.body.view.units.length], [one.body.result.unitId, 1])
  assert.equal((await scan("SYN-W1")).body.result.kind, "duplicate")

  assert.equal((await scan("SYN-SKU_M")).body.result.kind, "counted")
  const third = await scan("SYN-SKU_M")
  assert.equal(third.body.result.kind, "extra")
  assert.deepEqual([third.body.view.totals.received, third.body.view.totals.pending, third.body.view.totals.extra], [2, 0, 1])

  const unknown = await scan("SYN-STRANGER")
  assert.deepEqual([unknown.body.result.kind, unknown.body.view.units.length], ["unknown", 3])
  const wrong = await scan("SYN-STRANGER", { unlisted: true })
  const stranger = wrong.body.result.unitId
  assert.equal(wrong.body.view.units.find((u: any) => u.id === stranger).categoryCode, "wrong_product")
  assert.equal((await web(`${id}/units/${stranger}/issue`, { categoryCode: "" })).status, 400)

  const unit = one.body.result.unitId
  assert.equal((await web(`${id}/units/${unit}/issue`, { categoryCode: "missing_component" })).status, 400)
  const part = Number((await pool.query(
    "INSERT INTO missing_component_options (label, category_code, sort_order) VALUES ($1, 'missing_component', 999) RETURNING id", [`SYN-Part-${stamp}`])).rows[0].id)
  const marked = await web(`${id}/units/${unit}/issue`, { categoryCode: "missing_component", subIssueId: part, notes: "SYN-note" })
  assert.deepEqual([marked.body.totals.received, marked.body.totals.missing], [1, 1])
  const ironed = await web(`${id}/units/${unit}/issue`, { categoryCode: "iron_send" })
  assert.deepEqual([ironed.body.totals.received, ironed.body.totals.ironSend, ironed.body.totals.issues], [2, 1, 1])

  await pool.query("UPDATE recall_receipt_units SET received_by = NULL WHERE id = $1", [stranger])
  assert.equal((await web(`${id}/units/${stranger}/remove`, {}, "Scanner")).status, 403)
  assert.equal((await web(`${id}/units/${stranger}/remove`, {})).body.units.length, 3)
  assert.equal(Number((await pool.query("SELECT count(*) FROM recall_receipt_units WHERE recall_order_id = $1", [id])).rows[0].count), 4)

  assert.equal((await web(`${id}/complete`, {}, "Scanner")).status, 403)
  assert.ok((await web(`${id}/complete`, {})).body.recall.closedAt)
  assert.equal((await scan("SYN-W2")).status, 409)
  assert.equal((await web(`${id}/units/${unit}/remove`, {})).status, 409)
  const listed = (await recallOverview(pool, all(), { search: `SP_${first}` })).recalls[0]
  assert.deepEqual([listed.scannedUnits, Boolean(listed.completedAt)], [3, true])
  assert.equal((await web(`${id}/reopen`, {})).body.recall.closedAt, null)

  const own = await scan(`SP_${first}`, { unlisted: true })
  assert.deepEqual([own.body.result, own.body.view.units.length], [{ kind: "other_recall", recallId: id }, 3])

  await pool.query("UPDATE recall_orders SET detail_imported_at = NULL WHERE id = $1", [id])
  assert.equal((await scan("SYN-STRANGER-2", { unlisted: true })).status, 409)

  // A Recall ID scanned while another recall is open points at that recall.
  assert.equal((await scan(`SP_${second}`)).body.result.kind, "other_recall")
  const audit = await pool.query("SELECT DISTINCT action FROM register_audit_log WHERE action LIKE 'recall.%' ORDER BY 1")
  assert.deepEqual(audit.rows.map((r) => r.action), ["recall.completed", "recall.reopened", "recall.unit_issue", "recall.unit_removed"])

  await assert.rejects(receiptView(pool, none(), id), /not found/)
})

test("the sheet register lists each line with its bench result, searched and downloaded in the same order", { skip }, async () => {
  const col = (name: string) => SHEET_HEADERS.indexOf(name)
  const mine = async (search: string) =>
    ((await web(`sheet?search=${search}`)).body.rows as any[][]).filter((r) => r[col("Recall ID")] === `SP_${first}`)
  const rows = (await mine(`SP_${first}`)).sort((a, b) => String(a[col("WSN")]).localeCompare(String(b[col("WSN")])))
  assert.deepEqual(rows.map((r) => [r[col("WSN")], r[col("Delivered Status")], r[col("QC Pass Status")]]),
    [["", "Extra (not expected)", "OK"], ["SYN-W1", "Received", "OK (Iron Send)"], ["SYN-W2", "Received", "OK"]])
  assert.deepEqual([rows[1][col("Date")], rows[1][col("Requested Quantity")], rows[1][col("SKU Id")]], ["2026-12-01 09:00:00", 1, "SYN-SKU_M"])
  assert.match(rows[1][col("Delivered Date")], /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/)
  assert.deepEqual((await mine("syn-w2")).map((r) => r[col("WSN")]), ["SYN-W2"])

  const res = await fetch(`${base}/api/recall/sheet/export?search=SP_${first}`, { headers: { "x-syn-role": "Scanner" } })
  assert.equal(res.status, 200)
  const book = XLSX.read(Buffer.from(await res.arrayBuffer()), { type: "buffer" })
  const file = XLSX.utils.sheet_to_json<unknown[]>(book.Sheets.Flipkart, { header: 1 })
  assert.deepEqual([file[0], file.length], [SHEET_HEADERS, 4])

  assert.equal((await fetch(`${base}/api/recall/sheet/export`)).status, 401)
  assert.deepEqual((await recallSheetPage(pool, none(), "", 1)).rows, [])
})

test("a file collected before Completed is collected once more, and bench scans stay on their lines", { skip }, async () => {
  const [changes, same, late] = [`${stamp}5`, `${stamp}6`, `${stamp}7`]
  const nextRun = async (rows: Array<[string, string]>) => {
    await requestRecallSync(pool, all(), actor)
    const id: number = (await post("next")).body.run.id
    return { id, pending: ((await sendBulk(id, csv(rows))).body.pending as string[]).sort() }
  }
  const close = async (id: number) =>
    assert.deepEqual((await json(`runs/${id}/report`, { outcome: "batch" })).body, { status: "success", remaining: 0 })

  const early = workbook(["SYN-W5"])
  const unchanged = workbook(["SYN-W6"])
  const one = await nextRun([[changes, "PL_DISPATCHED"], [same, "READY_FOR_PICK_UP"], [late, "COMPLETED"]])
  for (const k of one.pending) {
    const file = k === changes ? early : k === same ? unchanged : workbook([`SYN-X${k}`])
    assert.equal((await sendDetail(one.id, k, file)).status, 200)
  }
  await close(one.id)
  const id = (await web("receive", { code: `SP_${changes}` })).body.recall.id
  const scanned = await web(`${id}/scan`, { code: "SYN-W5", clientScanKey: `SYN-KEY-${stamp}-late` })
  const lineId = scanned.body.view.units[0].lineId

  const completed: Array<[string, string]> = [[changes, "COMPLETED"], [same, "COMPLETED"], [late, "COMPLETED"]]
  const two = await nextRun(completed)
  assert.deepEqual(two.pending, [changes, same])
  const overview = await recallOverview(pool, all(), {})
  assert.deepEqual([overview.totals.pending, overview.runs[0].skippedRecalls], [2, 1])
  const later = workbook(["SYN-W5"], { "Delivered Quantity": "1", SPF: "10.5", "Return Reason": "SYN-LATER" })
  assert.equal((await sendDetail(two.id, changes, later)).body.duplicate, false)
  // Flipkart can return the very same file: it still counts as collected again.
  assert.equal((await sendDetail(two.id, same, unchanged)).body.duplicate, true)
  await close(two.id)

  const view = (await web("receive", { code: `SP_${changes}` })).body
  assert.deepEqual([view.lines.map((l: any) => l.id), view.units[0].lineId, view.units[0].scannedLineId], [[lineId], lineId, lineId])
  const row = (await web(`sheet?search=SP_${changes}`)).body.rows[0]
  assert.deepEqual(["Delivered Quantity", "SPF", "Return Reason", "Delivered Status"].map((h) => row[SHEET_HEADERS.indexOf(h)]),
    [1, "10.5", "SYN-LATER", "Received"])

  const three = await nextRun(completed)
  assert.deepEqual(three.pending, [])
  await close(three.id)
})

test("box by box: a box label opens it, items count into it and down the recall's total, files stay with it", { skip }, async () => {
  const recall = `${stamp}9`
  await requestRecallSync(pool, all(), actor)
  const run: number = (await post("next")).body.run.id
  await sendBulk(run, csv([[recall, "COMPLETED"]]))
  // Three units of one FSN, each with its own WSN.
  await sendDetail(run, recall, workbook(["SYN-B1", "SYN-B2", "SYN-B3"], { FSN: "SYN-FSN-BOX" }))
  await json(`runs/${run}/report`, { outcome: "batch" })
  const id = (await web("receive", { code: `SP_${recall}` })).body.recall.id

  assert.equal((await web(`${id}/boxes`, { code: "SYN-B1" })).status, 409) // an item is not a box
  assert.equal((await web(`${id}/boxes`, { code: `SP_${recall}` })).status, 400)
  assert.equal((await web(`${id}/boxes`, { code: `SP_${first}` })).body.result.kind, "other_recall")
  const one = (await web(`${id}/boxes`, { code: "syn-box-1" })).body.result.boxId
  assert.equal((await web(`${id}/boxes`, { code: "SYN-BOX-1" })).body.result.boxId, one)

  let n = 0
  const scan = (code: string, boxId: number | null) => web(`${id}/scan`, { code, boxId, clientScanKey: `SYN-BOXKEY-${stamp}-${++n}` })
  const counted = await scan("SYN-B1", one)
  assert.equal(counted.body.view.units[0].boxId, one)
  assert.deepEqual(counted.body.view.products.map((p: any) => [p.fsn, p.expected, p.scanned, p.remaining]), [["SYN-FSN-BOX", 3, 1, 2]])

  const two = (await web(`${id}/boxes`, { code: "SYN-BOX-2" })).body.result.boxId
  // The first box's label scanned while the second is open goes back to it; nothing is counted.
  assert.deepEqual((await scan("SYN-BOX-1", two)).body.result, { kind: "box", boxId: one })
  assert.equal((await scan("SYN-FSN-BOX", two)).body.view.products[0].remaining, 1)

  const upload = async (boxId: number, bytes: number[], name: string) => {
    const form = new FormData()
    form.append("file", new Blob([new Uint8Array(bytes)]), name)
    const res = await fetch(`${base}/api/recall/${id}/boxes/${boxId}/media`, { method: "POST", headers: { "x-syn-role": "Scanner" }, body: form })
    return { status: res.status, body: await res.json() as any }
  }
  const webm = [0x1a, 0x45, 0xdf, 0xa3, 1, 2, 3, 4]
  const video = await upload(one, webm, "x.bin")
  assert.equal(video.status, 201)
  assert.equal((await upload(one, webm, "again.webm")).body.id, video.body.id) // a resend records nothing twice
  assert.equal((await upload(one, [1, 2, 3, 4], "x.jpg")).status, 400)
  assert.match(stored[0], new RegExp(`^recall-evidence/${flipkart}/${recall}/box-${one}/[0-9a-f]{32}\\.webm$`))

  const boxes = (await web(`${id}/receipt`)).body.boxes
  assert.deepEqual(boxes.map((b: any) => [b.code, b.media.length]), [["SYN-BOX-1", 1], ["SYN-BOX-2", 0]])
  assert.match(boxes[0].media[0].filename, new RegExp(`^SP_${recall}_SYN-BOX-1_\\d{8}-\\d{6}\\.webm$`))
  await assert.rejects(boxMediaMeta(pool, none(), video.body.id), /not found/i)
  assert.equal((await upload(one, [0xff, 0xd8, 0xff, 0xe1], "photo.jpg")).status, 201)
  const zip = (boxId: number) => fetch(`${base}/api/recall/${id}/boxes/${boxId}/zip`, { headers: { "x-syn-role": "Scanner" } })
  const archive = await zip(one)
  assert.equal(archive.status, 200)
  assert.match(archive.headers.get("content-disposition") ?? "", new RegExp(`filename="SP_${recall}_SYN-BOX-1\\.zip"`))
  const bytes = Buffer.from(await archive.arrayBuffer())
  assert.equal(bytes.readUInt32LE(0), 0x04034b50)
  assert.ok(bytes.includes(`1_${boxes[0].media[0].filename}`), "the box's video is in the ZIP")
  assert.ok(bytes.includes(`2_SP_${recall}_SYN-BOX-1_`), "and its photo")
  assert.equal((await zip(two)).status, 404) // nothing in that box yet
  // A file storage has lost fails the download: never a short ZIP that looks complete.
  const lose = async (path: string, check: () => Promise<unknown>) => {
    const kept = contents.get(path)!
    contents.delete(path)
    await check()
    contents.set(path, kept)
  }
  await lose(stored.at(-1)!, () => assert.rejects(zip(one).then((r) => r.arrayBuffer()))) // the second file: cut off
  await lose(stored[0], async () => {
    const failed = await zip(one) // the first file: nothing sent yet, so an ordinary error
    assert.deepEqual([failed.status, failed.headers.get("content-disposition")], [500, null])
  })
  const sheet = (await web(`sheet?search=SP_${recall}`)).body.rows as any[][]
  assert.deepEqual(sheet.map((r) => r.at(-1)).sort(), ["", "SYN-BOX-1", "SYN-BOX-2"])

  // Only an empty box can be removed; a box with a scan or a file stays.
  assert.equal((await web(`${id}/boxes/${one}/remove`, {})).status, 409)
  const junk = (await web(`${id}/boxes`, { code: "SYN-JUNK" })).body.result.boxId
  assert.equal((await web(`${id}/boxes/${junk}/remove`, {})).body.boxes.length, 2)
  assert.equal((await scan("SYN-B2", junk)).status, 409)

  // Completed: no new box and no scan, but a recording that finishes late is still kept.
  await web(`${id}/complete`, {})
  assert.equal((await web(`${id}/boxes`, { code: "SYN-BOX-3" })).status, 409)
  assert.equal((await upload(two, [0xff, 0xd8, 0xff, 0xe0], "late.jpg")).status, 201)
})
