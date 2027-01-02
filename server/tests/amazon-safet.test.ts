import { test } from "node:test"
import assert from "node:assert/strict"
import { AMAZON_CHOICES, AMAZON_DAMAGE_OPTIONS, amazonMissingParts, amazonSafeTFromRow, amazonSafeTMissing, amazonSubReasonOf, readAmazonDamage, readAmazonReason, readSafeTItems, safeTItemsFor } from "../amazon-safet.js"
import type { MissingPartRow } from "../partial-return.js"
import { ServiceError } from "../register-service.js"

const status = (fn: () => unknown): number => {
  try {
    fn()
    return 0
  } catch (error) {
    return error instanceof ServiceError ? error.status : -1
  }
}

const part = (label: string, units: number, claimAmount: string | null, optionId: number | null = 1): MissingPartRow => ({
  order_line_id: "SYN-LINE", line_units: 1, label, units, option_id: optionId, claim_amount: claimAmount,
})

test("SAFE-T details: the six damage options are Amazon's live ADMGD values", () => {
  assert.deepEqual(Object.keys(AMAZON_DAMAGE_OPTIONS), ["ADMGD-a", "ADMGD-b", "ADMGD-c", "ADMGD-d", "ADMGD-e", "ADMGD-f"])
})

test("SAFE-T details: a damaged or used return keeps the phone's option and condition; an older phone sends none", () => {
  assert.equal(readAmazonDamage("damaged_return", { missingAmount: 0, claimReason: "SYN" }), null)
  assert.deepEqual(readAmazonDamage("used_product", { safetSubReason: "ADMGD-e", observedCondition: " SYN  worn\nsole " }), {
    subReason: "ADMGD-e", observedCondition: "SYN worn sole", missingParts: [], amount: "", amountBasis: "",
  })
  assert.equal(status(() => readAmazonDamage("damaged_return", { safetSubReason: "MSNG-a" })), 400, "a missing-part value is not a damage option")
  assert.equal(status(() => readAmazonDamage("damaged_return", { safetSubReason: "ADMGD-a", observedCondition: "x".repeat(301) })), 400)
  // A wrong item files a fixed pair; anything sent for it is not kept.
  assert.equal(readAmazonDamage("wrong_return", { safetSubReason: "ADMGD-a" }), null)
})

test("SAFE-T details: missing parts are the bench scan's, each at its Admin price times its quantity", () => {
  assert.deepEqual(amazonMissingParts([part("SYN-Top", 1, "350.00"), part(" SYN-Bottom ", 2, "100.25")]), {
    parts: [{ part: "SYN-Top", quantity: 1, amount: "350.00" }, { part: "SYN-Bottom", quantity: 2, amount: "200.50" }],
    amount: "550.50",
    problem: "",
  })
  assert.match(amazonMissingParts([]).problem, /no missing part/)
  // A part with no price, or one switched off in Admin (no option), gives no amount and holds the claim.
  const unpriced = amazonMissingParts([part("SYN-Top", 1, "350.00"), part("SYN-Belt", 1, "0.00"), part("SYN-Belt", 1, null, null)])
  assert.equal(unpriced.amount, "")
  assert.match(unpriced.problem, /No price is set for "SYN-Belt" \(Admin/)
})

test("SAFE-T details: what an Amazon claim still lacks; other marketplaces and a wrong item lack nothing", () => {
  const empty = amazonSafeTFromRow({})
  assert.deepEqual(amazonSafeTMissing("Amazon", "damaged_return", empty), ["Amazon damage option", "Observed condition"])
  assert.deepEqual(amazonSafeTMissing("Amazon", "missing_items", empty), ["Missing parts on the bench scan"])
  assert.deepEqual(amazonSafeTMissing("Amazon", "wrong_return", empty), [])
  assert.deepEqual(amazonSafeTMissing("Flipkart", "damaged_return", empty), [])
  const stored = amazonSafeTFromRow({ safet_sub_reason: "ADMGD-c", observed_condition: "SYN box torn", missing_parts: [], missing_item_amount: "0.00", amount_basis: "" })
  assert.deepEqual(amazonSafeTMissing("Amazon", "damaged_return", stored), [])
  assert.deepEqual(amazonSafeTMissing("Amazon", "damaged_return", { ...stored, subReason: "MSNG-a" }), ["Amazon damage option"])
  const priced = amazonSafeTFromRow({ missing_parts: [{ part: "SYN", quantity: 1, amount: "120.00" }], missing_item_amount: "120.00", amount_basis: "SYN" })
  assert.deepEqual(amazonSafeTMissing("Amazon", "missing_items", priced), [])
  assert.deepEqual(amazonSafeTMissing("Amazon", "missing_items", { ...priced, missingParts: [{ part: "SYN", quantity: 1, amount: "" }] }), ["Admin price per part"])
})

test("SAFE-T items: a filed item keeps its claim id, and only one item carries the claim's own damage details", () => {
  const lines = [{ asin: "SYNA", sku: "SYN-1", name: "SYN one", maxQuantity: 2 }, { asin: "SYNB", sku: "SYN-2", name: "SYN two", maxQuantity: 1 }]
  const filed = safeTItemsFor(lines, [{ asin: "SYNA", issueCode: "wrong_return", quantity: 1, claimId: "900-1" }, { asin: "SYNGONE", issueCode: "wrong_return" }])
  assert.deepEqual(filed.map((item) => [item.asin, item.issueCode, item.quantity, item.claimId]), [["SYNA", "wrong_return", 1, "900-1"], ["SYNB", "", 1, ""]])
  assert.deepEqual(readSafeTItems(filed, "damaged_return", [{ asin: "SYNA", issueCode: "wrong_return", quantity: 1 }, { asin: "SYNB", issueCode: "damaged_return", quantity: 1 }]), [
    { asin: "SYNA", issueCode: "wrong_return", quantity: 1, claimId: "900-1" },
    { asin: "SYNB", issueCode: "damaged_return", quantity: 1, claimId: "" },
  ])
  assert.equal(status(() => readSafeTItems(filed, "damaged_return", [{ asin: "SYNA", issueCode: "item_not_received" }])), 409, "the filed choice cannot change")
  assert.equal(status(() => readSafeTItems(filed, "damaged_return", [{ asin: "SYNA", issueCode: "wrong_return", quantity: 2 }])), 409, "nor its quantity")
  assert.equal(readSafeTItems(filed, "damaged_return", [{ asin: "SYNA", issueCode: "wrong_return", claimId: "" }])[0].claimId, "", "a blank ID clears a mistyped one")
  const both = safeTItemsFor(lines, [])
  assert.equal(status(() => readSafeTItems(both, "damaged_return", [{ asin: "SYNA", issueCode: "damaged_return", quantity: 1 }, { asin: "SYNB", issueCode: "damaged_return", quantity: 1 }])), 400)
  assert.equal(status(() => readSafeTItems(both, "wrong_return", "SYN")), 400)
})

test("SAFE-T reason: one claim issue per sub-reason, and the phone's RTO barcode pick is a different item", () => {
  assert.equal(new Set(AMAZON_CHOICES.map((choice) => choice.subReason)).size, AMAZON_CHOICES.length)
  assert.equal(amazonSubReasonOf("wrong_barcode_rto", ""), "NOCOT-a")
  assert.equal(amazonSubReasonOf("shortage_in_return", ""), "MSNG-c")
  assert.equal(amazonSubReasonOf("damaged_return", "ADMGD-c"), "ADMGD-c")
  assert.equal(amazonSubReasonOf("damaged_return", ""), "", "four damage options, so a person must pick one")
  assert.equal(readAmazonReason({ subReason: "ADMGD-e", observedCondition: " SYN  worn\nsole " }).observedCondition, "SYN worn sole")
  assert.equal(readAmazonReason({ subReason: "NOCOT-c", observedCondition: "SYN unused" }).observedCondition, "")
  assert.equal(status(() => readAmazonReason({ subReason: "RNOTR-a" })), 400, "return not received is not offered")
  assert.equal(status(() => readAmazonReason({ subReason: "ADMGD-a" })), 400)
  assert.equal(status(() => readAmazonReason({ subReason: "ADMGD-a", observedCondition: "x".repeat(301) })), 400)
})

test("SAFE-T readiness: a multi-item return needs the claim's damage details only when an item is claimed as damaged", () => {
  const none = amazonSafeTFromRow({})
  assert.deepEqual(amazonSafeTMissing("Amazon", "damaged_return", none, [{ issueCode: "wrong_return" }, { issueCode: "item_not_received" }]), [])
  assert.deepEqual(amazonSafeTMissing("Amazon", "damaged_return", none, [{ issueCode: "damaged_return" }]), ["Amazon damage option", "Observed condition"])
  assert.deepEqual(amazonSafeTMissing("Amazon", "damaged_return", none, []), ["Amazon damage option", "Observed condition"])
})
