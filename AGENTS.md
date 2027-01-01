# AGENTS.md: start here

This file is for any agent, human or AI, that starts work on the Return App. Read it, then the documents below in the order given. Do not change code until you know the current state.

## Before any work: Taskflow

Before writing code or changing anything, every agent connects to Taskflow (the TaskFlow Pro connector) and opens **Return Project** (key `REP`, project ID `119b9da6-9e9d-4387-a6a9-191c14af7816`).

- Map all work there: one task per piece of work, naming the agent session, the branch and the pull request. Use the project ID; looking the project up by name can create a duplicate.
- Move the task to in progress when work starts and in review when the pull request is open. Mark a task done only when its work is verified, merged and shipped, and mark the project completed only when all its mapped work is.
- Rule 22 applies to branches: use the four permanent branches, never a `feat/` or `fix/` branch. Agents working at the same time use separate git worktrees.
- If Taskflow cannot be reached, tell the user before changing anything, and never say a task was updated when it was not.

## Before any work: the four required skills

Every agent, human or AI, checks these four skills before reading code or changing anything, installs whichever is missing, and uses them by default on every prompt and task (rule 21). They help an agent ground before editing, understand the code, keep changes small, and verify with real evidence. They never override the rules in this file. If a skill cannot be installed (no network, a missing tool), say so in your reply and in the session log, and do not claim you used it.

| Skill | Source | Use it for | Where it lives |
|---|---|---|---|
| gravitas | [udaysharmadev/Gravitas](https://github.com/udaysharmadev/Gravitas) | Default reliability workflow on every prompt: ground before mutating, keep changes in scope, never exact-retry a failure, verify with fresh executable evidence, and report only what actually ran (`What Changed`, `Evidence`, `Why`) | Core skill in `.agents/skills/gravitas/` and `.claude/skills/gravitas/` (`SKILL.md` matches upstream `a69f65b`; the other files keep this repo's CodeAnt hardening), and a `UserPromptSubmit` hook in `.claude/settings.json` that re-states it on every Claude Code prompt (default on every prompt; optional `gravitas-native` hook plugin only if pre-seeding per-conversation `.gravitas/sessions/` contracts externally) |
| graphify | [Graphify-Labs/graphify](https://github.com/Graphify-Labs/graphify) | A code knowledge graph in `graphify-out/` (gitignored, regenerate, never commit): `graphify query`, `path` and `explain` before any grep or file read | Python CLI (PyPI package `graphifyy`, two y's), the project skill in `.claude/skills/graphify/`, `.agents/skills/graphify/` and `.kimi/skills/graphify/`, and advisory Read/Grep hooks in `.claude/settings.json` |
| ponytail | [DietrichGebert/ponytail](https://github.com/DietrichGebert/ponytail) | The smallest change that works: reuse what the repo has, leave a test for any logic. `/ponytail-review` on a diff, `/ponytail-audit` on the whole repo | Claude Code plugin `ponytail@ponytail`, project scope |
| Understand-Anything | [Egonex-AI/Understand-Anything](https://github.com/Egonex-AI/Understand-Anything) | Architecture, business flows and onboarding: `/understand-chat`, `/understand-explain`, `/understand-domain`, `/understand-diff`, `/understand-dashboard`. Its graph is committed in `.ua/` | Claude Code plugin `understand-anything@understand-anything`, project scope |

### 1. Check

```powershell
python3 .agents/skills/gravitas/scripts/doctor.py
```

```powershell
graphify --version
```

```powershell
claude plugin list
```

They are installed when Gravitas `doctor.py` reports `gravitas_core_detected: true`, graphify prints 0.9.112 or newer, and the plugin list shows `ponytail@ponytail` and `understand-anything@understand-anything` as enabled. Inside a Claude Code session, the skill list shows `gravitas`, `graphify`, `ponytail:*` and `understand-anything:*`.

### 2. Install what is missing

GRAVITAS Core (recommended project skill, active by default on every prompt):

```powershell
npx skills add udaysharmadev/Gravitas --skill gravitas --agent antigravity --yes
python3 -m pip install --user "jsonschema>=4.0.0"
python3 .agents/skills/gravitas/scripts/doctor.py
```

Note: Antigravity Native (`gravitas-native` plugin hooks) is **optional** — its `PreToolUse` hook fails closed on any Antigravity conversation without an externally pre-initialized `.gravitas/sessions/conversation-<hash>/contract.json` + `state.json`. Only install `gravitas-native` if your workflow pre-creates session contracts; otherwise use Gravitas Core above.

graphify needs Python 3.11 to 3.14. Install the CLI, then register the skill for Claude Code and for the cross-agent `.agents/skills/` folder:

```powershell
pip install --upgrade graphifyy
graphify install --project
graphify install --project --platform agents
```

Never create a `CLAUDE.md` for graphify. Its hooks reference says `graphify claude install` writes to `CLAUDE.md`, but when this repo has no `CLAUDE.md` it writes its section to `AGENTS.md` instead (tested on 0.9.112). A `CLAUDE.md` would hide this file from Claude Code.

The two plugins are declared in `.claude/settings.json` (`extraKnownMarketplaces` and `enabledPlugins`), so Claude Code offers to install them when it opens this folder. If it does not, install them at project scope:

```powershell
claude plugin marketplace add DietrichGebert/ponytail --scope project
claude plugin install ponytail@ponytail --scope project
claude plugin marketplace add Egonex-AI/Understand-Anything --scope project
claude plugin install understand-anything@understand-anything --scope project
```

Inside a session, `/plugin marketplace add <owner/repo>` and then `/plugin install <plugin>@<marketplace>` do the same. Plugins load when a session starts, so start a new session after installing. Understand-Anything also needs Node 22 or newer and pnpm 10 or newer; its first `/understand` builds its engine if it is not built yet.

Other agents (Codex, Cursor, Kimi, Antigravity, Gemini and the rest): graphify's skill is already in `.agents/skills/graphify/` and `.kimi/skills/graphify/`; for another agent run `graphify install --project --platform <name>`. For ponytail follow its [INSTALL.md](https://github.com/DietrichGebert/ponytail/blob/main/INSTALL.md); for Understand-Anything follow the Multi-Platform Installation section of its [README](https://github.com/Egonex-AI/Understand-Anything#-multi-platform-installation).

### 3. Use them on every task

0. **Follow GRAVITAS by default on every prompt.** Ground before mutating (read target, tests and callers first), stay within task scope, never byte-identical retry a failed approach without changing diagnosis or strategy, require fresh executable verification after the last mutation, mark any unverifiable item explicitly, and report `What Changed`, `Evidence`, and `Why`.
1. **Orient with graphify first.** `graphify-out/` is gitignored, so a fresh checkout has no graph and `graphify query` fails with "graph file not found": build it first with `graphify update .` (AST only, no API key). If the build fails, use normal search and say so in your reply. Before the first grep, search or file read for a code question, run `graphify query "<question>"`. Use `graphify path "<A>" "<B>"` for how two things connect and `graphify explain "<concept>"` for one concept. Read raw files only for the lines the graph located, put this rule in every subagent prompt that explores code, and trust EXTRACTED edges over INFERRED ones. After changing code, run `graphify update .` (AST only, no API cost).

   ```powershell
   graphify query "how do claim follow-ups read ticket status?"
   graphify path "completeJobSubmission" "claim_follow_ups"
   graphify explain "pollNextAutomationJob"
   ```

2. **Use Understand-Anything for the bigger picture.** For architecture, business flow or onboarding questions use `/understand-chat <question>`, `/understand-explain <file>` and `/understand-domain`, and run `/understand-diff` before opening a PR. When `gitCommitHash` in `.ua/meta.json` is behind `HEAD`, refresh with `/understand` (incremental). A full rebuild (`/understand --full`) spends many tokens, so ask the user first.
3. **Write the change the ponytail way, then review it.** Once the plugin is installed it is active in every session: reuse what the repo already has, write the smallest change that works, and leave a test for any logic. Before handing back, run `/ponytail-review` on the diff and fix what it finds. Ponytail never cuts what the rules here require: account scope, validation, audit history, security, `SYN-` test data and the desktop hardware limits all stay.

## Git Branch Policy (mandatory — NO new branches)

This repository uses **exactly four permanent branches**, synced identically locally and on GitHub (`pawanshukla500/return-youthnic`). **Every agent and contributor MUST work only on the designated branch for their area and NEVER create a new branch** (rule 22).

| Branch | Owns / Use for | Direct push? | Merges into |
|---|---|---|---|
| **`main`** | Protected production branch. Auto-deploys Web/API to Hostinger VPS, builds/releases Windows Desktop (`desktop-v*`), and builds/releases Android APK (`v1.0.*`). | **BLOCKED** (branch protection, enforced for admins too) | — (receives PRs only) |
| **`mobile-app`** | Native Android app (`android/`), mobile release manifest (`data/return-scan-release.json`, `server/mobile-release.ts`), `.github/workflows/return-scan-apk.yml`. | Allowed (no force-push, no delete) | `main` via PR |
| **`desktop-app`** | Windows Desktop app (`desktop/`, `desktop/renderer/`), Automation Engine (`desktop-agent/`, `deploy/engine/`), installer packaging (`build/`), `.github/workflows/desktop-release.yml`. Replaces legacy `desktop` and typo `destop-app`. | Allowed (no force-push, no delete) | `main` via PR |
| **`web-app`** | Web Console (`src/`), Backend API & Server (`server/`), DB schemas (`server/schema*.sql`), server scripts, shared CI/config (`.github/`), and repository docs (`AGENTS.md`, `README.md`, `docs/`). | Allowed (no force-push, no delete) | `main` via PR |

### How every agent must work with branches

1. **Never create a new branch.** Never run `git checkout -b`, `git switch -c`, or push `feat/*`, `fix/*`, `feature/*`, `perf/*`, `docs/*`, `chore/*`, `desktop`, or `destop-app`. GitHub enforces this server-side via Repository Ruleset **"Block ad-hoc branch creation"** (`#28555883`) — pushing any branch outside the four listed above is rejected with `GH013`.
2. **Start every task by syncing your area branch from `main`:**
   ```powershell
   git fetch origin
   git checkout <mobile-app|desktop-app|web-app>
   git merge --ff-only origin/<mobile-app|desktop-app|web-app>
   git merge origin/main
   ```
3. **Commit and push to that branch, then open a Pull Request into `main`:**
   ```powershell
   git push origin <mobile-app|desktop-app|web-app>
   gh pr create --base main --head <mobile-app|desktop-app|web-app>
   ```
4. **Wait for CI and merge with a standard merge commit (never squash or rebase):**
   - `main` branch protection requires a Pull Request, green **`Verify Web & API`** CI (including PostgreSQL 16 database checks), branch up to date with `main` (`strict: true`), and all review conversations resolved.
   - Repository merge settings allow **merge commits only** (`delete_branch_on_merge: false`, `allow_squash_merge: false`, `allow_rebase_merge: false`) so permanent working branches are never deleted and always fast-forward cleanly from `main` afterward.
   - Ruleset **"Protect permanent working branches"** (`#28555881`) blocks deletion and force-pushes on `mobile-app`, `desktop-app`, and `web-app`.
5. **After merging a PR to `main`, sync the working branches cleanly:**
   ```powershell
   git fetch origin
   git checkout <branch> && git merge --ff-only origin/main && git push origin <branch>
   ```

## What the project is

A return-scanning app for VB Exports. Marketplace return reports (Myntra VB and EJ, Flipkart, Meesho, Amazon, Ajio) are loaded as lookup data, one account at a time. A scan records what physically arrived in the return scan register, which is the permanent record. The stack is Express 4 and PostgreSQL on the server, React 19 with Vite on the client, strict TypeScript, and `node:test` through `tsx`. It runs on Windows, and PowerShell is the primary shell.

## Current state (2026-12-11)

- **Git branch governance & security (2026-12-02):** Consolidated all 52 historical merged GitHub branches, 87 obsolete local branches, and 23 stale local worktrees into **exactly four permanent branches** (`main`, `mobile-app`, `desktop-app`, `web-app` — rule 22). `main` is protected (PR required, `Verify Web & API` required with `strict: true`, conversation resolution required, no direct push, no force-push, no deletion, enforced for admins). GitHub Rulesets `#28555881` (protect permanent working branches from deletion/force-push) and `#28555883` (block ad-hoc branch creation server-side) are active; repo merge settings enforce merge-commit-only with `delete_branch_on_merge: false` and `allow_update_branch: true`; Dependabot vulnerability alerts are enabled.
- Required agent skills (2026-12-02): gravitas (`udaysharmadev/Gravitas` Core in `.agents/skills/gravitas/` and `.claude/skills/gravitas/`, default on every prompt through the `UserPromptSubmit` hook in `.claude/settings.json`), graphify 0.9.112 (CLI, plus the project skill for Claude Code, `.agents/skills/` and Kimi, plus advisory Read/Grep hooks in `.claude/settings.json`), ponytail 5.3.3 and Understand-Anything 2.9.8 (Claude Code plugins at project scope, declared in `.claude/settings.json`). Every agent checks, installs and uses them by default on every prompt: see [Before any work](#before-any-work-the-four-required-skills) and rule 21. The committed `.ua/` graph was rebuilt in full at commit `ab422e2` (2026-11-19): 511 files, 1,998 nodes, 6,027 edges, 10 layers, a 15-step tour and code lessons, with fingerprints so the next `/understand` runs incrementally. `.ua/.understandignore` keeps out the agent-tool folders (`.claude/`, `.agents/`, `.kimi/`, `.cursor/`), `.ua/` itself, `.env*` and `*.keystore`. `.ua/domain-graph.json` is still from 2026-11-02 until someone runs `/understand-domain`.
- The app runs locally and in production on Hostinger VPS (`https://return.youthnic.shop`). The last full local run in the session log (2026-12-11, `web-app` 1.3.79, with PostgreSQL 16): `npm run typecheck` and `npm run build` exit 0, and `npm test` ran 1,814 tests: 1,814 pass, 0 fail, 0 skipped. Without `TEST_DATABASE_URL` the database checks are skipped. GitHub Actions CI (`Verify Web & API`) runs the full suite including the PostgreSQL 16 database checks.
- `GET /api/health` returns HTTP 200, database connected, name `return-scan_youthnic`.
- Merged PR #50 (M9, 2026-11-03): submission-authorization fix (a saved supplier login never authorizes submit), real-DB authorization tests, light-mode dashboard with sidebar tabs + Updates tab, `AUTOMATION_SECRET_KEY` deploy wiring. Operator UAT T1–T5 pass on installed 1.2.0. Live mobile/Firebase sessions were still pending then; live Meesho filing started on 2026-12-09 (below).
- Native Kotlin Android client is active in `android/` (permanent working branch: **`mobile-app`**) at latest release **`v1.0.176`** (2026-12-08, built from `3594593`, PR #167: the Meesho State of the Packet picker starts on **Tampered**, with Intact as the other choice, and the pick is kept per return across screen recreation). `GET /api/app/latest` offers versionCode 10176 (read 2026-12-09), and the server fallback manifest (`data/return-scan-release.json`, `server/mobile-release.ts`) follows the same release (rule 12). Release signing uses only the four GitHub secrets `ANDROID_KEYSTORE_B64`, `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS` and `ANDROID_KEY_PASSWORD`; signer certificate SHA-256 `f80c250358d4ccc0c0e9b0a5c0ad931ae5c777c63033aecc4e51ade01da25210`; the `ANDROID_SIGNER_SHA256` pin is not set yet; that key is still the leaked one (checklist 12.1), and the phone-side blank-hash refusal is still open (checklist 12.4). Features: the Claim Image Store (home card → pick Meesho, Myntra VB, Myntra EJ, Amazon, Ajio or Flipkart by its bundled vector logo → click claim images; the claim screen's Select Marketplace picker shows the same logos; Brandfetch identities pinned by `ClaimMarketplaceConfigTest`), CameraX barcode scanning, runtime camera permission flow, photo & 480p SD unboxing video evidence capture, visual upload progress dialog, instant form reset ("Start Again with Zero"), unified claim creation (`POST /api/claims/unified-create`), and automated in-app updates (`AppUpdater.kt`) synchronized via GitHub Actions (`.github/workflows/return-scan-apk.yml`). The APK workflow keeps only the newest two `v1.0.*` releases (on 2026-12-09: `v1.0.176` and `v1.0.173`) and never touches desktop releases. Every mobile PR also runs the Claim Image Store on an API 30 emulator (`Claim Image Store on emulator`, `ClaimImageStoreFlowTest`). No session log entry records an install on a real device yet.
- Windows Desktop application (`desktop/` & `desktop-agent/`, permanent working branch: **`desktop-app`**) at version **`1.3.79`** (the newest desktop code change is 1.3.76; web pull requests that touch `package.json`, `src/types.ts` or `server/claim*.ts` publish a desktop release too. `gh release list` shows the two kept releases, and the heartbeat in Claims → Desktop EXE Automation shows what the warehouse PC runs). The app window loads a genuine bundled React 19 renderer (`desktop/renderer/`, strict TypeScript + Vite + Tailwind, served by the Electron main process at the privileged `returnapp://desktop` scheme) with its own offline/connecting state — never the engine's server-rendered dashboard, which remains at engine `GET /` for headless Linux browsers only. The engine stays in-process as the API/worker service (local `127.0.0.1:3005`, or remote via `RETURN_ENGINE_URL`), and the engine CORS allowlist admits exactly `returnapp://desktop` (preflight answered before the bearer gate, never `*`). The remote `ENGINE_TOKEN` never reaches the renderer: the shell injects it on the engine origin. `npm run desktop:dist` builds the renderer, then the main bundle, then the NSIS installer. Renderer architecture: [docs/DESKTOP-RENDERER.md](docs/DESKTOP-RENDERER.md); operator guide: [docs/DESKTOP-APP.md](docs/DESKTOP-APP.md). It files panel-wise across six isolated supplier panels (what each one files today is in the next bullet), encrypts local secrets with the OS store, and registers the `ReturnAppClaimBot` Scheduled Task at install. Releases publish as unsigned GitHub `desktop-v*` releases (Windows NSIS only; newest two kept, created with `--latest=false` so the APK family keeps the "Latest" badge) and never touch Android releases.
- Desktop claim filing and sign-in (2026-12-09). The server queues desktop jobs only for the marketplaces named in `CLAIM_AUTOMATION_MARKETPLACES` (a repository variable that a deploy writes to the VPS env; `meesho,flipkart,myntra vb,amazon,myntra ej` since 2026-12-14; unset means `meesho`).
  - **Meesho** files on its own, live on the warehouse since 2026-12-09: claims 802, 803, 805, 806, 807 and 829 were filed and each ticket was found on Meesho My Tickets under its own sub order. The filer opens the issue by its exact label (`/support/1/1` wrong return, `/support/1/2` missing items, `/support/1/139` wrong barcoded RTO), checks that the form's Issue box names the claim's issue, searches My Tickets by the exact sub order before filing and again after Submit, types a short factual description, and files the State of the packet as Tampered unless Intact was recorded (owner, 2026-12-08). RTO claims 804, 808, 809 and 830 reached Submit but Meesho raised no ticket; the owner rejected them under Meesho's RTO policy, so they must not be filed again. Since desktop 1.3.74 with server 1.3.73 (owner, 2026-12-10) a claim Meesho refuses after Submit under its packaging policy is **Rejected** with Meesho's words once My Tickets shows no ticket for it; every other stop after Submit still goes to a person. Details: [docs/MEESHO_CLAIM_AUTOMATION.md](docs/MEESHO_CLAIM_AUTOMATION.md).
  - **Flipkart** SPF filing is switched on. The stored ticket is the **Incident ID** (`IN` + 20 digits) read from the claim's details panel (desktop 1.3.58), never the SPF Claim ID, which is kept only in the job notes. `POST /api/claims/:id/flipkart-incident` corrects a record that still holds a Claim ID, and a ticket check that reads the Incident ID corrects it on its own. When the desktop finds no Incident ID after Submit it stops with `incident_id_missing`; manual resolve and the manual ticket entry refuse a Flipkart Claim ID; every correction is audited as `claim.ticket_corrected`. All 228 Flipkart tickets were corrected to Incident IDs on 2026-12-08.
  - **Myntra VB and Myntra EJ** file on the live SPF form with no approval step since 2026-12-14 (owner; VB needed a person's approval from 2026-12-09, and its first claims were filed on 2026-12-10 and 12-11). Myntra's Submit only opens a Confirm Submission box, and that box's own Submit files the claim. EJ uses the same filer in its own browser session; EJ was switched on 2026-12-14 before its first live claim. A Myntra claim needs a Shipping Label plus at least 4 product photos (server minimum since 2026-12-14). When a Myntra session expires, a person signs in again in the Browsers tab. Details: [docs/notes/myntra-spf-claim-flow.md](docs/notes/myntra-spf-claim-flow.md).
  - **Amazon** (desktop 1.3.84, server 1.3.83): the sign-in is recognised by Seller Central's own navigation (1.3.82; the old word markers never matched a live page), and the SAFE-T filer follows Seller Central's live wizard once `amazon` is in `CLAIM_AUTOMATION_MARKETPLACES`: wrong items, and since desktop 1.3.87 with server 1.3.86 damaged and used returns (the phone's damage option `ADMGD-a`…`f` and observed condition) and missing parts (`MSNG-a`, the bench scan's parts at their Admin prices; a part with no price holds the claim). Any claim already listed for the order stops for a person; "Seller needs to be debited" waits 12 hours without using an attempt; the ticket reader reads Manage SAFE-T Claims. Details: [docs/DESKTOP-APP.md](docs/DESKTOP-APP.md).
  - **Ajio** is assisted: the desktop prepares the form and evidence, and a person submits.
  - **Sign-in:** the desktop types the saved supplier login and presses Log in itself, at most twice per panel in 30 minutes. It holds for a person on a captcha, a one-time code or a refused password, and the claim continues once the person finishes the login in the Browsers tab.
  - **One active desktop:** one PC at a time leases filing jobs, ticket checks and claim-agent readings (an advisory lock on the server; `active` in `GET /api/automation/agents`).
  - **Status on the web:** Claims → **Desktop EXE Automation** shows each PC (Active PC badge, version, per-panel chips, last error), the automation job queue (an expired lease shows "Lease expired, worker offline") and open operator tasks.
  - **Session checks and the saved-login popup (desktop 1.3.64 + web 1.3.65).** While the engine is idle it re-opens each saved supplier session at most once every 6 hours per panel, only reads the page (it never types or presses Log in), and records `checkedAt` and `valid` beside the session marker. Heartbeat panels carry `sessionCheckedAt` and `sessionValid`. A panel chip is green only when a check found the panel signed in within the last 24 hours; otherwise it reads Signed out, Not checked or Not set up, so a panel that files nothing (Amazon) no longer stays green on an old marker. **Show saved login** (Settings panel rows and the Browsers toolbar) shows the ID and password saved under Admin → Marketplace accounts, with Copy buttons; only an Admin operator can open it (engine `GET /api/portal-logins/secret`). The shell copies the password (`desktopApp.copySecret`) and clears it 60 seconds later only if the clipboard still holds it; a signed-out check that cannot be written removes the session marker so a stale *Signed in* cannot stay. Details: [docs/DESKTOP-APP.md](docs/DESKTOP-APP.md) §§2–3.
  - **Updates and releases:** every desktop change bumps `package.json` (rule 20), and a merge to `main` publishes `desktop-v<version>.<run>`. The desktop **never installs an update by itself**: someone on the warehouse PC clicks **Download update**, then **Run installer**. The heartbeat version in Claims → Desktop EXE Automation shows what the PC runs.
- Scan tab redesign (2026-12-04, `web-app`): `src/pages/ScanReturns.tsx` is an orchestrator over `src/pages/scan/` (pure rules in `scan-logic.ts` with tests, product panel, issue tray, one shared `ScanDialog` frame, the verification dialog with per-item quantity buckets so one SKU can be part healthy, part damaged, part missing, the right column, the camera hook and `scan.css`). One desktop screen with no page scroll from 1280×720 to 1920×1080; SKUs 24–28px and never truncated. Only one dialog at a time: the Flipkart OBD warning and the Meesho flyer are steps inside the verification dialog when they start there. Flipkart OBD: lookup returns `shipment.obd` from the uploaded "OBD Remarks" column (`upload_rows.row_data->>'obd_remarks'` of the lookup row's own batch); every save stores `receipt_scans.obd_check` and `obd_remarks_snapshot`, computed on the server and advisory only (never refuses a save, because Android sends no OBD field; only `verified` is OBD-backed). Scanner input is read in the capture phase, so a scan can never click a button. Every parcel, multi-item too, saves on its scan as a normal return (no Confirm & save step), and a scan while an issue is being marked saves that issue on purpose (`saveOnScan`, 2026-12-07) unless a required detail is missing; the scan box is cleared only when submitted; a scanner burst survives focus moving mid-scan. The last two were found by a 2,000-event simulated run. Do not clear the scan box from a lookup or save callback.
- Every console date filter uses the shared `DateField` (`src/date-field.tsx`): it always displays DD/MM/YYYY regardless of the PC's OS locale, still opens the native calendar picker, and keeps the value as ISO `yyyy-mm-dd` for the API. Never add a raw `<input type="date">` to a page.
- The product master (`product_master`) was cleared on 2026-10-19 (91,696 rows removed) so it can be uploaded again. Batched staged import (`/api/admin/product-master/import/start` and `/batch`) processes up to 500 rows per transaction with progress tracking, pause/retry, and cancellation, verified against the 126,176-row `Book11.xlsx`.
- Nightly OMSGuru listing-to-master bridge (`server/oms/master-bridge.ts`) runs during `npm run sync:oms`, mapping active channel listings, backfilling catalog images, and resolving unmatched return SKUs.
- Claims management system (`/claims`): the Overview & Analytics tab (1.3.42, `src/pages/claims/ClaimsOverview.tsx` over `GET /api/claims/analytics` in `server/claim-analytics.ts`) compares a period (This month, Last month, Last 3/6/12 months, Custom; any marketplace) with the period before it in eight tiles, shows a 6/12-month stacked trend, the outcome split, month-by-month and by-marketplace tables, and downloads an Excel summary; claims count on the day they were raised, outcomes as of now. Four queue tabs Open / Claim Submitted / Approved / Rejected (1.3.38; `CLAIM_QUEUE_TAB_STATUSES` in `server/claims-service.ts`), and a View Details modal (manual ticket ID entry on unfiled claims, evidence ZIP download, status history, 1-click copy buttons, evidence gallery, lightbox, HTML5 video player). Evidence files are deleted from storage once a claim is filed, an Ajio claim keeps them until approved, and a claim in Reclaim keeps them until it is filed again (`purgeFiledClaimEvidence`; rows kept with `purged_at`, audited `claim.media_purged`). Claims first filed before 1.3.38 keep their files: the purge reads the first filing time from `claim_status_history` (`EVIDENCE_PURGE_FILED_FROM`), because status changes and ticket readings on old claims also call it (until 2026-12-07 they deleted those files).
- Myntra return tracking (`/tracking`, `server/return-tracking.ts`, `server/return-tracking-routes.ts`, `server/schema-return-tracking.sql`): Myntra return reports from the November 2026 cohort onward, matched to bench scans, with the SPF claim window (days 60 to 120; first returns on 2026-12-31). A person files these claims on Myntra from the claim file and records the ticket here; the desktop files bench claims only and never these. An Admin decides per account, model and warehouse on **Claim coverage**; owner decision (2026-12-11): only Myntra VB, PPMP, warehouse 14417 is claimed, the FBM warehouses are tracked only. Details: [docs/notes/myntra-return-tracking.md](docs/notes/myntra-return-tracking.md).
- AJIO Dropship and Flipkart return tracking (2026-12-22, same `/tracking` page): `.xlsx` reports are imported by a background job; claim windows are days 60 to 90 (AJIO, from Return Created) and 60 to 120 (Flipkart, from Return Approved, and only after a person records the portal status). Coverage is off until an Admin switches it on, and nothing is filed or followed up by the desktop. Open rules (FBF claims, AJIO ticket format, dispute deadlines) are listed there and must not be guessed. Details: [docs/notes/marketplace-return-tracking.md](docs/notes/marketplace-return-tracking.md).
- Iron Send is an operational category, tracked on the Iron tracking page (`/iron`); only the Inward Team (role `Inward`) or an Admin records ironed units received. Live sync over WebSocket `/api/live` with a polling fallback. Return analytics under Register > Return Analytics.
- `CLAUDE.md` is not in the project folder. Until it is restored, the rules in this file and in [docs/notes/agent-handoff.md](docs/notes/agent-handoff.md) are what the code follows. Do not invent a replacement.
- Desktop/engine separation and 24/7 reliability (maintained on `desktop-app`, originally built on legacy `destop-app`): the automation engine owns the only worker loop and the desktop shell is a thin client; two modes (Windows desktop, headless Linux server via `deploy/engine/`). Crash guards keep a failed request from killing the bot and make a fatal error exit cleanly for the supervisor; the `ReturnAppClaimBot` task has a 15-minute watchdog; the window reloads if its renderer dies; a failed local engine start retries. Details: [docs/DESKTOP-APP.md](docs/DESKTOP-APP.md) and [docs/LINUX-SERVER.md](docs/LINUX-SERVER.md). The Windows installer is not code-signed, so SmartScreen warns on first run.
- Claim tracking and ticket follow-ups (maintained on `desktop-app`, originally built on legacy `destop-app`): filing a claim creates a `claim_automation_follow_ups` row, and the engine re-opens that supplier panel on its own every 2 days in the nightly run that starts at 23:00 IST, one marketplace at a time, with a blocked or failed check tried at the next night's run (1.3.92; plus manual **Check tickets now** via `POST /api/follow-ups/poll-now`), reads the ticket status, and reports it back until the ticket is approved, rejected, paid or reconciled. The desktop keeps each tracked ticket's state in `claim-tracking.json` and backs it up through the server to Firebase Realtime Database (the server writes inside the desktop's account scope; no Firebase token is on the PC); both copies are deleted once the ticket is final ([docs/TICKET-TRACKING.md](docs/TICKET-TRACKING.md) §2.3). The dashboard has one headline that says **All panels green** or **Action required** (naming what to do) plus a chip per panel, and a Ticket follow-ups table with the marketplace's own ticket ID. **Meesho, Flipkart, Myntra VB/EJ and Amazon implement `checkClaimStatus()`** (Meesho: per-ticket deep-link reader with deterministic classification, teachable unclear phrases, and bounded AI assist; Flipkart: the SPF Claims page, searched by the Claim ID, or by the claim's tracking ID when the stored ticket is an Incident ID because that search never finds an `IN…` ID; it reads the Incident ID from the claim's details panel; Myntra: `/SPF?ticketId=` page; the Flipkart and Myntra readers were built from the live portals on 2026-12-05; Amazon: Manage SAFE-T Claims searched by the SAFE-T Claim ID, built from the live page on 2026-12-12, desktop 1.3.84); Ajio answers "not implemented" and their follow-ups stop with that reason rather than guessing a ticket state; implementing `checkClaimStatus()` in a marketplace class is what turns tracking on for it. Details: [docs/DESKTOP-APP.md](docs/DESKTOP-APP.md) §§3–4 and [docs/TICKET-TRACKING.md](docs/TICKET-TRACKING.md).
- Claim agent (2026-12-05; moved off the VPS the same day): **the VPS does no claim compute** (owner's rule). The desktop engine (`desktop-agent/src/claim-agent/`, `desktop-app`) asks the server every 5 minutes for ticket readings with no decision (`GET /api/automation/claim-agent/pending`, agent key, agent's account scope), decides `wait` / `close` / `reply` / `appeal` / `operator` on the PC (rules first; for replies and appeals a low-cost model, Meta's `muse-ember-1.1` first whenever a Meta key is saved (owner, 2026-12-14; 1.3.92), then `deepseek-flash` or `glm-5.3-flash`, each marketplace request drafted once, with the approved procedures and similar settled claims the server sent; drafts with invented 4+ digit numbers, links or emails are refused) and posts each decision back (`POST /api/automation/claim-agent/decisions`). The server (`server/claim-agent/store.ts`) only stores: `claim_agent_decisions` (one row per reading), `ai_provider_usage.claim_id`, `ai_agent_runs` (stage `desktop`), and it serves the daily/monthly budget and spend. Model keys are saved only on the PC in AI Center → Providers (DPAPI, `writeSecretFile`; DeepSeek was added to that catalog); deploys delete any key left on the server. The pass opens no browser and never overlaps a filing cycle or ticket check (`shouldRunDecideCycle` in `poll-guard.ts`). The `Claim-Agent` container from PR #145 is gone. **It never opens a marketplace page and never sends a draft**: a person copies the draft from Claims → View details. Never add claim decision or model work back to the server. Details: [docs/CLAIM-AGENT.md](docs/CLAIM-AGENT.md).
- What is written, what was run, and what is waiting on the user are in [docs/notes/agent-handoff.md](docs/notes/agent-handoff.md#current-state). Read the latest session logs at the end of that file.

## Read in this order

1. This file.
2. [docs/notes/agent-handoff.md#invariants](docs/notes/agent-handoff.md#invariants): the rules that must not be broken (CLAUDE.md is absent; do not invent a replacement). **This file is not in the folder as of 2026-10-12.** Do not treat a missing file as permission to change the rules in this document.
3. [docs/notes/agent-handoff.md](docs/notes/agent-handoff.md): how the work is organised, the invariants, the recipes, how to verify, and the handoff protocol.
4. [docs/notes/phase1-register-status.md](docs/notes/phase1-register-status.md): what was written, and the verification commands.
5. [docs/notes/phase1-audit-matrix.md](docs/notes/phase1-audit-matrix.md): the issue IDs (P0, P1, P2) and their status.
6. [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md): the modules and the data flows.
7. [docs/API.md](docs/API.md): the route contract.
8. [docs/REGISTER.md](docs/REGISTER.md): the register's rules in detail.
9. The note for your task, in [docs/notes/](docs/notes/).

## Rules that must not be broken

Each rule has a check. The handoff lists the checks under [Invariants](docs/notes/agent-handoff.md#invariants).

1. **Account scope on every data route.** Every query that reads or changes account data takes the signed-in user's scope and binds the account list as a parameter.
2. **Administrator routes check the Admin role.** Configuration, and the lists of other users, are Admin-only.
3. **Activation, not replacement.** Superseded lookup rows are kept. A scan keeps its own snapshot. Scan, upload and audit history is never deleted.
4. **Only scannable rows activate.** Pending, rejected, duplicate and cancelled rows remain in upload history. Partial activation requires explicit confirmation, and a confirmation cannot bypass a fatal or no-scannable-row blocker.
5. **A partner, a courier name or a tracking host is switched off, never deleted.** Every change is audited.
6. **Schema changes are additive.** Never drop a table or column. Never bump `SCHEMA_VERSION`.
7. **Database TLS stays verified.** Never add a path that skips the certificate check.
8. **No secrets.** Never print, log or commit `DATABASE_URL`, `TEST_DATABASE_URL`, the OMSGuru credentials or `NEW_USER_PASSWORD`. Never read `.env`.
9. **No demo data.** Test data is synthetic, and every value starts with `SYN-`.
10. **Every screen control works, or is disabled with a title that says why.**
11. **Report only what you ran.** Do not write that something passes, works or is verified unless you ran it and read the output.
12. **Mobile APK release and in-app update synchronization.** Any change that applies to the mobile app or scanning behavior must be reflected in the release manifest (`data/return-scan-release.json` and `server/mobile-release.ts`) and published through the GitHub Actions APK workflow (`.github/workflows/return-scan-apk.yml`). The version code and download URL must always match the published release so installed warehouse Android devices receive the in-app update notification and can update smoothly.
13. **Desktop hardware discipline and process isolation.** The Windows desktop application and automation engine must remain operable 24/7 on 4GB RAM / 2-core CPU hardware with < 0.5% idle CPU. Never exceed 256MB V8 heap limit. All child browser processes spawned for supplier panel automation must be strictly terminated with complete process-tree signals (`taskkill /T /F`). Media downloads must stream chunk-by-chunk directly to disk and purge cache older than 24 hours. The supplier browser keeps Chromium's renderer sandbox: it loads untrusted supplier pages, so `--no-sandbox` is only ever added by `browserSandboxArgs()` (which requires `BROWSER_NO_SANDBOX=1`, or root on Linux where Chromium refuses to start). Desktop releases are automated via `.github/workflows/desktop-release.yml`.
14. **One engine, and it owns every loop.** The automation engine (`desktop-agent/src/desktop-app-server.ts`) owns the only claim worker loop and the only ticket follow-up loop. The Electron shell (`desktop/main.ts`) is a client of it and must not hold a second copy of either loop or a second scheduler. The two engine loops never overlap: both drive the same supplier browser profile, so a follow-up check and a filing cycle block each other through `poll-guard.ts`.
15. **The engine is fail-closed when exposed.** A non-loopback bind requires `ENGINE_TOKEN` (at least 24 characters) and the engine must refuse to start without one. Remote requests carry `Authorization: Bearer <ENGINE_TOKEN>`; the token is compared in constant time, is never logged, and is never accepted from a query string. Never publish the engine port directly to the internet. Everything under `AGENT_DATA_DIR` (browser profiles, operator session, evidence cache) is secret. Create the root with `ensureAgentDataDir()` and write every secret with `writeSecretFile()`; both chmod the directory 0700 and the file 0600 on every call, so a folder or file left loose by an older build is tightened rather than trusted.
16. **Both deployment modes stay buildable.** Any change to `desktop/` or `desktop-agent/` must keep the Windows desktop and headless Linux server modes working. `npm run typecheck` covers `desktop` and `desktop-agent` through `tsconfig.desktop.json`; a change that only passes `tsconfig.json` is not verified. The deployment artifacts in `deploy/engine/` must match the engine's real routes and environment variables.
17. **The desktop UI is the bundled renderer.** The app window loads the packaged `desktop/renderer` build at `returnapp://desktop` — it must never `loadURL` the engine dashboard (or any other engine page) into the app window. The engine's `GET /` dashboard HTML stays in place for headless Linux mode; the desktop app simply never loads it. The renderer renders its own offline/connecting state when the engine is unreachable, and the engine token never crosses the preload bridge.
18. **Engine CORS is an exact allowlist.** Only `returnapp://desktop` is allowed in production, plus the Vite dev origins (`localhost:5180`) outside production and exact http(s) origins from `ENGINE_CORS_ORIGINS`. `OPTIONS` preflights to `/api/*` are answered 204 before the bearer-token gate; the allow-origin is never `*` and never reflects an arbitrary request origin.
19. **The renderer/shell IPC contract lives in two files.** `desktop/preload.cjs` and `desktop/renderer/src/types/global.d.ts` are one contract — change them together so the bridge and its types never drift. The bridge exposes no `ipcRenderer`, no Node APIs and no secrets; event subscriptions must return an unsubscribe so a renderer reload never leaves duplicate listeners.
20. **Every desktop change ships as a numbered release.** Any PR touching `desktop/`, `desktop-agent/`, or the installer must bump `package.json`'s version (CI enforces it): same-version rebuilds are invisible to the in-app updater and silently no-op as silent upgrades. Merges to `main` auto-publish `desktop-v<version>.<run>` via `.github/workflows/desktop-release.yml`; the app's Updates banner offers it within a minute of launch. See docs/DESKTOP-APP.md §Updates for the operator-facing flow.
21. **Skills first.** Before reading code or changing anything, every agent checks that gravitas, graphify, ponytail and Understand-Anything are installed, installs any that is missing, and uses them by default on every prompt as [Before any work](#before-any-work-the-four-required-skills) describes: gravitas invariants & evidence-backed verification on every turn, graphify before grep or file reads, Understand-Anything for architecture and flows, ponytail for the change and `/ponytail-review` before handing back. Keep the skill declarations in `.claude/settings.json` (the gravitas `UserPromptSubmit` hook, the graphify hooks, `extraKnownMarketplaces`, `enabledPlugins`) unless the user asks to remove them. A skill never overrides rules 1 to 20.
22. **Fixed four-branch workflow (`main`, `mobile-app`, `desktop-app`, `web-app`) — never create new branches.** Never run `git checkout -b`, `git switch -c`, or push any ad-hoc branch (`feat/*`, `fix/*`, `feature/*`, `perf/*`, `docs/*`, `chore/*`, `desktop`, `destop-app`). Always sync and work on the designated permanent branch (`mobile-app` for Android, `desktop-app` for Windows desktop/engine, `web-app` for Web/API/server/DB/scripts/CI/docs) and open a Pull Request into protected `main`. Never push directly to `main`, never force-push, never delete any of the four branches, and merge PRs with a standard merge commit (never squash or rebase) so the working branch fast-forwards cleanly from `main` afterward. GitHub enforces these rules server-side via Branch Protection on `main` and Rulesets `#28555881` and `#28555883`.
23. **The server's `certs/` folder is owned by the container user, and a deploy never replaces a healthy site with one that cannot start.** The image runs as `node` (uid 1000) and reads `certs/` (database CA files, the Firebase service-account key) through a read-only bind mount, so `.github/scripts/deploy-remote.sh` must keep `chown -R 1000:1000 certs`, `*.pem` at 644 and `*.json` at 600. Never `chmod a+r` the Firebase key, never hide a failed cert copy with `|| true`, and never remove the CA guard, the `return-app:previous` rollback or `server/tests/deploy-cert-guard.test.ts` (it runs from `ci.yml` and `deploy.yml`, not from `npm test`, because a `package.json` edit also triggers a desktop release). A deploy to `main` replaces the only container: a bad one took production down for 1h20 on 2026-12-22. After any deploy, confirm `GET /api/health` shows `"ok": true` and `"evidenceStorage": true`. Details: [docs/PRODUCTION-DEPLOYMENT.md](docs/PRODUCTION-DEPLOYMENT.md#7-server-certificates-certs-and-deploy-safety).

## Commands

```bash
npm run typecheck
```

```bash
npm run build
```

```bash
npm test
```

The two database checks run only when `TEST_DATABASE_URL` is set to a dedicated database whose name contains `test`. Without it they are reported as skipped, and a skipped check has not passed.

`npm run typecheck` runs four projects: `tsconfig.json` (`src`), `tsconfig.server.json` (`server`), `tsconfig.desktop.json` (`desktop`, `desktop-agent`) and `desktop/renderer/tsconfig.json` (the bundled desktop renderer).

Desktop application and automation engine:

```bash
npm run desktop
```

```bash
npm run desktop:renderer:build
```

```bash
npm run desktop:renderer:dev
```

```bash
npm run desktop:dist
```

```bash
npm run engine
```

```bash
npm run engine:docker
```

## Code knowledge graph (graphify)

gravitas, graphify, ponytail and Understand-Anything are required by default on every task. How to check, install and use them is in [Before any work](#before-any-work-the-four-required-skills) at the top of this file. The `## graphify` block at the end of this file is written by `graphify install`; leave it for the tool to update.

## Roles

The project has 33 role agents in `.claude/agents/`. Thirteen of them were added on 2026-10-11 and stay unused until the user asks. Their use, and the workstreams they lead, are in [docs/notes/agent-roster.md](docs/notes/agent-roster.md). A role gives instructions, not access. Every role follows the rules above.

## Handing back

Before you hand back a code change, run `graphify update .` and `/ponytail-review` on the diff (rule 21).

When you finish, add a dated entry to the session log in [docs/notes/agent-handoff.md](docs/notes/agent-handoff.md#session-log). Say what changed, which files, what you ran and its result, what you did not run, and what the next agent must not change. Then follow the [handoff protocol](docs/notes/agent-handoff.md#handoff-protocol).

## graphify

This project has a knowledge graph at graphify-out/ with god nodes, community structure, and cross-file relationships.

When the user types `/graphify`, use the installed graphify skill or instructions before doing anything else.

Rules:
- When graphify-out/graph.json exists, use the graph before your first grep, search or source-file read for a codebase question, and put this rule in every subagent prompt that explores code. For a precise structural lookup, run a terse `file:line` command — `graphify def NAME`, `graphify callers NAME` / `graphify callees NAME` (add `--depth 3` for callers of callers), `graphify chain FROM TO`, `graphify importers FILE`, `graphify tests NAME`, or `graphify outline FILE`; `callers` already cross-checks with rg, so do not grep again to confirm. Use `graphify query "<question>"` for a broad question about how a feature spans files. Read raw files only for the lines these commands point to. Use `graphify path "<A>" "<B>"` for relationships and `graphify explain "<concept>"` for focused concepts. When the answer is under a Markdown heading, `graphify section "<heading>"` prints that section's text, so the .md need not be opened. These return a scoped subgraph, usually much smaller than GRAPH_REPORT.md or raw grep output.
- Dirty graphify-out/ files are expected after hooks or incremental updates; dirty graph files are not a reason to skip graphify. Only skip graphify if the task is about stale or incorrect graph output, or the user explicitly says not to use it.
- If graphify-out/wiki/index.md exists, use it for broad navigation instead of raw source browsing.
- Read graphify-out/GRAPH_REPORT.md only for broad architecture review or when query/path/explain do not surface enough context.
- After modifying code, run `graphify update .` to keep the graph current (AST-only, no API cost).
- A committed graphify-out/graph.json is rewritten whole on every build, so a large diff to it in a pull request is expected. Do not flag it as churn or suggest skipping the graph rebuild or its hooks.

# graphify
- **graphify** (`.claude/skills/graphify/SKILL.md`) - any input to knowledge graph. Trigger: `/graphify`
When the user types `/graphify`, use the installed graphify skill or instructions before doing anything else.
