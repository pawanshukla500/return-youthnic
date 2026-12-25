// Idle-time session checks: which saved panel session is due, and how one portal reading is decided.
// No real browser: a fake supplier browser serves synthetic pages and fails the test if anything is typed or clicked.

import test from "node:test"
import assert from "node:assert/strict"
import type { SupplierBrowserApi } from "./src/browser-adapter.ts"
import { followUpSignInGate, pickSessionCheckPanel, readPortalSession, runSessionCheck, SESSION_CHECK_INTERVAL_MS, ticketCheckLogin } from "./src/session-check.ts"

const NOW = Date.parse("2026-12-09T12:00:00.000Z")
const HOUR = 60 * 60_000
const at = (hoursAgo: number) => new Date(NOW - hoursAgo * HOUR).toISOString()

test("a saved session is due once its last confirmed reading is 6 hours old", () => {
  assert.equal(SESSION_CHECK_INTERVAL_MS, 6 * HOUR)
  const panel = (checkedHoursAgo: number) => ({ key: "amazon", marker: { savedAt: at(100), checkedAt: at(checkedHoursAgo), valid: true }, busy: false, liveView: false })
  assert.equal(pickSessionCheckPanel([panel(5.9)], NOW), null, "checked under 6 h ago")
  assert.equal(pickSessionCheckPanel([panel(6)], NOW), "amazon", "checked 6 h ago")
})

test("a marker from before checks counts its savedAt as the last confirmed reading", () => {
  const legacy = (savedHoursAgo: number) => ({ key: "ajio", marker: { savedAt: at(savedHoursAgo), checkedAt: null, valid: null }, busy: false, liveView: false })
  assert.equal(pickSessionCheckPanel([legacy(1)], NOW), null, "a session saved an hour ago is not visited again yet")
  assert.equal(pickSessionCheckPanel([legacy(30 * 24)], NOW), "ajio", "a session saved a month ago is checked")
})

test("no marker, a busy panel, or a recent try is skipped; the oldest due panel goes first", () => {
  const old = { savedAt: at(200), checkedAt: at(50), valid: true }
  assert.equal(pickSessionCheckPanel([{ key: "meesho", marker: null, busy: false, liveView: false }], NOW), null, "never signed in: nothing to check")
  assert.equal(pickSessionCheckPanel([{ key: "meesho", marker: { savedAt: null, checkedAt: at(50), valid: false }, busy: false, liveView: false }], NOW), null)
  assert.equal(pickSessionCheckPanel([{ key: "flipkart", marker: old, busy: true, liveView: false }], NOW), null, "held or detached panel")
  assert.equal(
    pickSessionCheckPanel([{ key: "flipkart", marker: old, attemptedAt: NOW - HOUR, busy: false, liveView: false }], NOW),
    null,
    "a page that never loaded is not reopened every cycle",
  )
  assert.equal(
    pickSessionCheckPanel(
      [
        { key: "myntra_vb", marker: { savedAt: at(200), checkedAt: at(10), valid: true }, busy: false, liveView: false },
        { key: "amazon", marker: { savedAt: at(300), checkedAt: at(40), valid: false }, busy: false, liveView: false },
        { key: "ajio", marker: old, busy: true, liveView: false },
      ],
      NOW,
    ),
    "amazon",
  )
})

test("a panel with a live tab is never checked by navigation: the operator may be typing a sign-in on it", () => {
  const due = { savedAt: at(200), checkedAt: at(50), valid: true }
  assert.equal(pickSessionCheckPanel([{ key: "amazon", marker: due, busy: false, liveView: true }], NOW), null)
  assert.equal(
    pickSessionCheckPanel(
      [
        { key: "amazon", marker: { ...due, checkedAt: at(90) }, busy: false, liveView: true },
        { key: "ajio", marker: due, busy: false, liveView: false },
      ],
      NOW,
    ),
    "ajio",
    "the next due panel without a live tab goes instead",
  )
})

type Page = { href: string; text: string; hasPassword: boolean; signedInChrome?: boolean } | null

function fakeBrowser(pages: Page[]): SupplierBrowserApi & { visited: string[] } {
  const visited: string[] = []
  let reads = 0
  const forbidden = async (): Promise<never> => {
    throw new Error("a session check must never type or click")
  }
  return {
    visited,
    profileDirectory: "SYN-profile",
    connectToPage: async () => undefined,
    send: async () => undefined,
    navigate: async (url: string) => {
      visited.push(url)
    },
    evaluate: async <T,>() => pages[Math.min(reads++, pages.length - 1)] as T,
    captureScreenshot: async (output: string) => output,
    detectCaptchaOrOtp: async () => ({ challengeDetected: false }),
    delay: async () => new Promise((resolve) => setTimeout(resolve, 5)),
    humanType: forbidden,
    humanClick: forbidden,
    clickByTextIncludes: forbidden,
    clickByExactText: forbidden,
    clickVisibleLabel: forbidden,
    clickLabelInDom: forbidden,
    uploadViaChooser: forbidden,
    setFileInputFiles: forbidden,
    close: async () => undefined,
  }
}

// Read live 2026-12-12: "/" signed in lands on /amazonsell/business, with no visible "Manage Orders" or "Sign out";
// Seller Central's navigation bar and its menu-hidden Log out link are what mark the session.
const AMAZON_HOME: Page = { href: "https://sellercentral.amazon.in/amazonsell/business?ref=SYN", text: "Menu\nSwitch back to the classic Seller Central menu here.\nMy business\nProducts\nSYN-Store\nIndia", hasPassword: false, signedInChrome: true }
const AMAZON_SIGNIN: Page = { href: "https://sellercentral.amazon.in/ap/signin?SYN=1", text: "Sign in. Email or mobile phone number. Password.", hasPassword: true }
const MEESHO_LOGIN: Page = { href: "https://supplier.meesho.com/panel/v3/new/root/login", text: "Login to your supplier panel", hasPassword: false }
const MEESHO_PANEL: Page = { href: "https://supplier.meesho.com/panel/v3/new/growth/SYN-slug/home", text: "Welcome back SYN", hasPassword: false }

test("a signed-in portal reads true, even after the login page redirects", async () => {
  const amazon = fakeBrowser([AMAZON_HOME])
  assert.equal(await readPortalSession(amazon, "Amazon", "https://sellercentral.amazon.in/", 50), true)
  assert.deepEqual(amazon.visited, ["https://sellercentral.amazon.in/"], "one portal visit")
  assert.equal(await readPortalSession(fakeBrowser([MEESHO_LOGIN, MEESHO_PANEL]), "Meesho", "https://supplier.meesho.com/panel/v3/new/root/login", 200), true)
})

test("a portal that stays on its sign-in page reads false", async () => {
  assert.equal(await readPortalSession(fakeBrowser([AMAZON_SIGNIN]), "Amazon", "https://sellercentral.amazon.in/", 30), false)
  // Just opening Seller Central lands on this long public page (Sign in button, no password box): not a session.
  const amazonLanding: Page = { href: "https://sellercentral.amazon.in/", text: "SYN Save on seller fees. Log in. Start selling and reach customers across India today. Sale events. Tools to scale.", hasPassword: false, signedInChrome: false }
  assert.equal(await readPortalSession(fakeBrowser([amazonLanding]), "Amazon", "https://sellercentral.amazon.in/", 30), false, "the signed-out Seller Central landing is not a session")
  // Words alone, without Seller Central's navigation, are not a session either.
  const wordsOnly: Page = { href: "https://sellercentral.amazon.in/home", text: "SYN Seller Central home. Manage Orders, Inventory, Payments. Sign out.", hasPassword: false, signedInChrome: false }
  assert.equal(await readPortalSession(fakeBrowser([wordsOnly]), "Amazon", "https://sellercentral.amazon.in/", 30), false, "no navigation bar, no session")
  const landing: Page = { href: "https://sell.amazon.in/", text: "SYN Start selling on Amazon today and reach crores of customers across India. Register now and grow.", hasPassword: false }
  assert.equal(await readPortalSession(fakeBrowser([landing]), "Amazon", "https://sellercentral.amazon.in/", 30), false, "the public sell.amazon site is not Seller Central")
})

test("a signed-in reading must repeat: a loading shell before the login redirect is not a session", async () => {
  const shell: Page = { href: "https://seller.flipkart.com/index.html#dashboard/returnsV2", text: "SYN-Loading", hasPassword: false }
  const login: Page = { href: "https://seller.flipkart.com/sell-online/login", text: "SYN Login to Seller Hub", hasPassword: true }
  assert.equal(await readPortalSession(fakeBrowser([shell, login]), "Flipkart", shell!.href, 50), false, "shell, then the login page")
  const sameUrlLogin: Page = { href: shell!.href, text: "SYN Login. Username. Password.", hasPassword: true }
  assert.equal(await readPortalSession(fakeBrowser([shell, sameUrlLogin]), "Flipkart", shell!.href, 50), false, "shell, then a login form on the same address")
  assert.equal(await readPortalSession(fakeBrowser([shell]), "Flipkart", shell!.href, 50), true, "the panel stays: signed in")
})

test("Amazon step-up verification on Seller Central is not signed in", async () => {
  const mfa: Page = { href: "https://sellercentral.amazon.in/ap/mfa?arb=SYN-1", text: "Two-Step Verification. Enter the OTP we sent to your phone ending in SYN to continue to Seller Central.", hasPassword: false }
  const cvf: Page = { href: "https://sellercentral.amazon.in/ap/cvf/approval?arb=SYN-2", text: "Approve the notification sent to your device to continue signing in to Seller Central. Waiting for SYN.", hasPassword: false }
  assert.equal(await readPortalSession(fakeBrowser([mfa]), "Amazon", "https://sellercentral.amazon.in/", 30), false)
  assert.equal(await readPortalSession(fakeBrowser([cvf]), "Amazon", "https://sellercentral.amazon.in/", 30), false)
})

test("a page that never loads records nothing", async () => {
  assert.equal(await readPortalSession(fakeBrowser([null]), "Amazon", "https://sellercentral.amazon.in/", 30), null)
  assert.equal(await readPortalSession(fakeBrowser([{ href: "chrome-error://chromewebdata/", text: "SYN", hasPassword: false }]), "Ajio", "https://supplier.ajio.com/returns", 30), null)
})

test("a check owns the supplier profile while it reads and gives it back after, closing the browser once", async () => {
  const flags: boolean[] = []
  let inFlight = false
  let closed = 0
  const recorded: boolean[] = []
  const result = await runSessionCheck({
    setInFlight: (value) => {
      inFlight = value
      flags.push(value)
    },
    open: async () => {
      assert.equal(inFlight, true, "the profile is taken before the browser opens")
      return { browser: fakeBrowser([AMAZON_HOME]), close: async () => void closed++ }
    },
    read: async () => {
      assert.equal(inFlight, true, "filing cannot start while the portal is read")
      return false
    },
    record: async (signedIn) => void recorded.push(signedIn),
  })
  assert.equal(result, false)
  assert.deepEqual(recorded, [false])
  assert.equal(inFlight, false)
  assert.equal(closed, 1)
  assert.equal(flags[0], true)
})

test("a check that hangs is given up by the watchdog: the profile is freed and a late reading is not recorded", async () => {
  let inFlight = false
  let finishRead: (value: boolean) => void = () => undefined
  let closed = 0
  const recorded: boolean[] = []
  // The watchdog timer is unref'd (it never keeps the engine alive), so this test holds the event loop open itself.
  const keepAlive = setTimeout(() => undefined, 5_000)
  const result = await runSessionCheck({
    setInFlight: (value) => void (inFlight = value),
    open: async () => ({ browser: fakeBrowser([AMAZON_HOME]), close: async () => void closed++ }),
    read: () => new Promise<boolean>((resolve) => (finishRead = resolve)),
    record: async (signedIn) => void recorded.push(signedIn),
    timeoutMs: 20,
  })
  clearTimeout(keepAlive)
  assert.equal(result, null)
  assert.equal(inFlight, false, "filing is not wedged behind a hung check")
  finishRead(true)
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.deepEqual(recorded, [], "the late answer is dropped")
  assert.equal(closed, 1, "the browser still closes")
})

test("a check that throws frees the profile and reports the error", async () => {
  let inFlight = false
  await assert.rejects(
    runSessionCheck({
      setInFlight: (value) => void (inFlight = value),
      open: async () => {
        throw new Error("SYN browser failed to start")
      },
      read: async () => true,
      record: async () => undefined,
    }),
    /SYN browser failed to start/,
  )
  assert.equal(inFlight, false)
})

test("a ticket check asks a person to sign in only when the bot cannot sign the panel in itself (owner, 2026-12-13)", () => {
  const gate = (over: Partial<Parameters<typeof followUpSignInGate>[0]>) =>
    followUpSignInGate({ sessionSaved: false, markerSignedOut: true, loginAvailable: false, automated: true, signedOutForMs: HOUR, ...over })
  assert.equal(gate({ sessionSaved: true }), "check", "a saved session is read")
  assert.equal(gate({ loginAvailable: true }), "check", "a login in memory is typed by the reader")
  // After a restart the engine has no login in memory until a claim brings one: the next claim signs Meesho in itself.
  assert.equal(gate({}), "postpone", "a filing panel found signed out waits for its next claim, no task")
  assert.equal(gate({ automated: false }), "ask", "a panel the bot never signs in to (Amazon, Ajio) needs a person")
  assert.equal(gate({ markerSignedOut: false }), "ask", "never signed in on this PC: a person connects it")
  // A day with no claim to sign it in (Myntra EJ files nothing): a person is asked after all.
  assert.equal(gate({ signedOutForMs: 25 * HOUR }), "ask")
})

test("the marker keeps the first signed-out reading of a run, and a sign-in ends the run", async () => {
  const fs = await import("node:fs")
  const os = await import("node:os")
  const path = await import("node:path")
  const { readSessionMarker, recordSessionCheck, writeSessionMarker } = await import("./src/supplier-session.ts")
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "SYN-signed-out-"))
  try {
    writeSessionMarker(dir, "SYN-Meesho")
    assert.equal(readSessionMarker(dir)?.signedOutSince, null)
    recordSessionCheck(dir, false)
    const first = readSessionMarker(dir)?.signedOutSince
    assert.ok(first, "the first signed-out reading is kept")
    await new Promise((resolve) => setTimeout(resolve, 5))
    recordSessionCheck(dir, false)
    assert.equal(readSessionMarker(dir)?.signedOutSince, first, "a later signed-out reading keeps the first time")
    recordSessionCheck(dir, true)
    assert.equal(readSessionMarker(dir)?.signedOutSince, null, "signed in again: the run is over")
    // A marker an older build wrote signed out has no signedOutSince: its last check is when it was found signed out,
    // so the 24 h wait counts from then, not from the upgrade.
    const old = new Date(Date.now() - 30 * HOUR).toISOString()
    fs.writeFileSync(path.join(dir, "return-app-session.json"), JSON.stringify({ accountName: "SYN-Meesho", savedAt: old, checkedAt: old, valid: false }))
    assert.equal(readSessionMarker(dir)?.signedOutSince, old)
    recordSessionCheck(dir, false)
    assert.equal(readSessionMarker(dir)?.signedOutSince, old, "a new signed-out reading keeps the older time")
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("a ticket check after a restart signs in with the saved login, read fresh and never for an assisted panel", async () => {
  const claim = { username: "SYN-claim-user", password: "SYN-claim-pass" }
  const saved = { username: "SYN-saved-user", password: "SYN-saved-pass", accountName: "SYN", portalUrl: "" }
  let reads = 0
  const read = async () => { reads += 1; return saved }
  assert.deepEqual(await ticketCheckLogin(true, claim, read), claim)
  assert.equal(reads, 0, "the last claim's login is enough")
  assert.deepEqual(await ticketCheckLogin(true, undefined, read), { username: saved.username, password: saved.password })
  assert.equal(await ticketCheckLogin(false, undefined, read), undefined, "a person signs Amazon in")
  assert.equal(reads, 1)
  assert.equal(await ticketCheckLogin(true, undefined, async () => null), undefined, "nothing saved, or not an Admin")
  assert.equal(await ticketCheckLogin(true, undefined, async () => { throw new Error("SYN signed out") }), undefined)
})
