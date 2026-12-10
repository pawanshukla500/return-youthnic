// M7 §6: an explicit but unmapped issue code must fail loudly — never silently
// substitute a different issue. An empty code keeps the scan-derived fallback
// for the generic claims flow. SYN data only, no database.
import { test } from "node:test"
import assert from "node:assert/strict"
import type pg from "pg"
import { meeshoClaimSubOrder, getMeeshoClaimDraft, prepareMeeshoClaim } from "../meesho-claims.js"
import type { AccountScope } from "../access.js"

const SCOPE: AccountScope = { all: true }

function fakeDb(items: Array<Record<string, unknown>> = []): pg.Pool {
  const query = async (sql: string) => {
    if (sql.includes("FROM receipt_scan_items")) return { rows: items }
    if (sql.includes("FROM receipt_scans")) {
      return {
        rows: [
          {
            id: 11,
            marketplace_id: 5,
            marketplace: "Meesho",
            order_id: "SYN-ORDER-7",
            awb: "SYN-AWB-7",
            flyer_id: "",
            flyer_state: "not_required",
            scanned_at: "2026-10-01T06:30:00.000Z",
          },
        ],
      }
    }
    return { rows: [] }
  }
  return { query } as unknown as pg.Pool
}

test("unknown Meesho issue codes are rejected, not substituted", async () => {
  await assert.rejects(
    () => prepareMeeshoClaim(fakeDb(), SCOPE, 11, "bogus_issue"),
    /Unknown Meesho issue code "bogus_issue"/,
  )
})

test("empty issue code keeps the scan-derived fallback for the generic flow", async () => {
  const prepared = await prepareMeeshoClaim(fakeDb(), SCOPE, 11, "")
  assert.equal(prepared.issueCode, "wrong_return")
})

test("mapped codes resolve with an explicit packet state or Unknown by default", async () => {
  const withState = await prepareMeeshoClaim(fakeDb(), SCOPE, 11, "damaged_return", {
    packetState: "tampered",
  })
  assert.equal(withState.issueCode, "damaged_return")
  assert.equal(withState.packetState, "Tampered")
  const withoutState = await prepareMeeshoClaim(fakeDb(), SCOPE, 11, "damaged_return")
  assert.equal(withoutState.packetState, "Unknown")
})

const item = (lineNo: number, subOrder: string, category: string | null) => ({
  id: lineNo,
  order_item_id: subOrder,
  product_name: `SYN-PRODUCT-${lineNo}`,
  return_type: "Customer Return",
  category_code: category,
  sub_issue_label: category === "missing_component" ? "SYN-Dupatta" : null,
  qty: category ? 1 : null,
  claim_amount: category === "missing_component" ? 120 : 0,
})

test("the claim is filed on the sub-order that carries the issue, not the first scan line", async () => {
  const db = fakeDb([item(1, "SYN-SUB-A", null), item(2, "SYN-SUB-B", "missing_component")])
  const draft = await getMeeshoClaimDraft(db, SCOPE, 11)
  assert.equal(draft.subOrderId, "SYN-SUB-B")
  const prepared = await prepareMeeshoClaim(db, SCOPE, 11, "missing_items")
  assert.equal(prepared.subOrderId, "SYN-SUB-B")
  assert.match(prepared.description, /Sub Order ID SYN-SUB-B /)
})

test("issues on more than one sub-order keep every sub-order so filing stops for a person", async () => {
  const db = fakeDb([item(1, "SYN-SUB-A", "damaged"), item(2, "SYN-SUB-B", "missing_component"), item(3, "SYN-SUB-C", null)])
  const draft = await getMeeshoClaimDraft(db, SCOPE, 11)
  assert.equal(draft.subOrderId, "SYN-SUB-A, SYN-SUB-B")
})

test("a scan with no issue rows keeps the first sub-order", async () => {
  const draft = await getMeeshoClaimDraft(fakeDb([item(1, "SYN-SUB-A", null), item(2, "SYN-SUB-B", null)]), SCOPE, 11)
  assert.equal(draft.subOrderId, "SYN-SUB-A")
})

test("a claim's order line stays its own after the register sync marks another line 'Claim Filed'", () => {
  const clean = { order_item_id: "SYN-LINE-A", category_code: "missing_component", sub_issue_label: "Claim Filed" }
  const missing = { order_item_id: "SYN-LINE-B", category_code: "missing_component", sub_issue_label: "SYN-Dupatta" }
  assert.equal(meeshoClaimSubOrder([clean, missing]), "SYN-LINE-B")
  assert.equal(meeshoClaimSubOrder([{ ...clean, sub_issue_label: "" }, missing]), "SYN-LINE-A, SYN-LINE-B", "two real issues still stop for a person")
})
