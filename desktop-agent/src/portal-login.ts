import "./load-env.js"
import { loadAgentConfig } from "./config.js"
import { operatorAuthorization } from "./operator-session.js"
import { openSupplierBrowser, resolveBrowserAdapterKind, type SupplierBrowserApi } from "./browser-adapter.js"
import { clearPanelHold, panelKeyForMarketplace } from "./panel-queue.js"
import { clearSessionMarker, profileDirFor, readSessionSavedAt, supplierSessionDir, writeSessionMarker } from "./supplier-session.js"
import { logger } from "./logger.js"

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
  sessionSavedAt: string | null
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
    return {
      name: channel.name,
      configured: Boolean(row?.usernameMasked),
      usernameMasked: row?.usernameMasked || "",
      autoSubmit: row ? !row.requireApprovalBeforeSubmit : false,
      sessionSavedAt: row?.sessionSavedAt || readSessionSavedAt(supplierSessionDir(config.userDataDir, channel.name, kind)),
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

async function secretFromAdminApi(accountName: string): Promise<PortalSecret | null> {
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
  let announcedOtp = false
  let shownManualPrompt = false
  const startedAt = Date.now()
  const deadline = startedAt + (input.waitMs ?? 180000)
  const meesho = input.marketplace.toLowerCase().includes("meesho")

  while (Date.now() < deadline) {
    if (await loggedIn(browser, input.marketplace)) {
      writeSessionMarker(resolvedSessionDir, input.marketplace)
      logger.info(`${input.marketplace} login saved in the browser profile on this PC.`)
      return { ok: true, message: `${input.marketplace} is signed in and the cookies are saved on this PC.` }
    }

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

    if (await loggedIn(browser, input.marketplace)) {
      writeSessionMarker(resolvedSessionDir, input.marketplace)
      logger.info(`${input.marketplace} login saved in the browser profile on this PC.`)
      return { ok: true, message: `${input.marketplace} is signed in and the cookies are saved on this PC.` }
    }

    // Fill-only login: the bot types the saved ID and password, and a person clicks Log in (and enters any code).
    // An automated login click is what supplier portals answer with captcha and bot checks, so it is never made.
    // Two-step logins (ID, then Next, then password) get the ID first and the password once the person clicks Next.
    const hasPasswordBox = await browser.evaluate<boolean>(`Boolean(document.querySelector('input[type="password"], input[name="password"]'))`)
    const userSelector = meesho
      ? 'input[name="emailOrPhone"]'
      : 'input[name="emailOrPhone"], input[type="email"], input[name="username"], input[type="text"]'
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
      logger.info(`Filling the saved ${input.marketplace} bot ID; the password is filled after Next is clicked.`)
      typedUser = await browser.humanType(userSelector, username)
      filledNow = typedUser
    }
    if (filledNow) {
      if (!shownManualPrompt) {
        shownManualPrompt = true
        await browser.showForManualStep?.()
      }
      if (input.failFastOnManualPrompt) {
        clearSessionMarker(resolvedSessionDir)
        return {
          ok: false,
          loginRequired: true,
          message: typedPassword
            ? `${input.marketplace} needs a login: the saved ID and password are filled in. Click Log in in the Browsers tab (and enter any code); the claim continues automatically.`
            : `${input.marketplace} needs a login: the saved ID is filled in. In the Browsers tab click Next, type the password and click Log in; the claim continues automatically.`,
        }
      }
      logger.info(`${input.marketplace}: the saved login is filled in. Click ${typedPassword ? "Log in" : "Next"} in the supplier window; the cookies are saved once the panel opens.`)
      await browser.delay(2500)
      continue
    }

    const challenge = await browser.detectCaptchaOrOtp()
    if (challenge.challengeDetected) {
      if (!announcedOtp) {
        announcedOtp = true
        logger.info(`${input.marketplace} is asking for a code. Type it in the supplier browser window. This app will save the cookies when the supplier panel opens.`)
      }
      if (!shownManualPrompt) {
        shownManualPrompt = true
        await browser.showForManualStep?.()
      }
      if (input.failFastOnManualPrompt) {
        clearSessionMarker(resolvedSessionDir)
        return {
          ok: false,
          loginRequired: true,
          message: `${input.marketplace} session expired and asks for verification. Log in inside the Browsers tab and the claim will continue automatically.`,
        }
      }
    }

    if (!username || !password) {
      if (!shownManualPrompt) {
        shownManualPrompt = true
        await browser.showForManualStep?.()
      }
      if (input.failFastOnManualPrompt && Date.now() - startedAt >= 3500) {
        clearSessionMarker(resolvedSessionDir)
        return {
          ok: false,
          loginRequired: true,
          message: `${input.marketplace} session expired. Log in to ${input.marketplace} in the app and the claim will continue automatically.`,
        }
      }
    }

    await browser.delay(2500)
  }

  clearSessionMarker(resolvedSessionDir)
  if (!username || !password) {
    return {
      ok: false,
      loginRequired: true,
      message: `${input.marketplace} did not finish signing in yet. Open the Meesho tab under Browsers and log in once so cookies stay saved.`,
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
    message: typedPassword || typedUser
      ? `${input.marketplace} did not finish signing in. The saved login was filled in; click Log in in the supplier browser window so the cookies can be saved.`
      : `${input.marketplace} did not finish signing in. Open the login page in the supplier browser window and sign in so the cookies can be saved.`,
  }
}

/**
 * Evaluates whether a marketplace supplier portal is in an authenticated session state.
 * Rejects login pages and visible password fields, while verifying positive markers like
 * panel URL fragments or authenticated dashboard greetings (e.g. "Welcome back", "Pending Orders").
 */
export function isPortalLoggedIn(marketplace: string, url: string, text: string = "", hasPasswordInput: boolean = false): boolean {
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
  return text.length > 80
}

async function loggedIn(browser: SupplierBrowserApi, marketplace: string): Promise<boolean> {
  return browser.evaluate<boolean>(`
    (() => {
      const text = document.body ? document.body.innerText : '';
      const password = Boolean(document.querySelector('input[type="password"], input[name="password"]'));
      const fn = ${isPortalLoggedIn.toString()};
      return fn(${JSON.stringify(marketplace)}, window.location.href, text, password);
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
    if (heldBrowser !== browser) await handle.close()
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
