# Return App Desktop — install, operate, troubleshoot

The desktop app is a real installed Windows application: a bundled React
desktop UI (Electron shell + bundled renderer) backed by the local claim-bot
engine and its supplier browser automation — not a website wrapper. Since
1.3.0 the app window loads its own packaged renderer (`returnapp://desktop`);
it no longer loads the engine's server-rendered dashboard page. The engine
still runs in-process as the API and worker service on `127.0.0.1:3005` (or on
a remote Linux server — §9), and it still serves that dashboard HTML at `GET /`
for headless-Linux use in a browser; the desktop app simply never loads it.
The renderer architecture is documented in
[DESKTOP-RENDERER.md](DESKTOP-RENDERER.md).

The app signs the operator in, keeps six supplier panels logged in with their
own cookies, polls the Return App server for claim jobs, and files them
through the supplier browser window built into the app — no Edge, Chrome, or
Chromium install needed. Meesho files fully automatically, the other panels
assisted (prepare + evidence, operator confirms submit). Filing a claim also
creates a ticket follow-up: the engine re-opens that panel every 2 days to
read the ticket status until the ticket is finished. Meesho, Flipkart and
Myntra VB/EJ implement `checkClaimStatus()`; Amazon and Ajio tickets still stop
with "not supported" rather than guessing a status, and implementing the reader
in a marketplace class turns tracking on for it. Closing the window keeps the app
running in the tray.

## 1. Install

1. Take the matching setup from the latest `desktop-v*` GitHub release:
   Windows `Return.App.Setup.<version>.exe` (1.3.5).
2. Run it (admin rights needed — it installs per-machine into
   `C:\Program Files\Return App\` with Desktop and Start Menu shortcuts).
3. The installer automatically:
   - registers the **ReturnAppClaimBot** Windows Scheduled Task (starts the app
     hidden at every sign-in, retries on failure every minute, and relaunches
     it within 15 minutes if it stops for any reason — see
     [section 8](#8-long-running-reliability-247-operation));
   - needs no system browser: the supplier browser ships inside the app (native
     WebContentsView, the default; `BROWSER_ADAPTER=external` still drives
     Edge/Chrome via `BROWSER_PATH` on servers that need it).
4. No Node.js, no commands, no manual services. Uninstall removes the app and
   the scheduled task; supplier cookies and sign-in are kept under
   `%USERPROFILE%\.taskflow-claim-agent` so a reinstall never forces a full
   re-login.

## 2. First run — connect each panel (one at a time)

1. The app opens its bundled UI and shows a connecting page until the engine
   answers (normally immediate). Sign in with the Return App operator account
   (Admin or Supervisor). The 24/7 worker starts only after sign-in.
2. The **Dashboard** lists the six panels in order: Meesho, Flipkart, Amazon,
   Myntra VB, Myntra EJ, Ajio.
3. Per panel: enter the supplier ID + password (or leave blank to reuse the
   bot login saved on the web), Save, then **Connect** (or **Test login**). The
   supplier page opens as a supplier tab inside this app window with the saved
   ID and password **filled in, never submitted**: you click **Log in** yourself
   (and type any OTP/CAPTCHA) within about 3 minutes, so the portal sees a
   person signing in. Cookies are then saved on this PC, one browser profile per
   panel (Myntra VB and Myntra EJ never share cookies).
   The same rule applies when a session expires during filing: the claim stops
   with `login_required`, the form is filled, and the claim continues on its own
   once you click **Log in** in the Browsers tab.
4. The counter tracks `X of 6 connected`. A panel whose session expires drops
   back to Connect with "ID saved — sign in again".
5. Supplier passwords are stored encrypted on the server; the operator token
   and PC API key are encrypted with the Windows credential store (DPAPI) on
   this PC. **Settings** shows which mode is active.

## 3. Daily operation

- **Dashboard**: one headline — **All panels green** or **Action required**
  (naming exactly what to do) — plus per-panel chips, worker status, recent
  activity and a live log terminal. The top bar carries a **CPU/RAM pill**
  (live app + system usage; the tooltip details app CPU/memory/process count
  and system RAM/uptime; 5s poll). Update checks moved to the **Updates** tab
  (Check now, auto-check toggle, dismissible banner; install over this
  version, cookies kept).
- **Browsers page**: the supplier workspace — tab strip, Back/Forward/Reload,
  open/close tabs, **Detach** into its own window and **Dock Back**, and an
  **Expand** button that fills the window with the supplier page (Esc or Exit
  Fullscreen returns). While expanded or detached, the sidebar and controls
  stay out of the way by design; sessions, cookies and any in-progress form
  input survive tab switches, detach/dock and tray hides. **Show/Open** on a
  tab creates the real embedded view on demand (`ensureSupplierView`) and
  loads that panel's supplier portal — a manually opened tab is a real
  browser, never metadata only; while the claim worker owns a panel the
  answer is **409** *The claim worker is using this panel right now; try again
  when it is idle* (pause the worker first); and each profile adopts and
  reuses its existing view, so one panel never gets a second browser.
- **Claims page**: the claims queue with filters, per-claim detail and the
  local evidence viewer (photos/videos stream from this PC, so they open even
  while the backend is down).
- **Follow-ups page**: the ticket follow-ups table.
- **AI Center**: the six-provider configuration, routing, approved memory,
  usage and events. Provider keys are encrypted with the OS store (DPAPI on
  Windows) when the packaged app runs, and **Test connection** falls back to
  the provider's catalog default model when no model is picked.
- **Settings**: backend URL and diagnostics, credential-storage mode, worker
  controls, appearance (light default, dark option). The supplier-login form
  sits behind a **Fix or change a supplier login** disclosure that auto-opens
  only when a panel login is missing or broken (or a Connect/Reconnect action
  asks for it).
- **Logs**: live terminal on the Dashboard + files at
  `%USERPROFILE%\.taskflow-claim-agent\logs\bot-YYYY-MM-DD.log` (7 days kept).
- **Evidence cache**: `%USERPROFILE%\.taskflow-claim-agent\evidence-cache`
  (downloaded photos/videos, verified by size + SHA-256, pruned after 24h).
- **Browser profiles**: `%USERPROFILE%\.taskflow-claim-agent\browser-profiles`
  (one per panel — never delete while connected).
- **Tray menu**: open, pause/resume, check-now, quit. Quit stops the worker;
  closing the window does not.
- **Updates**: Updates tab → Check now (or wait for the automatic check) →
  **Download update** streams the new setup into your Downloads folder with
  live progress (indeterminate when the server sends no content length); a
  failed download shows an inline error with **Retry**. **Run installer** asks
  for a confirming second click, then closes the app and launches the setup to
  install over this version (cookies kept). No silent auto-install. A banner
  appears when a newer GitHub release exists; Later dismisses it per release
  tag. (The old banner download link — a raw link routed through the popup
  handler with no feedback — is gone since 1.3.3.)

### How releases are made (why an update always exists)

- All desktop app, engine, and installer work happens on the single permanent
  **`desktop-app`** branch — never create a new ad-hoc branch (replaces legacy
  `desktop` and typo `destop-app`, AGENTS.md rule 22). Sync `desktop-app` from
  `origin/main`, push commits to `desktop-app`, open a Pull Request into
  protected `main`, and merge with a standard merge commit.
- Every change that touches the desktop app, the engine, or the installer must
  bump `package.json`'s version — the CI on the PR fails without it
  ("Require a version bump for desktop changes"). A same-version rebuild is
  invisible twice: the in-app updater compares versions, and the NSIS
  installer silently skips an upgrade over an identical version.
- Merges to `main` automatically build and publish `desktop-v<version>.<run>`
  on GitHub Releases (`.github/workflows/desktop-release.yml`; only the
  newest two desktop releases are kept, and Android releases are never
  touched).
- Installed apps see the new release on their next check (30s after launch,
  then every 6h; the banner + Updates tab). Install over — cookies, logins,
  and queue state are preserved.
- Server-side changes deploy separately via the VPS workflow; the desktop
  release carries the engine (`desktop-agent/`) inside the installer.

### Overall status and the green panel state

The Dashboard headline answers "is anything waiting on me?":

- **All panels green** — every panel has saved cookies, the bot is running, and
  no ticket check is failing. Each panel chip is green with its own name.
- **Action required** — the headline turns amber and names exactly what to do:
  sign in, start the paused bot, connect the panels that have no saved
  session, open the panels that say *Needs you*, or look at ticket checks that
  are failing.

The headline is derived, not typed: it reads the same `/api/status` and
`/api/panels` data the rest of the page shows, so it can never disagree with
the panel strip underneath it. Each chip carries its own state (*Ready* /
*Working* / *Needs you* / *Cooling down* / *Connect*).

### Ticket follow-ups (checked every 2 days)

Filing a claim is not the end of it: a marketplace ticket stays open for days.
When a filing job completes, the server creates a follow-up for that ticket,
and the bot re-opens that panel on its own every 2 days — using the panel's
saved cookies, no password needed — reads the ticket status, and records it.
Checks run **whenever a ticket is due** (the default since 1.3.3): the first
look-up lands ~10 seconds after the worker starts, so a PC that was off when
a check came due catches up on its own instead of waiting for the next night.
Operators who want the old behaviour back set `FOLLOWUP_NIGHTLY_ONLY=1` to
lease checks only inside the 01:00–02:00 Asia/Kolkata window. OS
notifications report *tracking started*, *approved*, *rejected* and *needs a
response* as they happen.
The **Follow-ups** page shows the marketplace, the marketplace's own ticket
ID, the claim status, when the last check ran, when the next one is due, how
many checks have run, and the current state.
Since v1.3.25, the page includes:
- **Stat cards**: Total Tracked, Active Tracking, Action Required, Approved / Resolved (with total settled payout in ₹).
- **Search bar**: Instantly searches by Ticket ID, Sub-Order ID, AWB, Order number, or Account name.
- **Status tabs**: All, Action Required, Active, and Resolved.
- **Marketplace pills**: Filter by Meesho, Flipkart, Myntra, or All.
- **1-Click Ticket ID Copy**: Copies the marketplace ticket number to the clipboard with visual checkmark feedback.
- **Detailed Order Context**: Displays the 18-digit Meesho Sub-Order ID, AWB, and approved settlement amounts (+₹).
- **Check tickets now (`1.3.27`)**: Triggers `POST /api/follow-ups/poll-now` for an immediate one-shot follow-up check (works even if the worker is paused or `FOLLOWUP_NIGHTLY_ONLY=1` is enabled; returns 409 if the worker is busy).
See [docs/TICKET-TRACKING.md](docs/TICKET-TRACKING.md) for the full ticket tracking architecture, database tables, and live audit metrics.

The check stops by itself when there is nothing left to chase:

| Outcome | What you see |
|---|---|
| Ticket approved / rejected / paid / reconciled | *Finished — ticket resolved*; the claim status moves with it |
| Three checks in a row fail | *Stopped — the check kept failing*; look at the ticket once by hand |
| The panel has no automatic status reader yet | *Paused — this panel has no automatic check yet* (see [section 4](#4-what-each-panel-does-today)) |
| The saved session expired | The ticket stays active, and the dashboard asks you to connect that panel again |

Follow-up checks never run while a claim is being filed, and filing never runs
while a check is open: both use the same supplier browser profile.

After a ticket is read, the app's claim agent decides the next step on this PC
(wait, close, draft a reply or an appeal, or hand it to a person) and stores
it on the server, where **Claims → View details → Ticket tracking** shows it.
It never sends a draft. To let it draft with AI, save a DeepSeek key (and
optionally Z.ai or Meta) in **AI Center → Providers**; without a key it decides
by rules alone. It never runs alongside filing or a ticket check. Details:
[CLAIM-AGENT.md](CLAIM-AGENT.md).

## 4. What each panel does today

| Panel | Mode | Confirmation rule |
|---|---|---|
| Meesho | Fully automatic | Filed only on a **new 9–15 digit Meesho ticket** absent before Submit |
| Myntra VB / Myntra EJ | Files on the live SPF form (1.3.54); queued only once `myntra vb` / `myntra ej` is in `CLAIM_AUTOMATION_MARKETPLACES` | Partner Portal `/SPF` (picks FBM/PPMP/MDirect if a fresh sign-in asks): searches the SPF list by the 12-digit Order ID; a ticket already listed for this Order Line ID (or shown by the claim search as View Claim) is recorded instead of raised again. Create New Claim → search the Order ID → the item's Apply Claim (`/SPF?type=new&id=…`), checked against the form's Order Release Id and Order Line ID. The exact Issue Category, the mobile description (read back), 1 shipping label, 4–10 product photos and the video, each checked to land once, then the declaration. Filed only on a **new 7–8 digit Ticket Number** read back from the SPF list for this Order Line ID. "Wrong Returns-Received own product" (needs the received SKU) and "Partial Return" (needs a disputed amount), "No valid orders found", or a list search that does not answer stop for a person. Live form notes: `docs/notes/myntra-spf-claim-flow.md` |
| Ajio | Assisted | Prepares form + evidence, waits for operator; never auto-completes |
| Amazon | Assisted | SAFE-T categorized filing (Contents 2 + Package/Label 2 + Serial 1, JPEG/PNG, mobile-stored description); unknown inputs pause for manual review |
| Flipkart | Files on the live SPF form (1.3.45; parts, quantity, OBD and recovery 1.3.47); queued only once `flipkart` is in `CLAIM_AUTOMATION_MARKETPLACES` | SPF Claims → Raise New Claim → "Issue(s) with a received return packet": finds the return by tracking ID, Issue Area "Main Product" + the exact Issue Type (wrong → "I received a wrong product", damaged → "I received a damaged product", used → "I received a used product", a set missing Top/Bottom/Dupatta → "One of the components was missing from product", Complete Product missing → "Product was missing from the received return"), Quantity Affected = the scan's affected units (never above Flipkart's eligible count), the mobile description (cut to 1000), 1 Shipping Label + 4–5 photos (each checked to land once). The form's 3 Safety Verifications (OBD, Flyer ID, OTC) are read-only and written to the job log. Filed only on a **new 23-digit Claim ID** read back from the SPF list by tracking ID. A claim Flipkart already holds for this tracking ID **and item** is recorded with its Claim ID instead of raised again (a run that filed but lost contact, or a hand-raised claim). Blank OBD Remarks, a missing-items claim with no parts named, an ineligible product, another item's existing claim, or an issue type the form lacks stops for a person |

A job is never marked submitted from a screenshot alone. Duplicate filing is
prevented by server-side leases + bounded attempts; an uncertain submission
stops for manual reconciliation instead of retrying blind. Just before pressing
Submit the desktop records the `submitting_clicked` checkpoint on the server
(and does not press Submit when the server did not record it, unless the job
holds an approved submission lease). From then on the job is never queued
again on its own: a crash, a reported failure, a lease expiry or a claim edit
sends it to **Manual required** ("verify whether the marketplace created a
ticket"; the claim is not marked ready either), and only an operator's **Retry** or **Approve** files it again. Retry and Approve refuse a job on a marketplace the desktop no longer files.

**Which marketplaces the server queues for the desktop** is the
`CLAIM_AUTOMATION_MARKETPLACES` server setting (lower-case marketplace names,
comma separated, in the server's env file on the VPS; a deploy keeps keys it
does not send). Set it from GitHub with the repository variable of the same
name (`gh variable set CLAIM_AUTOMATION_MARKETPLACES --body "meesho,flipkart"`)
and run a deploy; a blank or unset variable leaves the server's value alone. It is `meesho` until a marketplace's filing has been verified on its
live portal, for example `meesho,flipkart,myntra vb,myntra ej`. Accounts other
than Meesho still wait for approval before Submit unless the Admin turns
approval off for that supplier login. Before adding a marketplace, mark every
claim already filed by hand on it as submitted: claims still `ready_for_claim`
or `reclaim` get desktop jobs. An escalated or filed claim never gets a new job
from the backfill, a re-sent claim or a ticket read as escalated; a second
ticket is filed only after someone reopens the claim as **Reclaim**.

**Ticket status reading exists for Meesho.** `desktop-agent/src/marketplaces/meesho.ts` implements `checkClaimStatus()` by opening the ticket's own deep link (`…/support/ticket/{ticketId}`) and classifying the page deterministically across priority tiers (terminal verdicts before progress/action-required states before open state, preferring status chips inside each tier; bare `"Resolved"` is never auto-treated as approval without payout/approval wording), with the Support ticket-table DOM reader as the fallback. **Flipkart and Myntra VB/EJ readers** were built from the live portal pages (read-only, 2026-12-05). Flipkart searches the SPF Claims page (`#dashboard/payments/spf`, query in the URL) by the 23-digit claim ID and reads the one status card the claim lands in (Awaiting your Response, Processing, Approved, Closed for No Response, Not Approved); an approved claim adds the final approved amount and an unapproved one Flipkart's latest message as the reason, both from the claim's details panel. Myntra opens `/SPF?ticketId=<ticket>` on the Partner Portal and reads the status line under "Ticket Number" (In Review, Rejected, Approved, Paid, Awaiting Seller Response, Awaiting Agent Response, Dispute Opened); "No orders found" means no such ticket on that account. Amazon and Ajio use the shared default that answers "not implemented", which stops the follow-up for that panel instead of guessing.

## 5. Recovery

| Failure | What happens |
|---|---|
| PC reboot | Scheduled task + auto-start relaunch hidden; saved sign-in resumes |
| App crash | Fatal errors exit non-zero so the task restarts a clean process; the 15-minute watchdog catches any other stop |
| Engine cannot bind at startup | The shell retries every 30s (up to 20 times); the window shows the renderer's connecting page the whole time and is rebuilt when the engine starts |
| Window renderer dies | The window reloads automatically; filing continues |
| Network drop | Saved sign-in kept; the UI shows its connecting/offline state and recovers on its own; the worker retries with backoff |
| Portal OTP/CAPTCHA | Browser stays open, panel shows Needs you, others keep filing |
| Order not eligible (e.g. Meesho packaging policy) | Job marked `not_eligible`, skipped, manual review on web |

## 6. Troubleshooting

- **"Desktop renderer not built" page**: only a development build can show
  this — `desktop/renderer/dist` is missing. Run
  `npm run desktop:renderer:build` and restart. Installed builds ship the
  renderer in the installer.
- **Connecting page that never clears**: the engine is not answering at the
  shown URL. If the app just started, the shell may still be retrying the
  engine start (watch the log); otherwise restart the app and check the tray.
  The window itself is fine — it renders this state by design.
- **Bot idle, jobs queued**: check operator still signed in (`/api/status`),
  panel cookies on the Dashboard, backend URL reachable (Test Ping).
- **Browser never opens**: the bundled browser needs no install. This entry
  only applies with `BROWSER_ADAPTER=external`: then install Edge/Chrome or
  set `BROWSER_PATH`, and see the bot log for `No compatible Chromium browser`.
- **Supplier browser not visible on the Browsers page**: the workspace is
  smaller than the 120×120 DIPs fail-closed floor, the tab is detached or
  expanded, or another sidebar page is active — all of these hide the native
  view by design. Use Exit Fullscreen / Dock Back, or return to the Browsers
  page.
- **Esc does not exit the expanded browser**: while the supplier page has
  keyboard focus it consumes Esc; use the **Exit Fullscreen** button.
- **Task missing**: reinstall, or recreate with
  `schtasks /create /TN "ReturnAppClaimBot" /TR "\"C:\Program Files\Return App\Return App.exe\" --hidden" /SC ONLOGON /F`.
- **Sign-in loops**: delete `%USERPROFILE%\.taskflow-claim-agent\operator-session.json`
  and sign in again (one-time; DPAPI-bound tokens don't roam between machines).
- **Follow-ups say "no automatic check yet"**: expected for marketplaces whose
  status page has not been implemented. The ticket is not lost; the panel needs
  its `checkClaimStatus()` implementation before it can be tracked automatically.
- **Follow-ups say "the check kept failing"**: the panel opened but the ticket
  could not be read. Open that ticket once by hand, then check the panel
  cookies on the Dashboard.

## 7. Engine local API (all require operator sign-in)

These routes are served by the engine (`desktop-agent/src/desktop-app-server.ts`)
and consumed by the bundled renderer over the preload bridge:

| Route | Purpose |
|---|---|
| `GET /api/status` | Worker state, active job, next poll, backend URL, follow-up worker state, nightly-window opt-in status, browser adapter |
| `GET /api/operator/session` | Whether a claim-bot-capable operator is signed in |
| `POST /api/operator/login` / `POST /api/operator/logout` | Operator sign-in (Admin/Supervisor only) and sign-out |
| `GET /api/panels` | Six panels: state, active job, cookie status, last result |
| `GET /api/jobs` | Recent claim jobs |
| `GET /api/follow-ups` | Ticket follow-ups (proxied to the server with the operator's token; supports `search`, `page`, `pageSize`, `activeOnly`) |
| `POST /api/follow-ups/poll-now` | Trigger one due follow-up ticket check immediately without changing scheduler running/paused state (`409` if busy) |
| `GET /api/evidence/:claimId` and `GET /api/evidence/:claimId/:fileName` | Local evidence cache listing/streaming; traversal-safe, work while the backend is down |
| `POST /api/panels/:key/clear` | Clear a panel hold so it rejoins rotation |
| `GET /api/security` | Whether OS credential store encryption is active |
| `GET /api/updates/check` | Newest `desktop-v*` release vs running version + download links |
| `GET /api/portal-logins` | Per-panel ID-saved + cookie-saved status |
| `POST /api/portal-logins` | Save a supplier ID/password (server-encrypted) |
| `POST /api/portal-logins/test` | Open the visible browser and save that panel's cookies |
| `POST /api/jobs/run-one` | Queue one waiting claim immediately |
| `GET /api/portal-browser` + `POST /api/portal-browser/*` | Supplier browser tabs: snapshot, open, switch, nav, close, detach, dock, focus, hide/show, test-claim. Show/open create the real embedded view on demand and load the panel's portal (409 *worker is using this panel* while a claim owns it); views are adopted/reused per panel |
| `GET /api/logs/stream` | Live log terminal (EventSource) |

Cross-origin calls from the renderer are restricted by the engine's CORS
allowlist: exactly `returnapp://desktop` in production (plus the Vite dev
origins outside production, plus exact http(s) origins in
`ENGINE_CORS_ORIGINS`). Preflights are answered before the bearer gate and the
allow-origin is never `*`. See [DESKTOP-RENDERER.md](DESKTOP-RENDERER.md) §5.

## 8. Long-running reliability (24/7 operation)

The app is expected to run for weeks on a warehouse PC. Five mechanisms keep it
alive:

1. **Crash guards (`desktop-agent/src/crash-guard.ts`).** An unhandled promise
   rejection (one failed HTTP call, a closed browser socket) is logged and the
   bot keeps filing. An uncaught exception is logged **synchronously** and the
   process exits non-zero, so the supervisor starts a clean process instead of
   limping on with possibly-leaked browser processes.
2. **Scheduled-task watchdog.** The installer registers `ReturnAppClaimBot`
   with a 15-minute repetition on its logon trigger and `RestartOnFailure`
   every minute. `MultipleInstancesPolicy=IgnoreNew` means the repetition never
   duplicates a running instance; it only relaunches a stopped one. A clean
   exit that `RestartOnFailure` would not catch is therefore still recovered
   within 15 minutes. The task never times out (`ExecutionTimeLimit=PT0S`).
3. **Engine start retry.** If the local engine cannot bind at startup (a
   previous instance still releasing the port, antivirus scanning the app
   folder), the shell retries every 30 seconds up to 20 times, then rebuilds
   the window against the running engine. A remote-engine misconfiguration is
   never overridden. The bundled renderer shows its connecting state
   throughout.
4. **Renderer recovery.** If the window's renderer dies (GPU reset, out of
   memory), it is reloaded automatically; a failed renderer load retries once.
   The engine keeps filing throughout; only the window is affected.
5. **Bounded resources.** The evidence cache is pruned to 24 hours at startup,
   logs are pruned to 7 days, the in-memory log ring is capped, and the poll
   interval backs off while the queue is empty.

Crash recovery was verified by running the packaged build and by tests in
`desktop-agent/crash-guard.test.ts`, which spawn real processes: a rejected
promise must not terminate the engine, and a fatal error must exit non-zero
with the line already written to disk.

### Building the installer locally on Windows

`npm run desktop:dist` first builds the bundled renderer
(`desktop:renderer:build`), then the main-process bundle, then produces
`dist-electron/Return.App.Setup.<version>.exe`. On a Windows PC with aggressive
antivirus, electron-builder can fail with `EPERM: operation not permitted,
rename ...<tool>.tmp -> <tool>` while unpacking its own build tools. The app
code is not involved; the antivirus is holding a handle on a freshly written
tool binary. It is fixed by letting one build fail, then renaming the leftover
`<tool>.tmp` directory to the final name and writing a completion marker next
to it:

```powershell
$base = "$env:LOCALAPPDATA\electron-builder\Cache"
# For each toolset that failed (7zip@1.0.0, nsis-3.0.4.1, nsis-resources-3.4.1):
#   rename "<tool>.tmp" -> "<tool>", then write "<tool>.state" (UTF-8, no BOM):
#   {"version":1,"state":"complete","timestamp":<ms>,"fileCount":0,"extractedSize":0}
```

The marker must be written **without a byte-order mark** (`[System.IO.File]::WriteAllText`
with a `UTF8Encoding($false)`), or electron-builder cannot parse it and
re-extracts. CI on `windows-latest` does not have this problem.

## 9. Remote engine mode (Linux server)

The claim bot can run on a Linux server instead of (or in addition to) the
warehouse PC. In that mode the desktop app is a client of the remote engine.

Set these in the environment the desktop app starts with:

```powershell
$env:RETURN_ENGINE_URL = "https://claims-engine.example.com"
$env:ENGINE_TOKEN = "<the same token as the server>"
```

What changes:

- The desktop app does **not** start a local engine and does **not** run a
  local worker. Nothing is filed from this PC.
- The window still loads the bundled renderer (`returnapp://desktop`). The
  renderer's engine client targets the remote URL, and the shell injects the
  bearer token on every request to the engine origin, so panels, logs,
  evidence and controls all work unchanged. The token never reaches the
  renderer.
- Start-at-login is not registered in this mode (it would launch a local
  engine at the next sign-in instead of connecting to the server).
- Closing the desktop window does not stop filing: the server keeps working.
- Leave `RETURN_ENGINE_URL` unset and the app behaves exactly as before
  (embedded engine on `127.0.0.1:3005`).

Full server setup, health checks, systemd and Docker are in
[LINUX-SERVER.md](LINUX-SERVER.md).

## 10. What changed since 1.2.0

- The app window loads a genuine bundled React 19 renderer
  (`desktop/renderer/`, served at `returnapp://desktop`) instead of the
  engine's server-rendered dashboard at `http://127.0.0.1:3005`. The engine
  stays the API/worker; its `GET /` dashboard HTML remains for headless Linux
  browsers.
- The renderer renders its own full-page offline/connecting state, so the app
  opens usefully even with the engine stopped, and recovers when the engine
  starts.
- The engine API grew a strict CORS allowlist (exactly `returnapp://desktop`
  in production; preflight answered before the bearer gate; never `*`).
- New operator-gated local evidence endpoints (`GET /api/evidence/:claimId`,
  `GET /api/evidence/:claimId/:fileName`) stream the evidence cache and work
  while the backend is down. `GET /api/status` also reports the nightly-window
  opt-in status and the browser adapter.
- The preload bridge (`window.desktopApp`) is typed and minimal; the remote
  engine token is never exposed to the renderer (the shell injects it).
- Packaging ships `desktop/renderer/dist`, fixes the preload path in the
  packaged build, and `desktop:dist` builds the renderer first. Version 1.3.0.
- Installer behavior is unchanged: `ReturnAppClaimBot` Scheduled Task,
  per-machine NSIS, sessions and data preserved under
  `%USERPROFILE%\.taskflow-claim-agent` across upgrades.

### Since 1.3.0 (1.3.1 – 1.3.5)

- **1.3.1** — white-screen crash fixed: Dashboard/Claims typed the `/api/jobs`
  response as an array, so one malformed payload crashed the whole app; every
  page now sits inside a `PageErrorBoundary`, and the version bump makes
  same-version rebuilds visible to the updater.
- **1.3.2** — Meesho follow-ups open the per-ticket deep link
  `…/support/ticket/{id}` and classify the page deterministically (the
  ticket-table reader is the fallback); RTO verified — the return type is read
  from the claim and an unverified return stops for review ("Courier Return
  (RTO)" tab); the graphify code knowledge graph was adopted (see
  [AGENTS.md](AGENTS.md)).
- **1.3.3** — update download reworked: the setup streams into Downloads with
  live progress, failures show an inline error + Retry, and **Run installer**
  takes a confirming double click before closing the app and launching the
  setup (the old no-feedback banner link is gone). Follow-up checks default to
  check-whenever-due (first look-up ~10s after start) with OS notifications
  for tracking started/approved/rejected/needs-response;
  `FOLLOWUP_NIGHTLY_ONLY=1` restores the 01:00–02:00 Asia/Kolkata window.
- **1.3.4** — DPAPI/OS-store key storage fixed in the packaged app
  (`createRequire` based on `__filename`): local secrets and AI provider keys
  encrypt, guarded by a bundle regression test. The Settings supplier-login
  form collapsed behind the **Fix or change a supplier login** disclosure
  (auto-opens when a login is missing or broken). The AI catalog defaults to
  low-cost primaries (meta: `muse-spark-1.3-contributor`, anthropic:
  `claude-haiku-5-5`, openai: `GPT-6.1-Terra`; saved preferences override).
  `humanClick` moves the cursor in steps before pressing (native + CDP
  adapters).
- **1.3.5** — Browsers **Show/Open** create the real embedded view on demand
  (`ensureSupplierView`) and load the supplier portal; while the worker owns a
  panel the answer is **409** *worker is using this panel*; views are
  adopted/reused per profile, so one panel never gets a duplicate browser. AI
  **Test connection** falls back to the catalog default model when none is
  picked. The top bar gained the CPU/RAM pill (`desktop:get-system-stats`;
  app + system RAM/uptime tooltip; 5s poll).
- **1.3.6 – 1.3.26** — added per-cycle watchdogs (`desktop-agent/src/cycle-watchdog.ts`: 20 min filing, 8 min follow-up) so a hung browser await resets cleanly; expanded `FollowUps.tsx` with search, status tabs (`All`, `Action Required`, `Active`, `Resolved`), marketplace pills, 18-digit sub-order context, approved ₹ badges, and 1-click ticket copy; added deterministic resolution extraction (`extractMeeshoResolution`) and seller-demand detection (`analyzeMeeshoFollowUpResponse`).
- **1.3.27** — hardened Meesho ticket classification priority so earlier `"Open Tickets"` / `"Ticket created"` / `"In Progress"` headers cannot mask final approvals or rejections, removed bare `"resolved"` from `"approved"`, aligned server action-prompt wording, and synced terminal outcomes back into `claim_tickets` (`Approved` / `Rejected` + `rejection_reason` + `claim_ticket_history`) with `approved_amount` backfill; hardened upload acknowledgement so `files.length > 0` or helper `".mp4"` instructions never pass `portalAck`; added legacy RTO Customer Return tab fallback (without issue substitution) and primary `subOrderId` trimming; preserved `packet_state_snapshot` in `unified-create` and enabled `Tampered`/`Intact` selection on web `Claims.tsx`; added **Check tickets now** (`POST /api/follow-ups/poll-now`) in desktop Follow-ups.

## 11. Honestly not yet done

- Full auto-filing for Amazon/Ajio (assisted today; writing
  untested portal scripts would be mock automation). Myntra's filer (1.3.54) was
  built from the live form read on 2026-12-08 but has not pressed Submit yet; it stays
  off the server queue until one trial claim per account (VB, EJ) is filed and checked. Flipkart's filer (1.3.45) was
  walked step by step on the live form up to Submit; it stays off the server queue until
  one real claim per account has been filed and its Claim ID checked. Until then only
  Meesho is useful in headless remote mode.
- **Amazon and Ajio have no `checkClaimStatus()` yet**; Meesho, Flipkart and
  Myntra VB/EJ do. Each remaining marketplace's status page needs its own reader
  before its tickets are tracked; no ticket state is ever guessed. Flipkart
  filing still uses generic steps: real claims start from **Raise New Claim** on
  the SPF Claims page, whose form waits for a trial claim.
- Esc is not forwarded from a focused supplier WebContentsView; exit the
  expanded browser with the Exit Fullscreen button.
- Silent auto-update (needs code signing + notarization first).
- The installer is **not code-signed**. Windows SmartScreen will warn on first
  run until a certificate is bought.
- No live claim has been filed from this exact build in this session; Meesho
  flow is proven by prior runs, the rest by assisted screenshots + tests.
- No live claim has been filed from a Linux server. The Linux paths are written
  and reviewed, not exercised end to end.
- AI assistance runs through the AI Center page (6 providers, routing,
  approved-memory path). Historical design notes live in
  [notes/ai-provider-comparison.md](notes/ai-provider-comparison.md) and are
  superseded where they say no LLM integration exists.
