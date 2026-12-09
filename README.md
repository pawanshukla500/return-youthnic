<!-- Updated 2026-12-09. Desktop app 1.3.63 (desktop-v1.3.63.374) files Meesho and Flipkart claims itself. Android latest tag v1.0.176. Fixed 4-branch model: main (protected), mobile-app, desktop-app, web-app. -->
# return-scanning-app

A return scanning app for VB Exports. Marketplace return reports (Myntra VB and Myntra EJ, Flipkart, Meesho, Amazon, and Ajio) are loaded as lookup data, one account at a time. A scan then records what physically arrived in the return scan register, which is the permanent record. The app also stores channel listings and master SKUs from the OMSGuru API, for product titles and images.

**Status (2026-12-09):** The last full local run in the session log (2026-12-09, `desktop-app` 1.3.63) passed `npm run typecheck` (4 projects) and `npm run desktop:build`, and `npm test` ran 1,639 tests: 1,536 pass, 0 fail, 103 skipped locally without `TEST_DATABASE_URL`; GitHub Actions CI (`Verify Web & API`) runs all checks including PostgreSQL 16 database tests. Deployed to production VPS (`https://return.youthnic.shop`). Native Android app latest tag `v1.0.176` (published 2026-12-08; the server fallback manifest follows it). Windows desktop app at `1.3.63` (`desktop-v1.3.63.374`; the other kept release is `desktop-v1.3.62.371`): bundled React renderer (the app window never loads the engine dashboard page), Meesho and Flipkart claims filed by the desktop itself with their ticket IDs stored (Flipkart's ticket is the Incident ID), per-ticket follow-up tracking, one active desktop at a time, in-app update download with a confirmed **Run installer** (the desktop never installs an update by itself), DPAPI-encrypted local key storage, and a graphify code knowledge map. Desktop 1.3.64 with web 1.3.65 add read-only session checks and the Show saved login dialog (planned versions; merge the desktop PR first, and the web merge also publishes `desktop-v1.3.65.*` because `desktop-release.yml` runs on `src/types.ts` and `package.json`). GitHub keeps only the newest two releases of each family (`v1.0.*` Android, `desktop-v*` desktop). See [docs/notes/agent-handoff.md](docs/notes/agent-handoff.md).

## For agents

Start at [AGENTS.md](AGENTS.md). It lists the documents to read, in order, and the rules that must not be broken. The full handoff, with the current state and how to verify it, is in [docs/notes/agent-handoff.md](docs/notes/agent-handoff.md).

## Git branches & pull requests

This repository enforces **exactly four permanent branches** locally and on GitHub (**never create new ad-hoc branches**):

- **`main`** — Protected production branch (PR required, green `Verify Web & API` CI required, no direct push, no force-push, no deletion).
- **`mobile-app`** — Native Android scanner (`android/`, `data/return-scan-release.json`, `server/mobile-release.ts`).
- **`desktop-app`** — Windows Desktop app & automation engine (`desktop/`, `desktop-agent/`, `deploy/engine/`, `build/`).
- **`web-app`** — Web Console (`src/`), Backend API/Server (`server/`), DB schemas, scripts, CI, and docs.

Sync your area branch from `main`, push commits there, open a PR to `main`, and merge with a standard merge commit. See [AGENTS.md](AGENTS.md#git-branch-policy-mandatory--no-new-branches) and [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md#branch-and-pull-request-conventions).

## Installation

```bash
npm install
```

You need Node.js (LTS) and a PostgreSQL database. Full prerequisites are in [docs/GETTING-STARTED.md](docs/GETTING-STARTED.md).

## Quick start

1. Copy `.env.example` to `.env`. Set `DATABASE_URL` to your PostgreSQL connection string with `?sslmode=verify-full` added at the end, so the database certificate is checked. See [Database SSL](docs/CONFIGURATION.md#database-ssl).
2. Start the app:

```bash
npm run dev
```

On Windows you can double-click `RUN.bat` instead. It installs packages on the first run and opens the web app.

3. Create the first sign-in user (see [Creating users](#creating-users)). Then open http://localhost:5173 and sign in. Each screen has its own address: `/` Overview, `/scan`, `/register`, `/claims`, `/uploads`, `/admin`. The API health check is at http://localhost:3001/api/health.

## Creating users

The app starts with no users, no scans, and no sample data. Create each sign-in user from a terminal in the project folder. The password is read from an environment variable, so it never appears on the command line or in the output.

Set the password for the current terminal session. Use a password of at least 10 characters. In PowerShell, single quotes keep a `$` in the password as typed:

```bash
$env:NEW_USER_PASSWORD = '<password>'
```

Create an administrator with access to every marketplace. Only an administrator can open the Admin page and change configuration:

```bash
npm run user:create -- --name "Full Name" --email person@company.com --role Admin --all-marketplaces
```

Create a user with access to some marketplaces. The names must match the marketplace accounts in Admin: Amazon, Flipkart, Meesho, Myntra VB, Myntra EJ, Ajio.

```bash
npm run user:create -- --name "Full Name" --email person@company.com --role Scanner --marketplaces "Myntra VB,Flipkart"
```

Roles are free text, and the role `Admin` is the only one with a meaning in the app. Every other user sees the accounts assigned to them, or every account if the user has the all-accounts flag. Only an administrator can open the Admin page.

## Usage

The web app has six pages. The Admin page is shown to administrators only.

- **Overview**: counts of returns received, issue returns, claims raised, and the clear rate. It also shows the last 7 days of volume, the top issue reasons, issues by marketplace, high-risk SKUs, and recent scans. Every figure is counted from the scans of the accounts you can see.
- **Scan returns**: choose an account or leave it on Auto detect, then enter or scan an AWB. If the tracking ID matches more than one account you can see, choose the account. Check every item of the return: its physical check, its received quantity, and any issue (category, missing-item sub-issue, quantity, ticket ID). Save the return once every item is verified. A retry is safe. The scanned AWB and the match are saved with the return.
- **Return register**: one row per verified item, with the date, marketplace, tracking and order IDs, the marketplace and product SKUs, the logistic partner, return type and reason, the received issue, sub-issue, ticket ID and status, and rejection reason. Filter it, sort it, export it as CSV or Excel (the approved 19 columns, or the operational set with the traceability columns), and change a ticket's status (a rejection needs a reason). Every change is kept.
- **Claims**: claim tickets and marketplace dispute claims by account and status. Includes real-time aggregated claim merchandise values in Indian Rupees (`formatInr`), modern status filters (`ready_for_claim`, `submitted`, `processing`, `waiting_for_approval`, `approved`, `rejected`), manual `↻ Refresh`, and an overhauled View Details modal featuring quick-copy buttons, desktop automation status, an inline media gallery, click-to-zoom Lightbox, and embedded 480p SD unboxing video player.
- **Data uploads**: choose the account and use the explicit marketplace-return mode for CSV or Excel reports (up to 25 MB). Safe rows can activate with explicit confirmation while pending and invalid rows remain in history. Use the separate bulk-scanned-AWB mode for multi-sheet scanner lists; it validates against active lookups only and never activates or creates scans. Previous lookup rows are kept as history, and scanned returns stay in the register.
- **Admin** (administrators only): team members, missing-item sub-issues, issue categories (on or off, and whether a ticket ID is needed), logistics partners with their courier names and tracking hosts, marketplace accounts (upload status), product master batched import (up to 500 rows per transaction with progress and cancellation), and system status. Users are created from the command line, as shown above.

## Native Mobile & Desktop Clients

- **Native Android Scanner (`android/`)**: Built in Kotlin with CameraX for rapid hardware-grade barcode scanning, runtime camera permissions, photo & 480p SD unboxing video evidence capture, visual upload progress dialogs, instant "Start Again with Zero" form reset, and automated in-app updates (latest tag `v1.0.176`, fallback manifest `v1.0.176`, `versionCode: 10176`) synchronized with GitHub Releases. Only the newest two `v1.0.*` releases are kept.
- **Windows Desktop Application (`desktop/` & `desktop-agent/`, branch `desktop-app`)**, source `1.3.63`. Full install/operate/troubleshoot guide: [docs/DESKTOP-APP.md](docs/DESKTOP-APP.md); renderer architecture: [docs/DESKTOP-RENDERER.md](docs/DESKTOP-RENDERER.md):
  - **Bundled React desktop UI**: the app window loads a genuine packaged renderer — React 19 + TypeScript (strict) + Vite + Tailwind in `desktop/renderer/`, served by the Electron main process at the privileged `returnapp://desktop` scheme with its own offline/connecting state — never the engine's server-rendered dashboard page (that HTML stays only for headless Linux browsers). Build it with `npm run desktop:renderer:build` (dev server: `npm run desktop:renderer:dev`, port 5180); `npm run desktop:dist` builds the renderer first, then the NSIS installer.
  - **Windows setup file**: Windows NSIS (`Return.App.Setup.<version>.exe`, per-machine, Desktop + Start Menu shortcuts). Built by `.github/workflows/desktop-release.yml` (Windows runner) and published as one `desktop-v*` release. No Chrome or Edge install is needed — the supplier browser ships inside the app. Only the newest two `desktop-v*` releases are kept, and they are never marked "Latest" so the Android APK keeps that badge for in-app updates.
  - **Panel-wise continuous filing**: six isolated supplier panels (Meesho, Flipkart, Amazon, Myntra VB, Myntra EJ, Ajio), each with its own login cookies and queue. The worker rotates round-robin, so a panel waiting on OTP/CAPTCHA or cooling down never blocks the others; held panels rejoin from the dashboard (`GET /api/panels`). Meesho and Flipkart file on their own (the server queues only the marketplaces in `CLAIM_AUTOMATION_MARKETPLACES`, `meesho,flipkart` since 2026-12-08); the Myntra VB/EJ filer is built but not switched on; Amazon and Ajio run assisted (prepare + evidence, a person submits).
  - **Supplier sign-in**: Settings connects each panel with the login saved under Admin → Marketplace accounts; the desktop types it and presses Log in itself, and a person steps in only for a captcha or a one-time code. Cookies persist across restarts. From 1.3.64 the engine re-checks each saved session while idle (read-only, each panel at most every 6 hours), a panel is green only when a check found it signed in within 24 hours, and **Show saved login** shows the saved ID and password with Copy buttons (Admin operator only).
  - **Self-configuring install**: the Windows setup registers the `ReturnAppClaimBot` Scheduled Task (sign-in start, hidden tray launch, restart on failure) — no commands or manual services needed. No system browser is required.
  - **Encrypted local secrets + update check**: operator token and PC API key use the OS credential store (DPAPI on Windows); the dashboard shows the mode and offers the Windows installer download for new `desktop-v*` releases (notify only, no silent auto-install).
  - **4GB RAM & 2-Core CPU Optimization**: Engineered for entry-level warehouse workstations. Operates 24/7 with < 0.5% idle CPU utilization, V8 heap limits (`--max-old-space-size=256`), restricted renderer processes (`renderer-process-limit=2`), background throttling (`backgroundThrottling: true`), and disabled spellcheck dictionaries.
  - **Persistent Session Storage**: Uses Electron partition `persist:return-app-desktop`. Operators sign in once with standard username/password; session cookies and tokens remain valid across restarts and reboots.
  - **System Tray 24/7 Automation Worker**: Closing the window minimizes the app into the Windows notification tray. Features an adaptive backoff queue scheduler (5s active / 10s-30s idle) that continuously polls marketplace claims.
  - **Chrome DevTools Protocol (CDP) Claim Engine**: Automates supplier claim filing with human keystroke typing and automatic process-tree termination (`taskkill /T /F` on Windows, process-group kill on headless engine hosts). Meesho and Flipkart are fully automated; Myntra's filer is not switched on; Amazon and Ajio run assisted with manual confirmation.
  - **Authenticated Worker & Leases**: Admin/Supervisor enrollment issues a per-PC API key. Jobs use expiring leases, bounded retries, and signed-in operator checks.
  - **Streaming Media Pipeline**: Direct HTTP chunk-to-disk streaming (`ReadableStream.getReader()`), size/SHA-256 verification, multi-file evidence mapping, and automated 24-hour temporary file cache pruning.
  - **Auto-start on Windows**: the setup registers start-at-login (Windows registry) plus the `ReturnAppClaimBot` scheduled task, and launches hidden in the tray.
  - **Separated automation engine, three deployment modes**: the engine (`desktop-agent/`) owns the single claim worker loop and the desktop shell is a thin client of it. The Windows desktop embeds the engine on `127.0.0.1:3005`; optionally the engine runs alone on a headless Linux server (Docker or systemd, `deploy/engine/`) with no window, so closing the desktop app never stops filing. Full guide: [docs/LINUX-SERVER.md](docs/LINUX-SERVER.md).
  - **Remote engine management**: set `RETURN_ENGINE_URL` and `ENGINE_TOKEN` and the desktop app becomes a client of a remote engine — the window still loads the bundled renderer and the shell injects the bearer token on engine-origin requests, so worker state, panels, logs and controls work unchanged. A non-loopback engine bind requires `ENGINE_TOKEN` (fail-closed) and every control route then needs `Authorization: Bearer`. Engine state relocates with `AGENT_DATA_DIR`. Decisions and alternatives: [docs/notes/architecture-decision.md](docs/notes/architecture-decision.md).

For example, to load a Flipkart return report: open **Data uploads**, choose **Flipkart**, drop the file, read the preview, and when it can be activated, click **Activate**.

Command-line jobs (run from the project folder):

```bash
npm run sync:oms -- --list
npm run sync:oms
```

The full command list is in [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md). The register's rules and data model are in [docs/REGISTER.md](docs/REGISTER.md).

## Testing

```bash
npm run typecheck
npm run build
npm test
```

The two database checks run only when `TEST_DATABASE_URL` is set to a dedicated test database. Without it they are reported as skipped. See [docs/TESTING.md](docs/TESTING.md).

## Documentation

- [Agent handoff](docs/notes/agent-handoff.md): the state of the work, how it is organised, and how to verify and hand it over
- [AGENTS.md](AGENTS.md): the entry point for agents
- Rules live in [AGENTS.md](AGENTS.md) plus [docs/notes/agent-handoff.md](docs/notes/agent-handoff.md) (`CLAUDE.md` is intentionally absent; do not invent it)
- [Getting started](docs/GETTING-STARTED.md)
- [Development](docs/DEVELOPMENT.md)
- [Testing](docs/TESTING.md)
- [Configuration](docs/CONFIGURATION.md)
- [Architecture](docs/ARCHITECTURE.md)
- [Return scan register](docs/REGISTER.md)
- [API reference](docs/API.md)
- [Working notes](docs/notes/) (layouts, spreadsheet numbers, OMSGuru, the UI audit, the register status, the Phase 1 audit matrix, and the agent roster)

The repository has no license file.
