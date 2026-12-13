import "./load-env.js"
import crypto from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { loadAgentConfig } from "./config.js"
import { operatorAuthorization } from "./operator-session.js"
import { CHALLENGE_STRUCTURE_SCRIPT, openSupplierBrowser, resolveBrowserAdapterKind, type SupplierBrowserApi } from "./browser-adapter.js"
import { CLAIM_PANELS, clearPanelHold, panelKeyForMarketplace } from "./panel-queue.js"
import { profileDirFor, readSessionMarker, readSessionSavedAt, recordSessionCheck, supplierSessionDir, writeSessionMarker } from "./supplier-session.js"
import { logger } from "./logger.js"
import { writeSecretFile } from "./paths.js"

export const PORTAL_CHANNELS = [
  { name: "Meesho" },
  { name: "Flipkart" },
  { name: "Amazon" },
  { name: "Myntra VB" },
  { name: "Myntra EJ" },
  { name: "Ajio" },
] as const

export type PortalLoginRow = {
  id: number
  marketplaceId: number | null
  marketplaceName: string
  accountName: string
  portalUrl: string
  usernameMasked: string
  requireApprovalBeforeSubmit: boolean
  sessionSavedAt: string | null
}

type PortalChannelStatus = {
  name: string
  configured: boolean
  usernameMasked: string
  autoSubmit: boolean
  /** The bot files this panel's claims and signs in again on its own (CLAIM_PANELS); assisted panels need a person. */
  automated: boolean
  sessionSavedAt: string | null
  sessionCheckedAt: string | null
  sessionValid: boolean | null
}

/**
 * Standing submission authorization sent when a supplier login is saved
 * from the desktop app (M9: the saved login itself never authorizes; this
 * flag is the authorization). Meesho is full-auto by operator decision:
 * sign in manually once, cookies stay saved on this PC, claims then press
 * Submit automatically and store the ticket ID. Other panels keep approval.
 */
export function requireApprovalBeforeSubmitForMarketplace(marketplace: string): boolean {
  return !marketplace.toLowerCase().includes("meesho")
}

export const MEESHO_LOGIN_URL = "https://supplier.meesho.com/panel/v3/new/root/login"

/** Normalizes legacy Meesho `/panel/v2/new/returns/claims` URLs to `/panel/v3/new/root/login`. */
export function resolvePortalLoginUrl(accountName: string, portalUrl: string): string {
  const url = (portalUrl || "").trim()
  if (accountName.toLowerCase().includes("meesho")) {
    if (!url || url.includes("/panel/v2/new/returns/claims")) return MEESHO_LOGIN_URL
  }
  // Older Flipkart logins saved "#dashboard/returns-v2", a 404 on the live Seller Hub; Test Login uses this too.
  // The server's seed gives Myntra "partners.myntra.com"; the Partner Portal is partners.myntrainfo.com.
  return url.replace("#dashboard/returns-v2", "#dashboard/returnsV2").replace("://partners.myntra.com", "://partners.myntrainfo.com")
}

export function portalLoginSavePayload(row: PortalLoginRow, username?: string, password?: string): Record<string, unknown> {
  const meeshoFullAuto = !requireApprovalBeforeSubmitForMarketplace(row.accountName)
  // Other accounts keep the approval setting an Admin chose: a desktop save must not switch it back on.
  const autoSubmit = meeshoFullAuto || row.requireApprovalBeforeSubmit === false
  const portalUrl = meeshoFullAuto ? resolvePortalLoginUrl(row.accountName, row.portalUrl) : row.portalUrl
  const payload: Record<string, unknown> = {
    id: row.id,
    marketplaceId: row.marketplaceId,
    accountName: row.accountName,
    portalUrl,
    automationMode: autoSubmit ? "autonomous" : "assisted",
    requireApprovalBeforeSubmit: !autoSubmit,
    autoPrepare: true,
  }
  const cleanUser = typeof username === "string" ? username.trim() : ""
  if (cleanUser) payload.username = cleanUser
  if (typeof password === "string" && password) payload.password = password
  return payload
}

type PortalSecret = {
  accountName: string
  portalUrl: string
  username: string
  password: string
}

function backend(): string {
  return loadAgentConfig().backendUrl.replace(/\/$/, "")
}

async function authHeaders(): Promise<Record<string, string>> {
  const authorization = operatorAuthorization()
  if (!authorization) throw new Error("Sign in on this desktop app before setting up a marketplace login.")
  return { Authorization: authorization, "Content-Type": "application/json" }
}

async function fetchPortalRows(): Promise<PortalLoginRow[]> {
  const headers = await authHeaders()
  const res = await fetch(`${backend()}/api/automation/credentials`, { headers })
  if (!res.ok) throw new Error("Could not read the bot logins saved in the web app.")
  const body = (await res.json()) as { credentials?: Array<Record<string, unknown>> }
  const config = loadAgentConfig()
  const kind = resolveBrowserAdapterKind()
  return (body.credentials || []).map((row) => {
    const accountName = String(row.accountName || row.marketplaceName || "")
    return {
      id: Number(row.id),
      marketplaceId: row.marketplaceId == null ? null : Number(row.marketplaceId),
      marketplaceName: String(row.marketplaceName || accountName),
      accountName,
      portalUrl: String(row.portalUrl || ""),
      usernameMasked: String(row.usernameMasked || ""),
      requireApprovalBeforeSubmit: row.requireApprovalBeforeSubmit !== false,
      sessionSavedAt: readSessionSavedAt(supplierSessionDir(config.userDataDir, accountName, kind)),
    }
  })
}

export async function listPortalLogins(): Promise<{ channels: PortalChannelStatus[] }> {
  const rows = await fetchPortalRows()
  const config = loadAgentConfig()
  const kind = resolveBrowserAdapterKind()
  const channels = PORTAL_CHANNELS.map((channel) => {
    const row = rows.find((item) => item.accountName.toLowerCase() === channel.name.toLowerCase() || item.marketplaceName.toLowerCase() === channel.name.toLowerCase())
    const marker =
      (row ? readSessionMarker(supplierSessionDir(config.userDataDir, row.accountName, kind)) : null) ||
      readSessionMarker(supplierSessionDir(config.userDataDir, channel.name, kind))
    return {
      name: channel.name,
      configured: Boolean(row?.usernameMasked),
      usernameMasked: row?.usernameMasked || "",
      autoSubmit: row ? !row.requireApprovalBeforeSubmit : false,
      automated: CLAIM_PANELS.some((panel) => panel.name === channel.name && panel.automated),
      sessionSavedAt: row?.sessionSavedAt || readSessionSavedAt(supplierSessionDir(config.userDataDir, channel.name, kind)),
      sessionCheckedAt: marker?.checkedAt ?? null,
      sessionValid: marker?.valid ?? null,
    }
  })
  return { channels }
}

async function secretFromJobBundle(accountName: string): Promise<PortalSecret | null> {
  const config = loadAgentConfig()
  const jobsRes = await fetch(
    `${backend()}/api/automation/agent/jobs?agentUuid=${encodeURIComponent(config.agentUuid)}`,
    { headers: { "X-Agent-UUID": config.agentUuid, "X-Agent-Key": config.apiKey } },
  )
  if (!jobsRes.ok) return null
  const jobsBody = (await jobsRes.json()) as { rows?: Array<Record<string, unknown>> }
  const wanted = accountName.toLowerCase()
  const match = (jobsBody.rows || []).find((row) => String(row.marketplace || "").toLowerCase().includes(wanted) || wanted.includes(String(row.marketplace || "").toLowerCase()))
  const jobId = Number(match?.id || match?.jobId || 0)
  if (!jobId) return null
  const bundleRes = await fetch(`${backend()}/api/automation/jobs/${jobId}/bundle`, {
    headers: { "X-Agent-UUID": config.agentUuid, "X-Agent-Key": config.apiKey },
  })
  if (!bundleRes.ok) return null
  const bundle = (await bundleRes.json()) as {
    portalUrl?: string
    accountName?: string
    credentials?: { username?: string; password?: string }
  }
  const username = bundle.credentials?.username || ""
  const password = bundle.credentials?.password || ""
  if (!username || !password) return null
  return {
    accountName: bundle.accountName || accountName,
    portalUrl: bundle.portalUrl || "",
    username,
    password,
  }
}

export async function secretFromAdminApi(accountName: string): Promise<PortalSecret | null> {
  const headers = await authHeaders()
  const res = await fetch(
    `${backend()}/api/automation/portal-login-secret?account=${encodeURIComponent(accountName)}`,
    { headers },
  )
  if (!res.ok) return null
  const body = (await res.json()) as PortalSecret
  if (!body.username || !body.password) return null
  return body
}

/**
 * The saved login of one marketplace (web: Marketplace accounts) for the person signed in on this desktop, read with
 * their own sign-in so the server's Admin rule decides who may see it. The values go to the caller only, never a log.
 */
export async function savedPortalLoginForOperator(
  marketplace: string,
): Promise<{ status: number; body: { username: string; password: string } | { error: string } }> {
  const name = marketplace.trim()
  if (!name) return { status: 400, body: { error: "Choose a marketplace." } }
  const authorization = operatorAuthorization()
  if (!authorization) return { status: 401, body: { error: "Sign in on this desktop app first." } }
  const res = await fetch(`${backend()}/api/automation/portal-login-secret?account=${encodeURIComponent(name)}`, {
    headers: { Authorization: authorization },
  })
  const missing = { status: 404, body: { error: `No login is saved for ${name} under Marketplace accounts.` } }
  if (res.status === 401) return { status: 401, body: { error: "Your sign-in on this desktop app has ended. Sign in again." } }
  if (res.status === 403) return { status: 403, body: { error: `Only an administrator can view the saved login for ${name}.` } }
  if (res.status === 404) return missing
  if (!res.ok) return { status: 502, body: { error: `Could not read the saved login for ${name} (the server answered ${res.status}).` } }
  const secret = (await res.json()) as { username?: string; password?: string }
  if (!secret.username || !secret.password) return missing
  return { status: 200, body: { username: secret.username, password: secret.password } }
}

/**
 * Resolves marketplace credentials from local environment variables if available.
 * Supports MEESHOID / MEESHO_PWD (and standard aliases) for zero-configuration Meesho logins.
 */
export function secretFromEnvironment(accountName: string): PortalSecret | null {
  const norm = accountName.toLowerCase()
  if (norm.includes("meesho")) {
    const username = (process.env.MEESHOID || process.env.MEESHO_ID || process.env.MEESHO_USERNAME || "").trim()
    const password = (process.env.MEESHO_PWD || process.env.MEESHO_PASSWORD || process.env.MEESHO_PASS || "").trim()
    if (username && password) {
      return {
        accountName,
        portalUrl: "https://supplier.meesho.com/panel/v3/new/root/login",
        username,
        password,
      }
    }
  }
  return null
}

async function saveTypedLogin(row: PortalLoginRow, username?: string, password?: string): Promise<void> {
  const headers = await authHeaders()
  const res = await fetch(`${backend()}/api/admin/automation/credentials`, {
    method: "POST",
    headers,
    body: JSON.stringify(portalLoginSavePayload(row, username, password)),
  })
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: string }
    throw new Error(body.error || "Could not save the bot login.")
  }
}

export async function ensureMeeshoAutoSubmit(): Promise<boolean> {
  try {
    const rows = await fetchPortalRows()
    const meeshoRow = rows.find((item) => !requireApprovalBeforeSubmitForMarketplace(item.accountName))
    if (!meeshoRow) return false
    if (!meeshoRow.requireApprovalBeforeSubmit) return true
    await saveTypedLogin(meeshoRow)
    return true
  } catch (err) {
    logger.warn(`Could not persist Meesho auto-submit authorization: ${err instanceof Error ? err.message : String(err)}`)
    return false
  }
}

/** How many times per panel the bot presses Log in on its own (a claim or a ticket check) in AUTO_LOGIN_WINDOW_MS. */
const AUTO_LOGIN_MAX = 2
export const AUTO_LOGIN_WINDOW_MS = 30 * 60_000
// Time the portal gets to answer the bot's Log in click, even near the caller's own deadline.
const LOGIN_SETTLE_MS = 20_000

type AutoLoginLog = { attempts: number[]; refusedAt?: string; refusedKey?: string }

// A fingerprint of the refused login, never the login itself: a password corrected since is still tried.
function loginKey(login: { username: string; password: string }): string {
  return crypto.createHash("sha256").update(`${login.username}\0${login.password}`).digest("hex")
}

/** Kept beside the panel's session marker (under AGENT_DATA_DIR), so a restart does not reset the limit. */
function autoLoginLogPath(sessionDir: string): string {
  return path.join(sessionDir, "return-app-auto-login.json")
}

function readAutoLoginLog(sessionDir: string): AutoLoginLog {
  try {
    const parsed = JSON.parse(fs.readFileSync(autoLoginLogPath(sessionDir), "utf8")) as AutoLoginLog
    return {
      attempts: Array.isArray(parsed.attempts) ? parsed.attempts.filter((at) => typeof at === "number") : [],
      ...(parsed.refusedAt ? { refusedAt: String(parsed.refusedAt) } : {}),
      ...(parsed.refusedKey ? { refusedKey: String(parsed.refusedKey) } : {}),
    }
  } catch {
    return { attempts: [] }
  }
}

/**
 * Null when the bot may press Log in on its own now (the attempt is recorded), otherwise why a person must log in:
 * the portal refused this same login before, or the bot already tried AUTO_LOGIN_MAX times in the window.
 */
export function takeAutoLoginAttempt(
  sessionDir: string,
  marketplace: string,
  login: { username: string; password: string },
  now = Date.now(),
): string | null {
  const log = readAutoLoginLog(sessionDir)
  if (log.refusedAt && log.refusedKey === loginKey(login)) {
    return `${marketplace} refused the saved login at ${log.refusedAt}, so the bot does not try it again on its own. Correct it under Marketplace Logins and log in in the Browsers tab; the claim continues automatically.`
  }
  const recent = log.attempts.filter((at) => now - at < AUTO_LOGIN_WINDOW_MS)
  if (recent.length >= AUTO_LOGIN_MAX) {
    return `${marketplace} still asks for a login after the bot pressed Log in ${recent.length} times in 30 minutes. Log in in the Browsers tab; the claim continues automatically.`
  }
  writeSecretFile(autoLoginLogPath(sessionDir), JSON.stringify({ ...log, attempts: [...recent, now] }))
  return null
}

function noteAutoLoginRefused(sessionDir: string, login: { username: string; password: string }): void {
  writeSecretFile(autoLoginLogPath(sessionDir), JSON.stringify({ ...readAutoLoginLog(sessionDir), refusedAt: new Date().toISOString(), refusedKey: loginKey(login) }))
}

const LOGIN_USER_SELECTOR = 'input[name="emailOrPhone"], input[type="email"], input[name="username"], input[type="text"]'

/** Marks the login form's Log in / Next / Continue button for the click and returns its label ("" when there is none). */
export const MARK_LOGIN_BUTTON_SCRIPT = `/*ra:login-button*/(() => {
  const labels = ['log in', 'login', 'sign in', 'signin', 'next', 'continue', 'submit', 'proceed'];
  const label = (el) => String(el.innerText || el.value || el.textContent || '').trim().toLowerCase();
  const usable = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && !el.disabled && el.getAttribute('aria-disabled') !== 'true'; };
  const find = (root) => {
    const buttons = Array.from(root.querySelectorAll('button, input[type="submit"], [role="button"]')).filter(usable);
    return buttons.find((el) => labels.includes(label(el))) || buttons.find((el) => el.matches('button[type="submit"], input[type="submit"]')) || null;
  };
  // The nearest container of the visible login field that holds a login button: a Continue elsewhere on the page is not it.
  let node = Array.from(document.querySelectorAll(${JSON.stringify(`input[type="password"], ${LOGIN_USER_SELECTOR}`)})).find(usable) || null;
  let button = node ? null : find(document);
  while (node && !button) { node = node.parentElement; button = node ? find(node) : null; }
  if (!button) return '';
  document.querySelectorAll('[data-return-app-login]').forEach((el) => el.removeAttribute('data-return-app-login'));
  button.setAttribute('data-return-app-login', '1');
  return label(button) || 'submit';
})()`

/** The portal's own refusal of the typed ID or password, word for word ("" when none is on screen). */
export const REFUSED_LOGIN_SCRIPT = `/*ra:login-refused*/(() => {
  const refused = /\\b(incorrect|invalid|wrong)\\b.{0,40}\\b(password|credentials|user ?name|e-?mail|phone)\\b|\\b(password|credentials)\\b.{0,30}\\b(incorrect|invalid|wrong|do(es)? not match)\\b|user does not exist|account (is |has been )?(locked|blocked)|please enter the correct/i;
  for (const el of Array.from(document.querySelectorAll('body *'))) {
    if (el.childElementCount > 2) continue;
    const text = String(el.innerText || '').trim();
    if (text.length < 5 || text.length > 200 || !refused.test(text)) continue;
    const r = el.getBoundingClientRect();
    if (r.width > 0 && r.height > 0) return text;
  }
  return '';
})()`

/** A captcha or one-time-code step by page structure, else by its words once the password form has gone ("" when none). */
export const LOGIN_CHALLENGE_SCRIPT = `/*ra:login-challenge*/(() => {
  const structure = ${CHALLENGE_STRUCTURE_SCRIPT};
  if (structure) return structure;
  // A login form still on screen is not a challenge, whatever its "Login with OTP" link says.
  if (Array.from(document.querySelectorAll('input[type="password"]')).some((el) => el.getBoundingClientRect().width > 0)) return '';
  const text = (document.body ? document.body.innerText : '').toLowerCase();
  return ['verify you are human', 'enter the characters', 'enter otp', 'enter the otp', 'verification code', 'one-time pass', 'enter the code'].find((needle) => text.includes(needle)) || '';
})()`

/**
 * True while a person is signing in on the page: a code or captcha to answer, or a password box they have typed into.
 * A claim or ticket check would adopt that live tab and reload the login page, losing the code (owner, 2026-12-13:
 * Meesho kept asking for OTPs). An untouched login page is false, so the bot may still sign the panel in itself.
 */
export const SIGN_IN_IN_PROGRESS_SCRIPT = `(() => {
  if (${LOGIN_CHALLENGE_SCRIPT}) return true;
  return Array.from(document.querySelectorAll('input[type="password"]')).some((el) => Boolean(el.value) && el.getBoundingClientRect().width > 0);
})()`

async function evaluateText(browser: SupplierBrowserApi, script: string): Promise<string> {
  const value = await browser.evaluate<unknown>(script).catch(() => "")
  return typeof value === "string" ? value.trim() : ""
}

export async function completePortalLogin(
  browser: SupplierBrowserApi,
  input: {
    marketplace: string
    portalUrl: string
    username: string
    password: string
    waitMs?: number
    failFastOnManualPrompt?: boolean
    sessionDir?: string
  },
): Promise<{ ok: boolean; loginRequired?: boolean; message: string }> {
  const portalUrl = input.portalUrl
  if (!portalUrl) return { ok: false, message: `${input.marketplace} has no supplier portal address.` }

  const resolvedSessionDir =
    input.sessionDir || supplierSessionDir(loadAgentConfig().userDataDir, input.marketplace, resolveBrowserAdapterKind())

  await browser.navigate(portalUrl)
  await browser.delay(1500)

  const envSecret = secretFromEnvironment(input.marketplace)
  const username = input.username || envSecret?.username || ""
  const password = input.password || envSecret?.password || ""

  let typedUser = false
  let typedPassword = false
  let clicked = false
  let announcedOtp = false
  let shownManualPrompt = false
  const startedAt = Date.now()
  let deadline = startedAt + (input.waitMs ?? 180000)
  const meesho = input.marketplace.toLowerCase().includes("meesho")
  // A claim or ticket check runs with nobody watching, so its Log in clicks are limited; Test Login and Connect are not.
  const unattended = Boolean(input.failFastOnManualPrompt)

  const show = async (): Promise<void> => {
    if (shownManualPrompt) return
    shownManualPrompt = true
    await browser.showForManualStep?.()
  }
  const hold = async (message: string): Promise<{ ok: boolean; loginRequired: boolean; message: string }> => {
    recordSessionCheck(resolvedSessionDir, false)
    await show()
    return { ok: false, loginRequired: true, message }
  }
  // A captcha or code on screen: an unattended run holds for a person; Test Login shows the browser and waits ("wait").
  const meetChallenge = async (): Promise<{ ok: boolean; loginRequired: boolean; message: string } | "wait" | null> => {
    const challenge = await evaluateText(browser, LOGIN_CHALLENGE_SCRIPT)
    if (!challenge) return null
    if (!announcedOtp) {
      announcedOtp = true
      logger.info(`${input.marketplace} is asking for a ${challenge}. Type it in the supplier browser window. This app will save the cookies when the supplier panel opens.`)
    }
    if (unattended) {
      return hold(`${input.marketplace} asks for verification (${challenge}). Finish the login in the Browsers tab and the claim will continue automatically.`)
    }
    await show()
    await browser.delay(2500)
    return "wait"
  }
  const signedIn = (): { ok: boolean; message: string } => {
    writeSessionMarker(resolvedSessionDir, input.marketplace)
    // A login that opened the panel ends an earlier refusal: the next expiry may try the saved login again.
    const log = readAutoLoginLog(resolvedSessionDir)
    if (log.refusedAt) writeSecretFile(autoLoginLogPath(resolvedSessionDir), JSON.stringify({ attempts: log.attempts }))
    logger.info(`${input.marketplace} login saved in the browser profile on this PC.`)
    return { ok: true, message: `${input.marketplace} is signed in and the cookies are saved on this PC.` }
  }

  while (Date.now() < deadline) {
    if (await loggedIn(browser, input.marketplace)) return signedIn()

    if (meesho) {
      const landing = await browser.evaluate<boolean>(`Boolean(document.querySelector('#loginbutton, a[href*="/login"]'))`)
      // The landing page's Log in link only opens the login form (no credentials are sent), so the bot may click it.
      // Wait briefly before clicking #loginbutton on initial load so a valid cookie redirect settles untouched.
      if (landing && !typedUser && !typedPassword && Date.now() - startedAt >= 2000) {
        const alreadyAfterGrace = await loggedIn(browser, input.marketplace)
        if (!alreadyAfterGrace) {
          await browser.humanClick('#loginbutton, a[href*="/login"]')
          await browser.delay(1500)
        }
      }
    }

    if (await loggedIn(browser, input.marketplace)) return signedIn()

    if (clicked) {
      const refused = await evaluateText(browser, REFUSED_LOGIN_SCRIPT)
      if (refused) {
        noteAutoLoginRefused(resolvedSessionDir, { username, password })
        logger.warn(`${input.marketplace} refused the saved login: ${refused}`)
        return hold(`${input.marketplace} refused the saved ID or password ("${refused.slice(0, 120)}"). Correct it under Marketplace Logins and log in in the Browsers tab; the bot does not try this login again on its own.`)
      }
    }

    // Two-step logins (ID, Next, then the password) get the ID, the Next click, then the password and Log in.
    const hasPasswordBox = await browser.evaluate<boolean>(`Boolean(document.querySelector('input[type="password"], input[name="password"]'))`)
    const userSelector = meesho ? 'input[name="emailOrPhone"]' : LOGIN_USER_SELECTOR
    const hasUserBox = !typedUser && username && password
      ? await browser.evaluate<boolean>(`Boolean(document.querySelector(${JSON.stringify(userSelector)}))`).catch(() => false)
      : false
    let filledNow = false
    if (!typedPassword && hasPasswordBox && username && password) {
      if (!typedUser && hasUserBox) {
        logger.info(`Filling the saved ${input.marketplace} bot login (${username.length} characters in the ID).`)
        typedUser = await browser.humanType(userSelector, username)
        await browser.delay(800)
      }
      typedPassword = await browser.humanType('input[type="password"], input[name="password"]', password)
      filledNow = typedPassword
    } else if (!typedUser && !hasPasswordBox && hasUserBox) {
      logger.info(`Filling the saved ${input.marketplace} bot ID; the password follows once Next is clicked.`)
      typedUser = await browser.humanType(userSelector, username)
      filledNow = typedUser
    }
    if (filledNow) {
      await browser.delay(600)
      // Checked after the fill, so a captcha beside the form never stops the saved login being typed for the person.
      const challengeStep = await meetChallenge()
      if (challengeStep === "wait") continue
      if (challengeStep) return challengeStep
      const button = await evaluateText(browser, MARK_LOGIN_BUTTON_SCRIPT)
      const refusal = button && unattended && !clicked ? takeAutoLoginAttempt(resolvedSessionDir, input.marketplace, { username, password }) : null
      // A button gone before the click (the adapter answers false) is no press: the run holds instead of waiting it out.
      const pressed = Boolean(button) && !refusal && (await browser.humanClick('[data-return-app-login="1"]'))
      if (!pressed) {
        const fallback = typedPassword
          ? `${input.marketplace} needs a login: the saved ID and password are filled in. Click Log in in the Browsers tab (and enter any code); the claim continues automatically.`
          : `${input.marketplace} needs a login: the saved ID is filled in. In the Browsers tab click Next, type the password and click Log in; the claim continues automatically.`
        if (unattended) return hold(refusal || fallback)
        logger.info(`${input.marketplace}: the saved login is filled in. Click ${typedPassword ? "Log in" : "Next"} in the supplier window; the cookies are saved once the panel opens.`)
        await show()
        await browser.delay(2500)
        continue
      }
      clicked = true
      logger.info(`${input.marketplace}: pressed "${button}" with the saved login.`)
      deadline = Math.max(deadline, Date.now() + LOGIN_SETTLE_MS)
      await browser.delay(2500)
      continue
    }

    const challengeStep = await meetChallenge()
    if (challengeStep === "wait") continue
    if (challengeStep) return challengeStep

    if (!username || !password) {
      await show()
      if (input.failFastOnManualPrompt && Date.now() - startedAt >= 3500) {
        recordSessionCheck(resolvedSessionDir, false)
        return {
          ok: false,
          loginRequired: true,
          message: `${input.marketplace} session expired. Log in to ${input.marketplace} in the app and the claim will continue automatically.`,
        }
      }
    }

    await browser.delay(2500)
  }

  recordSessionCheck(resolvedSessionDir, false)
  if (!username || !password) {
    return {
      ok: false,
      loginRequired: true,
      message: `${input.marketplace} did not finish signing in yet. Open the ${input.marketplace} tab under Browsers and sign in there once so the cookies stay saved.`,
    }
  }
  if (announcedOtp) {
    return {
      ok: false,
      loginRequired: true,
      message: `${input.marketplace} is still waiting for the code in the supplier browser window. Type the code there. The cookies are saved when the supplier panel opens.`,
    }
  }
  return {
    ok: false,
    loginRequired: true,
    message: clicked
      ? `${input.marketplace} did not open its panel after the bot pressed Log in with the saved login. Finish the login in the Browsers tab; the claim continues automatically.`
      : typedPassword || typedUser
        ? `${input.marketplace} did not finish signing in. The saved login was filled in; click Log in in the supplier browser window so the cookies can be saved.`
        : `${input.marketplace} did not finish signing in. Open the login page in the supplier browser window and sign in so the cookies can be saved.`,
  }
}

/**
 * Seller Central's signed-in chrome: its navigation bar, or its Log out link (which sits in a closed menu, so it is
 * never in innerText). Read live 2026-12-12: every signed-in page had both; the signed-out landing and /ap/signin neither.
 */
export const AMAZON_SIGNED_IN_CHROME = '#sc-navbar-container, a[href$="/sign-out"]'

/** One page reading for every sign-in check: address, visible text, a password box and Seller Central's signed-in chrome. */
export const READ_PORTAL_PAGE_SCRIPT = `(() => ({ href: String(window.location.href || ""), text: (document.body && document.body.innerText) || "", hasPassword: Boolean(document.querySelector('input[type="password"], input[name="password"]')), signedInChrome: Boolean(document.querySelector(${JSON.stringify(AMAZON_SIGNED_IN_CHROME)})) }))()`

/**
 * Evaluates whether a marketplace supplier portal is in an authenticated session state.
 * Rejects login pages and visible password fields, while verifying positive markers like
 * panel URL fragments or authenticated dashboard greetings (e.g. "Welcome back", "Pending Orders").
 * `signedInChrome` is READ_PORTAL_PAGE_SCRIPT's reading of Seller Central's navigation; only Amazon uses it.
 */
export function isPortalLoggedIn(
  marketplace: string,
  url: string,
  text: string = "",
  hasPasswordInput: boolean = false,
  signedInChrome: boolean = false,
): boolean {
  const lowerUrl = url.toLowerCase()
  if (
    lowerUrl.includes("/login") ||
    lowerUrl.includes("/root/login") ||
    lowerUrl.includes("/root/register") ||
    lowerUrl.includes("/root/otp") ||
    lowerUrl.includes("signin") ||
    lowerUrl.includes("sign-in") ||
    lowerUrl.includes("accounts.myntra.com")
  ) {
    return false
  }
  if (hasPasswordInput) {
    return false
  }
  const normMarketplace = marketplace.toLowerCase()
  if (normMarketplace.includes("meesho")) {
    const inPanel =
      lowerUrl.includes("/growth/") ||
      lowerUrl.includes("/experience/") ||
      lowerUrl.includes("/panel/v3/new/") ||
      lowerUrl.includes("/home") ||
      lowerUrl.endsWith("supplier.meesho.com/")
    const welcome = text.includes("Welcome back") || text.includes("Pending Orders")
    return inPanel || welcome
  }
  if (normMarketplace.includes("flipkart")) {
    const inPanel =
      lowerUrl.includes("seller.flipkart.com") &&
      (lowerUrl.includes("/dashboard") ||
        lowerUrl.includes("/returns") ||
        lowerUrl.includes("/index.html") ||
        lowerUrl.includes("/orders"))
    const hasSellerContext =
      text.includes("Seller Hub") || text.includes("Dashboard") || text.includes("Returns") || text.includes("My Listings")
    return inPanel || hasSellerContext
  }
  if (normMarketplace.includes("myntra")) {
    const inPanel =
      (lowerUrl.includes("partners.myntra.com") || lowerUrl.includes("partners.myntrainfo.com")) &&
      !lowerUrl.includes("accounts.myntra.com")
    const hasPartnerContext =
      text.includes("Partner Portal") || text.includes("Returns") || text.includes("Services") || text.includes("Dashboard")
    // A signed-out visit lands on the public landing page on the same host: LOGIN and REGISTER buttons, no portal header.
    const publicLanding = /\bLOGIN\b/.test(text) && /\bREGISTER\b/.test(text) && !text.includes("Partner Portal")
    return (inPanel || hasPartnerContext) && !publicLanding
  }
  // Seller Central signed in stays on sellercentral.amazon.*; a signed-out visit can land on the public sell.amazon.* site,
  // and an expired session can stop on the auth platform's step-up pages (/ap/mfa, /ap/cvf), which have no password box.
  // The signed-out Seller Central landing is itself a long page with Log in and no password box, so neither page length
  // nor its words prove anything: only Seller Central's navigation (AMAZON_SIGNED_IN_CHROME) counts. The signed-in
  // workspace shows no "Manage Orders" or "Sign out" text at all (read live 2026-12-12), so words were never a test.
  if (normMarketplace.includes("amazon")) {
    if (!lowerUrl.includes("sellercentral.amazon.") || lowerUrl.includes("/ap/")) return false
    return signedInChrome
  }
  return text.length > 80
}

async function loggedIn(browser: SupplierBrowserApi, marketplace: string): Promise<boolean> {
  return browser.evaluate<boolean>(`
    (() => {
      const page = ${READ_PORTAL_PAGE_SCRIPT};
      const fn = ${isPortalLoggedIn.toString()};
      return fn(${JSON.stringify(marketplace)}, page.href, page.text, page.hasPassword, page.signedInChrome);
    })()
  `)
}

let heldBrowser: SupplierBrowserApi | null = null

export function holdPortalBrowser(browser?: SupplierBrowserApi): boolean {
  if (browser) heldBrowser = browser
  return heldBrowser !== null
}

export async function closePortalLoginBrowser(): Promise<void> {
  if (!heldBrowser) return
  const browser = heldBrowser
  heldBrowser = null
  await browser.close()
}

export async function clearPortalLoginHold(closeIfExternal = true): Promise<void> {
  if (!heldBrowser) return
  const browser = heldBrowser
  heldBrowser = null
  if (closeIfExternal && browser.profileDirectory && !browser.profileDirectory.startsWith("persist:")) {
    await browser.close().catch(() => undefined)
  }
}

export async function savePortalLogin(
  marketplace: string,
  username: string,
  password: string,
): Promise<{ ok: boolean; status: number; message: string }> {
  const name = marketplace.trim()
  const idValue = username.trim()
  if (!name || !idValue || !password) {
    return { ok: false, status: 400, message: "Choose a marketplace and enter the supplier ID and password." }
  }
  const rows = await fetchPortalRows()
  const row = rows.find((item) => item.accountName.toLowerCase() === name.toLowerCase())
  if (!row) return { ok: false, status: 404, message: `${name} is not in the marketplace accounts.` }
  await saveTypedLogin(row, idValue, password)
  return { ok: true, status: 200, message: `${name} bot login saved.` }
}

/**
 * Tests supplier portal login in the background using saved, bundled, or environment credentials.
 */
export async function testPortalLogin(
  marketplace: string,
  username: string,
  password: string,
): Promise<{ ok: boolean; message: string }> {
  await closePortalLoginBrowser()
  const result = await signInMarketplace({
    accountName: marketplace,
    username: username.trim() || undefined,
    password: password || undefined,
    holdOnPrompt: true,
  })
  if (result.ok) {
    const requeued = await requeueMarketplaceJobs(marketplace)
    return {
      ok: true,
      message: requeued
        ? `${result.message} ${requeued} waiting claim is back in the queue.`
        : result.message,
    }
  }
  return { ok: false, message: result.message }
}

/**
 * Retries a single claim job by queuing it back for processing.
 */
export async function queueOneClaim(jobId: number): Promise<{ ok: boolean; status: number; message: string }> {
  if (!jobId) return { ok: false, status: 400, message: "Choose a claim." }
  const headers = await authHeaders()
  const retry = await fetch(`${backend()}/api/automation/jobs/${jobId}/retry`, { method: "POST", headers })
  if (!retry.ok) {
    const body = (await retry.json().catch(() => ({}))) as { error?: string }
    return { ok: false, status: retry.status, message: body.error || "Could not queue that claim." }
  }
  return { ok: true, status: 200, message: "That claim is back in the queue." }
}

/**
 * Signs into a marketplace supplier panel using saved, job bundle, or environment credentials.
 */
export async function signInMarketplace(input: {
  accountName: string
  username?: string
  password?: string
  holdOnPrompt?: boolean
}): Promise<{ ok: boolean; needsPassword?: boolean; message: string }> {
  const rows = await fetchPortalRows()
  const row = rows.find((item) => item.accountName.toLowerCase() === input.accountName.toLowerCase())
  if (!row) return { ok: false, message: `No marketplace account named ${input.accountName}.` }

  let secret: PortalSecret | null = null
  let envSyncWarning = ""
  if (input.username && input.password) {
    await saveTypedLogin(row, input.username, input.password)
    secret = {
      accountName: row.accountName,
      portalUrl: row.portalUrl,
      username: input.username,
      password: input.password,
    }
  } else {
    const fromApi = (await secretFromAdminApi(row.accountName)) || (await secretFromJobBundle(row.accountName))
    if (fromApi) {
      secret = fromApi
    } else {
      const fromEnv = secretFromEnvironment(row.accountName)
      if (fromEnv) {
        secret = fromEnv
        if (!row.usernameMasked) {
          try {
            await saveTypedLogin(row, fromEnv.username, fromEnv.password)
          } catch (err) {
            const reason = err instanceof Error ? err.message : String(err)
            logger.warn(`Could not save environment credentials for ${row.accountName} to backend: ${reason}`)
            envSyncWarning = `Environment credentials for ${row.accountName} were used for browser sign-in but remain unsaved on the backend (${reason}). An administrator can persist them under Marketplace Logins.`
          }
        }
      }
    }
  }

  if (!secret) {
    const defaultUrl = resolvePortalLoginUrl(row.accountName, row.portalUrl)
    if (!defaultUrl) {
      return {
        ok: false,
        needsPassword: true,
        message: `${row.accountName} needs the bot ID and password once. They will be saved with the other marketplace logins.`,
      }
    }
    secret = {
      accountName: row.accountName,
      portalUrl: defaultUrl,
      username: "",
      password: "",
    }
  }

  const config = loadAgentConfig()
  const kind = resolveBrowserAdapterKind()
  const resolvedPortalUrl = resolvePortalLoginUrl(row.accountName, secret.portalUrl || row.portalUrl)
  // Supplier sign-in always goes through the selected adapter: the embedded
  // WebContentsView in the desktop app, the external system browser everywhere
  // else. A hardcoded BrowserRunner here used to
  // bypass the adapter, so Test Login ignored the native mode entirely.
  const handle = await openSupplierBrowser({
    panelKey: panelKeyForMarketplace(row.accountName),
    profileDir: profileDirFor(config.userDataDir, row.accountName),
    headless: false,
    port: 9333,
  })
  const browser = handle.browser
  try {
    const result = await completePortalLogin(browser, {
      marketplace: row.accountName,
      portalUrl: resolvedPortalUrl,
      username: secret.username,
      password: secret.password,
      sessionDir: supplierSessionDir(config.userDataDir, row.accountName, kind),
    })
    if (!result.ok && input.holdOnPrompt) {
      heldBrowser = browser
    }
    if (result.ok) {
      clearPanelHold(panelKeyForMarketplace(row.accountName))
    }
    if (result.ok && !requireApprovalBeforeSubmitForMarketplace(row.accountName)) {
      // Manual-login-once for Meesho: cookies are already saved above, so
      // persist the standing auto-submit authorization on the credential.
      // Best effort: a failed flag save must not fail a good sign-in.
      try {
        await saveTypedLogin(row, secret.username || undefined, secret.password || undefined)
        result.message = `${result.message} Meesho full-auto is on: claims will submit automatically and the ticket ID will be saved.`
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err)
        logger.warn(`Could not enable Meesho auto-submit for ${row.accountName}: ${reason}`)
        result.message = `${result.message} Cookies are saved, but auto-submit could not be switched on (${reason}). Save the Meesho login once in Settings to enable it.`
      }
    }
    if (result.ok && envSyncWarning) {
      result.message = `${result.message} Note: ${envSyncWarning}`
    }
    return result
  } finally {
    if (heldBrowser === browser) browser.keepRendering?.(false)
    else await handle.close()
  }
}

/**
 * Retries failed or paused automation jobs for a specific marketplace account.
 */
export async function requeueMarketplaceJobs(accountName: string): Promise<number> {
  const headers = await authHeaders()
  const config = loadAgentConfig()
  const jobsRes = await fetch(
    `${backend()}/api/automation/agent/jobs?agentUuid=${encodeURIComponent(config.agentUuid)}&stage=manual_intervention_required&pageSize=100`,
    { headers: { "X-Agent-UUID": config.agentUuid, "X-Agent-Key": config.apiKey } },
  )
  if (!jobsRes.ok) return 0
  const jobsBody = (await jobsRes.json()) as { rows?: Array<Record<string, unknown>> }
  const wanted = accountName.toLowerCase()
  let reset = 0
  for (const row of jobsBody.rows || []) {
    const marketplace = String(row.marketplace || "").toLowerCase()
    if (!marketplace.includes(wanted) && !wanted.includes(marketplace)) continue
    if (String(row.stage) !== "manual_intervention_required") continue
    // Only claims that stopped at the login go back in the queue. A claim that stopped after Submit (ticket ID
    // missing, form error) may already be filed, so a person decides it.
    if (String(row.checkpoint || "") !== "login_required") continue
    const id = Number(row.id || row.jobId || 0)
    if (!id) continue
    const retry = await fetch(`${backend()}/api/automation/jobs/${id}/retry`, { method: "POST", headers })
    if (retry.ok) reset += 1
  }
  return reset
}
