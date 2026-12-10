import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test, { after, describe, it } from "node:test"
import { Window } from "happy-dom"
import { clearSessionMarker, profileDirFor, readSessionSavedAt, sessionMarkerPath, supplierSessionDir, writeSessionMarker } from "./src/supplier-session.ts"
import {
  AUTO_LOGIN_WINDOW_MS,
  completePortalLogin,
  isPortalLoggedIn,
  LOGIN_CHALLENGE_SCRIPT,
  MARK_LOGIN_BUTTON_SCRIPT,
  portalLoginSavePayload,
  REFUSED_LOGIN_SCRIPT,
  requireApprovalBeforeSubmitForMarketplace,
  secretFromEnvironment,
  takeAutoLoginAttempt,
  type PortalLoginRow,
} from "./src/portal-login.ts"

// Every temp folder a test makes is removed once the file's tests end.
const tempDirs: string[] = []
const tempDir = (prefix: string): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}
after(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true })
})

test("marketplace profile folders stay stable for saved cookies", () => {
  const root = path.join(os.tmpdir(), "return-app-profiles")
  assert.equal(profileDirFor(root, "Meesho"), path.join(root, "profile-meesho"))
  assert.equal(profileDirFor(root, "Myntra VB"), path.join(root, "profile-myntra_vb"))
})

test("a saved supplier session is read back from the profile folder", () => {
  const dir = tempDir("return-app-session-")
  assert.equal(readSessionSavedAt(dir), null)
  fs.writeFileSync(sessionMarkerPath(dir), JSON.stringify({ accountName: "Meesho", savedAt: "2026-10-16T12:00:00.000Z" }))
  assert.equal(readSessionSavedAt(dir), "2026-10-16T12:00:00.000Z")
})

test("isPortalLoggedIn: Myntra's public landing page on the portal host is not a signed-in panel", () => {
  const landing = "Sell On Myntra\nSuccess Stories\nServices\nFAQs\nLOGIN\nREGISTER\nENROLL NOW"
  assert.equal(isPortalLoggedIn("Myntra VB", "https://partners.myntrainfo.com/", landing, false), false)
  assert.equal(isPortalLoggedIn("Myntra EJ", "https://partners.myntrainfo.com/SPF?ticketId=10000001", landing, false), false)
  const dashboard = "FBM/PPMP/MDirect\nPartner Portal\nHome\nOrders & Returns\nSeller Protection Fund"
  assert.equal(isPortalLoggedIn("Myntra VB", "https://partners.myntrainfo.com/Dashboard?tab=overview", dashboard, false), true)
})

test("isPortalLoggedIn: merely opening Seller Central is not an Amazon sign-in", () => {
  // The signed-out landing is a long page with a Sign in button and no password box: length proves nothing.
  const landing =
    "Sell on Amazon Seller Central Sign in Start selling Reach millions of customers " +
    "Grow your business with Fulfilment by Amazon, advertising and seller tools. " +
    "Create your seller account today and list your products for buyers across India."
  assert.equal(isPortalLoggedIn("Amazon", "https://sellercentral.amazon.in/", landing, false), false)
  assert.equal(isPortalLoggedIn("Amazon", "https://sellercentral.amazon.in/home", landing, false), false)
  // The auth platform's step-up pages have no password box either.
  assert.equal(isPortalLoggedIn("Amazon", "https://sellercentral.amazon.in/ap/mfa", landing, false), false)
  // A long page on the public selling site is not Seller Central at all.
  assert.equal(isPortalLoggedIn("Amazon", "https://sell.amazon.in/", landing, false), false)
  // The signed-in workspace chrome counts.
  const workspace =
    "Seller Central Home Orders Manage Orders Inventory Payments Reports Advertising Your account Sign out " +
    "Sales summary and account health for the store."
  assert.equal(isPortalLoggedIn("Amazon", "https://sellercentral.amazon.in/home", workspace, false), true)
  // A password box always wins, workspace text or not.
  assert.equal(isPortalLoggedIn("Amazon", "https://sellercentral.amazon.in/home", workspace, true), false)
})

test("isPortalLoggedIn correctly recognizes Meesho supplier panel states", () => {
  // Logged-in Meesho experiences
  assert.equal(
    isPortalLoggedIn("Meesho", "https://supplier.meesho.com/experience/yqcue/home", "Orders and Returns", false),
    true,
    "should identify /experience/ route as logged in"
  )
  assert.equal(
    isPortalLoggedIn("Meesho", "https://supplier.meesho.com/growth/support", "Support Tickets", false),
    true,
    "should identify /growth/ route as logged in"
  )
  assert.equal(
    isPortalLoggedIn("Meesho", "https://supplier.meesho.com/panel/v3/new/home", "", false),
    true,
    "should identify /panel/v3/new/ route as logged in"
  )
  assert.equal(
    isPortalLoggedIn("Meesho", "https://supplier.meesho.com/home", "", false),
    true,
    "should identify /home root dashboard as logged in"
  )
  assert.equal(
    isPortalLoggedIn("Meesho", "https://supplier.meesho.com/", "", false),
    true,
    "should identify supplier.meesho.com/ root as logged in"
  )
  assert.equal(
    isPortalLoggedIn("Meesho", "https://supplier.meesho.com/dashboard", "Welcome back seller! Pending Orders: 5", false),
    true,
    "should identify welcome text as logged in"
  )

  // Unauthenticated / login page states
  assert.equal(
    isPortalLoggedIn("Meesho", "https://supplier.meesho.com/help", "Customer Support and Returns policy", false),
    false,
    "should reject generic support or returns text outside authenticated panel"
  )
  assert.equal(
    isPortalLoggedIn("Meesho", "https://supplier.meesho.com/panel/v3/new/root/login", "Welcome back", false),
    false,
    "should reject login page even if text says Welcome back"
  )
  assert.equal(
    isPortalLoggedIn("Meesho", "https://supplier.meesho.com/experience/yqcue/home", "", true),
    false,
    "should reject if password input is present"
  )
})

test("isPortalLoggedIn handles non-Meesho generic portals", () => {
  const longText = "A".repeat(100)
  assert.equal(
    isPortalLoggedIn("Flipkart", "https://seller.flipkart.com/index.html", longText, false),
    true
  )
  assert.equal(
    isPortalLoggedIn("Flipkart", "https://seller.flipkart.com/login", longText, false),
    false
  )
  assert.equal(
    isPortalLoggedIn("Flipkart", "https://seller.flipkart.com/dashboard", longText, true),
    false
  )
})

test("secretFromEnvironment resolves Meesho credentials when environment variables are set", () => {
  const envKeys = [
    "MEESHOID",
    "MEESHO_ID",
    "MEESHO_USERNAME",
    "MEESHO_PWD",
    "MEESHO_PASSWORD",
    "MEESHO_PASS",
  ] as const
  const originalEnv: Record<string, string | undefined> = {}
  for (const key of envKeys) {
    originalEnv[key] = process.env[key]
  }

  try {
    for (const key of envKeys) {
      delete process.env[key]
    }

    assert.equal(secretFromEnvironment("Meesho"), null)

    process.env.MEESHOID = "seller@example.com"
    process.env.MEESHO_PWD = "secretpassword"
    const resolved = secretFromEnvironment("Meesho")
    assert.ok(resolved)
    assert.equal(resolved?.username, "seller@example.com")
    assert.equal(resolved?.password, "secretpassword")
    assert.equal(resolved?.portalUrl, "https://supplier.meesho.com/panel/v3/new/root/login")

    // Non-meesho marketplace returns null
    assert.equal(secretFromEnvironment("Amazon"), null)
  } finally {
    for (const key of envKeys) {
      if (originalEnv[key] !== undefined) {
        process.env[key] = originalEnv[key]
      } else {
        delete process.env[key]
      }
    }
  }
})

test("Meesho login save enables full-auto; other panels keep approval", () => {
  const row = (accountName: string): PortalLoginRow => ({
    id: 7,
    marketplaceId: 3,
    marketplaceName: accountName,
    accountName,
    portalUrl: "https://supplier.meesho.com/panel/v3/new/root/login",
    usernameMasked: "SY-***",
    requireApprovalBeforeSubmit: true,
    sessionSavedAt: null,
  })
  assert.equal(requireApprovalBeforeSubmitForMarketplace("Meesho"), false)
  assert.equal(requireApprovalBeforeSubmitForMarketplace("SYN-Meesho VB Exports"), false)
  assert.equal(requireApprovalBeforeSubmitForMarketplace("Flipkart"), true)
  const meesho = portalLoginSavePayload(row("Meesho"), "SYN-user", "SYN-pass")
  assert.equal(meesho.requireApprovalBeforeSubmit, false)
  assert.equal(meesho.automationMode, "autonomous")
  const flipkart = portalLoginSavePayload(row("Flipkart"), "SYN-user", "SYN-pass")
  assert.equal(flipkart.requireApprovalBeforeSubmit, true)
  assert.equal(flipkart.automationMode, "assisted")
  // An Admin who switched approval off for an account keeps that choice when the desktop saves the login.
  const myntraAuto = portalLoginSavePayload({ ...row("Myntra EJ"), requireApprovalBeforeSubmit: false }, "SYN-user", "SYN-pass")
  assert.equal(myntraAuto.requireApprovalBeforeSubmit, false)
  assert.equal(myntraAuto.automationMode, "autonomous")
})

test("secretFromEnvironment respects alias fallback precedence for Meesho credentials", () => {
  const envKeys = [
    "MEESHOID",
    "MEESHO_ID",
    "MEESHO_USERNAME",
    "MEESHO_PWD",
    "MEESHO_PASSWORD",
    "MEESHO_PASS",
  ] as const
  const originalEnv: Record<string, string | undefined> = {}
  for (const key of envKeys) {
    originalEnv[key] = process.env[key]
  }

  try {
    for (const key of envKeys) {
      delete process.env[key]
    }

    // Set fallback aliases
    process.env.MEESHO_USERNAME = "user_fallback@example.com"
    process.env.MEESHO_PASS = "pass_fallback"
    let resolved = secretFromEnvironment("Meesho")
    assert.equal(resolved?.username, "user_fallback@example.com")
    assert.equal(resolved?.password, "pass_fallback")

    // Primary alias MEESHO_ID takes precedence over MEESHO_USERNAME
    process.env.MEESHO_ID = "user_id@example.com"
    process.env.MEESHO_PASSWORD = "pass_password"
    resolved = secretFromEnvironment("Meesho")
    assert.equal(resolved?.username, "user_id@example.com")
    assert.equal(resolved?.password, "pass_password")

    // MEESHOID takes precedence over MEESHO_ID
    process.env.MEESHOID = "user_root@example.com"
    process.env.MEESHO_PWD = "pass_root"
    resolved = secretFromEnvironment("Meesho")
    assert.equal(resolved?.username, "user_root@example.com")
    assert.equal(resolved?.password, "pass_root")
  } finally {
    for (const key of envKeys) {
      if (originalEnv[key] !== undefined) {
        process.env[key] = originalEnv[key]
      } else {
        delete process.env[key]
      }
    }
  }
})

test("clearSessionMarker clears expired session markers cleanly and tolerates missing markers", () => {
  const dir = tempDir("SYN-session-clear-")
  assert.equal(clearSessionMarker(dir), false)
  writeSessionMarker(dir, "Meesho")
  assert.ok(readSessionSavedAt(dir))
  assert.equal(clearSessionMarker(dir), true)
  assert.equal(readSessionSavedAt(dir), null)
})

test("isPortalLoggedIn rejects Meesho OTP and registration routes", () => {
  assert.equal(isPortalLoggedIn("Meesho", "https://supplier.meesho.com/panel/v3/new/root/otp", "Enter OTP", false), false)
  assert.equal(isPortalLoggedIn("Meesho", "https://supplier.meesho.com/panel/v3/new/root/register", "Register", false), false)
})

test("portalLoginSavePayload omits empty secrets when upgrading Meesho to autonomous and upgrades v2 portal URL", () => {
  const legacyRow: PortalLoginRow = {
    id: 9,
    marketplaceId: 3,
    marketplaceName: "Meesho",
    accountName: "Meesho",
    portalUrl: "https://supplier.meesho.com/panel/v2/new/returns/claims",
    usernameMasked: "SY-***",
    requireApprovalBeforeSubmit: true,
    sessionSavedAt: null,
  }
  const upgraded = portalLoginSavePayload(legacyRow)
  assert.equal(upgraded.portalUrl, "https://supplier.meesho.com/panel/v3/new/root/login")
  assert.equal(upgraded.automationMode, "autonomous")
  assert.equal(upgraded.requireApprovalBeforeSubmit, false)
  assert.equal("username" in upgraded, false)
  assert.equal("password" in upgraded, false)
})

test("completePortalLogin fails fast on expired session when failFastOnManualPrompt is true and clears stale marker", async () => {
  const dir = tempDir("SYN-failfast-")
  writeSessionMarker(dir, "Meesho")
  let shownManual = false
  const stubBrowser: any = {
    profileDirectory: dir,
    async navigate() {},
    async evaluate(script: string) {
      if (script.includes("isPortalLoggedIn")) return false
      if (script.includes("#loginbutton")) return false
      if (script.includes('input[type="password"]')) return true
      return false
    },
    async humanClick() { return true },
    async humanType() { return true },
    async detectCaptchaOrOtp() { return { challengeDetected: false } },
    async showForManualStep() { shownManual = true },
    async delay() {},
    async close() {},
  }
  const origNow = Date.now
  let fakeNow = 10_000
  Date.now = () => {
    fakeNow += 2000
    return fakeNow
  }
  try {
    const res = await completePortalLogin(stubBrowser, {
      marketplace: "Meesho",
      portalUrl: "https://supplier.meesho.com/panel/v3/new/root/login",
      username: "",
      password: "",
      failFastOnManualPrompt: true,
      waitMs: 60000,
      sessionDir: dir,
    })
    assert.equal(res.ok, false)
    assert.equal(res.loginRequired, true)
    assert.equal(shownManual, true)
    assert.equal(readSessionSavedAt(dir), null, "stale session marker must be removed on expiry")
  } finally {
    Date.now = origNow
  }
})

// Owner decision 2026-12-08: the bot fills the saved login and presses Log in itself; a captcha, a code or a refused
// password stops it and a person finishes the login.
type StubState = {
  loggedIn: () => boolean
  passwordBox: () => boolean
  userBox?: () => boolean
  button?: () => string
  refused?: () => string
  challenge?: () => string
}
function loginStub(state: StubState) {
  const calls = { typed: [] as string[], clicks: [] as string[], shown: 0 }
  const browser: any = {
    profileDirectory: "persist:supplier-syn",
    async navigate() {},
    async evaluate(script: string) {
      if (script.includes("/*ra:login-button*/")) return state.button ? state.button() : "log in"
      if (script.includes("/*ra:login-refused*/")) return state.refused ? state.refused() : ""
      if (script.includes("/*ra:login-challenge*/")) return state.challenge ? state.challenge() : ""
      if (script.includes("isPortalLoggedIn")) return state.loggedIn()
      if (script.includes("#loginbutton")) return false
      if (script.includes('input[type="password"], input[name="password"]')) return state.passwordBox()
      if (script.includes("Boolean(document.querySelector(")) return state.userBox ? state.userBox() : true
      return false
    },
    async humanType(selector: string) {
      calls.typed.push(selector)
      return true
    },
    async humanClick(selector: string) {
      calls.clicks.push(selector)
      return true
    },
    async detectCaptchaOrOtp() { return { challengeDetected: false } },
    async showForManualStep() { calls.shown += 1 },
    async delay() {},
    async close() {},
  }
  return { browser, calls }
}

// The login loop polls until its deadline; a fake clock that moves a second per read keeps a never-ending login fast.
async function onFakeClock<T>(run: () => Promise<T>): Promise<T> {
  const realNow = Date.now
  let now = realNow()
  Date.now = () => (now += 1000)
  try {
    return await run()
  } finally {
    Date.now = realNow
  }
}

const SYN_LOGIN = { username: "SYN-user", password: "SYN-pass" }
const claimLogin = (marketplace: string, sessionDir: string) => ({
  marketplace,
  portalUrl: "https://partners.myntrainfo.com/returns",
  ...SYN_LOGIN,
  failFastOnManualPrompt: true,
  waitMs: 25000,
  sessionDir,
})

test("completePortalLogin fills the saved login during a claim, presses Log in itself and saves the session", async () => {
  const dir = tempDir("SYN-auto-login-")
  let clicked = false
  const { browser, calls } = loginStub({ loggedIn: () => clicked, passwordBox: () => !clicked })
  const click = browser.humanClick
  browser.humanClick = async (selector: string) => { clicked = true; return click(selector) }
  const res = await completePortalLogin(browser, claimLogin("Myntra EJ", dir))
  assert.equal(res.ok, true)
  assert.equal(calls.typed.length, 2, "ID then password")
  assert.ok(calls.typed[1].includes('type="password"'))
  assert.deepEqual(calls.clicks, ['[data-return-app-login="1"]'], "the marked login button is pressed once")
  assert.ok(readSessionSavedAt(dir), "the session marker is written")
  assert.equal(calls.shown, 0, "nobody is called to the browser")
})

test("completePortalLogin holds for a person when the Log in button is gone before the click, instead of waiting it out", async () => {
  const dir = tempDir("SYN-click-missed-")
  try {
    const { browser, calls } = loginStub({ loggedIn: () => false, passwordBox: () => true })
    browser.humanClick = async (selector: string) => { calls.clicks.push(selector); return false }
    const res = await onFakeClock(() => completePortalLogin(browser, claimLogin("Flipkart", dir)))
    assert.equal(res.ok, false)
    assert.equal(res.loginRequired, true)
    assert.match(res.message, /saved ID and password are filled in\. Click Log in/)
    assert.equal(calls.clicks.length, 1, "one press tried, never repeated")
    assert.equal(calls.shown, 1, "the browser is shown to the person")
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("completePortalLogin carries a two-step login through Next to the password during a claim", async () => {
  const dir = tempDir("SYN-two-step-")
  const { browser, calls } = loginStub({
    loggedIn: () => calls.clicks.length >= 2,
    passwordBox: () => calls.clicks.length >= 1,
    userBox: () => calls.clicks.length === 0,
    button: () => (calls.clicks.length === 0 ? "next" : "log in"),
  })
  const res = await completePortalLogin(browser, { ...claimLogin("Flipkart", dir), portalUrl: "https://seller.flipkart.com/index.html#dashboard/returns-v2" })
  assert.equal(res.ok, true)
  assert.equal(calls.typed.length, 2, "the ID on the first page, the password once Next opened it")
  assert.equal(calls.typed[0].includes('type="password"'), false)
  assert.ok(calls.typed[1].includes('type="password"'))
  assert.equal(calls.clicks.length, 2, "Next, then Log in")
  assert.match(fs.readFileSync(path.join(dir, "return-app-auto-login.json"), "utf8"), /"attempts":\[\d+\]/, "one login attempt, not two")
})

test("completePortalLogin stops for a person when the portal asks for a code after Log in", async () => {
  const dir = tempDir("SYN-otp-")
  writeSessionMarker(dir, "Flipkart")
  const { browser, calls } = loginStub({ loggedIn: () => false, passwordBox: () => calls.clicks.length === 0, challenge: () => (calls.clicks.length ? "one-time code" : "") })
  const res = await completePortalLogin(browser, claimLogin("Flipkart", dir))
  assert.equal(res.ok, false)
  assert.equal(res.loginRequired, true)
  assert.match(res.message, /asks for verification \(one-time code\)/)
  assert.equal(calls.clicks.length, 1)
  assert.equal(calls.shown, 1, "the browser is shown to the person")
  assert.equal(readSessionSavedAt(dir), null, "the stale marker is removed")
})

test("completePortalLogin never retries a refused password on its own, but Test Login may", async () => {
  const dir = tempDir("SYN-refused-")
  const first = loginStub({ loggedIn: () => false, passwordBox: () => true, refused: () => "Incorrect password. Try again." })
  const res = await completePortalLogin(first.browser, claimLogin("Myntra VB", dir))
  assert.equal(res.loginRequired, true)
  assert.match(res.message, /refused the saved ID or password \("Incorrect password\. Try again\."\)/)
  assert.equal(first.calls.clicks.length, 1)

  const next = loginStub({ loggedIn: () => false, passwordBox: () => true })
  const held = await completePortalLogin(next.browser, claimLogin("Myntra VB", dir))
  assert.equal(held.loginRequired, true)
  assert.match(held.message, /does not try it again/)
  assert.equal(next.calls.clicks.length, 0, "the next claim does not press Log in with the refused login")

  // Test Login has a person watching: it presses Log in, and a login that opens the panel ends the refusal.
  const attended = loginStub({ loggedIn: () => attended.calls.clicks.length > 0, passwordBox: () => attended.calls.clicks.length === 0 })
  assert.equal((await completePortalLogin(attended.browser, { ...claimLogin("Myntra VB", dir), failFastOnManualPrompt: false })).ok, true)
  assert.equal(attended.calls.clicks.length, 1)
  assert.equal(takeAutoLoginAttempt(dir, "Myntra VB", SYN_LOGIN), null, "after a good login the bot may try again")
})

test("a password corrected after a refusal is tried; only the refused login is held", async () => {
  const dir = tempDir("SYN-refused-changed-")
  const old = loginStub({ loggedIn: () => false, passwordBox: () => true, refused: () => "Incorrect password. Try again." })
  await completePortalLogin(old.browser, { ...claimLogin("Flipkart", dir), password: "SYN-old" })
  assert.equal(old.calls.clicks.length, 1)
  const corrected = loginStub({ loggedIn: () => corrected.calls.clicks.length > 0, passwordBox: () => corrected.calls.clicks.length === 0 })
  const res = await completePortalLogin(corrected.browser, { ...claimLogin("Flipkart", dir), password: "SYN-new" })
  assert.equal(res.ok, true)
  assert.equal(corrected.calls.clicks.length, 1, "the corrected password presses Log in")
})

test("a captcha beside the login form: the saved login is still filled, and nothing presses Log in", async () => {
  const dir = tempDir("SYN-captcha-form-")
  const claim = loginStub({ loggedIn: () => false, passwordBox: () => true, challenge: () => "captcha" })
  const held = await completePortalLogin(claim.browser, claimLogin("Flipkart", dir))
  assert.match(held.message, /asks for verification \(captcha\)/)
  assert.equal(claim.calls.typed.length, 2, "the ID and password are typed for the person")
  assert.equal(claim.calls.clicks.length, 0)
  assert.equal(fs.existsSync(path.join(dir, "return-app-auto-login.json")), false, "no attempt is spent without a click")

  // Test Login has a person watching: it fills the form, shows the browser and waits for them to finish.
  let polls = 0
  const attended = loginStub({ loggedIn: () => attended.calls.shown > 0 && ++polls > 3, passwordBox: () => true, challenge: () => "captcha" })
  const res = await onFakeClock(() => completePortalLogin(attended.browser, { ...claimLogin("Flipkart", dir), failFastOnManualPrompt: false }))
  assert.equal(res.ok, true)
  assert.equal(attended.calls.typed.length, 2)
  assert.equal(attended.calls.clicks.length, 0)
})

test("the bot presses Log in at most twice per panel in 30 minutes, then holds for a person", async () => {
  const dir = tempDir("SYN-throttle-")
  const start = 1_800_000_000_000
  assert.equal(takeAutoLoginAttempt(dir, "Flipkart", SYN_LOGIN, start), null)
  assert.equal(takeAutoLoginAttempt(dir, "Flipkart", SYN_LOGIN, start + 60_000), null)
  assert.match(String(takeAutoLoginAttempt(dir, "Flipkart", SYN_LOGIN, start + 120_000)), /pressed Log in 2 times in 30 minutes/)
  assert.equal(takeAutoLoginAttempt(dir, "Flipkart", SYN_LOGIN, start + AUTO_LOGIN_WINDOW_MS + 1), null, "the first attempt has left the window")

  const busy = tempDir("SYN-throttle-claim-")
  takeAutoLoginAttempt(busy, "Flipkart", SYN_LOGIN)
  takeAutoLoginAttempt(busy, "Flipkart", SYN_LOGIN)
  const { browser, calls } = loginStub({ loggedIn: () => false, passwordBox: () => true })
  const res = await onFakeClock(() => completePortalLogin(browser, claimLogin("Flipkart", busy)))
  assert.equal(res.loginRequired, true)
  assert.match(res.message, /pressed Log in 2 times/)
  assert.equal(calls.clicks.length, 0)
  assert.equal(calls.shown, 1)
})

test("completePortalLogin holds a claim for a person when the login page has no button it knows", async () => {
  const dir = tempDir("SYN-no-button-")
  const { browser, calls } = loginStub({ loggedIn: () => false, passwordBox: () => true, button: () => "" })
  const res = await completePortalLogin(browser, claimLogin("Myntra EJ", dir))
  assert.equal(res.loginRequired, true)
  assert.match(res.message, /Click Log in/)
  assert.equal(calls.clicks.length, 0)
  assert.equal(fs.existsSync(path.join(dir, "return-app-auto-login.json")), false, "no attempt is spent without a click")
})

test("a login the portal never answers ends with the panel still signed out, not a second click", async () => {
  const dir = tempDir("SYN-no-answer-")
  const { browser, calls } = loginStub({ loggedIn: () => false, passwordBox: () => true })
  const res = await onFakeClock(() => completePortalLogin(browser, claimLogin("Myntra EJ", dir)))
  assert.equal(res.loginRequired, true)
  assert.match(res.message, /did not open its panel after the bot pressed Log in/)
  assert.equal(calls.clicks.length, 1)
})

test("Test Login presses Log in and saves the session once the panel opens", async () => {
  const dir = tempDir("SYN-test-login-")
  let checks = 0
  // Logged out for a few polls after the click, as a portal takes a moment to open its panel.
  const { browser, calls } = loginStub({ loggedIn: () => calls.clicks.length > 0 && ++checks > 4, passwordBox: () => calls.clicks.length === 0 })
  const res = await completePortalLogin(browser, {
    marketplace: "Myntra VB",
    portalUrl: "https://partners.myntrainfo.com/returns",
    username: "SYN-user",
    password: "SYN-pass",
    waitMs: 60000,
    sessionDir: dir,
  })
  assert.equal(res.ok, true)
  assert.equal(calls.typed.length, 2, "filled once, not again on later polls")
  assert.equal(calls.clicks.length, 1)
  assert.ok(readSessionSavedAt(dir), "the session marker is written for this account")
})

describe("login page scripts", () => {
  function page(html: string) {
    const window = new Window()
    // happy-dom lays nothing out; elements count as visible unless an ancestor is marked hidden.
    ;(window.HTMLElement.prototype as any).getBoundingClientRect = function () {
      const shown = !this.closest("[data-syn-hidden]")
      // data-syn-offscreen stands for a box placed above the page (top: -10000px), which happy-dom does not lay out.
      const top = this.closest("[data-syn-offscreen]") ? -10000 : 0
      return { width: shown ? 100 : 0, height: shown ? 20 : 0, top, left: 0, bottom: top + (shown ? 20 : 0), right: shown ? 100 : 0 }
    }
    window.document.body.innerHTML = html
    return { run: (script: string): unknown => (window as unknown as { eval(code: string): unknown }).eval(script), document: window.document }
  }

  it("marks the login form's own button, not a Continue elsewhere on the page", () => {
    const login = page('<div><button>Continue</button></div><form><input name="username"><input type="password"><button type="button">Show</button><button>Log in</button></form>')
    assert.equal(login.run(MARK_LOGIN_BUTTON_SCRIPT), "log in")
    assert.equal(login.document.querySelector('[data-return-app-login="1"]')?.textContent, "Log in")
    const twoStep = page('<div><input type="email"><div><button>Next</button></div></div>')
    assert.equal(twoStep.run(MARK_LOGIN_BUTTON_SCRIPT), "next")
    assert.equal(page('<input type="password"><button disabled>Log in</button>').run(MARK_LOGIN_BUTTON_SCRIPT), "")
  })

  it("reads a refused password word for word and ignores ordinary login text", () => {
    assert.equal(page('<form><input type="password"><span class="error">Incorrect password. Try again.</span></form>').run(REFUSED_LOGIN_SCRIPT), "Incorrect password. Try again.")
    assert.equal(page("<p>Invalid credentials</p>").run(REFUSED_LOGIN_SCRIPT), "Invalid credentials")
    assert.equal(page('<p>Enter a valid email</p><a>Forgot password?</a><a>Login with OTP</a>').run(REFUSED_LOGIN_SCRIPT), "")
    assert.equal(page('<p data-syn-hidden>Incorrect password</p>').run(REFUSED_LOGIN_SCRIPT), "", "hidden text is not a refusal")
    assert.equal(page("<p>Something went wrong. Please try to login again.</p>").run(REFUSED_LOGIN_SCRIPT), "", "a passing portal error is not a refused password")
  })

  it("finds a code or captcha by structure, and never on a login form's 'Login with OTP' link", () => {
    assert.equal(page('<input type="password"><a>Login with OTP</a>').run(LOGIN_CHALLENGE_SCRIPT), "")
    assert.equal(page('<input type="password"><div class="grecaptcha-badge"><iframe src="https://www.google.com/recaptcha/api2/anchor"></iframe></div>').run(LOGIN_CHALLENGE_SCRIPT), "", "the reCAPTCHA badge asks nothing")
    assert.equal(page('<input type="password"><div class="g-recaptcha"><iframe src="https://www.google.com/recaptcha/api2/anchor"></iframe></div>').run(LOGIN_CHALLENGE_SCRIPT), "captcha")
    assert.equal(page('<input name="loginOtp" maxlength="6">').run(LOGIN_CHALLENGE_SCRIPT), "one-time code")
    assert.equal(page('<input autocomplete="one-time-code">').run(LOGIN_CHALLENGE_SCRIPT), "one-time code")
    assert.equal(page("<p>Enter OTP sent to your phone</p><input>").run(LOGIN_CHALLENGE_SCRIPT), "enter otp")
  })

  it("does not read invisible reCAPTCHA on an ordinary login form as a challenge", () => {
    const bound = page('<form><input name="username"><input type="password"><button class="g-recaptcha" data-sitekey="SYN-key">Log in</button></form>')
    assert.equal(bound.run(LOGIN_CHALLENGE_SCRIPT), "", "a Log in button bound to reCAPTCHA asks nothing")
    assert.equal(bound.run(MARK_LOGIN_BUTTON_SCRIPT), "log in")
    const frame = '<iframe src="https://www.google.com/recaptcha/api2/bframe"></iframe>'
    assert.equal(page(`<input type="password"><div style="visibility: hidden; position: absolute; top: -10000px;"><div>${frame}</div></div>`).run(LOGIN_CHALLENGE_SCRIPT), "", "Google's hidden challenge frame")
    assert.equal(page(`<input type="password"><div data-syn-offscreen>${frame}</div>`).run(LOGIN_CHALLENGE_SCRIPT), "", "a frame above the page")
    assert.equal(page(`<input type="password"><div class="g-recaptcha" data-size="invisible">${frame}</div>`).run(LOGIN_CHALLENGE_SCRIPT), "", "the invisible widget")
  })
})
