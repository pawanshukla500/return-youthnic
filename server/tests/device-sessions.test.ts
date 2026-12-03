import { test } from "node:test"
import assert from "node:assert/strict"
import {
  hashToken,
  generateToken,
  parseDeviceName,
  parseCookies,
  validateSessionToken,
  DEFAULT_SESSION_CONFIG,
  SESSION_COOKIE_NAME,
} from "../auth.js"
import type pg from "pg"

test("generateToken produces a high-entropy 64-character hex string", () => {
  const token1 = generateToken()
  const token2 = generateToken()
  assert.equal(typeof token1, "string")
  assert.equal(token1.length, 64)
  assert.match(token1, /^[0-9a-f]{64}$/)
  assert.notEqual(token1, token2)
})

test("hashToken generates consistent SHA-256 hex digest", () => {
  const token = "abcdef1234567890abcdef1234567890abcdef1234567890abcdef1234567890"
  const hash1 = hashToken(token)
  const hash2 = hashToken(token)
  assert.equal(hash1, hash2)
  assert.equal(hash1.length, 64)
  assert.match(hash1, /^[0-9a-f]{64}$/)
})

test("parseDeviceName identifies OS and browser correctly", () => {
  assert.equal(
    parseDeviceName("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0 Edg/120.0"),
    "Edge on Windows PC",
  )
  assert.equal(
    parseDeviceName("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0 Safari/537.36"),
    "Chrome on Windows PC",
  )
  assert.equal(
    parseDeviceName("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Safari/605.1.15"),
    "Safari on Mac",
  )
  assert.equal(
    parseDeviceName("Mozilla/5.0 (Linux; Android 13; SM-G991B) AppleWebKit/537.36 Chrome/110.0 Mobile Safari/537.36"),
    "Chrome on Android Device",
  )
  assert.equal(
    parseDeviceName("Mozilla/5.0 (iPhone; CPU iPhone OS 16_5 like Mac OS X) AppleWebKit/605.1.15 Version/16.5 Mobile/15E148 Safari/604.1"),
    "Safari on iOS Device",
  )
  assert.equal(parseDeviceName(""), "Warehouse Terminal")
})

const APP_UA = "ReturnScan/1.0.100 (10100; Android 14)"
const CHROME_ANDROID_UA = "Mozilla/5.0 (Linux; Android 13; SM-G991B) AppleWebKit/537.36 Chrome/110.0 Mobile Safari/537.36"

test("parseDeviceName keeps the Android app's version and still names browsers", () => {
  assert.equal(parseDeviceName(APP_UA), "Return Scan app 1.0.100 (10100) on Android 14")
  assert.equal(parseDeviceName(CHROME_ANDROID_UA), "Chrome on Android Device")
  assert.equal(parseDeviceName("okhttp/4.12.0"), "Browser on Device")
})

// A session last touched 10 minutes ago, so validation renews it and records the User-Agent of this request.
async function renewWith(userAgent: string): Promise<unknown[]> {
  let updateParams: unknown[] = []
  const db = {
    query: async (sql: string, params: unknown[] = []) => {
      if (sql.includes("WHERE s.token_hash")) {
        const future = new Date(Date.now() + 60 * 60 * 1000)
        return {
          rows: [{
            session_id: 7, user_id: 3, is_remembered: true, expires_at: future, idle_expires_at: future,
            last_active_at: new Date(Date.now() - 10 * 60 * 1000), revoked_at: null, user_status: "active",
          }],
        }
      }
      if (sql.startsWith("UPDATE user_sessions")) updateParams = params
      return { rows: [] }
    },
  } as unknown as pg.Pool
  const validated = await validateSessionToken(db, "SYN-token-0123456789abcdef", "u.id", userAgent)
  assert.equal(validated?.sessionId, 7)
  return updateParams
}

test("an app session takes the version the app sends now; a browser session keeps its sign-in record", async () => {
  const app = await renewWith(APP_UA)
  assert.equal(app[3], APP_UA)
  assert.equal(app[4], "Return Scan app 1.0.100 (10100) on Android 14")

  const browser = await renewWith(CHROME_ANDROID_UA)
  assert.equal(browser[3], null)
  assert.equal(browser[4], null)
})

test("parseCookies extracts individual cookies properly", () => {
  const header = `return_session=abc123token; return_token=legacyToken; other_val=something%20else`
  const cookies = parseCookies(header)
  assert.equal(cookies[SESSION_COOKIE_NAME], "abc123token")
  assert.equal(cookies.return_token, "legacyToken")
  assert.equal(cookies.other_val, "something else")
  assert.equal(parseCookies("")[SESSION_COOKIE_NAME], undefined)
})

test("DEFAULT_SESSION_CONFIG adheres to warehouse device specifications", () => {
  assert.equal(DEFAULT_SESSION_CONFIG.rememberDurationDays, 30)
  assert.equal(DEFAULT_SESSION_CONFIG.rememberIdleDays, 7)
  assert.equal(DEFAULT_SESSION_CONFIG.standardDurationHours, 24)
  assert.equal(DEFAULT_SESSION_CONFIG.standardIdleHours, 4)
})
