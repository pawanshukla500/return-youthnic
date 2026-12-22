// Builds small synthetic workbooks by hand, so a test can write what a real export writes wrong: a sheet dimension that
// says one row, inline strings, numeric IDs, formulas and truncated parts.

import { crc32, deflateRawSync } from "node:zlib"

export type SynCell = string | { number: string } | { formula: string; value: string }
export type SynSheet = { name: string; rows: SynCell[][]; dimension?: string; cutAt?: number }

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;")
const column = (i: number): string => (i >= 26 ? column(Math.floor(i / 26) - 1) : "") + String.fromCharCode(65 + (i % 26))

function zip(files: [string, string][]): Buffer {
  const parts: Buffer[] = []
  const directory: Buffer[] = []
  let offset = 0
  for (const [name, text] of files) {
    const data = Buffer.from(text, "utf8")
    const packed = deflateRawSync(data)
    const header = (signature: number, length: number, at: number) => {
      const out = Buffer.alloc(length)
      out.writeUInt32LE(signature, 0)
      out.writeUInt16LE(8, at + 2) // method: deflate
      out.writeUInt32LE(crc32(data), at + 8)
      out.writeUInt32LE(packed.length, at + 12)
      out.writeUInt32LE(data.length, at + 16)
      out.writeUInt16LE(Buffer.byteLength(name), at + 20)
      return out
    }
    const local = header(0x04034b50, 30, 6)
    const central = header(0x02014b50, 46, 8)
    central.writeUInt32LE(offset, 42)
    parts.push(local, Buffer.from(name), packed)
    directory.push(central, Buffer.from(name))
    offset += local.length + Buffer.byteLength(name) + packed.length
  }
  const size = directory.reduce((n, b) => n + b.length, 0)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(files.length, 8)
  end.writeUInt16LE(files.length, 10)
  end.writeUInt32LE(size, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...parts, ...directory, end])
}

export function synXlsx(sheets: SynSheet[]): Buffer {
  const xmlOf = (sheet: SynSheet) => {
    const rows = sheet.rows.map((cells, r) => `<row r="${r + 1}">${cells.map((cell, c) => {
      const ref = `${column(c)}${r + 1}`
      if (typeof cell === "string") return `<c r="${ref}" t="inlineStr"><is><t>${esc(cell)}</t></is></c>`
      if ("number" in cell) return `<c r="${ref}"><v>${cell.number}</v></c>`
      return `<c r="${ref}" t="str"><f>${esc(cell.formula)}</f><v>${esc(cell.value)}</v></c>`
    }).join("")}</row>`).join("")
    const xml = `<?xml version="1.0"?><worksheet><dimension ref="${sheet.dimension ?? "A1"}"/><sheetData>${rows}</sheetData></worksheet>`
    return sheet.cutAt ? xml.slice(0, sheet.cutAt) : xml
  }
  return zip([
    ["xl/workbook.xml", `<workbook xmlns:r="r"><sheets>${sheets.map((s, i) => `<sheet name="${esc(s.name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join("")}</sheets></workbook>`],
    ["xl/_rels/workbook.xml.rels", `<Relationships>${sheets.map((_, i) => `<Relationship Id="rId${i + 1}" Target="worksheets/sheet${i + 1}.xml"/>`).join("")}</Relationships>`],
    ...sheets.map((s, i): [string, string] => [`xl/worksheets/sheet${i + 1}.xml`, xmlOf(s)]),
  ])
}

/** A header row and one row per object, in the header's order. */
export const synSheet = (name: string, headers: string[], rows: Record<string, SynCell>[], extra: Partial<SynSheet> = {}): SynSheet =>
  ({ name, rows: [headers, ...rows.map((row) => headers.map((h) => row[h] ?? ""))], ...extra })

export const AJIO_HEADERS = [
  "RETURN ORDER NUMBER", "JioCode", "SELLER SKU", "EAN", "Return Created Date", "Return Status", "Return QTY",
  "Return Shipment ID", "Return AWB No", "3PL Delivery Status", "Return Delivered Date", "Return Type", "Cust Return Reason",
  "Credit Note Number", "FWD Seller Order ID", "Cust Order No", "FWD AWB", "BRAND", "Fulfillment Type", "DC CODE", "POB ID", "Seller Name",
]

export const ajioLine = (over: Record<string, SynCell> = {}): Record<string, SynCell> => ({
  "RETURN ORDER NUMBER": "SYN-RO-1", JioCode: "SYN-JIO-1", "SELLER SKU": "SYN-SKU-RED-L", "Return Created Date": "Sun Nov 01 10:00:00 IST 2026",
  "Return Status": "RETURN_CREATED", "Return QTY": "1", "Return AWB No": "SYNAWB1", "Return Type": "RVP", "Cust Order No": "SYN-CO-1",
  BRAND: "SYN-BRAND", "Fulfillment Type": "FnL_SHIP", "DC CODE": "SYN-DC", "POB ID": "SYN-POB", "Seller Name": "SYN SELLER", ...over,
})

export const FLIPKART_HEADERS = [
  "return_id", "order_item_id", "fulfilment_type", "return_requested_date", "return_approval_date", "return_status", "return_reason",
  "return_type", "reverse_logistics_tracking_id", "sku", "fsn", "quantity", "return_completion_type", "return_completion_date",
  "return_cancellation_date",
]

export const flipkartLine = (over: Record<string, SynCell> = {}): Record<string, SynCell> => ({
  return_id: "RI:10000000000000000000000001", order_item_id: "OI:100000000000000001", fulfilment_type: "Non FBF",
  return_approval_date: "2026-11-01 00:00:00.0", return_status: "completed", return_type: "customer_return",
  reverse_logistics_tracking_id: "RTr:SYNFMPC1", sku: "SKU:SYN-BT267-Red_L", quantity: "1", ...over,
})
