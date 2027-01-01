import { test } from "node:test"
import assert from "node:assert/strict"
import { analyticsRange } from "../../../server/claim-analytics.js"
import { DEPARTMENTS as SERVER_DEPARTMENTS } from "../../../server/claim-rejections.js"
import { DEPARTMENTS, chartScale, formatInr, formatRange, metricChange, monthLabel, presetRange, statementTable, todayIst } from "./overview-logic.js"

test("the presets give this month to date and whole months before it", () => {
  assert.deepEqual(presetRange("this_month", "2026-12-05"), { from: "2026-12-01", to: "2026-12-05" })
  assert.deepEqual(presetRange("last_month", "2026-12-05"), { from: "2026-11-01", to: "2026-11-30" })
  assert.deepEqual(presetRange("last_3_months", "2026-01-15"), { from: "2025-10-01", to: "2025-12-31" })
  assert.deepEqual(presetRange("last_6_months", "2026-12-05"), { from: "2026-06-01", to: "2026-11-30" })
  assert.deepEqual(presetRange("last_12_months", "2026-12-05"), { from: "2025-12-01", to: "2026-11-30" })
  assert.equal(todayIst(new Date("2026-12-04T19:00:00Z")), "2026-12-05")
})

test("every preset is a range the server accepts and compares month for month", () => {
  for (const preset of ["this_month", "last_month", "last_3_months", "last_6_months", "last_12_months"] as const) {
    const { from, to } = presetRange(preset, "2026-12-05")
    const range = analyticsRange({ from, to }, "2026-12-05")
    assert.equal(range.previousFrom.slice(8), "01", `${preset} compares with whole months`)
  }
})

test("a change is worded with its sign and percent, and toned by which way is good", () => {
  assert.deepEqual(metricChange("approved", 12, 8), { text: "+4 (+50%)", direction: "up", tone: "good" })
  assert.deepEqual(metricChange("rejected", 12, 8), { text: "+4 (+50%)", direction: "up", tone: "bad" })
  assert.deepEqual(metricChange("open", 3, 6), { text: "−3 (−50%)", direction: "down", tone: "good" })
  assert.deepEqual(metricChange("raised", 9, 0), { text: "+9 (new)", direction: "up", tone: "neutral" })
  assert.deepEqual(metricChange("approvalRate", 72.5, 80), { text: "−7.5 pts", direction: "down", tone: "bad" })
  assert.deepEqual(metricChange("approvalRate", 50, null), { text: "No decisions to compare", direction: "flat", tone: "neutral" })
  assert.deepEqual(metricChange("raised", 5, 5), { text: "No change", direction: "flat", tone: "neutral" })
  assert.equal(metricChange("recoveredValue", 150000, 100000).text, `+${formatInr(50000)} (+50%)`)
})

test("the chart axis tops out at a clean even number above the tallest column", () => {
  assert.deepEqual(chartScale(0), { max: 4, ticks: [0, 2, 4] })
  assert.deepEqual(chartScale(1), { max: 2, ticks: [0, 1, 2] })
  assert.deepEqual(chartScale(7), { max: 8, ticks: [0, 4, 8] })
  assert.deepEqual(chartScale(23), { max: 30, ticks: [0, 15, 30] })
  assert.deepEqual(chartScale(452), { max: 500, ticks: [0, 250, 500] })
})

test("dates read the Indian way", () => {
  assert.equal(formatInr(123456.4), "₹1,23,456")
  assert.match(formatRange("2026-12-01", "2026-12-05"), /^1 Dec 2026 – 5 Dec 2026$/)
  assert.match(monthLabel("2026-11"), /Nov 2026/)
})

test("the statement table subtotals a month with several marketplaces and totals several months", () => {
  const row = (month: string, marketplaceId: number, filed: number) => ({
    month, marketplaceId, name: `SYN-${marketplaceId}`, filed, filedValue: filed * 100, approved: 0, approvedValue: 0, rejected: 0, rejectedValue: 0, received: 0, receivedValue: 0,
  })
  assert.deepEqual(statementTable([]), [])
  assert.deepEqual(statementTable([row("2026-12", 1, 2)]).map((r) => r.name), ["SYN-1"])
  assert.deepEqual(statementTable([row("2026-12", 1, 2), row("2026-12", 2, 3), row("2026-11", 1, 4)]).map((r) => [r.month, r.name, r.filed, r.filedValue]), [
    ["2026-12", "SYN-1", 2, 200],
    ["2026-12", "SYN-2", 3, 300],
    ["2026-12", "All marketplaces", 5, 500],
    ["2026-11", "SYN-1", 4, 400],
    ["", "All months", 9, 900],
  ])
})

test("the department list is the server's", () => {
  assert.deepEqual(DEPARTMENTS, [...SERVER_DEPARTMENTS])
})
