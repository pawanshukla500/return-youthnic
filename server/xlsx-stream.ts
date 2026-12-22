// Reads one worksheet of an .xlsx file row by row, in bounded memory. SheetJS holds the whole sheet at once, which the
// server's heap cannot do for a large returns report, and trusts the sheet's declared dimension, which some exports get
// wrong (Flipkart writes "A1:AD1" over 18,000 rows). Only the rows that are really there count here.
//
// Cell text is exactly what the file stores: no number is converted, so long IDs keep every digit, and a formula is
// never evaluated (its cell is flagged). A truncated or damaged file is refused, never read as a short one.

import { StringDecoder } from "node:string_decoder"
import { crc32, createInflateRaw } from "node:zlib"

export type SheetRow = {
  /** 1-based worksheet row number. */
  line: number
  cells: string[]
  /** Column indexes stored as numbers: their digits may already be rounded. */
  numeric: Set<number>
  /** Column indexes holding a formula. */
  formula: Set<number>
}

export class XlsxError extends Error {}

export const XLSX_LIMITS = {
  entries: 200,
  totalBytes: 600 * 1024 * 1024,
  rows: 300_001,
  columns: 200,
  sharedStrings: 2_000_000,
  sharedChars: 60 * 1024 * 1024,
  rowChars: 2 * 1024 * 1024,
  millis: 180_000,
}
export type XlsxLimits = typeof XLSX_LIMITS

type Entry = { name: string; method: number; crc: number; compressed: number; size: number; offset: number }

const damaged = (what: string) => new XlsxError(`The workbook is damaged or incomplete (${what}). Download the report again.`)

function zipEntries(file: Buffer, limits: XlsxLimits): Map<string, Entry> {
  let end = -1
  for (let i = file.length - 22; i >= Math.max(0, file.length - 65_557); i--) {
    if (file.readUInt32LE(i) === 0x06054b50) { end = i; break }
  }
  if (end < 0) throw damaged("not an .xlsx file")
  const count = file.readUInt16LE(end + 10)
  let at = file.readUInt32LE(end + 16)
  if (count === 0xffff || at === 0xffffffff) throw new XlsxError("This workbook is too large to read.")
  if (count > limits.entries) throw new XlsxError("The workbook holds too many parts.")
  const entries = new Map<string, Entry>()
  let total = 0
  for (let n = 0; n < count; n++) {
    if (at + 46 > file.length || file.readUInt32LE(at) !== 0x02014b50) throw damaged("bad directory")
    const nameLength = file.readUInt16LE(at + 28)
    const entry: Entry = {
      name: file.toString("utf8", at + 46, at + 46 + nameLength),
      method: file.readUInt16LE(at + 10),
      crc: file.readUInt32LE(at + 16),
      compressed: file.readUInt32LE(at + 20),
      size: file.readUInt32LE(at + 24),
      offset: file.readUInt32LE(at + 42),
    }
    total += entry.size
    if (total > limits.totalBytes) throw new XlsxError("The workbook unpacks to more data than a returns report can hold.")
    entries.set(entry.name, entry)
    at += 46 + nameLength + file.readUInt16LE(at + 30) + file.readUInt16LE(at + 32)
  }
  return entries
}

/** The text of one part, in chunks. The unpacked size and checksum must be exactly what the directory says. */
async function* textOf(file: Buffer, entry: Entry, deadline: number): AsyncGenerator<string> {
  const at = entry.offset
  if (at + 30 > file.length || file.readUInt32LE(at) !== 0x04034b50) throw damaged(entry.name)
  const start = at + 30 + file.readUInt16LE(at + 26) + file.readUInt16LE(at + 28)
  if (start + entry.compressed > file.length) throw damaged(entry.name)
  const packed = file.subarray(start, start + entry.compressed)
  const decoder = new StringDecoder("utf8")
  let size = 0
  let crc = 0
  const take = (chunk: Buffer) => {
    size += chunk.length
    if (size > entry.size) throw damaged(entry.name)
    if (Date.now() > deadline) throw new XlsxError("Reading this workbook took too long.")
    crc = crc32(chunk, crc)
    return decoder.write(chunk)
  }
  if (entry.method === 0) {
    for (let i = 0; i < packed.length; i += 65_536) yield take(packed.subarray(i, i + 65_536))
  } else if (entry.method === 8) {
    const inflate = createInflateRaw({ chunkSize: 65_536 })
    inflate.end(packed)
    try {
      for await (const chunk of inflate) yield take(chunk as Buffer)
    } catch (error) {
      if (error instanceof XlsxError) throw error
      throw damaged(entry.name)
    }
  } else throw new XlsxError("The workbook uses a compression this reader does not support.")
  if (size !== entry.size || crc !== entry.crc) throw damaged(entry.name)
  yield decoder.end()
}

async function wholeText(file: Buffer, entry: Entry | undefined, what: string, deadline: number): Promise<string> {
  if (!entry) throw damaged(`no ${what}`)
  if (entry.size > 5 * 1024 * 1024) throw new XlsxError(`The workbook's ${what} is too large.`)
  let out = ""
  for await (const part of textOf(file, entry, deadline)) out += part
  return out
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" }
const unescapeXml = (value: string) =>
  value.indexOf("&") < 0 ? value : value.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (all, code: string) => {
    if (code[0] !== "#") return ENTITIES[code]
    const point = code[1] === "x" ? parseInt(code.slice(2), 16) : Number(code.slice(1))
    return point >= 0 && point <= 0x10ffff ? String.fromCodePoint(point) : all
  })
const attr = (attrs: string, name: string) => attrs.match(new RegExp(`(?:^|\\s)${name}="([^"]*)"`))?.[1]
/** Every <t> run of a string item; phonetic guides are not part of the value. */
const runs = (xml: string) => {
  let out = ""
  for (const m of xml.replace(/<(?:\w+:)?rPh[\s\S]*?<\/(?:\w+:)?rPh>/g, "").matchAll(/<(?:\w+:)?t(?:\s[^>]*)?>([\s\S]*?)<\/(?:\w+:)?t>/g)) out += m[1]
  return unescapeXml(out)
}

/** Each complete `<tag …>…</tag>` or `<tag …/>` of a part, as [attributes, inner XML]. `seen` collects the closing tags. */
async function* elements(
  chunks: AsyncGenerator<string>, tag: string, closers: string[], limits: XlsxLimits,
): AsyncGenerator<[string, string]> {
  const open = new RegExp(`<((?:\\w+:)?)${tag}(?=[\\s>/])([^>]*?)(/?)>`, "g")
  const missing = new Set(closers)
  let buffer = ""
  let tail = ""
  for await (const chunk of chunks) {
    const recent = tail + chunk
    for (const name of missing) if (new RegExp(`</(?:\\w+:)?${name}>|<(?:\\w+:)?${name}\\s*/>`).test(recent)) missing.delete(name)
    tail = recent.slice(-64)
    buffer += chunk
    let done = 0
    open.lastIndex = 0
    for (let match = open.exec(buffer); match; match = open.exec(buffer)) {
      const [whole, prefix, attrs, selfClosing] = match
      if (selfClosing) { done = open.lastIndex; yield [attrs, ""]; continue }
      const close = `</${prefix}${tag}>`
      const end = buffer.indexOf(close, open.lastIndex)
      if (end < 0) { done = match.index; break }
      const inner = buffer.slice(match.index + whole.length, end)
      done = open.lastIndex = end + close.length
      yield [attrs, inner]
    }
    // Keep what may be the start of the next element.
    buffer = buffer.slice(done)
    if (buffer.length > limits.rowChars) {
      const next = buffer.search(new RegExp(`<(?:\\w+:)?${tag}[\\s>/]`))
      if (next < 0) buffer = buffer.slice(-1024)
      else throw new XlsxError("One row of the workbook is too large.")
    }
  }
  if (missing.size) throw damaged("the sheet ends early")
}

function columnIndex(ref: string): number {
  let n = 0
  for (let i = 0; i < ref.length; i++) {
    const code = ref.charCodeAt(i)
    if (code < 65 || code > 90) break
    n = n * 26 + (code - 64)
  }
  return n - 1
}

async function partsOf(file: Buffer, limits: XlsxLimits, deadline: number) {
  const entries = zipEntries(file, limits)
  const workbook = await wholeText(file, entries.get("xl/workbook.xml"), "workbook", deadline)
  const rels = await wholeText(file, entries.get("xl/_rels/workbook.xml.rels"), "workbook links", deadline)
  const targets = new Map<string, string>()
  for (const m of rels.matchAll(/<(?:\w+:)?Relationship\s([^>]*?)\/?>/g)) {
    const id = attr(m[1], "Id")
    const target = attr(m[1], "Target")
    if (id && target) targets.set(id, target.startsWith("/") ? target.slice(1) : `xl/${target}`)
  }
  const sheets = new Map<string, string>()
  for (const m of workbook.matchAll(/<(?:\w+:)?sheet\s([^>]*?)\/?>/g)) {
    const name = attr(m[1], "name")
    const target = targets.get(attr(m[1], "r:id") || "")
    if (name && target) sheets.set(unescapeXml(name), target)
  }
  return { entries, sheets }
}

export async function sheetNames(file: Buffer): Promise<string[]> {
  return [...(await partsOf(file, XLSX_LIMITS, Date.now() + XLSX_LIMITS.millis)).sheets.keys()]
}

/** The rows of the named sheet, blank rows left out. */
export async function* readSheetRows(file: Buffer, sheetName: string, limits: XlsxLimits = XLSX_LIMITS): AsyncGenerator<SheetRow> {
  const deadline = Date.now() + limits.millis
  const { entries, sheets } = await partsOf(file, limits, deadline)
  const wanted = [...sheets.keys()].find((name) => name.trim().toLowerCase() === sheetName.toLowerCase())
  if (!wanted) throw new XlsxError(`The workbook has no "${sheetName}" sheet. It holds: ${[...sheets.keys()].join(", ") || "nothing"}.`)
  const sheet = entries.get(sheets.get(wanted)!)
  if (!sheet) throw damaged(`no ${sheetName} sheet`)

  const shared: string[] = []
  const strings = entries.get("xl/sharedStrings.xml")
  if (strings) {
    let chars = 0
    for await (const [, inner] of elements(textOf(file, strings, deadline), "si", ["sst"], limits)) {
      const value = runs(inner)
      chars += value.length
      shared.push(value)
      if (shared.length > limits.sharedStrings || chars > limits.sharedChars) throw new XlsxError("The workbook holds too much text.")
    }
  }

  let line = 0
  let rows = 0
  for await (const [attrs, inner] of elements(textOf(file, sheet, deadline), "row", ["sheetData", "worksheet"], limits)) {
    line = Number(attr(attrs, "r")) || line + 1
    const row: SheetRow = { line, cells: [], numeric: new Set(), formula: new Set() }
    let column = -1
    let filled = false
    for (const cell of inner.matchAll(/<(?:\w+:)?c(?=[\s>/])([^>]*?)(?:\/>|>([\s\S]*?)<\/(?:\w+:)?c>)/g)) {
      const ref = attr(cell[1], "r")
      column = ref ? columnIndex(ref) : column + 1
      if (column < 0 || column >= limits.columns) throw new XlsxError("The workbook has too many columns.")
      const body = cell[2]
      if (body === undefined) continue
      const type = attr(cell[1], "t") || "n"
      const stored = body.match(/<(?:\w+:)?v(?:\s[^>]*)?>([\s\S]*?)<\/(?:\w+:)?v>/)?.[1]
      let value = ""
      if (type === "inlineStr") value = runs(body)
      else if (type === "s") {
        const at = Number(stored)
        if (stored !== undefined && shared[at] === undefined) throw damaged("a missing text value")
        value = stored === undefined ? "" : shared[at]
      } else value = unescapeXml(stored ?? "")
      if (/<(?:\w+:)?f[\s>/]/.test(body)) row.formula.add(column)
      if (type === "n" && value !== "") row.numeric.add(column)
      while (row.cells.length < column) row.cells.push("")
      row.cells[column] = value
      if (value.trim() !== "") filled = true
    }
    if (!filled) continue
    if (++rows > limits.rows) throw new XlsxError(`A report can hold at most ${(limits.rows - 1).toLocaleString("en-IN")} rows.`)
    yield row
  }
}
