import { test } from "node:test"
import assert from "node:assert/strict"
import { forgetSignedIn, loginAlertDue, signedOutPanels } from "./portal-login-alert"
import type { AutomationAgent, AutomationPanelStatus } from "./types"

const panel = (key: string, over: Partial<AutomationPanelStatus> = {}): AutomationPanelStatus => ({
  key, name: `SYN ${key}`, automated: true, state: "idle", reloginRequired: false, sessionSavedAt: null,
  sessionValid: true, lastResult: null, lastResultAt: null, consecutiveErrors: 0, ...over,
})
const agent = (status: AutomationAgent["status"], panels: AutomationPanelStatus[], active = false): AutomationAgent => ({
  id: 1, agentUuid: "SYN", agentName: "SYN-PC", hostname: "SYN", platform: "SYN", version: "0", status,
  lastHeartbeatAt: "", currentTaskInfo: { panels }, isAuthorized: true, active,
})

test("only the working PC's signed-out panels are asked about", () => {
  const out = [panel("a", { sessionValid: false }), panel("b", { reloginRequired: true }), panel("c"), panel("d", { sessionValid: null })]
  assert.deepEqual(signedOutPanels([agent("offline", [panel("z", { sessionValid: false })], true), agent("online", out)]).panels.map((p) => p.key), ["a", "b"])
  assert.deepEqual(signedOutPanels([agent("offline", out, true)]).panels, [])
  assert.deepEqual(signedOutPanels([]).panels, [])
})

test("remind me later hides it until the time is up or another panel signs out", () => {
  const snooze = { until: 1000, keys: ["a"] }
  assert.equal(loginAlertDue([], null, 0), false)
  assert.equal(loginAlertDue(["a"], null, 0), true)
  assert.equal(loginAlertDue(["a"], snooze, 999), false)
  assert.equal(loginAlertDue(["a", "b"], snooze, 999), true)
  assert.equal(loginAlertDue(["a"], snooze, 1000), true)
})

test("a marketplace that signed back in is asked about at its next sign-out", () => {
  const snooze = { until: 1000, keys: ["a", "b"] }
  assert.equal(forgetSignedIn(snooze, ["a", "b", "c"]), snooze)
  const kept = forgetSignedIn(snooze, ["b"])
  assert.deepEqual(kept, { until: 1000, keys: ["b"] })
  assert.equal(loginAlertDue(["a", "b"], kept, 0), true)
})
