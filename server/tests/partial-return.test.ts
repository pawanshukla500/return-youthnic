import test from "node:test"
import assert from "node:assert/strict"
import { partialReturnAmount, type MissingPartRow } from "../partial-return.js"

const LINE = "11000000456"
const row = (over: Partial<MissingPartRow> = {}): MissingPartRow => ({ order_line_id: LINE, line_units: 1, label: "SYN-Dupatta", units: 1, option_id: 1, claim_amount: "150.00", ...over })
const pair = { label: "SYN-Top + Dupatta", option_id: 3, claim_amount: "350.00" }

test("Partial Return: a single part and a pair use their own set amounts", () => {
  assert.deepEqual(partialReturnAmount([row()], LINE), { amount: "150", parts: "SYN-Dupatta x1", problem: "" })
  assert.deepEqual(partialReturnAmount([row(pair)], LINE), { amount: "350", parts: "SYN-Top + Dupatta x1", problem: "" }, "the pair's 350, not 250 + 150")
})

test("Partial Return: units multiply each part's amount, exactly to the paisa", () => {
  assert.equal(partialReturnAmount([row({ ...pair, units: 2, line_units: 2 })], LINE).amount, "700")
  assert.deepEqual(
    partialReturnAmount([row({ units: 3, line_units: 4, claim_amount: "33.10" }), row({ label: "SYN-Top", option_id: 4, line_units: 4, claim_amount: "0.2" })], LINE),
    { amount: "99.50", parts: "SYN-Dupatta x3, SYN-Top x1", problem: "" },
    "3 x 33.10 + 0.20, with no floating-point drift",
  )
})

test("Partial Return: another order line's missing parts never change or supply the amount", () => {
  const other = row({ ...pair, order_line_id: "11000000457" })
  assert.equal(partialReturnAmount([row(), other], LINE).amount, "150")
  const only = partialReturnAmount([other], LINE)
  assert.equal(only.amount, "")
  assert.match(only.problem, /another order line/)
})

test("Partial Return: no safe amount gives a reason instead", () => {
  for (const [rows, line, reason] of [
    [[], LINE, /records no missing part/],
    [[row()], "", /another order line/],
    [[row({ claim_amount: "0.00" })], LINE, /no claim amount is set for "SYN-Dupatta"/],
    [[row({ option_id: null, claim_amount: null })], LINE, /no claim amount is set for "SYN-Dupatta"/],
    [[row(), row({ label: "SYN-Top", option_id: 4, claim_amount: "SYN-bad" })].map((r) => ({ ...r, line_units: 2 })), LINE, /no claim amount is set for "SYN-Top"/],
    [[row(), row({ label: "SYN-Top", option_id: 4, claim_amount: "250.00" })], LINE, /more missing units than the 1 ordered/],
  ] as const) {
    const result = partialReturnAmount([...rows], line)
    assert.equal(result.amount, "")
    assert.match(result.problem, reason)
  }
})
