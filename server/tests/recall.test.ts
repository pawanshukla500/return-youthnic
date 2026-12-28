import { test } from "node:test"
import assert from "node:assert/strict"
import * as XLSX from "xlsx"
import {
  BULK_HEADERS, DETAIL_HEADERS, identifyLines, nextRecallStep, parseBulkReport, parseDetailWorkbook, parseFlipkartDate,
  recallDayStart, recallKey,
} from "../recall-parse.js"
import { allocate, matchCode, productProgress, receiptTotals } from "../recall-receive.js"
import { recallRows, SHEET_HEADERS } from "../recall-sheet.js"

const SELLER = "SYN-SELLER"
const cell = (value: string) => `"${value.replaceAll('"', '""')}"`
function bulk(rows: Array<Record<string, string>>, headers = BULK_HEADERS): string {
  const base = { "Recall Id": "SP_1001", "Seller Id": SELLER, "Current Status": "COMPLETED", "Warehouse Id": "SYN-WH",
    "Destination Address": "SYN-ADDRESS, line 2", "Last Action Taken On": "2026-12-01T10:20:30.123",
    "Recall Creation Date": "2026-11-20 09:00:00.0", "Requested Units": "4" }
  return [headers, ...rows.map((row) => headers.map((h) => ({ ...base, ...row } as Record<string, string>)[h] ?? ""))]
    .map((line) => line.map(cell).join(",")).join("\r\n")
}
const line = (over: Record<string, string> = {}) => ({ "Product Name": "SYN-Kurta", FSN: "SYN-FSN", "Listing ID": "SYN-LISTING",
  "SKU Id": "SYN-SKU_M", "Requested Quantity": "1", "Dispatched Quantity": "1", "Delivered Quantity": "0", ...over })
function workbook(rows: Array<Record<string, string>>, headers = DETAIL_HEADERS): Buffer {
  const book = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([headers, ...rows.map((r) => headers.map((h) => r[h] ?? ""))]), "Sheet1")
  return XLSX.write(book, { type: "buffer", bookType: "xlsx", bookSST: true }) as Buffer
}

test("recall numbers lose the SP prefix and nothing else is accepted", () => {
  for (const value of ["SP_1001", "sp-1001", " 1001 ", "SP1001"]) assert.equal(recallKey(value), "1001")
  assert.equal(recallKey("SP_0007"), "0007")
  for (const value of ["", "SP_", "SP_10A", "1001/../x"]) assert.equal(recallKey(value), "")
})

test("Flipkart times without a zone are India time", () => {
  assert.equal(parseFlipkartDate("2026-12-01T10:20:30.123"), "2026-12-01T04:50:30.123Z")
  assert.equal(parseFlipkartDate("2026-12-01 00:00:00.0"), "2026-11-30T18:30:00.000Z")
  assert.equal(parseFlipkartDate("N/A"), null)
})

test("the bulk report is read, keyed by recall and counted by status", () => {
  const report = parseBulkReport("\uFEFF" + bulk([
    {}, { "Recall Id": "SP_1002", "Current Status": "Ready for Pick Up", "Requested Units": "" }, { "Recall Id": "SP_1003", "Current Status": "CANCELLED" },
  ]), SELLER)
  assert.equal(report.rows, 3)
  assert.deepEqual(report.statusCounts, { COMPLETED: 1, READY_FOR_PICK_UP: 1, CANCELLED: 1 })
  const [first, second] = report.recalls
  assert.deepEqual([first.recallKey, first.sourceRecallId, first.requestedUnits, second.requestedUnits], ["1001", "SP_1001", 4, null])
  assert.equal(first.row["Destination Address"], undefined)
  assert.deepEqual(report.warnings, [])
})

test("of two rows for one recall the latest dated one is kept, and an undated row never wins over a dated one", () => {
  const dated = { "Current Status": "COMPLETED" }
  const undated = { "Current Status": "CANCELLED", "Last Action Taken On": "N/A" }
  for (const rows of [[dated, undated], [undated, dated]]) {
    assert.equal(parseBulkReport(bulk(rows), SELLER).recalls[0].status, "COMPLETED")
  }
})

test("a wrong account, a missing column or a web page stops the import; a new column is reported", () => {
  assert.throws(() => parseBulkReport(bulk([{ "Seller Id": "SYN-OTHER" }]), SELLER), /different seller account/)
  assert.throws(() => parseBulkReport(bulk([{}], BULK_HEADERS.filter((h) => h !== "Current Status")), SELLER), /missing columns: Current Status/)
  assert.throws(() => parseBulkReport("<!doctype html><title>Login</title>", SELLER), /web page/)
  assert.throws(() => parseBulkReport(bulk([{ "Requested Units": "many" }]), SELLER), /Requested Units/)
  assert.deepEqual(parseBulkReport(bulk([{}], [...BULK_HEADERS, "SYN-New"]), SELLER).warnings, ["New columns in the report: SYN-New."])
})

test("rows that differ by WSN only, and equal rows, are each kept with the same identity in any order", () => {
  const rows = [line({ WSN: "SYN-W1" }), line({ WSN: "SYN-W2" }), line(), line(), line({ "Return Reason": "SYN-changed" })]
  const ids = (list: Record<string, string>[]) => identifyLines(list).map((r) => `${r.lineKey}:${r.occurrence}:${r.row["Return Reason"] ?? ""}`).sort()
  assert.equal(new Set(identifyLines(rows).map((r) => `${r.lineKey}:${r.occurrence}`)).size, 5)
  assert.deepEqual(ids(rows), ids([...rows].reverse()))
})

test("a detail workbook gives whole-number quantities and keeps blanks empty", () => {
  const parsed = parseDetailWorkbook(workbook([line({ "Requested Quantity": "3", "Delivered Quantity": "" }), line({ WSN: "SYN-W9" })]))
  assert.equal(parsed.length, 2)
  assert.equal(parsed.reduce((sum, row) => sum + (row.requestedQty ?? 0), 0), 4)
  assert.ok(parsed.some((row) => row.deliveredQty === null && row.row.WSN === ""))
})

test("a sign-in page, an empty file and changed columns are refused", () => {
  assert.throws(() => parseDetailWorkbook(Buffer.from("<html>Login</html>")), /not an XLSX/)
  assert.throws(() => parseDetailWorkbook(Buffer.alloc(0)), /not an XLSX/)
  assert.throws(() => parseDetailWorkbook(workbook([])), /no rows/)
  assert.throws(() => parseDetailWorkbook(workbook([line()], DETAIL_HEADERS.slice(1))), /Missing: Product Name/)
  assert.throws(() => parseDetailWorkbook(workbook([line()], [...DETAIL_HEADERS, "SYN-New"])), /New: SYN-New/)
  assert.throws(() => parseDetailWorkbook(workbook([line({ "Dispatched Quantity": "1.5" })])), /Dispatched Quantity/)
})

test("one collection a day from 03:00 India time, with a missed day caught up and failures retried", () => {
  const at = (ist: string) => new Date(`${ist}+05:30`)
  assert.equal(recallDayStart(at("2026-12-25T02:59:00")).toISOString(), at("2026-12-24T03:00:00").toISOString())
  assert.equal(recallDayStart(at("2026-12-25T03:00:00")).toISOString(), at("2026-12-25T03:00:00").toISOString())

  const run = (status: string, started: string | null, finished: string | null = started, attempts = 1) =>
    ({ status, startedAt: started ? at(started) : null, finishedAt: finished ? at(finished) : null, attempts })
  const step = (latest: Parameters<typeof nextRecallStep>[0], now: string) => nextRecallStep(latest, at(now))
  assert.equal(step(null, "2026-12-25T14:00:00"), "new")
  const done = run("success", "2026-12-24T03:05:00")
  assert.equal(step(done, "2026-12-25T02:00:00"), null)
  assert.equal(step(done, "2026-12-25T03:00:00"), "new")
  assert.equal(step(done, "2026-12-28T11:00:00"), "new") // asleep for three nights: one run
  assert.equal(step(run("queued", null), "2026-12-25T01:00:00"), "start")
  assert.equal(step(run("running", "2026-12-25T03:05:00", null), "2026-12-25T03:20:00"), "continue")
  assert.equal(step(run("running", "2026-12-24T03:05:00", null), "2026-12-25T03:20:00"), "close")
  const signedOut = run("needs_login", "2026-12-25T03:05:00")
  assert.equal(step(signedOut, "2026-12-25T03:30:00"), null)
  assert.equal(step(signedOut, "2026-12-25T04:10:00"), "start")
  assert.equal(step(run("failed", "2026-12-25T03:05:00", "2026-12-25T03:05:00", 3), "2026-12-25T09:00:00"), null)
  assert.equal(step(run("partial", "2026-12-25T03:05:00"), "2026-12-25T09:00:00"), null)
})

const receiveLine = (id: number, wsn: string, expected = 1) =>
  ({ id, skuId: "SYN-SKU_M", fsn: "SYN-FSN", listingId: "SYN-LISTING", wsn, expected })

test("a WSN counts once; an FSN counts up to what is expected, whatever the scan order", () => {
  const lines = [receiveLine(1, "SYN-W1"), receiveLine(2, "SYN-W2"), receiveLine(3, "")]
  assert.deepEqual(matchCode(lines, [], "SYN-W2"), { kind: "wsn", lineId: 2 })
  assert.deepEqual(matchCode(lines, [{ id: 1, kind: "wsn", code: "SYN-W2" }], "SYN-W2"), { kind: "duplicate" })
  assert.deepEqual(matchCode(lines, [], "SYN-FSN"), { kind: "product", lineId: 1 })
  assert.deepEqual(matchCode(lines, [], "SYN-NOT-HERE"), { kind: "unknown" })
  // The product scan first takes the line with no WSN, then never the line a later WSN scan names.
  const units = [
    { id: 1, kind: "product" as const, code: "SYN-FSN" },
    { id: 2, kind: "product" as const, code: "SYN-SKU_M" },
    { id: 3, kind: "wsn" as const, code: "SYN-W1" },
    { id: 4, kind: "product" as const, code: "SYN-FSN" },
    { id: 5, kind: "unlisted" as const, code: "SYN-OTHER" },
  ]
  assert.deepEqual([...allocate(lines, units)].sort(([a], [b]) => a - b), [[1, 3], [2, 2], [3, 1], [4, null], [5, null]])
  // One WSN on two exported rows expects two units of it.
  const twice = [receiveLine(1, "SYN-W1"), receiveLine(2, "SYN-W1")]
  assert.equal(matchCode(twice, [{ id: 1, kind: "wsn", code: "SYN-W1" }], "SYN-W1").kind, "wsn")
})

test("receipt totals read issues as Return Scan does", () => {
  const categories = [
    { code: "missing_component", isMissing: true, isOperational: false },
    { code: "iron_send", isMissing: false, isOperational: true },
    { code: "damaged_product", isMissing: false, isOperational: false },
  ]
  const units = ["missing_component", "iron_send", "damaged_product", null].map((categoryCode, i) => ({ id: i + 1, categoryCode }))
  const counted = new Map<number, number | null>([[1, 1], [2, 1], [3, 1], [4, null]])
  assert.deepEqual(receiptTotals([receiveLine(1, "", 5)], units, counted, categories),
    { expected: 5, arrived: 3, received: 2, pending: 2, missing: 1, extra: 1, issues: 1, ironSend: 1 })
})

test("products: one total per FSN across its lines, and what is still to come", () => {
  const lines = [[1, "SYN-W1", 1], [2, "SYN-W2", 49]].map(([id, wsn, expected]) =>
    ({ ...receiveLine(Number(id), String(wsn), Number(expected)), fsn: "SYN-FSN1", productName: "SYN-Kurta" }))
  const counted = new Map<number, number | null>([...Array.from({ length: 10 }, (_, i) => [i + 1, 2] as [number, number]), [11, null]])
  assert.deepEqual(productProgress(lines, counted).map((p) => [p.fsn, p.expected, p.scanned, p.remaining, p.lineIds]),
    [["SYN-FSN1", 50, 10, 40, [1, 2]]])
})

test("sheet rows: A to V as the file gave them, W to Z from the bench scans", () => {
  const order = { id: 1, key: "123", recallId: "SP_123", warehouseId: "SYN-WH", date: "2026-12-01 09:00:00", closed: false }
  const sheetLine = (id: number, wsn: string, expected: number) =>
    ({ ...receiveLine(id, wsn, expected), row: line({ WSN: wsn, "Requested Quantity": String(expected), "Delivered Quantity": "", SPF: "NA" }) })
  const unit = (id: number, code: string, over: Record<string, unknown> = {}) => ({ id, kind: "wsn" as const, code,
    categoryCode: null, categoryLabel: "", subIssueLabel: "", notes: "", box: "", at: `2026-12-02 10:00:0${id}`, ...over })
  const categories = [{ code: "missing_component", isMissing: true }, { code: "damaged_product", isMissing: false }] as any[]
  const lines = [sheetLine(1, "SYN-W1", 2), sheetLine(2, "SYN-W2", 1), sheetLine(3, "SYN-W3", 1)]
  const units = [
    unit(1, "SYN-W1", { categoryCode: "damaged_product", categoryLabel: "Damaged", notes: "SYN-torn" }),
    unit(2, "SYN-W2", { categoryCode: "missing_component", categoryLabel: "Missing part", subIssueLabel: "SYN-Belt" }),
    unit(3, "SYN-STRANGER", { kind: "unlisted", categoryCode: "wrong_product", categoryLabel: "Wrong product" }),
  ]
  const pick = (rows: (string | number)[][]) => rows.map((r) =>
    ["Recall ID", "WSN", "Requested Quantity", "Delivered Status", "Delivered Date", "QC Pass Status", "Any Remark"].map((h) => r[SHEET_HEADERS.indexOf(h)]))
  const open = recallRows(order, lines, units, categories)
  assert.deepEqual([SHEET_HEADERS.length, SHEET_HEADERS.at(-1)], [27, "Box ID"])
  assert.ok(open.every((r) => r.length === 27))
  assert.deepEqual(open[0].slice(0, 4), ["SYN-WH", "SP_123", "2026-12-01 09:00:00", "SYN-Kurta"])
  assert.deepEqual(pick(open), [
    ["SP_123", "SYN-W1", 2, "Part received (1 of 2)", "2026-12-02 10:00:01", "Damaged", "SYN-torn"],
    ["SP_123", "SYN-W2", 1, "Not received", "", "Missing part: SYN-Belt", ""],
    ["SP_123", "SYN-W3", 1, "", "", "", ""],
    ["SP_123", "", "", "Extra (not expected)", "2026-12-02 10:00:03", "Wrong product", "Scanned SYN-STRANGER"],
  ])
  // Completing the recall turns "still to come" into "Not received".
  assert.equal(pick(recallRows({ ...order, closed: true }, lines, units, categories))[2][3], "Not received")
  assert.deepEqual(pick(recallRows(order, lines, units, categories, "SYN-W2")).map((r) => r[1]), ["SYN-W2"])
  assert.deepEqual(pick(recallRows(order, lines, units, categories, "SYN-STRANGER")).map((r) => r[3]), ["Extra (not expected)"])
  assert.equal(recallRows(order, lines, units, categories, "SP_123").length, 4)
  // A line names each box its units were scanned in, once.
  const boxed = recallRows(order, lines, [unit(1, "SYN-W1", { box: "SYN-BOX-1" }), unit(5, "SYN-W1", { box: "SYN-BOX-1" })], categories)
  assert.equal(boxed[0].at(-1), "SYN-BOX-1")
  // An extra unit marked missing shows no received date, as on a line.
  const extra = recallRows(order, [], [unit(4, "SYN-X", { kind: "unlisted", categoryCode: "missing_component" })], categories)
  assert.equal(extra[0][SHEET_HEADERS.indexOf("Delivered Date")], "")
})
