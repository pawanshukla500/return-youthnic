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
Chromium install needed. Meesho and Flipkart file on their own (the server
queues desktop jobs only for the marketplaces in `CLAIM_AUTOMATION_MARKETPLACES`,
`meesho,flipkart,myntra vb` since 2026-12-09). Myntra VB waits for a person's
approval before Submit; Myntra EJ uses the same filer and is not switched on;
Ajio is assisted (prepare + evidence, a person submits).
Amazon (desktop 1.3.84) files SAFE-T claims through Seller Central's own
wizard once `amazon` is in `CLAIM_AUTOMATION_MARKETPLACES`, built from the live
pages read on 2026-12-12: it first searches Manage SAFE-T Claims for the order
(any claim already listed stops for a person: the list shows no AWB, so it
cannot be tied to this return), looks the return up by Tracking ID (the Order
ID once if Amazon finds nothing), refuses an order other than the claim's,
ticks the item (a return of two or more items is described below), chooses the
claim reason by the claim's issue, uploads every photo one at a time, writes
the text signed "Return Team VB EXPORT", stops before Submit on an account that
needs approval, and reads the new SAFE-T Claim ID back from the list. A wrong
item files "I received different item/ empty box → Different item received".
Since desktop 1.3.87 (server 1.3.86, phone in PR #206) a damaged or used return
files "I received damaged/ used item" with the damage option the phone recorded
(`ADMGD-a`…`f`) and the observed condition, and a missing-part return files
"I received item with missing parts/ accessories or incorrect quantity →
Missing parts/ accessories/ components" (`MSNG-a`) with the bench scan's
missing parts, each at its price under Admin → Missing-item sub-issues (owner,
2026-12-12), the INR total with two decimals, "based on the price per part set
for these components", for one unit (an order that allows more units goes to a
person). The details come in the job bundle's `claim.safeT`; the server never
makes such a claim `ready_for_claim` without them (a part with no Admin price
holds it), and the desktop stops with `safet_details_missing` if one reaches
it. A claim text over 1,000 characters is never cut: it goes to a person.
**A return of two or more items (desktop 1.3.109, server 1.3.108).** SAFE-T
takes one claim per ASIN, so a person chooses what happened to each item in
Claims → View details → "Items on this return" (the job bundle's
`claim.safeTItems`). Until then the desktop stops with `safet_items_unchosen`
without opening Amazon. It then files one claim per chosen item: "Wrong item
received" as `NOCOT-a`, "Not received (not in the parcel)" as "Main product
missing" (`MSNG-b`), or the claim's own damaged, used or missing-part reason.
SAFE-T's item rows show no ASIN, so it ticks a row, reads the ASIN on the
reason step and tries the next row if it differs. Each new SAFE-T Claim ID is
reported at once and never filed again; a recorded ID that Amazon does not list
for the order, or lists as Denied, stops for a person. The claim's ticket is
every ID ("ID1, ID2"): the ticket check stays open while any is open, and one
granted beside one denied stays open as an unclear reading.
With approval on, each item takes its own approval: after one is filed the next
item's form stops at "prepared".
The filer waits for the item rows and the declaration box to load. When the
tracking ID opens a different order (two orders returned in one parcel), it
looks the claim's order up by Order ID. An empty box, a fake item and a missing
quantity file as `NOCOT-b`, `NOCOT-c` and `MSNG-c`, and SAFE-T Claim IDs other
claims hold for the order's other items (`claim.otherItemClaimIds`) do not stop
the claim.
Amazon's SAFE-T takes no claim until Amazon has charged the buyer's
refund to the seller ("Seller needs to be debited…"): an Amazon job that
reports this (`not_eligible`, checkpoint `awaiting_refund_debit`) goes back in
the queue for 12 hours without using an attempt (server 1.3.83), and one whose
claim was raised over 30 days ago goes to a person. Only one desktop files at a
time (§4). Filing a claim also creates a ticket follow-up: the engine re-opens
that panel every 2 days to read the ticket status until the ticket is finished.
Meesho, Flipkart, Myntra VB/EJ and Amazon (Manage SAFE-T Claims, searched by
the SAFE-T Claim ID: Granted → approved, Denied → rejected, Under
Investigation → under review, Awaiting Seller Response → the claim agent drafts
a reply) implement `checkClaimStatus()`; Ajio tickets still stop with "not
supported" rather than guessing a status, and implementing the reader in a
marketplace class turns tracking on for it. Closing the window keeps the app
running in the tray.

## 1. Install

1. Take the matching setup from the latest `desktop-v*` GitHub release:
   Windows `Return.App.Setup.<version>.exe` (for example
   `Return.App.Setup.1.3.63.exe` in release `desktop-v1.3.63.374`).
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
3. Per panel, in **Settings**: the supplier login comes from the web (Admin →
   Marketplace accounts → **Bot Login** for that account). **Connect** (or
   **Reconnect** once a session is saved) opens the supplier page as a tab
   inside this app window, types the saved ID and password and presses **Log
   in**; a panel with no saved ID opens the **Fix or change a supplier login**
   form first. That form saves a different ID and password (server-encrypted),
   and its **Sign in and save cookies** button runs the same sign-in with them;
   left blank, it reuses the login saved on the web. Finish any captcha or
   one-time code in that tab within about 3 minutes. Cookies are then saved on
   this PC, one browser profile per panel (Myntra VB and Myntra EJ never share
   cookies), and the sign-in counts as a session check (§3).
4. **When a session ends during filing or a ticket check (since 1.3.55)**, the
   desktop types the saved login and presses **Log in** itself, at most twice
   per panel in 30 minutes (the count survives a restart). It stops for a
   person when the portal shows a captcha or asks for a one-time code, when
   the portal refused this same login before (a corrected password is tried
   again), or after those two presses. The panel then shows **Needs sign-in**,
   the claim waits with `login_required`, and it continues on its own once you
   finish the login in the Browsers tab. A ticket check has no login of its
   own: it types the one from the latest filing on that panel, kept in memory
   only, so after an engine restart or an operator sign-out it has none until
   a claim on that panel runs, and an ended session goes straight to **Needs
   sign-in**.
5. **Show saved login (1.3.64)** is for typing a login into a portal by hand.
   The button sits on each panel row in Settings and in the Browsers toolbar
   (for the open tab). The dialog shows the supplier ID and, after **Show**,
   the password saved under Admin → Marketplace accounts, with **Copy ID** and
   **Copy password**; paste them into the portal's sign-in page. Only an
   Admin operator can open it: a Supervisor sees "Only an administrator can
   view the saved login for …", and a marketplace with no saved login says
   "No login is saved for … under Marketplace accounts." (its Settings button
   is disabled). The values are read from the server each time the dialog
   opens, are never logged or cached (`Cache-Control: no-store`), and are
   dropped when it closes. While the dialog is open the supplier page is
   hidden, so it cannot draw over the dialog. **Copy password** is done by the
   desktop app itself (`desktopApp.copySecret`, `desktop/secret-clipboard.ts`),
   which clears the clipboard 60 seconds later only if it still holds that
   password, so anything copied since is kept; the clear works while you paste
   into the supplier page. Quitting the app within that minute leaves the
   password on the clipboard until the next copy.
6. Settings shows `N of 6 connected`: panels with a saved session that the
   last check did not find signed out. Each row reads "Signed in — checked …",
   "Not checked — cookies saved …", "Signed out — sign in again", "ID saved"
   or "Not connected"; only "Signed in" is green.
7. Supplier passwords are stored encrypted on the server; the operator token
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
  (downloaded photos/videos, verified by size + SHA-256). When a claim's job is
  filed, stops for a person for any reason other than a sign-in or an approval,
  or is found not eligible, its downloaded files are deleted, except the
  screenshot the job reported. A job prepared for approval, one that stops for a
  sign-in, or one that ends `failed` (a portal hiccup before Submit, or a crash)
  keeps its files for the next run, even when the server then hands it to a
  person. A ticket check's screenshots are deleted
  when the check finishes (a check its watchdog abandons leaves them to the
  prune). At startup, and at most once an hour between claim jobs while the
  worker runs, every `claim-*` and `follow-up-*` folder last changed more than
  24 hours ago is deleted (1.3.88).
- **Browser profiles**: `%USERPROFILE%\.taskflow-claim-agent\browser-profiles`
  (one per panel — never delete while connected).
- **Tray menu**: open, pause/resume, check-now, quit. Quit stops the worker;
  closing the window does not.
- **Updates**: the app **never installs an update by itself**; someone at the
  PC must do it. The update banner checks right after the operator signs in
  and then every 30 minutes (while the Updates tab's auto-check is on).
  Updates tab → Check now (or wait for the banner) →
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
- Installed apps see the new release on their next check (right after the
  operator signs in, then every 30 minutes; the banner + Updates tab). Nothing
  installs until someone on that PC clicks **Download update** and then **Run
  installer**; check the PC's version in the web app (Claims → **Desktop EXE
  Automation**, from its heartbeat). Install over — cookies, logins, and
  queue state are preserved.
- Server-side changes deploy separately via the VPS workflow; the desktop
  release carries the engine (`desktop-agent/`) inside the installer.

### Overall status and the green panel state

The Dashboard headline answers "is anything waiting on me?":

- **All panels green** — the bot is running, every assisted panel (Amazon,
  Ajio) has a saved session that was not found signed out, no panel says
  *Needs you* or *Cooling down*, and no ticket check is failing.
- **Action required** — the headline turns amber and names exactly what to do:
  sign in, start the paused bot, connect the assisted panels that have no
  session, open the panels that say *Needs you*, look at panels that stopped
  after repeated failures, or look at ticket checks that are failing.

The headline is derived, not typed: it reads the same `/api/status` and
`/api/panels` data the rest of the page shows. It does not count *Not
checked* chips, nor *Signed out* or *Connect* chips on an automated panel
(Meesho, Flipkart, Myntra VB/EJ), so the headline can be green while a chip
is amber. Hover a chip for its detail. Each chip, in this order of priority (1.3.64):

| Chip | Colour | Meaning |
|---|---|---|
| *Needs sign-in* | amber | The portal asked for a login during a claim or a ticket check, and the bot could not finish it (captcha, code, refused login, or two presses used). Log in in the Browsers tab. |
| *Signed out* | amber | The last session check found the portal signed out. Meesho and Flipkart sign in again when they next file a claim; Myntra VB/EJ files nothing until its filing is switched on, so nothing signs it in before then. For an assisted panel (Amazon, Ajio), sign in again. |
| *Connect* | amber | No session was ever saved on this PC. |
| *Needs you* | amber | A claim waits for a person in the supplier browser. |
| *Cooling down* | amber | The panel stopped after repeated failures. |
| *Working* | blue | The panel is filing or checking now. |
| *Ready* | green | Idle, and a check found it signed in within the last 24 hours (hover: "Signed in · checked 2h ago"). |
| *Not checked* | amber | Idle, with a saved session that no check has confirmed in the last 24 hours (hover: when it was saved). An older engine that sends no check fields always shows this. |

The web app's Claims → **Desktop EXE Automation** card shows the same rule
for each PC's panels, from its heartbeat: *Needs sign-in*, a red chip with the
last result when claims keep failing, *Signed out · bot signs in when it
next files a claim* (or *· sign in again* for an assisted panel), *Signed in ·
checked …* (green; a check stamped more than 5 minutes ahead of the browser's
clock, from a PC clock running fast, does not count), *Not checked · saved …*
or *· last checked …*, and *Not set up*.

### Session checks (1.3.64)

A saved session can end on the portal while its marker on this PC still
exists; until 1.3.64 a panel that files no claims (Amazon) stayed green on
that marker. The engine now re-checks each saved session on its own:

- **Only when idle.** It runs from the ticket follow-up timer when no ticket
  was due (default every 30 minutes, `FOLLOWUP_INTERVAL_MS`), and not while
  the worker is paused, the operator is signed out, a claim is being filed, a
  sign-in browser is held, or the claim agent is deciding. It takes the
  follow-up slot, so a filing waits for it (`poll-guard.ts`); there is no
  separate timer.
- **One panel per run, each at most once every 6 hours**: the panel whose
  session was confirmed longest ago. Skipped: a panel holding a sign-in
  browser, a claim waiting on a person, a detached tab, a panel being
  login-checked, and every panel while a supplier page is showing in the
  Browsers tab (opening another panel would switch your tab).
- **Read-only.** It opens the panel's login address with the saved cookies
  and reads the page every 2 seconds for up to 20 seconds. It never types a
  password or presses Log in. Signed in → the check is recorded and the
  cookies are saved; signed out → the session is marked signed out (the
  marker is kept, so the chip says *Signed out*, not *Connect*); the page
  never loaded → nothing is recorded and it is tried again 6 hours later. A
  2-minute limit ends a check that hangs.
- If a result cannot be written (full disk, read-only file), the bot log says
  `Could not record the session check …`. A signed-out result then removes
  the marker, so the chip reads *Not set up* rather than an older *Signed in*;
  a signed-in result keeps the previous check.
- An Amazon page counts as signed in only on `sellercentral.amazon.*`,
  outside the sign-in pages (`/ap/…`), when Seller Central's own navigation
  bar or its Log out link is on the page (1.3.82). Words cannot decide it:
  the signed-in workspace shows no "Manage Orders" or "Sign out" text (Log
  out sits in a closed menu), and the signed-out landing shows Log in and
  Start selling. Read live on 2026-12-12: a signed-in `/` opens
  `/amazonsell/business`, `/safet-claims` is Manage SAFE-T Claims, and a
  signed-out `/safet-claims` goes to `/ap/signin`. Amazon has no saved login:
  a person signs in (ID, password, code) in the Amazon tab under Browsers or
  with **Sign in and save cookies**, and the desktop saves the session once
  the workspace opens.
- A sign-in the desktop completes (Connect, **Sign in and save cookies**, or
  the bot's own Log in) also counts as a check, and a hold for a person
  (captcha, code) marks the session signed out.
- The bot log says `<Panel> session check: still signed in.`, `<Panel>
  session check: signed out.` with what happens next, or `<Panel> session
  check could not read the portal: …`.
- Each check time and result go to the server with the heartbeat
  (`sessionCheckedAt`, `sessionValid`), so the web app shows the same state.

### Sign-in during claims and ticket checks (1.3.88, 1.3.89)

- **A sign-in in progress is left alone.** Before each claim poll, and before
  a ticket check opens a browser, the engine reads the panel's tab. When a
  person is signing in there (a code or captcha step is shown, or a visible
  password box holds a typed value), the panel's queued claims and ticket checks
  are not started. A panel not already held shows *Needs sign-in*, with *A
  sign-in is open on the … tab. Finish it there, or close the tab and press
  Rejoin rotation.* An approved claim still leases and downloads its evidence,
  but a second read stops it just before it touches the page: it waits on the
  login hold, with an *expired session* task. A tab that does not answer within
  3 seconds counts as not signing in, and so does a tab the person closed
  (1.3.89), so closing the tab and pressing **Rejoin rotation** frees the panel.
  A closed tab stays closed: claims and ticket checks on it run in the
  background until the person opens the tab again, and closing the active tab
  never brings back a tab already closed.
  Before 1.3.88 a claim could take the tab and reload the login page under the
  person's code.
- **After the sign-in.** Once the panel reads signed in, the hold clears and
  the claims stopped at the sign-in are queued again from the start. That needs
  a Supervisor or Admin signed in on the desktop, and on an account with
  approval before Submit they need approving again. **Rejoin rotation** clears
  the hold but does not queue a stopped claim again: retry it from the claim. A
  ticket check skipped during the hold is tried in the next nightly run
  (23:00 IST, 1.3.92; [TICKET-TRACKING.md](TICKET-TRACKING.md) §2.3).
- **A ticket check signs a filing panel in itself (1.3.100).** On Meesho,
  Flipkart and Myntra it uses the login of the latest claim on that panel,
  and after a restart it reads the saved login with the signed-in **Admin**'s
  own sign-in (not kept in memory), so tracking no longer waits for a new claim.
  Log in is pressed at most twice per panel in 30 minutes, a refused password is
  not tried again, and a captcha or code holds the panel for a person. When no
  login can be read (the operator is not an Admin, or none is saved), a check
  that finds the portal signed out puts no hold on the panel and asks nobody.
  When the panel was last found signed out (by a session check, a ticket check
  or a claim) and no login can be read, ticket checks postpone
  instead of asking for 24 hours from the first signed-out reading; each
  postponed ticket is tried in the next nightly run (23:00 IST, 1.3.92). A
  check after those 24 hours asks a person as before. Amazon ticket checks still
  ask, because the bot never types an Amazon login. Ajio has no ticket reader:
  its follow-ups stop as not supported, and ask for a sign-in only when no Ajio
  session is saved on the PC.
- **Meesho's ticket check waits for the page.** It first opens the saved
  Meesho address (the login page by default), then checks every 2 seconds, up
  to 8 times (about 16 seconds; no new check starts after 20 seconds), whether
  Meesho has forwarded a signed-in browser to the panel. A login form ends the
  wait early, and the check tries the saved login once before it reports the
  session expired. A page that stops answering no longer stalls the check.
- **A page handed between runs.** Two runs share a panel's page only after a
  watchdog resets a hung run and the next run takes the page over. When the
  older run lets go first, it leaves the page open and drawn for the newer one
  (1.3.89; 1.3.88 throttled it, so Meesho's My Tickets could stop filling). The
  last run writes the cookies to disk, then closes the page, so a fresh sign-in
  is kept. A tab opened by hand, held for a sign-in or a prepared claim, or
  moved into its own window is closed by neither run.

### Ticket follow-ups (checked every 2 days)

Filing a claim is not the end of it: a marketplace ticket stays open for days.
When a filing job completes, the server creates a follow-up for that ticket,
and the bot re-opens that panel on its own every 2 days — using the panel's
saved cookies, no password needed — reads the ticket status, and records it.
Checks run **whenever a ticket is due** (the default since 1.3.3): the first
look-up lands ~10 seconds after the worker starts, so a PC that was off when
a check came due catches up on its own instead of waiting for the next night.
Operators who want the old behaviour back set `FOLLOWUP_NIGHTLY_ONLY=1` to
lease checks only inside the 23:00–07:00 Asia/Kolkata window (1.3.92). OS
notifications report *tracking started*, *approved*, *rejected* and *needs a
response* as they happen.
The **Follow-ups** page shows the marketplace, the marketplace's own ticket
ID, the claim status, when the last check ran, when the next one is due, how
many checks have run, and the current state.
Since v1.3.25, the page includes:
- **Stat cards**: Total Tracked, Active Tracking, Action Required, Approved / Resolved (with total settled payout in ₹).
- **Search bar**: Instantly searches by Ticket ID, Sub-Order ID, AWB, Order number, or Account name.
- **Status tabs**: All, Action Required, Active, and Resolved.
- **Marketplace pills**: Filter by Meesho, Flipkart, Myntra, Amazon, Ajio, or All.
- **1-Click Ticket ID Copy**: Copies the marketplace ticket number to the clipboard with visual checkmark feedback.
- **Detailed Order Context**: Displays the 18-digit Meesho Sub-Order ID, AWB, and approved settlement amounts (+₹).
- **Check tickets now (`1.3.27`)**: Triggers `POST /api/follow-ups/poll-now` for an immediate one-shot follow-up check (works even if the worker is paused or `FOLLOWUP_NIGHTLY_ONLY=1` is enabled; returns 409 if the worker is busy). It checks a ticket that is **due**; when none is, the button is disabled and says the run starts at 23:00 IST (1.3.100).
- **Action Required** (1.3.100): tracked tickets whose last words ask the seller for something, including Flipkart's *Awaiting your Response*. A finished ticket is never flagged, and each marketplace's notification carries its own name.
See [docs/TICKET-TRACKING.md](TICKET-TRACKING.md) for the full ticket tracking architecture, database tables, and live audit metrics.

The check stops by itself when there is nothing left to chase:

| Outcome | What you see |
|---|---|
| Ticket approved / rejected / paid / reconciled | *Finished — ticket resolved*; the claim status moves with it |
| Three checks in a row fail | *Stopped — the check kept failing*; look at the ticket once by hand |
| The panel has no automatic status reader yet | *Paused — this panel has no automatic check yet* (see [section 4](#4-what-each-panel-does-today)) |
| The saved session expired | The bot signs in again with the login of the latest claim on that panel, else the saved login read with the signed-in Admin's sign-in (1.3.100); if a person is needed the ticket stays active and the panel shows *Needs sign-in* |

Follow-up checks never run while a claim is being filed, and filing never runs
while a check is open: both use the same supplier browser profile.

After a ticket is read, the app's claim agent decides the next step on this PC
(wait, close, draft a reply or an appeal, or hand it to a person) and stores
it on the server, where **Claims → View details → Ticket tracking** shows it.
It never sends a draft. To let it draft with AI, save a DeepSeek key (and
optionally Z.ai or Meta) in **AI Center → Providers**; without a key it decides
by rules alone. It never runs alongside filing or a ticket check. Details:
[CLAIM-AGENT.md](CLAIM-AGENT.md).

### Flipkart recall collection (1.3.102)

Every night from 03:00 India time the desktop downloads Flipkart's FBF recall reports with the Flipkart panel's own sign-in and sends them to the server, which shows them on **Recall Scan**. It only reads: it never creates a recall or requests a report.

- A night the PC was asleep or closed, or the bot was paused, is collected as soon as the engine runs again. The first collection starts right after this update is installed and downloads every recall that has no items yet, 20 at a time.
- It runs in the follow-up slot (`runRecallTurn`), so it never overlaps filing, a ticket check or a sign-in test. An open Flipkart tab is not moved if it is already on Seller Hub.
- Signed out: the saved login is tried once; if that does not work the Flipkart panel asks for a sign-in, and the collection is tried again an hour later (three attempts a day).
- **Sync now** on the Recall Scan page is picked up within 30 minutes. A server that does not have the Recall Scan page yet is left alone.
- Each turn logs `Flipkart recalls: run #…` in the app log.

## 4. What each panel does today

| Panel | Mode | Confirmation rule |
|---|---|---|
| Meesho | Fully automatic (live since 2026-12-09) | Opens the issue by its exact label (`/support/1/1` wrong return, `/support/1/2` missing items, `/support/1/139` wrong barcoded RTO) and checks the form's Issue box names it. Searches **My Tickets by the exact sub order** before filing (a ticket under the same issue is recorded, one under another issue stops for a person) and again after Submit, where the one new ticket under the claim's issue is stored. Parcel condition files as Tampered unless Intact was recorded; the description is short and factual. A page hiccup before Submit queues the job again (on a run an operator approved, it stops for a person instead); any stop after Submit goes to a person. Full flow: [MEESHO_CLAIM_AUTOMATION.md](MEESHO_CLAIM_AUTOMATION.md) |
| Myntra VB / Myntra EJ | Files on the live SPF form (1.3.54; first live claim on VB 2026-12-10, 1.3.71). `myntra vb` and `myntra ej` are both in `CLAIM_AUTOMATION_MARKETPLACES`, and since 2026-12-14 both accounts file with no approval step (owner). A pause before Submit that files nothing (SPF list or search not settled, Create New Claim not open, claim search not answered, an upload not taken) is retried by the server (1.3.90); the claim's form needs a Shipping Label plus at least 4 product photos, so the server marks a Myntra claim ready only with 4 (server, 2026-12-14) | Partner Portal `/SPF` (picks FBM/PPMP/MDirect if a fresh sign-in asks): searches the SPF list by the 12-digit Order ID; a ticket already listed for this Order Line ID (or shown by the claim search as View Claim) is recorded instead of raised again. Create New Claim → search the Order ID (typed again if the box empties itself, 1.3.72) → the item's Apply Claim (`/SPF?type=new&id=…`), checked against the form's Order Release Id and Order Line ID. The exact Issue Category, the Disputed Amount of a Partial Return (the order line's missing parts, at the amounts set in Admin), a text built from the job's facts, 1 shipping label, 4–10 product photos and the video, each checked to land once, then the declaration and a last read of the whole form. Submit opens Myntra's **Confirm Submission** box, whose own Submit files the claim (1.3.70). Filed only on a **new 7–8 digit Ticket Number**, read back from the SPF list for this Order Line ID or from the page Myntra opens; "Failed to submit" stops as `submit_refused` with Myntra's reason. "Wrong Returns-Received own product" (needs the received SKU), a Partial Return with no safe amount (`disputed_amount_missing`), "No valid orders found", or a list search that does not answer stop for a person. Live form notes: `docs/notes/myntra-spf-claim-flow.md` |
| Ajio | Assisted | Prepares form + evidence, waits for operator; never auto-completes |
| Amazon | Files on the live SAFE-T wizard (since 2026-12-12, desktop 1.3.84; damaged, used and missing parts since 1.3.87); `amazon` is in `CLAIM_AUTOMATION_MARKETPLACES`. The live Amazon account was on Assisted Review with approval before Submit from 2026-12-13 12:39 UTC and is autonomous with approval off again since 2026-12-14 06:36 UTC. An RTO scanned as "Wrong Barcode / LPN Mismatch" (`wrong_barcode_rto`) files as "Different item received" (`NOCOT-a`, owner 2026-12-14, desktop 1.3.90) | Seller Central's SAFE-T wizard, as described at the top of this guide. A claim already listed for the order stops for a person; "Seller needs to be debited" waits 12 hours without using an attempt |
| Flipkart | Fully automatic: files on the live SPF form (1.3.45; parts, quantity, OBD and recovery 1.3.47; Incident ID 1.3.58); `flipkart` is in `CLAIM_AUTOMATION_MARKETPLACES` since 2026-12-08 | SPF Claims → Raise New Claim → "Issue(s) with a received return packet": finds the return by tracking ID, Issue Area "Main Product" + the exact Issue Type (wrong → "I received a wrong product", damaged → "I received a damaged product", used → "I received a used product", a set missing Top/Bottom/Dupatta → "One of the components was missing from product", Complete Product missing → "Product was missing from the received return"), Quantity Affected = the scan's affected units (never above Flipkart's eligible count), the mobile description (cut to 1000), 1 Shipping Label + 4–5 photos (each checked to land once). The form's 3 Safety Verifications (OBD, Flyer ID, OTC) are read-only and written to the job log. Blank OBD Remarks (no issue recorded at Open Box Delivery, e.g. a capture marked "no issue" by mistake) no longer stop a claim (1.3.67): it is filed and the `category_opened` job-log entry says so, since Flipkart may reject it as OBD issue not marked. After Submit the new SPF Claim ID is read back from the SPF list by tracking ID, then the claim's details panel is opened and its **Incident ID** (`IN` + 20 digits, from the same minute) is stored as the ticket; the Claim ID goes only into the job notes. No Incident ID found stops as `incident_id_missing` (the claim is filed; a retry finds it by tracking ID and never files twice). A claim Flipkart already holds for this tracking ID **and item** is recorded the same way instead of raised again (a run that filed but lost contact, or a hand-raised claim). `wrong_barcode_rto` files as Main Product, "I received a wrong product". An open claim panel is closed before any search (`claim_panel_stuck` if it will not close). a missing-items claim with no parts named, an ineligible product, another item's existing claim, or an issue type the form lacks stops for a person |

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

**Ticket status reading exists for Meesho.** `desktop-agent/src/marketplaces/meesho.ts` implements `checkClaimStatus()` by opening the ticket's own deep link (`…/support/ticket/{ticketId}`) and classifying the page deterministically across priority tiers (terminal verdicts before progress/action-required states before open state, preferring status chips inside each tier; bare `"Resolved"` is never auto-treated as approval without payout/approval wording), with the Support ticket-table DOM reader as the fallback. **Flipkart and Myntra VB/EJ readers** were built from the live portal pages (read-only, 2026-12-05). Flipkart searches the SPF Claims page (`#dashboard/payments/spf`, query in the URL) by the SPF Claim ID, or by the claim's tracking ID when the stored ticket is an Incident ID (the search never finds an `IN…` ID), and reads the one status card the claim lands in (Awaiting your Response, Processing, Approved, Closed for No Response, Not Approved); an approved claim adds the final approved amount and an unapproved one Flipkart's latest message as the reason, both from the claim's details panel, which also gives the Incident ID (a stored Claim ID is then corrected to it). Myntra opens `/SPF?ticketId=<ticket>` on the Partner Portal and reads the status line under "Ticket Number" (In Review, Rejected, Approved, Paid, Awaiting Seller Response, Awaiting Agent Response, Dispute Opened); "No orders found" means no such ticket on that account. Amazon reads Manage SAFE-T Claims by the SAFE-T Claim ID (1.3.84). Ajio uses the shared default that answers "not implemented", which stops the follow-up for that panel instead of guessing.

## 5. Recovery

| Failure | What happens |
|---|---|
| PC reboot | Scheduled task + auto-start relaunch hidden; saved sign-in resumes |
| App crash | Fatal errors exit non-zero so the task restarts a clean process; the 15-minute watchdog catches any other stop |
| Engine cannot bind at startup | The shell retries every 30s (up to 20 times); the window shows the renderer's connecting page the whole time and is rebuilt when the engine starts |
| Window renderer dies | The window reloads automatically; filing continues |
| Network drop | Saved sign-in kept; the UI shows its connecting/offline state and recovers on its own; the worker retries with backoff |
| Portal OTP/CAPTCHA | Browser stays open, panel shows Needs you, others keep filing |
| Order not eligible | Job marked `not_eligible`, skipped, manual review on web |
| Meesho refuses the claim under its packaging policy (1.3.74) | My Tickets is searched; with no ticket for the sub order the claim is **Rejected** with Meesho's words, and nobody has to act on it. A new ticket under the claim's issue is recorded; any other ticket, or a search that does not take effect, goes to a person |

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
  panel cookies on the Dashboard, backend URL reachable (Test Ping). Only the
  active desktop files: while another PC holds a live job lease, or is online
  and leased a job most recently, this one gets no jobs (Claims → **Desktop
  EXE Automation** shows the Active PC).
- **A panel chip stays *Not checked***: the engine checks one idle panel per
  follow-up interval and each panel at most every 6 hours, never while the
  bot is busy or a supplier page is showing in the Browsers tab. Leave the
  Browsers tab on another page for a while, or use **Reconnect** in Settings
  (a confirmed sign-in counts as a check).
- **What the job log says when a claim stops** (Claims → View details, or the
  job in Desktop EXE Automation):
  - *"… asks for verification (captcha / one-time code). Finish the login in
    the Browsers tab …"*, *"… refused the saved login …"* or *"… still asks
    for a login after the bot pressed Log in 2 times in 30 minutes …"*: a
    person logs in in the Browsers tab; the claim continues on its own.
  - Meesho `ticket_search_unsettled`: the My Tickets search did not take
    effect (`no_search_box`, `list_not_loaded`, `search_chip_missing`,
    `list_not_filtered` or `script_error`, with the page path). Nothing was
    filed; the job is queued again.
  - Meesho `ticket_recovered`: a ticket for this exact sub order and issue
    already existed and was recorded. `duplicate_ticket_found`: one exists
    under another issue; a person decides.
  - Meesho `issue_mismatch` / `issue_unconfirmed`: the form's Issue box did
    not name the claim's issue; nothing was filed.
  - Meesho `claim_ids_missing`: the AWB, the Packet ID or an item-numbered sub
    order is missing; it stops before the portal opens.
  - Meesho `ticket_id_missing` after Submit: *"Meesho form closed but My
    Tickets showed no new ticket for sub order …"* and, since 1.3.63, *"Meesho
    showed after Submit: …"* with Meesho's own words. Search the sub order on
    My Tickets before doing anything; never retry it blind.
    `submit_form_errors` quotes the form's own error messages.
  - Flipkart `incident_id_missing`: filed, but the Incident ID was not read; a
    retry finds the claim by tracking ID and never files twice.
    `claim_panel_stuck`: an open claim panel would not close, so nothing was
    typed.
  - Any stop after the `submitting_clicked` checkpoint, except a Meesho policy
    refusal (Rejected), goes to **Manual required** ("verify whether the
    marketplace created a ticket"); only an operator's Retry or Approve runs it
    again.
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
| `GET /api/panels` | Six panels: state, active job, `sessionSavedAt`, `sessionCheckedAt`, `sessionValid`, last result |
| `GET /api/jobs` | Recent claim jobs |
| `GET /api/follow-ups` | Ticket follow-ups (proxied to the server with the operator's token; supports `search`, `page`, `pageSize`, `activeOnly`) |
| `POST /api/follow-ups/poll-now` | Trigger one due follow-up ticket check immediately without changing scheduler running/paused state (`409` if busy) |
| `GET /api/evidence/:claimId` and `GET /api/evidence/:claimId/:fileName` | Local evidence cache listing/streaming; traversal-safe, work while the backend is down |
| `POST /api/panels/:key/clear` | Clear a panel hold so it rejoins rotation |
| `GET /api/security` | Whether OS credential store encryption is active |
| `GET /api/updates/check` | Newest `desktop-v*` release vs running version + download links |
| `GET /api/portal-logins` | Per-panel ID saved, session saved (`sessionSavedAt`, null once a check found it signed out), `sessionCheckedAt` and `sessionValid` |
| `GET /api/portal-logins/secret?marketplace=` | The saved supplier ID and password for the Show saved login dialog (1.3.64). Reads `GET /api/automation/portal-login-secret` with the operator's own sign-in, so only an Admin gets it (403 otherwise; 404 when none is saved; 401 when the desktop sign-in has ended). A local engine answers only when the Host header is `localhost`, `127.0.0.1` or `::1` (403 otherwise, against DNS rebinding). `Cache-Control: no-store`; the values are never logged |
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
5. **Bounded resources.** Evidence folders unchanged for 24 hours are deleted
   at startup and at most hourly between claim jobs (1.3.88), logs are pruned
   to 7 days, the in-memory log ring is capped, and the poll interval backs off
   while the queue is empty.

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
  [AGENTS.md](../AGENTS.md)).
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

### Recent releases (from the session log)

- **1.3.50** — Flipkart: an open claim panel is closed before every SPF search
  and filing; the post-Submit list read retries; ticket checks read a
  non-Claim-ID ticket by tracking ID.
- **1.3.54** — Myntra VB/EJ SPF filer rebuilt from the live Partner Portal
  (not switched on).
- **1.3.55** — the bot presses Log in itself (holds for captcha, code or a
  refused login); heartbeat carries version, per-panel state and last error;
  Windows is kept from sleeping while the bot runs; Flipkart RTO mapping.
- **1.3.58** — Flipkart tickets are stored as the Incident ID.
- **1.3.59** — Meesho filer rebuilt from the live Supplier Panel (exact-label
  issue pages, Issue box check, My Tickets search by exact sub order, short
  description, Tampered default).
- **1.3.61 – 1.3.63** — the detached supplier view is not throttled while a
  worker drives it; a My Tickets miss says why; when Submit raises no ticket
  the stop quotes what Meesho showed (1.3.61 never published; 1.3.62 carries
  it).
- **1.3.64** — session checks, *Signed out* / *Not checked* chips, and the
  Show saved login dialog. The web change that goes with it (1.3.65) touches
  `src/types.ts` and `package.json`, which also trigger
  `desktop-release.yml`, so its merge publishes `desktop-v1.3.65.*` with no
  further desktop change. Merge the desktop PR first: a desktop 1.3.64 merged
  after 1.3.65 would be older than the release already offered.

- **1.3.66 – 1.3.68** — Myntra VB and EJ never share a browser session; blank
  Flipkart OBD remarks are filed, not a stop; job pages sit in a worker window,
  so they are drawn while the app is minimised or in the tray.
- **1.3.70 – 1.3.71** — Myntra's Confirm Submission box is pressed once, and a
  Partial Return carries its Disputed Amount.
- **1.3.72** — Myntra's claim box is typed again when it empties itself.
- **1.3.74** — a claim Meesho refuses under its packaging policy is Rejected with
  Meesho's words.
- **1.3.76** — a panel waiting for an approval takes work again as soon as that
  claim is retried, edited or filed by hand. Before, every queued claim on it was
  skipped until **Rejoin rotation** or an app restart.
- **1.3.82** — an Amazon page counts as signed in by Seller Central's own
  navigation bar or Log out link.
- **1.3.84** — Amazon SAFE-T filing and the Manage SAFE-T Claims ticket reader.
- **1.3.87** — Amazon damaged, used and missing-part claims.
- **1.3.88** — a sign-in in progress is left alone, ticket checks do not ask a
  person to sign in to a filing panel, Meesho's ticket check waits for the page,
  a shared tab is closed only by its last user, and claim media is removed when
  the job ends (§3).
- **1.3.89** — an older run that lets go of a page a newer run drives leaves it
  drawn; a closed tab stays closed (its runs work in the background) and a
  sign-in left on it no longer holds the panel (§3).
- **1.3.95** — in AI Center, a request that could not be built (a key a
  header cannot carry, an address that does not parse) is reported as such and
  not retried as a network error; a key with a broken character no longer breaks
  the error message that hides it.
- **1.3.94** — a provider key pasted with an invisible character or a line
  break (copied from a web page or a chat) is cleaned on save and on every read;
  a key that still holds characters a key cannot have is reported as "paste it
  again in AI Center > Providers" before any call; an AI Center error never shows
  the key. On 1.3.93 every Muse Ember call failed instantly as "connection
  failed" with no network code, which is how Node reports such a key.
- **1.3.93** — a failed model call says whether nothing answered in time or the
  connection failed (with its error code); Muse Ember gets 90 seconds; a
  changed ticket reading no longer files a "status_read needs review" task
  (the claim agent decides every reading); instead a reading the claim agent
  hands to a person opens one "ticket for claim #N needs a person" task.
- **1.3.92** — ticket tracking runs nightly from 23:00 IST, one marketplace
  at a time; a blocked or failed check is tried at the next night's run; the
  state of each tracked ticket is kept in `claim-tracking.json` and backed up
  to Firebase (deleted in both once the ticket is final); the claim agent uses
  Muse Ember 1.1 with the saved Meta key and drafts each marketplace request
  once. Details: [TICKET-TRACKING.md](TICKET-TRACKING.md) §2.3 and
  [CLAIM-AGENT.md](CLAIM-AGENT.md).
- **1.3.90** — claims and ticket checks file and read on their own after
  sign-in: a Meesho ticket page that never answers is reloaded once and never
  taken as signed out; Flipkart reads the Incident ID after Submit up to 5 times,
  30 s apart, opening the claim afresh each time, and an `incident_id_missing`
  task says the claim is filed (do not file again); a slow Flipkart or Myntra
  ticket page after a good sign-in is not an expired session; Myntra pauses before
  Submit are retried by the server; Amazon decides a sign-in by the page (`/ap/`,
  a password box, a redirect off Seller Central), never by a slow page, and files
  `wrong_barcode_rto` as Different item received.
- **1.3.109** — an Amazon return of two or more items files one SAFE-T claim per
  item chosen in the web app (see Amazon at the top of this guide).

## 11. Honestly not yet done

- Full auto-filing for Ajio (assisted today; writing
  untested portal scripts would be mock automation). Myntra EJ was switched on,
  fully automatic, on 2026-12-14 (owner); its first six claims were filed live
  the same morning (below).
- The desktop does not sign itself in again when a Myntra session expires (the
  portal shows its public landing page): a person signs in in the Browsers tab.
  Its LOGIN page has to be read live before that can be automated.
- The phone's offline fallback still asks for 1 Myntra product photo; the server
  asks for 4, so such a claim stays pending until more photos are added. The
  fallback changes in the next APK.
- **Ajio has no `checkClaimStatus()` yet**; Meesho, Flipkart, Myntra VB/EJ and
  Amazon do. Each remaining marketplace's status page needs its own reader
  before its tickets are tracked; no ticket state is ever guessed.
- Meesho refuses an RTO claim unless both the AWB and the packet barcode were
  scanned (its own words, 2026-12-10). The app cannot see that before Submit.
- The 1.3.64 session check has not yet been run against the live portals.
- Esc is not forwarded from a focused supplier WebContentsView; exit the
  expanded browser with the Exit Fullscreen button.
- Silent auto-update (needs code signing + notarization first).
- The installer is **not code-signed**. Windows SmartScreen will warn on first
  run until a certificate is bought.
- Live filing is proven for Meesho (1.3.59–1.3.63, 2026-12-09) and Flipkart
  (2026-12-07/08) on the warehouse PC, for one Myntra VB claim (2026-12-10) and
  for Amazon one wrong-item claim (2026-12-12) and one damaged claim
  (2026-12-13), and for Myntra EJ six claims including one Partial Return
  (2026-12-14, desktop 1.3.89, no approval step). Amazon used and missing-part
  claims and Ajio are proven only by tests and read-only runs on the live
  pages.
- The 1.3.88 to 1.3.90 changes are proven by tests, and on the warehouse PC
  only by Flipkart claim 1120's retry on 1.3.89 (2026-12-14), until the PC runs
  1.3.90.
- No live claim has been filed from a Linux server. The Linux paths are written
  and reviewed, not exercised end to end.
- AI assistance runs through the AI Center page (6 providers, routing,
  approved-memory path). Historical design notes live in
  [notes/ai-provider-comparison.md](notes/ai-provider-comparison.md) and are
  superseded where they say no LLM integration exists.
