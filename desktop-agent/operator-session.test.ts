import { after, afterEach, describe, it } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

process.env.AGENT_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "SYN-operator-session-"))
process.env.BACKEND_URL = "http://127.0.0.1:1"

const { currentOperator, loginOperator, operatorAuthorization } = await import("./src/operator-session.ts")

const realFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = realFetch
})
after(() => {
  fs.rmSync(String(process.env.AGENT_DATA_DIR), { recursive: true, force: true })
})

/** Signs in on a stub server, then answers /api/auth/me with `me`. */
async function signedInThen(me: () => Response): Promise<void> {
  const user = { name: "SYN-Operator", email: "SYN-operator@example.com", role: "Admin" }
  globalThis.fetch = (async (input: string | URL) =>
    String(input).endsWith("/api/auth/login") ? Response.json({ token: "SYN-token", user }) : me()) as typeof fetch
  assert.equal((await loginOperator("SYN-operator@example.com", "SYN-pass")).ok, true)
}

describe("saved operator sign-in", () => {
  it("survives a server error, a missing route and rate limiting, so a deploy does not stop the worker", async () => {
    for (const status of [500, 502, 503, 404, 429]) {
      await signedInThen(() => new Response("SYN", { status }))
      assert.equal((await currentOperator())?.name, "SYN-Operator", `HTTP ${status}`)
      assert.equal(operatorAuthorization(), "Bearer SYN-token", `HTTP ${status} keeps the token`)
    }
  })

  it("survives a network drop", async () => {
    await signedInThen(() => {
      throw new Error("SYN network down")
    })
    assert.equal((await currentOperator())?.name, "SYN-Operator")
  })

  it("is cleared when the server refuses the token", async () => {
    for (const status of [401, 403]) {
      await signedInThen(() => new Response("SYN", { status }))
      assert.equal(await currentOperator(), null, `HTTP ${status}`)
      assert.equal(operatorAuthorization(), null, `HTTP ${status} removes the token`)
    }
  })
})
