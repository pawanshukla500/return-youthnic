<!-- Updated 2026-10-10 from the route definitions and parser tests. A running upload route and browser have not been exercised. -->
# API reference

The API is an Express 4 server. It serves JSON under `/api`. The routes are in `server/index.ts` (sign-in, dashboard, claims, administrator pages), `server/upload-routes.ts` (uploads) and `server/register-routes.ts` (accounts, scanning, the register, tickets, and partner and category administration). The code is the contract. The shapes below are taken from the service functions in `server/register-service.ts`, `server/dashboard.ts`, `server/admin-config.ts` and `server/upload-routes.ts`. There is no OpenAPI or Swagger file.

Status: written from the code. **No request in this document has been sent to a running server.** Run the server and check a route before you rely on its shape.

## Authentication

Sign in with `POST /api/auth/login`. The response contains a `token`. Send it on every later request:

```http
Authorization: Bearer <token>
```

Sessions are SHA-256-hashed device tokens sent as a Bearer [REDACTED] a cookie. They carry an absolute and an idle expiry with sliding renewal; sign-out and admin revoke end them server-side (`server/auth.ts`). Sign-in checks the password with bcrypt and is login- and IP-rate-limited (`server/rate-limit.ts`).

Operator sessions are separate from automation-agent keys: enrolled Server PCs call agent routes with `X-Agent-UUID` + `X-Agent-Key` headers (SHA-256, timing-safe compare, per-job ownership check). The key is returned once at Supervisor/Admin enrollment and never logged.

## Authorization

Every route below except the health check and sign-in needs a valid session (`requireUser`). Two more rules apply:

**Account scope.** Every route that reads or changes account data limits its query to the accounts the user may use. The rule is in `server/access.ts`:

| User | Accounts they can see |
|---|---|
| Role `Admin` (any letter case) | Every account, and may change configuration |
| `users.has_all_marketplaces` is true | Every account |
| Otherwise | The accounts in `user_marketplaces` |
| No assignment | None |

The scope is applied in SQL, with the account list as a bound parameter. A request cannot widen it by changing a filter, an ID or a URL.

**Administrator routes.** The routes marked **Admin** below need the role `Admin`. Any other role gets HTTP 403 with `Only an administrator can use this.`

## Errors

Errors are JSON with the message in `error`. Rule failures also list each problem in `details`:

```json
{ "error": "The scan is not complete. Fix the items listed below.", "details": ["Item 2: the issue category \"retired\" is not available."] }
```

| Status | Meaning |
|---|---|
| 400 | Bad input or a rule failure. Nothing is saved. `error` says what is wrong, and `details` lists each problem when there are several. |
| 401 | No valid session. The message is `Sign in required`. A wrong email or password on sign-in returns 401 with `Incorrect email or password.` |
| 403 | A named account the user may not use (`You do not have access to this account. Ask an administrator to assign it.`), or an Admin route for another role (`Only an administrator can use this.`). |
| 404 | The record was not found, or it is outside the user's accounts. The response does not say which. |
| 409 | A conflict. The AWB was already received (the body has `time` and `scannedBy`), a scan key was reused for another return, a ticket ID is already recorded, the return is no longer in the active lookup data, or an upload cannot be activated (see the upload routes). |
| 500 | An unexpected error. The response carries the server's error message as it is. See [known risks](notes/agent-handoff.md#known-risks-and-gaps). |
| 503 | The database is not connected yet. |

An upload larger than its route's limit (25 MB for spreadsheets, 50 MB for return-tracking files) returns HTTP 400 with `The file is larger than this upload allows.` Claim evidence answers 413 with `Evidence files can be up to 100 MB.` instead (see the claim media routes).

## Rate limits and CORS

Sign-in and mutating routes are login- and IP-rate-limited (`server/rate-limit.ts`). CORS uses an allowlist (`ALLOWED_ORIGINS`, defaulting to the production shop and local dev) with CSRF referer/origin checks. The JSON body limit is 2 MB.

## Endpoint index

| Method | Path | Auth | Purpose |
|---|---|---|---|
| GET | `/api/health` | No | Database connection status. |
| GET | `/api/catalog-image` | No | A stored catalog image. Query `url` must be an http(s) link already saved on a product-master row, a SKU, or the catalog. |
| POST | `/api/auth/login` | No | Signs in and returns a token. |
| GET | `/api/auth/me` | Yes | The signed-in user, with the claims badge and header date. |
| POST | `/api/auth/logout` | Yes | Ends the session. |
| GET | `/api/dashboard` | Yes | Overview figures for the user's accounts. |
| GET | `/api/claims` | Yes | Claim figures for the user's accounts. |
| GET | `/api/claims/queue` | Yes | Lifecycle claim queue, account-scoped and filterable. |
| GET | `/api/claims/analytics` | Yes | Claims overview: one period against the previous one, monthly trend, by marketplace. |
| GET | `/api/claims/analytics/export` | Yes | The same overview as an Excel report (Summary, Marketplace by month, Rejection reasons, By department, Rejected claims, Month by month, By marketplace). |
| PATCH | `/api/claims/mistakes` | Supervisor/Admin | Set the department behind a rejection, a note, and mark it resolved (`{ claimId, scanId, department, resolved, note }`). |
| GET | `/api/claims/scan-search` | Yes | Finds scanned returns by AWB or order for independent claim capture. |
| GET | `/api/claims/templates` | Yes | Active and inactive claim templates in the user's account scope. |
| POST | `/api/claims` | Yes | Creates one claim linked immutably to a scanned return. |
| GET | `/api/claims/:id` | Yes | Claim details, evidence readiness, media metadata, status history, its ticket follow-up and the claim agent's latest decision. |
| GET | `/api/admin/claim-agent` | Admin | Claim agent overview: AI budget and spend, recent decisions. |
| PATCH | `/api/claims/:id/status` | Supervisor/Admin | Advances the approval-controlled claim lifecycle. |
| POST | `/api/claims/:id/track-ticket` | Supervisor/Admin | Starts or restarts marketplace ticket tracking for one open claim with its 6 to 25 digit ticket number. |
| POST | `/api/claims/:id/teach-status` | Supervisor/Admin | Says what the last ticket text the bot read means: moves the claim and learns the wording for later checks. |
| `POST` | `/api/claims/:id/media/upload` | Yes | Validates and uploads one evidence file to Firebase Storage, streamed through a temp file (never held in memory). |
| `GET` | `/api/claims/:id/media/:mediaId` | Yes | Securely streams scoped evidence without exposing a public URL; honours `Range` (206). |
| `GET` | `/api/claims/:id/media/zip` | Yes | Every active evidence file of one claim as one ZIP, streamed from storage file by file. |
| `PATCH` | `/api/claims/:id/media/:mediaId/deactivate` | Yes | Deactivates an evidence record without deleting history. |
| `GET` | `/api/claims/return-lookup` | Yes | Looks up a return by AWB/Packet ID/Order ID (optional `marketplaceId`), returning TAT dates, items, active template slots, tailored reasons, and any `existingClaim` (`mediaCountsByField`, `evidenceComplete`). |
| `GET` | `/api/app/latest` | No | Returns the latest signed Android APK release manifest (`versionCode`, `versionName`, `sha256`, `downloadUrl`) from GitHub releases or `DEFAULT_RELEASE`. |
| `GET` | `/api/app/download` | No | Redirects or streams the verified Android release APK download URL. |
| GET | `/api/accounts` | Yes | The accounts the user may use. |
| GET | `/api/uploads` | Yes | Upload history for the user's accounts. |
| GET | `/api/uploads/template` | Yes | The generic template, a header row only. |
| POST | `/api/uploads/preview` | Yes | Reads one file for one account and stages it. Changes no lookup data. |
| POST | `/api/uploads/import` | Yes | Activates a staged file as the account's lookup data. |
| POST | `/api/uploads/scanner-list/preview` | Yes | Reads a multi-sheet scanner list and validates entries against active lookups. It never activates data or creates scans. |
| POST | `/api/scan/lookup` | Yes | Finds the return for an AWB: found, duplicate, choose, or not found. |
| GET | `/api/scan/session` | Yes | Today's scan counts, the accounts, the active issue categories, and the active sub-issues. `?only=shift` returns only `{shift}`. |
| POST | `/api/scan/complete` | Yes | Records one physical scan with every item verified. A retry with the same key is safe. |
| GET | `/api/register` | Yes | The return register: one row per verified item, with filters, sorting and paging. |
| GET | `/api/register/export` | Yes | The register rows that match the filters, as CSV or Excel. |
| GET | `/api/register/options` | Yes | Accounts, scanners, partners, active categories and ticket statuses for the filters. |
| PATCH | `/api/tickets/:id/status` | Yes | Changes a ticket's status. A rejection needs a reason. Every change is kept. |
| GET | `/api/tickets/:id/history` | Yes | The status history of one ticket, oldest first. |
| GET | `/api/admin/users` | Admin | Team members, with their email addresses. |
| GET | `/api/admin/issue-options` | Admin | Active missing-item sub-issues. |
| POST | `/api/admin/issue-options` | Admin | Adds a sub-issue to a category that takes sub-issues. |
| DELETE | `/api/admin/issue-options/:id` | Admin | Deactivates a sub-issue. Past scans keep their label. |
| GET | `/api/admin/issue-categories` | Admin | All issue categories with their switches. |
| PATCH | `/api/admin/issue-categories/:code` | Admin | Turns a category on or off, or changes whether it needs a ticket ID. "No issue" cannot change. |
| GET | `/api/admin/accounts` | Admin | Marketplace accounts, with upload status. |
| GET | `/api/admin/system` | Admin | Database status and the count of scanned returns. |
| GET | `/api/admin/logistics-partners` | Admin | Partners, with their courier names (aliases) and tracking hosts. |
| POST | `/api/admin/logistics-partners` | Admin | Adds a partner. |
| PATCH | `/api/admin/logistics-partners/:id` | Admin | Switches a partner on or off. |
| POST | `/api/admin/logistics-partners/:id/aliases` | Admin | Adds a courier name, for all accounts or one account. |
| PATCH | `/api/admin/logistics-partner-aliases/:id` | Admin | Switches a courier name on or off. |
| POST | `/api/admin/logistics-partners/:id/domains` | Admin | Adds a verified tracking host. |
| PATCH | `/api/admin/logistics-partner-domains/:id` | Admin | Switches a tracking host on or off. |
| GET | `/api/admin/product-master` | Admin | The VB EXPORT product master as it stands, with sample rows. |
| GET | `/api/admin/product-master/template` | Admin | A header-only CSV for the product SKU master. It has no data rows. |
| POST | `/api/admin/product-master/preview` | Admin | Reads one file and reports what it holds, for a chosen marketplace. Changes nothing. |
| POST | `/api/claims/:id/packet-state` | Supervisor/Admin | Records a Meesho claim's parcel condition, `Intact` or `Tampered` (never `Unknown`). Scoped, audited. |
| POST | `/api/claims/:id/flipkart-incident` | Supervisor/Admin | Replaces a Flipkart claim's stored SPF Claim ID with its Incident ID (`IN` + 20 digits). Scoped, audited. |
| POST | `/api/claims/:id/safet-items` | Supervisor/Admin | What to claim for each item of an Amazon return of two or more items. Scoped, audited. |
| POST | `/api/claims/:id/safet-reason` | Supervisor/Admin | Changes the reason and sub-reason of a one-item Amazon claim until it is filed. Scoped, audited. |
| POST | `/api/claims/unified-create` | Yes | Phone and console claim submission: attaches the claim to a saved bench scan in the caller's accounts, queues automation, and synchronizes the Return Register ticket ID. Never creates a scan. |
| POST | `/api/automation/agent/register` | Admin/Supervisor | Enrolls one Server PC and returns its API key once. |
| POST | `/api/automation/agent/heartbeat` | Agent key | Reports online, busy, or offline state, with the desktop's `currentTaskInfo` (version, panels, last error). |
| GET | `/api/automation/agents` | Supervisor/Admin | Every enrolled desktop with its `currentTaskInfo` and `active` (the one desktop allowed to file now). A user without every account sees only the panels, and the current job, of their own marketplaces. |
| GET | `/api/automation/agent/poll` | Agent key | Leases the oldest eligible job of a marketplace named in `CLAIM_AUTOMATION_MARKETPLACES` (default `meesho`; `meesho,flipkart` in production since 2026-12-08) for this Server PC, only when it is the active filing desktop (one files at a time). Eligible claims are `ready_for_claim`, `processing`, `reclaim` or `escalated`; `submitting` is reached only through an approved lease (`FOR UPDATE SKIP LOCKED`). Optional `skipMarketplaces` (comma-separated names, for example `Meesho,Myntra VB`): queued jobs for those marketplaces are not leased and keep their attempts; approved jobs still lease. The desktop sends the panels that are held or cooling down. |
| GET | `/api/automation/follow-ups/due` | Agent key | Leases the next due ticket follow-up for this Server PC, only when it is the active filing desktop. |
| POST | `/api/automation/follow-ups/:id/result` | Agent key | Records one ticket check and reschedules or stops it. |
| GET | `/api/automation/tracking-backup` | Agent key | The desktop's claim-tracking backup: `{ activeFollowUpIds, entries, error }`, the follow-ups still tracked in the agent's scope and the Firebase copies of every follow-up in that scope, by follow-up id (`entries` null with `error` when Firebase could not be read). Active desktop only (409 otherwise). |
| PUT | `/api/automation/tracking-backup/:followUpId` | Agent key | Writes one ticket's tracking entry to Firebase at `claim-tracking/<marketplace>/<account>/<claim id>`, the path taken from the follow-up row; `{ written: false }` when the server no longer tracks it; 404 outside the agent's scope; at most 32,000 bytes. |
| DELETE | `/api/automation/tracking-backup/:followUpId` | Agent key | Deletes one ticket's Firebase copy (404 outside the agent's scope). The server makes every Firebase call with its own service account; no Firebase token reaches the PC (`server/tracking-backup.ts`). |
| GET | `/api/automation/claim-agent/pending` | Agent key | Ticket readings with no claim agent decision yet, with their memory, the budget and today's spend. Empty `tickets` for a desktop that is not the active one. |
| POST | `/api/automation/claim-agent/decisions` | Agent key | Stores one claim agent decision the desktop made, with its model calls. |
| GET | `/api/automation/follow-ups` | Signed-in user | Ticket follow-ups for the dashboard, scoped to the account. |
| GET | `/api/app/latest` | No | Version metadata and changelog for Android app in-app updates (`AppUpdater.kt`). Picks the newest `v1.0.*` GitHub release itself. |
| GET | `/download/return-scan.apk` | No | Streams the latest signed Android APK binary for warehouse scanners; redirects to the tag-specific GitHub asset. |
| POST | `/api/admin/product-master/import/start` | Admin | Stages product master import in memory and returns batch progress plan. |
| POST | `/api/admin/product-master/import/batch` | Admin | Commits up to 500 rows of staged product master per transaction with progress indicator. |
| POST | `/api/admin/product-master/import/cancel` | Admin | Cancels and clears a staged product master import. |
| POST | `/api/admin/product-master/import` | Admin | Replaces the whole product master from one file, for a chosen marketplace. Needs `confirm`. |
| GET | `/api/automation/agent/jobs` | Agent key | Job list for the calling agent. |
| GET | `/api/automation/jobs` | Yes | Automation jobs in the user's account scope (dashboard queue), each with `claimStatus` and `leaseExpiresAt`. `?claimId=` returns only that claim's jobs; `search` matches order, AWB, title and ticket ID, never the claim id. |
| GET | `/api/automation/jobs/:id/media/:mediaId` | Agent key | Streams one evidence file of a job this agent leased; the file must belong to the job's claim. |
| POST | `/api/automation/jobs/:id/approve` | Supervisor/Admin | Approves a prepared job for submission (records the submitting authorization) and gives it fresh attempts. |
| POST | `/api/automation/jobs/:id/retry` | Supervisor/Admin | Re-queues a failed, parked or prepared job with fresh attempts, and makes its claim ready again; a prepared claim is prepared again and still needs approval. 409 when the claim was already filed, the job is submitting or completed, or the claim has a newer job. |
| POST | `/api/automation/jobs/:id/manual-resolve` | Supervisor/Admin | Operator override path, separate from automatic submission. |
| GET | `/api/automation/credentials` | Yes | Marketplace credentials for the user's accounts (usernames masked), with `updatedAt`, when the row last changed. |
| GET | `/api/automation/portal-login-secret` | Admin | Decrypts one stored portal login (`?account=`) for the setup flow and for the desktop's Show saved login dialog (engine `GET /api/portal-logins/secret`, which calls it with the operator's own sign-in). 404 when none is saved. |
| POST | `/api/admin/automation/credentials` | Admin | Creates or updates a marketplace credential (needs `AUTOMATION_SECRET_KEY`); 404 for an `id` that does not exist. Every save is audited as `claim.credential_saved` (entity `marketplace_credential`, actor the signed-in Admin) with `{ accountName, created, changes, usernameChanged, passwordChanged }`: `changes` holds `{ from, to }` for each of `accountName`, `marketplaceId`, `portalUrl`, `automationMode`, `requireApprovalBeforeSubmit` and `autoPrepare` that changed (every set value, from `null`, on a new account); the login ID and password are recorded only as changed or not, never a value. |
| GET | `/api/claims/return-lookup` | Yes | Finds the return for a claim by AWB, packet or order: active lookup rows or saved scans only, exact matches first (`exactMatch: false` marks a partial match). `templates` holds only the one template a claim for that marketplace will use (active fields only), or is empty when claims for it are not supported yet (Amazon). |
| GET | `/api/claims/export` | Yes | Scoped claim reconciliation rows as CSV/XLSX (same 50,000-row cap). |
| GET | `/api/payment/status` | Yes | Payment sync status. |
| GET | `/api/payment/runs` | Yes | Past payment sync runs. |
| POST | `/api/payment/sync` | Admin | Syncs sales amounts onto scan/expected items (one-way; never writes claim payouts). |
| GET | `/api/returns/tracking` | Yes | Return-tracking records for the user's accounts. |
| GET | `/api/returns/tracking/summary` | Yes | Tracking summary figures. |
| POST | `/api/returns/tracking/claim` | Yes | Saves an SPF draft for `trackingRecordId`. With `ticketNumber` and optional `filedOn` (YYYY-MM-DD) it records a claim already filed on Myntra, draft and ticket in one transaction. A ticket the data does not fit answers 409 with `confirmable: true`; the same call with `confirmed: true` saves it. |
| POST | `/api/returns/tracking/claims/:id/submit` | Yes | Records the Myntra SPF ticket of a draft (`ticketNumber`, optional `filedOn`, `confirmed` as above) and starts its ticket checks. |
| POST | `/api/returns/tracking/:id/not-at-bench` | Yes | A person checked that an unconfirmed bench scan is not this return, so it can be claimed. Audited. |
| GET | `/api/returns/tracking/uploads` | Yes | Committed tracking reports for the user's accounts (newest first, month chosen at upload) and the months from the rollout to today. |
| GET | `/api/returns/tracking/marketplace-guides` | Yes | Per account: the claim guide for its marketplace and the live claim coverage (`claimed`, `trackedOnly`, `undecided`). |
| GET | `/api/returns/tracking/policy-scopes` | Admin | Every account, model and warehouse in the reports with its claim decision (`active` true, false or null). |
| POST | `/api/returns/tracking/policy-scopes` | Admin | Switches SPF claims on or off for one account, model and warehouse. Audited. |
| GET | `/api/returns/tracking/export` | Yes | Tracking rows as CSV/XLSX. |
| GET | `/api/returns/tracking/delivered-snapshot` | Yes | Delivered returns as counts by account, month, return type and model (same filters as the list). No rows. |
| POST | `/api/returns/tracking/imports` | Yes | AJIO or Flipkart `.xlsx` (`file`, `marketplaceId`, `reportMonth`, optional `exportAt`). Answers 202 with `job`; the file is read in the background and nothing is saved yet. |
| GET | `/api/returns/tracking/imports`, `/imports/:jobId` | Yes | Import jobs of the user's accounts: status, progress, preview, result. |
| POST | `/api/returns/tracking/imports/:jobId/commit`, `/cancel`, `/retry` | Yes | Saves a ready preview, cancels, or retries a failed job. |
| POST | `/api/returns/tracking/imports/:jobId/confirm-seller` | Admin | Confirms once that the file's AJIO POB ID is this account. Audited. |
| GET, POST | `/api/returns/tracking/seller-accounts`, `/seller-accounts/:id` | Admin | Confirmed seller IDs; `active` false switches one off. Audited. |
| POST | `/api/returns/tracking/claims/:id/pending` | Yes | AJIO or Flipkart: records a submission `reference` while there is no ticket. |
| POST | `/api/returns/tracking/:id/portal-status` | Yes | AJIO or Flipkart: records the `status` a person saw on the portal. Audited. |

Removed: `GET /api/returns`, `GET /api/returns/export` and `PATCH /api/returns/:id/ticket`. Use `/api/register`, `/api/register/export` and `/api/tickets/:id/status`.

Any other path under `/api` returns Express's default 404 response. Paths outside `/api` return the web app, when the built `dist/` folder exists.

## Health and sign-in

`GET /api/health` returns HTTP 200 when the database is connected:

```json
{ "ok": true, "database": "connected", "name": "<database name>", "evidenceStorage": true }
```

`evidenceStorage` is `false` when the server has no usable Firebase service account: every evidence upload from the phone then answers 503 and stays queued on the phone. It is a yes or no only and never shows the credential.

It returns HTTP 503 with `{ "ok": false, "database": "disconnected", "message": "<reason>" }` otherwise. The name of the database is shown to anyone who calls this route.

`GET /api/catalog-image?url=<encoded link>` returns the image bytes for a link this app already stored. The link must be http or https, and the host must not be a private address. Flipkart links on `img.fkcdn.com` whose path starts with `/image/` are fetched at 416 pixels. A Shopify link on `cdn.shopify.com` is fetched with `width=480` when it has no width yet. The bytes are cached in the machine temp folder. A second request for the same link does not call the marketplace again. The route is not a general image proxy: a link that is not in `product_master.image_url`, `skus.image_url`, or `sku_catalog.image_url` returns 404. Do not log the `url` query.

`POST /api/auth/login` takes the email (or the login alias) and the password:

```json
{ "email": "<email>", "password": "<password>" }
```

It returns:

```json
{
  "token": "<64 hex characters>",
  "user": { "id": 1, "initials": "...", "name": "...", "email": "...", "role": "Admin", "sidebarLabel": "...", "assignedMarketplaces": "All marketplaces", "scansToday": "0", "status": "Active", "lastActive": "..." },
  "claimsBadge": "<count of claim tickets not yet approved or rejected, for the user's accounts>",
  "headerDate": "<date label>"
}
```

`GET /api/auth/me` returns `{ "user", "claimsBadge", "headerDate" }` for the signed-in user. `POST /api/auth/logout` returns `{ "ok": true }`.

`assignedMarketplaces` is `All marketplaces` when the user has the all-accounts flag, otherwise the names of the assigned accounts.

## Accounts

`GET /api/accounts` returns the accounts the signed-in user may use, in the order the screens show them:

```json
{ "accounts": [{ "id": 5, "name": "Myntra EJ" }, { "id": 6, "name": "Myntra VB" }] }
```

The scan, upload and register screens fill their account lists from this route. A user with no assignment gets `{ "accounts": [] }`.

## Overview and claims

`GET /api/dashboard` returns the overview figures, counted from the scans of the user's accounts on each request:

```json
{
  "stats": [
    { "label": "Returns received", "value": "12", "delta": "3 scanned today", "icon": "box", "tone": "blue" },
    { "label": "Issue returns", "value": "4", "delta": "1 issues today", "icon": "alert", "tone": "orange" },
    { "label": "Claims raised", "value": "2", "delta": "1 open", "icon": "claim", "tone": "purple" },
    { "label": "Clear rate", "value": "66.7%", "delta": "Clear returns out of all scans", "icon": "check", "tone": "green" }
  ],
  "dailyAvg": "1.7",
  "chartBars": [{ "weekday": "Sat", "d": "4", "received": 2, "issues": 1, "v": 40, "i": 20 }],
  "reasons": [{ "name": "Damaged product", "count": "3", "width": 100 }],
  "marketIssues": { "total": "4", "subtitle": "4 issue returns across the accounts you can see", "slices": [{ "name": "Myntra EJ", "count": "4", "pct": "100.0%", "share": 100 }] },
  "skus": [{ "sku": "SYN-SKU-1", "name": "SYN product", "issues": "2", "rate": "50.0%" }],
  "recent": [{ "id": "SYN-AWB-1", "order": "SYN-ORDER-1", "sku": "SYN-SKU-1", "market": "Myntra EJ", "courier": "SYN-COURIER", "type": "Customer Return", "issue": "No issue", "ticket": "", "status": "Clear", "time": "10:31 AM" }]
}
```

`chartBars` covers the last seven IST days, oldest first. `weekday` is the day name, `d` is the day of the month, and `received` and `issues` are the counts. `v` and `i` are those counts as percentages of the busiest day, used only to draw the bars. A day with no scans is zero, not a minimum bar. `share` on each marketplace slice is the percentage used to draw the ring. `dailyAvg` is the seven-day total divided by seven. `recent` has the four latest scans, with the first ticket of each scan. The `recent` rows use the field names shown above, not the register's.

`GET /api/claims` returns `{ "stats", "total", "slices", "rows" }`. Submitted claims are not counted as approved or paid. The lifecycle is `pending_evidence`, `ready_for_claim`, `waiting_for_approval`, `processing`, `submitted`, `under_review`, `approved`, `rejected`, `reconciled`, `paid`, `reclaim`, `escalated`, `failed`, and `manual_action_required`.

### Claim management & evidence

Claim management links immutably to a verified `receipt_scans` row and does not modify received quantities.

- `POST /api/claims`: accepts `receiptScanId`, `claimReason`, `claimTitle`, `claimDescription`, `remarks`, and `claimTemplateId`. One claim per scan. Each marketplace uses one active template with at least one active required field (Amazon uses `Standard Claim Template` 5-slot defaults seeded additively in `server/schema-claim-automation.sql`). A `claimTemplateId` that does not qualify falls back to the marketplace's active template, returning `422` only if no template qualifies.
- `GET /api/claims/return-lookup`: takes `query` (or `search`, `awb`, `orderId`, at least 3 chars) and optional `marketplaceId`. Account-scoped. Returns TAT dates (`tatDays`, `dueDate`, `daysRemaining`, `overdue`), line items, active `templates`, tailored `standardReasons`, and `existingClaim` (including `description`, `issueCode`, `packetState`, `packetId`, `mediaCountsByField`, and `evidenceComplete`). Returns `404` when no return matches in scope.
- `GET /api/claims/:id`: returns `{ claim, media, statusHistory }`. `claim` includes `totalPrice` (merchandise value), `trackingId`, `orderId`, `claimReason`, `status`, and linked `scan`. `media` contains uploaded photos and video entries.
- `GET /api/claims/:id/media/:mediaId`: securely streams evidence files inline with MIME type (`image/jpeg`, `image/png`, `video/mp4`) and session/bearer authentication, allowing direct browser `<img>` rendering and `<video controls>` HTML5 streaming. Every answer carries `Accept-Ranges: bytes`. One `Range: bytes=…` header is passed to storage and answered `206` with `Content-Range` (so the video player can seek), or `416` when it starts past the end; any other Range form gets the whole file (`200`). The bytes are piped from storage, never buffered, and a storage read that stalls for 60 seconds is cut off.
- `POST /api/claims/:id/media/upload`: multipart with `fieldKey`, optional `capturedAt` and one `file`. The file is written to a private temp folder while its SHA-256 is computed, so server memory stays at a few buffers whatever its size; the temp file is removed after the request. A request whose `Content-Length` already exceeds 100 MB is refused with `413` before its body is read, and a streamed file that passes 100 MB is cut off with the same `413` (`Evidence files can be up to 100 MB.`). The stored content type and file extension come from the file's first bytes (`server/evidence-format.ts`: JPEG `.jpg`, PNG `.png`, WebP `.webp`, PDF `.pdf`, MP4 `.mp4`, QuickTime `.mov`, WebM `.webm`), not from the client's name or type, so a photo sent as `application/octet-stream` or named `.png` is stored and served as the JPEG it is; HEIC/HEIF/AVIF photos and unknown bytes keep the client's own name and type. The signature check then refuses them for an image or document field, but a video field accepts any file with an `ftyp` box (this check predates the format rule and is unchanged), so a HEIC photo sent to a video field is stored as sent. The field's own `max_file_size_mb`, the duplicate check and the file-signature check run before anything is sent to storage. The file then goes to Firebase with a resumable upload in 8 MiB chunks: every storage call has a 60-second deadline, and a dropped or timed-out chunk resumes from what storage already holds (up to 4 retries).
- `POST /api/claims/unified-create`: phone and console submission endpoint. A claim always attaches to a saved bench scan in the caller's accounts; this route never creates a receipt scan and never records received or verified quantities. Send the saved scan's id as `scanId` (`receiptScanId` is the older name and still accepted). A body with neither (APKs already in the field) is matched to the saved scan by its first non-empty key (`awb`, else `subOrderId`, else `orderId`; only that key is tried) using the bench's exact rules; a partial match never binds. No saved scan returns 409 `{ error, code: "bench_scan_required" }` (save the bench scan first); two saved scans for one key return 409 `code: "scan_ambiguous"`. `expectedReturnId` is ignored. Also accepts `claimReason`, `claimTitle`, `claimDescription`, `claimContent`, `marketplaceIssueCode`, `claimTemplateId`, `packetState`, `packetId`, `subOrderId`, `awb`, `customerName`, `totalPrice`, `shippedDate`, `sku`, and `missingAmount`. An Amazon claim also carries its SAFE-T details (`server/amazon-safet.ts`, 1.3.86): for `damaged_return` / `used_product` the body sends `safetSubReason` (one of Amazon's six damage options `ADMGD-a`…`ADMGD-f`) and `observedCondition` (≤300 characters); a wrong value answers 400 and writes nothing, and a body without them keeps what is stored. For `missing_items` the server itself takes the bench scan's missing parts, each at its price under Admin → Missing-item sub-issues times its quantity (owner, 2026-12-12), and files them under `MSNG-a` with the basis "the price per part set for these components"; the body's `missingAmount` is not used for them. A damaged, used or missing-part Amazon claim without its details (or with a part that has no Admin price) is never `ready_for_claim`: its `missingEvidence` names what is missing (`Amazon damage option`, `Observed condition`, `Missing parts on the bench scan`, `Admin price per part`), `GET /api/claims/return-lookup` returns the same parts, amount and `problem` as `safetMissing` for an Amazon return, and the job bundle sends the details as `claim.safeT`. When a claim already exists for `receiptScanId`, routes through `updateExistingClaimForSubmission()` (`409` when the issue, title or description changes while an automation worker holds a live lease, or after the claim is `submitted` / `under_review` / `escalated` / `approved` / `rejected` / `reconciled` / `paid` / `completed` with a ticket ID; the same claim sent again unchanged in one of those states answers `201` with `jobId: null`, keeps its register ticket and status, and queues nothing; otherwise updates issue/title/description, syncs `receipt_scan_issues`, sets pre-submission claims with complete evidence to `ready_for_claim`, and resets eligible automation jobs to `queued`). For a claim not filed yet it calls `syncClaimTicketToRegister()` with a `CLM-<id>` Draft ticket, which never replaces a marketplace ticket: a claim in `reclaim` is queued and keeps its old ticket until the new one is filed. `ticketCode` is the register's ticket, or `CLM-<id>` when it has none. Publishes `claim.updated` on `/api/live`, returning HTTP `201` `{ claim, jobId, ticketCode, updated, updatedIssue, requeued }`. Evidence files are NOT part of this body: each file is uploaded separately to `POST /api/claims/:id/media/upload`.
- `GET /api/app/latest` & `GET /api/app/download`: unauthenticated mobile OTA endpoints serving the newest signed `v1.0.*` APK manifest (`versionCode`, `versionName`, `minRequiredVersionCode`, `sha256`, `sizeBytes`, `downloadUrl`, `publishedAt`, falling back to `data/return-scan-release.json` / `DEFAULT_RELEASE`).
- `GET /api/claims/queue`: accepts lifecycle, search, marketplace, `dateFrom`, and `dateTo` filters, plus `tab`: `open` (not filed yet: `pending_evidence`, `ready_for_claim`, `waiting_for_approval`, `processing`, `failed`, `manual_action_required`), `submitted` (filed, ticket tracked: `submitted`, `under_review`, `escalated`, `reclaim`), `approved` (`approved`, `reconciled`, `paid`) or `rejected`. No `tab` lists every claim. `tabCounts` is `{ all, open, submitted, approved, rejected }` under every filter except the tab and status (`CLAIM_QUEUE_TAB_STATUSES` in `server/claims-service.ts`). Each row has `mediaCount` (active files) and `purgedCount` (files deleted after filing).
- `GET /api/claims/analytics`: query `from`, `to` (yyyy-mm-dd, default this month to today in India), optional `marketplaceId` and `months` (6 or 12, default 6). Account-scoped (a marketplace outside the caller's accounts counts nothing). A claim counts on the India date it was raised; its outcome is as of now, in the four queue tabs: `open` (not filed), `submitted` (filed, awaiting the marketplace), `approved`, `rejected`. Register tickets from before the claims table count on their scan date (`Draft` as open, `Raised`/`Review` as submitted). The comparison period: a range starting on the 1st is compared with the same run of whole months just before (1-5 Dec against 1-5 Nov; Jun-Nov against Dec-May), any other range with the same number of days just before it. Returns `{ range: { from, to, previousFrom, previousTo }, marketplaceId, current, previous, months[], marketplaces[] }`, each metric set `{ raised, open, submitted, approved, rejected, approvalRate (approved/(approved+rejected) %, null when nothing is decided), claimValue, approvedValue, recoveredValue }`; `months` is zero-filled, oldest first, ending with the month of `to`; each marketplace row adds `previousRaised`. It also returns `statement[]` (one row per month and marketplace inside `from`..`to`: `filed`, `approved`, `rejected`, `received` and their `…Value`, each counted on the India date it happened, from `claim_status_history`, so a decision stays counted after the claim is escalated or reclaimed; `received` is claims marked `paid`, on the payout date), `unpaid` `{ count, value, withoutAmount }` (approved in the period but not marked paid, and approved with no amount) and `rejectionReasons[]` `{ reason, count, value, named, example }` for claims rejected in the period (`server/claim-rejections.ts`; named reasons first), `rejectedClaims[]` (those claims with `reason`, `department`, `resolved`, `note`) and `departments[]` `{ department, count, value, open, resolved, reasons[] }`. The department is the default for the reason unless a person set one with `PATCH /api/claims/mistakes` (kept in `claim_mistake_reviews`, audited `claim.mistake_reviewed`, 404 outside the account scope); a claim rejected again after it was resolved reads as not resolved. Bad dates, a backwards range or one over three years answer 400. `/export` takes the same query and returns `claims-summary-<from>-to-<to>.xlsx`.
- `GET /api/claims/:id/media/zip`: scoped like the claim (404 outside the caller's accounts, or when the claim has no active evidence; 503 when storage is not configured). Streams `claim-<id>-<awb>-evidence.zip` with entries named `<n>-<fieldKey>.<ext>`, deflated as they arrive with data descriptors; nothing is buffered. A file storage no longer has is left out; an error after the first byte cuts the download short.
- Evidence purge after filing (`purgeFiledClaimEvidence` in `server/claims-service.ts`): once a claim is filed (`submitted`, `under_review`, `escalated`, `approved`, `rejected`, `reconciled`, `paid`) its evidence files are deleted from Firebase Storage; an Ajio claim keeps them until `approved`, `reconciled` or `paid`, and a claim in `reclaim` keeps them until it is filed again. Only claims first filed at or after 2026-12-04 15:20:50 UTC (1.3.38, `EVIDENCE_PURGE_FILED_FROM`) are purged: the filing time is the earliest `submitted`, `under_review`, `approved`, `reconciled` or `paid` in `claim_status_history` (a claim can be `rejected` or `escalated` without ever being filed), and a claim filed earlier, or with no filing on record, keeps its files whatever later status change or ticket reading runs the purge. It runs after `PATCH /status`, `POST /manual-resolve`, `/track-ticket`, `/teach-status`, the engine's `POST /api/automation/jobs/:id/complete` and `/follow-ups/:id/result`, and `POST /api/automation/jobs/:id/manual-resolve`. The `claim_media` rows stay (`is_active = false`, `purged_at` set) and the purge is audited as `claim.media_purged`. A file storage could not delete stays active and is retried at the claim's next status change. A purge failure never fails the request.
- `POST /api/claims/:id/manual-resolve` (Supervisor/Admin): body `{ marketplaceClaimId }`, 1 to 100 characters. Records a claim filed by hand: the job is completed with that ticket, the claim moves to `submitted`, and its ticket follow-up starts. On a Flipkart claim a 20 to 25 digit SPF Claim ID is refused with 400 (the ticket is the Incident ID, `IN` + 20 digits); `POST /api/automation/jobs/:id/manual-resolve` refuses it the same way. The console offers it on every unfiled claim except `processing` (the bot is filing it).
- `GET /api/claims/export?format=csv|xlsx`: exports the same scoped and filtered reconciliation rows, up to 50,000 rows. Larger results return 413 and must be narrowed with date or marketplace filters.
- `PATCH /api/claims/:id/status`: records lifecycle transitions plus the transition reason and, where applicable, approved amount, paid amount, payout reference, and payout date.
- `GET /api/claims/:id` also returns `claim.followUp`: `{ isActive, stage, stopReason, marketplaceClaimId, lastCheckedAt, nextCheckAt, statusAtLastCheck, lastStatusText }`, or `null` when the claim has no ticket follow-up. It is read inside the caller's account scope. `lastStatusText` is the portal's own words from the newest status read; `statusAtLastCheck` is its normalized key (`unknown` when the wording rules could not decide).
- `GET /api/claims/:id` also returns `claim.agentDecision`: the claim agent's latest decision for the ticket (docs/CLAIM-AGENT.md), `{ action, decidedBy, rationale, draftText, missing, statusText, provider, model, costUsd, outcome, createdAt }`, or `null`. `action` is `wait`, `reply`, `appeal`, `operator` or `close`; `decidedBy` is `rules` or `model`; `draftText` is empty unless a reply or appeal was drafted. Read inside the caller's account scope. The agent never sends a draft.
- `GET /api/admin/claim-agent` (Admin): `{ budget: { dailyUsd, monthlyUsd, spent: { day, month } }, last7Days: { <action>: count }, lastDecisionAt }`. Spend is estimated USD from `ai_provider_usage`, India time. The agent runs in the desktop engine with its model keys on that PC, so the models it calls are in the desktop log and AI Center.
- `POST /api/claims/:id/track-ticket` (Supervisor/Admin): body `{ ticketId }`, 6 to 25 digits (400 otherwise; Myntra SPF tickets have 7-8 digits, Flipkart SPF Claim IDs 20-25). A Flipkart claim's ticket is its Incident ID (`IN` + 20 digits), which this digits-only check refuses: a claim filed by hand is recorded with `manual-resolve`, and a stored Claim ID is corrected with `flipkart-incident`. The claim must be in the caller's scope (404) and `submitted`, `under_review`, `escalated` or `reclaim` (409: approved, rejected, paid and reconciled are final). Creates the claim's follow-up, or re-arms an existing one the way a completed filing does (scheduled, active, counters reset, the new ticket number), due at the engine's next poll. Audited as `claim.track_ticket`. Returns `{ ok, claimId, followUpId, marketplaceId, marketplaceClaimId }` and publishes `claim.updated`. At server start, `enrollUntrackedClaims` does the same once for every open claim with no follow-up whose ticket number is on its newest job, or in its remarks (`Marketplace Claim ID: <digits>`) or description (`manually filed claim ticket <digits>`); it never touches an existing follow-up, a stopped one included, and audits the run as `claim.follow_up_enroll`.
- `POST /api/claims/:id/teach-status` (Supervisor/Admin): body `{ verdict }`, one of `approved`, `rejected`, `under_review` (400 otherwise). Needs the claim's follow-up `lastStatusText` (409 when there is none, or when it has fewer than 6 words with a letter once numbers and `SYN-` ids are dropped). The claim moves through the same path as `PATCH /api/claims/:id/status` (transition rules, history, audit; a refused move is that 409 and nothing is learned; a verdict equal to the current status changes nothing). The normalized text (lower case, numbers as `#`, at most 400 characters) is then saved in `claim_status_phrases` for the claim's marketplace; `approved` and `rejected` stop the follow-up as `ticket_resolved`, `under_review` leaves it scheduled. Audited as `claim.teach_status`. Returns `{ ok, claimId, marketplaceId, verdict, phrase, statusChanged }`. A later check whose reading is `unknown` or `under_review` and whose normalized text equals an active phrase takes the phrase's verdict, still through the forward-only claim rules, and its history says a taught phrase decided it.

### Desktop claim automation

The Windows claim bot (Electron, `npm run desktop`) uses these agent routes. It does not open the scan screen.

- `POST /api/automation/agent/register`: Admin/Supervisor enrollment. The client supplies its generated UUID; the returned API key is stored in the Windows user-data directory.
- `POST /api/automation/agent/heartbeat`: agent UUID plus API key; marks the bot online, busy, or offline.
- `GET /api/automation/agents` (Supervisor/Admin): `{ agents: [{ id, agentUuid, agentName, hostname, platform, version, status, lastHeartbeatAt, currentTaskInfo, isAuthorized, active }] }`. `status` reads `offline` once the last heartbeat is older than 90 seconds. `currentTaskInfo` is what the desktop sent with its last heartbeat: `{ status, version, activeJobId?, marketplace?, panels: [{ key, name, automated, state, reloginRequired, sessionSavedAt, sessionCheckedAt?, sessionValid?, lastResult, lastResultAt, consecutiveErrors }], lastError?: { message, at } }`. `sessionSavedAt` is null when there is no saved session or the last check found it signed out. `sessionCheckedAt` (ISO time) and `sessionValid` (true signed in, false signed out, null never checked) come from the desktop's last real check of that panel's session (desktop 1.3.64; older desktops send neither, and the web reads that as not checked). The server passes panel objects through unchanged. For a user without every account, `panels` keeps only their marketplaces (matched by panel `name`), and `marketplace` and `activeJobId` are left out unless that marketplace is theirs. `active` is the desktop allowed to file now (below); when no desktop qualifies, every live authorized one shows `active: true`, because the first of them to poll becomes the active one.
- One desktop files at a time. The active desktop is the authorized one that holds a live job lease, or whose status is not `offline` and whose last heartbeat is under 90 seconds old, and that leased a job most recently (`claim_automation_jobs.started_at`); one holding a live lease ranks first. When none qualifies, the desktop that asks becomes active by leasing. Every job lease (agent/poll) runs under one transaction-level advisory lock (`pg_advisory_xact_lock(hashtext('claim_automation_filing'))`), so two desktops cannot both find no active desktop and lease at once; ticket-check leases (follow-ups/due) take no lock and do not count toward the active desktop. Another desktop takes over once the active one holds no live job lease and has stopped sending heartbeats for 90 seconds or reports `offline`. A paused desktop that reports `offline` mid-job stays active until that job ends; one that crashed mid-job stays active until its 15-minute lease expires and a poll returns the job to the queue. A desktop that is not the active one gets `{ hasJob: false, job: null }` from poll, `{ hasFollowUp: false, followUp: null }` from follow-ups/due and empty `tickets` from claim-agent/pending; the response shapes do not change.
- `GET /api/automation/agent/poll`: atomically leases the oldest queued or approved job of a marketplace in `CLAIM_AUTOMATION_MARKETPLACES`. Expired leases retry up to the configured maximum; each recovery appends an `error` entry to the job log with its reason. Queued jobs for marketplaces named in `skipMarketplaces` (a held or cooling-down desktop panel) are left queued without spending an attempt. Lease recovery and the queue backfill run on every poll, from the active desktop or not.
- `GET /api/automation/jobs/:id/bundle`: returns the claim, portal login, and evidence list for that job.
- `GET /api/automation/jobs/:id/media/:mediaId` (agent key): streams one evidence file the same way as `GET /api/claims/:id/media/:mediaId` (Range/206). 401 without a valid agent key; 404 when the job is not leased by this agent or the file is not an active file of the job's claim inside the agent's scope; 503 when evidence storage is not configured. The desktop tries this route first and falls back to the operator route on 404 or 405 (an older server).
- Job log entries are `{ timestamp, level, message }`. `level` is `error` for a progress report of `failed` or `manual_intervention_required`, `warn` for `not_eligible`, and `info` otherwise. `GET /api/automation/jobs` rows also carry `claimStatus` (the claim's lifecycle status) and `leaseExpiresAt` (ISO time, or `null` when no lease is held).
- `POST /api/automation/jobs/:id/approve` resets the job's attempts to 0 and clears `next_retry_at`, so a job that used up its attempts can still be filed once approved. Editing a claim (`unified-create` on an existing claim) that re-queues a `prepared` or `approved` job also resets its attempts.
- `POST /api/claims/:id/packet-state` (Supervisor/Admin): body `{ packetState: "Intact" | "Tampered" }` (any letter case). Records the Meesho parcel condition the phone left `Unknown` in `claims.packet_state_snapshot`, the column the job bundle sends the desktop. 400 for `Unknown` or any other value, 404 outside the caller's accounts, 409 for a claim that is not Meesho. Audited as `claim.packet_state_set` with `{ from, to }`, publishes `claim.updated`, answers `{ ok: true, packetState }`.
- `POST /api/claims/:id/flipkart-incident` (Supervisor/Admin): body `{ incidentId }`, Flipkart's Incident ID from the claim conversation, `IN` followed by 20 digits (400 otherwise). A Flipkart claim's ticket is the Incident ID; the SPF Claim ID (20 to 25 digits) is never the ticket. The claim's stored ticket is its follow-up's `marketplace_claim_id`, else its newest completed job's, else its Return Register ticket (a `CLM-` placeholder counts as none). It is replaced only when it is a Claim ID and the Incident ID was posted in the Claim ID's minute or the next one (the Incident ID's digits 1-10, YYMMDDHHMM, against the Claim ID's digits 3-12; a guard only, never used to build an ID): on every job and follow-up of the claim that holds it (the job log keeps the Claim ID as information) and on the Return Register ticket through `syncClaimTicketToRegister`, its status kept. 404 outside the caller's accounts, 409 for a claim that is not Flipkart, 409 for a claim with no ticket yet (a `CLM-` placeholder included; record it with manual-resolve, which files and tracks it), and 409 with `{ from, to }` when another ticket is stored (a different Incident ID, in any letter case, on the follow-up, job or Return Register, or a Claim ID from another minute), which is never overwritten. The same Incident ID again changes nothing. Audited as `claim.ticket_corrected` with `{ from, to, source: "operator" }`, publishes `claim.updated` when it changed, answers `{ ok: true, from, to, changed }`.
- `POST /api/claims/:id/safet-items` (Supervisor/Admin): body `{ items: [{ asin, issueCode, quantity, claimId? }] }` for an Amazon claim whose bench scan has two or more ASINs (`GET /api/claims/:id` lists them as `safetItems`). `issueCode` is `wrong_return`, `item_not_received`, the claim's own `damaged_return`, `used_product` or `missing_items` (one item only), or `""` to claim nothing for that item. A SAFE-T Claim ID already stored stays when `claimId` is blank, and its item cannot be dropped or changed. 400 for an item that is not on the return, a quantity above what was expected, or nothing chosen; 404 outside the caller's accounts; 409 for another marketplace or a one-item return, a filed claim, or while the desktop holds the job. Audited as `claim.safet_items_set`. When the claim's job is held without having pressed Submit and its evidence is complete, it is queued again; answers `{ ok: true, queued }`. The job bundle carries `claim.safeTItems`, and the desktop reports each filed item on `POST /api/automation/jobs/:id/progress` as `safetItem: { asin, claimId }`.
- `POST /api/claims/:id/safet-reason` (Supervisor/Admin): body `{ subReason, observedCondition? }` for an Amazon claim whose bench scan is one item (`GET /api/claims/:id` gives the current value and the choices as `safeTReason`). `subReason` is one of Amazon's 12 `NOCOT`, `ADMGD` and `MSNG` values; a damage or used option (`ADMGD-*`) needs `observedCondition` of 300 characters or fewer. It sets the claim's issue code, label and reason; `MSNG-a` takes the bench scan's parts at their Admin prices. 400 for another value, 404 outside the caller's accounts, 409 for another marketplace, a return of two or more items, a filed claim, while the desktop holds the job, or after Submit was pressed. Audited as `claim.safet_reason_set`. A held job with complete evidence is queued again; answers `{ ok: true, queued }`. Amazon has no wrong-barcode reason, so `wrong_barcode_rto` is stored as `wrong_return`. For Amazon, two claims of one order are duplicates only when their returns share an ASIN, and the job bundle carries the other items' SAFE-T Claim IDs as `claim.otherItemClaimIds`.
- `POST /api/automation/tasks` (agent key): returns the open operator task of the same kind and marketplace (and claim, when one is given) instead of creating a second one.
- `POST /api/automation/jobs/:id/progress`: reports a stage such as prepared or manual action. Stage `not_eligible` (the marketplace refused the order) sets the claim to `manual_action_required` with the refusal text as a remark and clears any stale marketplace ticket id and completion time on the job. With checkpoint `refused_by_policy` (Meesho's packaging policy after Submit, and no ticket on My Tickets) it sets the claim to `rejected` instead, with the same text as the status reason, the remark (`Rejected: …`) and the register ticket's rejection reason. The evidence is kept, and **Reclaim** sends the claim again.
- `POST /api/automation/jobs/:id/complete`: stores the marketplace ticket id and marks the job completed, and creates the ticket follow-up that starts the 2-day status checks. Verifies the lease holder, lease liveness and the `submitting` stage atomically; replaying the same ticket id is idempotent, a different ticket or a claimed outcome is rejected. Optional `notes` (for example `Flipkart Claim ID <id>`) are added to the job log. A Flipkart ticket is the Incident ID; a Flipkart completion with a 20 to 25 digit Claim ID (an older desktop) is still recorded, its follow-up is made due at once and the job log says the Incident ID is pending.
- `GET /api/automation/follow-ups/due`: leases a due active follow-up, one marketplace at a time (marketplace name, then account, then the oldest due first, 1.3.92), scoped to the accounts the enrolling user may see. Reading a ticket has no external side effect, so an expired lease is simply returned to the queue. The lease carries the claim's `trackingId` (from 1.3.51): Flipkart's SPF search cannot find an `IN…` Incident ID, so the desktop reads such a ticket by its tracking ID. It also carries `subOrderId` (`claims.sub_order_id_snapshot`, Flipkart's Order Item ID, or `""`), so the desktop keeps a sibling item's claim out of the check.
- `GET /api/automation/claim-agent/pending?limit=5` (agent key): `{ tickets, budget: { dailyUsd, monthlyUsd }, spent: { day, month } }`. Each ticket is one reading in the agent's scope with no decision, or whose retry is due: the claim record, ticket history, `priorAppeals`, `lastDraft` (the newest reply or appeal drafted for an earlier reading: `{ statusText, action, draftText, at }` or null, 1.3.92), up to 3 approved `procedures` and up to 4 settled `cases`. At most 20. The server decides nothing (docs/CLAIM-AGENT.md).
- `POST /api/automation/claim-agent/decisions` (agent key): one decision for one reading, `{ followUpId, checkCount, statusText, normalizedStatus, action, decidedBy, draftText, rationale, missing, similarClaimIds, procedureIds, provider, model, costUsd, retry, task, fallback, usage[] }`. 400 for a bad shape, 404 when the follow-up is outside the agent's scope, 409 when that reading does not exist yet. The claim id comes from the database. The decision is saved first; only then do usage rows go to `ai_provider_usage`, a final reading stamp its outcome on earlier drafts, and a model decision go to `ai_agent_runs`. `retry: true` hands the reading out again after an hour. Answers `{ ok: true, saved }`; `saved: false` means nothing was stored: that reading was already decided, or a newer reading replaced it.
- `POST /api/automation/follow-ups/:id/result`: records one check. The outcome is one of `status_read`, `not_supported`, `login_required`, `not_found`, `error`. A read schedules the next check for the nightly run its interval (48 hours, `check_interval_hours`) lands in, and a blocked or failed check (`login_required`, `not_found`, `error`) for the next nightly run (runs start 23:00 IST, `server/nightly-window.ts`, 1.3.92); the response carries `nextCheckAt`. A read advances the claim status when the ticket text maps to a lifecycle state; `approved`, `rejected`, `paid` and `reconciled` stop the follow-up, sync linked Return Register `claim_tickets` (`Approved` / `Rejected` + `rejection_reason` + `claim_ticket_history`) and backfill missing `approved_amount` when present, a missing reader stops it with `check_not_supported`, three failed checks stop it with `repeated_errors`, and an expired sign-in keeps it active without spending a check. Optional `incidentId` (`IN` + 20 digits; any other value is ignored): on a Flipkart claim whose stored ticket is a Claim ID, it replaces that ticket as `POST /api/claims/:id/flipkart-incident` does (audited `claim.ticket_corrected` with `source: "follow_up"`), inside the desktop's accounts. A different stored Incident ID is kept and raises an `operator_action` task; a status read that sends `incidentChecked: true` (the desktop read this claim's own details panel) with no `incidentId` while the stored ticket is still a Claim ID raises a `tracking_failure` task to record it by hand; a desktop that sends no `incidentChecked` (builds before this one) is never flagged. Each task reuses only an open task of the same kind and title for the claim, so another open task of its kind does not hide it.
- `GET /api/automation/follow-ups`: the follow-up list plus a summary (active, due, resolved, stopped, failing), scoped to the signed-in user's accounts.

All routes after enrollment require `X-Agent-UUID` and `X-Agent-Key`. Bundle and progress routes also verify that the job belongs to that agent. `AUTOMATION_SECRET_KEY` is mandatory and must contain at least 32 characters before marketplace credentials can be encrypted or decrypted.

### Product master batched import (Book11 ready)

High-volume product catalog imports are broken into 500-row transactional chunks to avoid PostgreSQL lock escalation:

- `POST /api/admin/product-master/import/start`: accepts `multipart/form-data` with `file` and optional `marketplace`. Stages up to 150,000+ rows in memory for 15 minutes (`MASTER_STAGING_TTL_MS = 900,000`), returning `{ importId, totalRows, batchCount }`.
- `POST /api/admin/product-master/import/batch`: accepts `{ importId, batchIndex, batchSize }`. Commits up to 500 rows per transaction. If a batch fails, the UI allows retrying or cancelling.
- `POST /api/admin/product-master/import/cancel`: accepts `{ importId }`, instantly clearing staged data from server memory.

### Mobile release & updates

- `GET /api/app/latest`: returns JSON release metadata (`versionCode`, `versionName`, `downloadUrl`, `notes`, `minRequiredVersionCode`, `sha256`, `sizeBytes`) for the Android in-app updater (`AppUpdater.kt`). The server picks the newest Android release itself from GitHub (tags matching `v1.0.*` only; `desktop-v*` releases are ignored even when one holds the "Latest" badge) and falls back to `data/return-scan-release.json` when GitHub is unreachable. A release whose APK asset has no SHA-256 digest is never offered (no hash is borrowed from another release); the last good release keeps being served. The GitHub request times out after 8 s; a good answer is cached for 10 minutes and a failure for 5.
- `GET /download/return-scan.apk`: serves the signed production APK binary; when no local APK exists on the server it redirects to the tag-specific GitHub asset (never `/releases/latest`, which can be a desktop installer). It resolves the release with the same resolver as `/api/app/latest`, so both always name the same release, also right after a server restart.


## Uploads

Every upload route needs the account to be one the user may use.

### `GET /api/uploads`

The upload history for the user's accounts, newest first, at most 200 rows:

```json
{ "rows": [{ "id": 3, "filename": "SYN-EJ.csv", "marketplace": "Myntra EJ", "rowCount": "120", "scannableRows": 118, "pendingRows": 1, "rejectedRows": 1, "uploadedAt": "...", "status": "Imported with exceptions", "format": "myntra-seller-returns" }] }
```

### `GET /api/uploads/template`

The generic template as a CSV download named `return-upload-template.csv`. It is a header row with no sample data:

```text
tracking_id,order_id,channel_sku,product_sku,product_name,quantity,courier,return_type,return_reason,color,key_detail,brand_label,set_contents
```

### `POST /api/uploads/preview`

A multipart form with two fields: `file` (the CSV or Excel file, up to 25 MB) and `marketplace` (the account the file belongs to). The route reads the file, checks it, and stages it for activation. **It changes no lookup data.**

Response (HTTP 200, also for a file that cannot be read):

```json
{
  "uploadId": "<UUID, or null when the file is fatal>",
  "filename": "SYN-EJ.csv",
  "marketplace": "Myntra EJ",
  "profile": "myntra-seller-returns",
  "fatal": "",
  "headers": { "found": ["return_tracking_number", "order_id"], "missing": [] },
  "counts": {
    "rows": 3, "validRows": 2, "scannableRows": 2, "pendingRows": 0, "duplicateRows": 0,
    "errorRows": 1, "cancelledRows": 0,
    "exactDuplicateRows": 0, "repeatedRows": 0, "untrustedIdentifierRows": 0,
    "trackingCorrectedRows": 0, "trackingKeptRows": 0, "trackingUncheckedRows": 0, "warningRows": 1
  },
  "blockers": [],
  "confirmations": ["1 row(s) will remain in upload history but will not become active scan lookups. Confirm the partial activation and review the row exceptions."],
  "canActivate": true,
  "exceptions": [{ "line": 3, "status": "rejected", "reasons": ["..."], "sourceTrackingId": "...", "trackingId": "", "orderId": "...", "shipmentId": "...", "quantity": 1, "returnType": "Return", "carrier": "", "listingSku": "..." }],
  "errors": [{ "line": 3, "message": "..." }],
  "trackingCorrections": [{ "line": 2, "trackingId": "...", "csvTrackingId": "...", "urlTrackingId": "", "validation": "mismatch_kept" }],
  "partners": [{ "name": "Unknown / Pending Verification", "rows": 2 }],
  "productMapping": { "checked": 2, "mappedRows": 2, "titledRows": 0, "unmappedCount": 0, "unmappedSample": [] },
  "warnings": ["..."],
  "message": "2 rows ready. Activating replaces the active Myntra EJ lookup data. Scanned returns stay in the register."
}
```

- `fatal` is set when the file is refused before any row is kept. Two cases give it: no header row at all, and a missing required column for the layout. A seller ID that does not match the chosen account also gives it, and the message lists the account IDs. `uploadId` is then `null`, and `blockers` gives the reason.
- `canActivate` is true only when `blockers` is empty and at least one row is scannable. Pending, rejected, duplicate and cancelled rows remain in `upload_rows` but do not enter active lookup data.
- `confirmations` lists what the person must confirm before activation: partial activation, identifiers Excel stored as numbers, and tracking links that disagree with the file. It is shown only when the file can otherwise be activated.
- `exceptions` contains structured row details for every non-scannable row. The screen groups and searches these rows; a client can export them as CSV.
- `errors` and `trackingCorrections` show at most 20 rows each.

Refusals that return HTTP 4xx:

| Status | `error` |
|---|---|
| 400 | `Choose a CSV or XLSX file` |
| 400 | `Select a marketplace before importing` |
| 400 | `Select a connected marketplace before importing` |
| 400 | `This file has rows for <account>, but <marketplace> is selected. Upload one account per file.` An account the user cannot see is named as `another account`. |
| 403 | `You do not have access to this account. Ask an administrator to assign it.` |

### `POST /api/uploads/import`

Activates a staged file. The request body:

```json
{ "uploadId": "<UUID from the preview>", "confirm": true }
```

`confirm` must be `true` when the preview listed any confirmations. The server checks everything again before it commits: the owner of the preview, its age (15 minutes), the account scope, every blocker, and the confirmations. The staged file is removed before the commit starts, so the same preview cannot be activated twice.

| Status | Body | Meaning |
|---|---|---|
| 200 | `{ "row", "activatedRows", "supersededRows", "cancelledRows", "confirmed" }` | Activated. Earlier active rows for the account are kept as `superseded`. |
| 400 | `{ "error": "Upload the file again before importing." }` | The preview is unknown, or belongs to another user. |
| 400 | `{ "error": "That file preview expired. Upload it again." }` | Older than 15 minutes. |
| 403 | `{ "error": "You do not have access to this account. ..." }` | The account is outside the user's scope. |
| 409 | `{ "error": "<first blocker>", "blockers": ["..."] }` | A blocker remains. Nothing is activated. |
| 409 | `{ "error": "Confirm the items listed before activating.", "confirmations": ["..."] }` | Confirmation is needed and `confirm` is not `true`. |

The success response:

```json
{
  "row": { "id": 4, "filename": "SYN-EJ.csv", "marketplace": "Myntra EJ", "rowCount": "3", "uploadedAt": "...", "status": "Imported with exceptions" },
  "activatedRows": 2,
  "scannableRows": 2,
  "pendingRows": 0,
  "rejectedRows": 1,
  "supersededRows": 3,
  "cancelledRows": 0,
  "confirmed": []
}
```

If the commit fails, the earlier active data stays in place, and the response is HTTP 500 with the error message. The file must be uploaded again.

### `POST /api/uploads/scanner-list/preview`

This route is separate from return-master imports. It accepts a multipart `file` field containing a CSV or XLSX scanner list and an optional `sheetAccounts` JSON object whose keys are worksheet names and whose values are verified account names:

```json
{ "meesho": "Meesho", "coco": "Meesho" }
```

Every non-empty cell is preserved with its worksheet, row and column. Numeric and scientific-notation cells are reported as malformed and are never used as lookup keys. Valid text values are matched only against active lookup rows in the mapped account. The response includes `sheets`, the scoped `accounts`, every `entries` result, and counts for `matched`, `unmatched`, `ambiguous`, `previouslyScanned`, `unassigned`, `malformed` and `duplicateEntries`. The route does not create a scan, stage an upload, or change any database lookup data.

## Scanning

### `POST /api/scan/lookup`

Finds the return for an AWB. The request:

```json
{ "tracking": "<AWB>", "marketplace": "Auto detect", "shipmentId": null }
```

`marketplace` is `Auto detect` or the name of one account. A named account the user may not use returns 403. `shipmentId` is set only when the employee has chosen one of several matches.

The `status` field says what happened. Nothing is chosen silently:

| `status` | Meaning | Other fields |
|---|---|---|
| `found` | One active return, not yet received | `shipment` (below) |
| `duplicate` | The AWB was already received in that account | `marketplace`, `time`, `scannedBy` |
| `choose` | More than one account or return matches | `candidates`: `shipmentId`, `accountId`, `accountName`, `alreadyReceived`, `orderId`, `itemCount`, `receivedAt`, `scannedBy` |
| `not_found` | No active return matches in the accounts the user may see | none |

An AWB that exists only in an account the user may not use is reported as `not_found`, so the other account is not revealed.

Example of `found`:

```json
{
  "status": "found",
  "trackingId": "SYN-AWB-1",
  "shipment": {
    "shipmentId": 12,
    "trackingId": "SYN-AWB-1",
    "csvTrackingId": "SYN-AWB-1",
    "urlTrackingId": "",
    "altTrackingId": "",
    "forwardTrackingId": "",
    "returnEventId": "SYN-RET-1",
    "trackingSource": "return_tracking",
    "trackingValidation": "not_applicable",
    "scannedTracking": "SYN-AWB-1",
    "matchedTrackingField": "tracking_id",
    "matchedLeg": "return",
    "marketplace": "Myntra EJ",
    "marketplaceId": 5,
    "orderId": "SYN-ORDER-1",
    "courier": "SYN-COURIER",
    "logisticPartner": "Unknown / Pending Verification",
    "partnerMethod": "none",
    "returnType": "Customer Return",
    "returnTypeRaw": "Return",
    "returnReason": "SYN reason",
    "matchedFrom": "<text stored at upload>",
    "sourceFile": "SYN-EJ.csv",
    "sourceBatchId": 3,
    "productTitle": "",
    "itemSummary": "2 items · 3 qty",
    "isMulti": true,
    "items": [
      {
        "itemId": 31,
        "orderItemId": "SYN-LINE-1",
        "displayIdentifierKind": "order_line",
        "marketplaceSku": "SYN-LISTING-1",
        "productSku": "SYN-MASTER-1",
        "productSkuSource": "product_master",
        "marketplaceSkuIdentifier": "",
        "marketplaceSkuIdentifierKind": "",
        "productName": "SYN product",
        "expectedQty": 1,
        "imageUrl": "",
        "colorName": "",
        "keyDetail": "",
        "brandLabel": "",
        "setContents": ""
      }
    ],
    "obd": { "applicable": false, "remarks": "", "state": "not_applicable", "covers": { "wrong_product": false, "sku_change": false, "size_change": false, "missing_component": false, "damaged_product": false } }
  }
}
```

Field notes:

- `scannedTracking` is the AWB as normalized from the request. `matchedTrackingField` is `tracking_id`, `alt_tracking_id`, or empty when nothing matched. `matchedLeg` is `return`, `forward` or `unknown`.
- `csvTrackingId` is the AWB exactly as the file wrote it. `urlTrackingId` is the AWB read from a verified tracking link, or empty.
- `productSku` is empty when `productSkuSource` is `unresolved`. `marketplaceSkuIdentifier` is empty unless the file had an FNSKU, ASIN, FSN, JioCode or Myntra SKU code column.
- `orderItemId` is the display identifier when there is one (`displayIdentifierKind` says which), otherwise the order line.
- `obd` (Flipkart only; `applicable: false` elsewhere): the "OBD Remarks" cells of this AWB's rows in the upload that supplied the lookup row (`upload_rows.row_data->>'obd_remarks'`), exactly as uploaded (distinct non-empty values joined with ` | `). `state` is `blank`, `no_issue` (e.g. `NoIssues`), `recorded` or `unrecognized`. `covers` says, per OBD-checked category, whether the remarks record it: different product (`wrong_product`, `sku_change`, `size_change`), missing (`missing_component`), damage (`damaged_product`). See `classifyObdRemarks` in `server/register-rules.ts`.

Lookup errors: 400 `Enter a tracking ID` for an empty value, and 400 with a message for a scientific-notation value (`... is in scientific notation, so its digits were lost. Scan the label again.`).

### `GET /api/scan/session`

```json
{
  "shift": { "scanned": "1", "correct": "0", "issues": "1", "accuracy": "0.0%", "progress": 0, "targetLabel": "No daily target set" },
  "accounts": [{ "id": 5, "name": "Myntra EJ" }],
  "issueCategories": [{ "code": "missing_component", "label": "Missing product or component", "isClear": false, "isMissing": true, "requiresTicket": true, "allowsSubIssue": true, "requiresSubIssue": true }],
  "subIssues": [{ "id": 4, "label": "Dupatta", "categoryCode": "missing_component" }]
}
```

The shift counts today's scans of the user's accounts, in IST. Only active categories and active sub-issues are listed.

`GET /api/scan/session?only=shift` returns only `{"shift": {...}}`, with the same figures and the same account scope. The Android scanner uses it for its live refresh, at most once every 2 seconds. A server without this option ignores the parameter and sends the whole session, which still carries `shift`.

### `POST /api/scan/correct`

Changes the issues of a scan this user saved, using the same body as `POST /api/scan/complete` (the scan is found by `clientScanKey` and `shipmentId`). The scan row is kept. The call replaces all issues and bench tickets of the scan; the replaced ones are written first to `register_audit_log` (`scan.issues_replaced`). It can be repeated, and a body with no issues turns the scan back into a normal return. The Flipkart OBD check (`obd` in the response) is recomputed from the upload rows behind the scan's lookup row, for the new issues. Refused with 409 when the Inward Team has already received ironed units for the return. The user's account scope still applies.

### `POST /api/scan/complete`

Records one physical scan. Every expected item of the return must be listed once, with its received quantity and its physical check:

```json
{
  "shipmentId": 12,
  "clientScanKey": "<a key made for this scan: 8 to 100 letters, digits, - or _>",
  "notes": "",
  "scannedTracking": "SYN-AWB-1",
  "flyerId": "",
  "flyerState": "not_required",
  "photoCount": 0,
  "hasVideo": false,
  "items": [
    {
      "itemId": 31,
      "receivedQty": 0,
      "verified": true,
      "issues": [
        { "categoryCode": "missing_component", "subIssueId": 4, "qty": 1, "ticketCode": "SYN-TKT-1", "notes": "" }
      ]
    }
  ]
}
```

Rules, all checked before anything is written:

- Meesho flyer capture (Meesho issue returns only; Iron Send never takes one): a Meesho return saved with a return issue needs `flyerState` `scanned` (with a valid `flyerId` that differs from the return tracking ID) or `unavailable` (with no ID). Any other save must send no flyer (`flyerState: "not_required"`, empty `flyerId`). The flyer stays on the scan permanently for Meesho claims, is shown in the register record and the operational export, and is searchable through the register `tracking` filter.
- Every item of the return must be listed exactly once, and each must be verified.
- Units not received (expected minus received) must equal the units covered by missing-item issues (`missing_component`).
- Issues on received units (any other category) cannot exceed the units received.
- A category that requires a sub-issue needs a `subIssueId`, and the sub-issue must belong to that category. A category that takes a ticket needs a `ticketCode`, and no other category may have one.
- A ticket ID must be new. A ticket already in the register is refused with HTTP 409.
- The scan key identifies the save. A repeated key returns the first result, with `"replayed": true`, and no second scan is made.
- An AWB that is already received in the same account is refused with HTTP 409.
- Flipkart Open Box Delivery: the server compares the saved issues with the uploaded OBD remarks (`obdCheckFor`) and stores the result with the scan (`obd_check`, `obd_remarks_snapshot`). It is advisory and never refuses a save, so the return is always recorded for review; the request takes no OBD field. Only `verified` means every OBD-checked issue was recorded during OBD.

Response:

```json
{
  "replayed": false,
  "scan": {
    "id": 40,
    "scannedAt": "2026-10-10T05:01:22.000Z",
    "timeLabel": "10:31 AM",
    "status": "Raised",
    "marketplace": "Myntra EJ",
    "trackingId": "SYN-AWB-1",
    "originalTrackingId": "SYN-AWB-1",
    "urlTrackingId": "",
    "orderId": "SYN-ORDER-1",
    "scannedTracking": "SYN-AWB-1",
    "matchedTrackingField": "tracking_id",
    "matchedLeg": "return",
    "logisticPartner": "Unknown / Pending Verification",
    "sourceFile": "SYN-EJ.csv",
    "sourceBatchId": 3
  },
  "itemCount": 1,
  "issueCount": 1,
  "ironSendQty": 0,
  "flyerId": "",
  "flyerState": "not_required",
  "obd": { "check": "not_applicable", "remarks": "" },
  "shift": { "scanned": "1", "correct": "0", "issues": "1", "accuracy": "0.0%", "progress": 0, "targetLabel": "No daily target set" },
  "claimsBadge": "1"
}
```

Errors:

| Status | `error` | Notes |
|---|---|---|
| 400 | `Choose a return to save.` | `shipmentId` is missing or not a whole number |
| 400 | `The scan key is missing or malformed.` | |
| 400 | `The scan is not complete. Fix the items listed below.` | `details` lists each rule failure. Nothing is saved. |
| 404 | `Return not found` | Not in the user's accounts, or no such return |
| 409 | `This return is no longer in the active lookup data. Look it up again.` | The lookup data was replaced after the lookup |
| 409 | `This AWB has already been received` | `time` and `scannedBy` are included |
| 409 | `This scan key was already used for another return.` | |
| 409 | `The ticket <code> is already recorded. Open it in the register.` | |

## Register

### `GET /api/register`

One row per verified item. Legacy scans, saved before item-level verification, appear as one row per shipment line, with `source: "legacy"` and `receivedQty: null`.

Query parameters, all optional:

| Parameter | Meaning |
|---|---|
| `marketplaceId` | An account the user may use (a whole number) |
| `tracking` | Contains. Matches the tracking ID, the file AWB, the scanned AWB, or the alternate AWB |
| `order` | Contains. Matches the order ID or the order item ID |
| `sku` | Contains. Matches the marketplace SKU or the product SKU |
| `issue` | A category code, or `no_issue` |
| `ticketStatus` | One of `Draft`, `Raised`, `Review`, `Approved`, `Rejected` |
| `scannerId` | The user who saved the scan |
| `partner` | The logistic partner name |
| `dateFrom`, `dateTo` | `YYYY-MM-DD`, by IST scan day |
| `sort` | `scanned_at` (default), `marketplace`, `tracking_id`, `order_number`, `order_item_id`, `marketplace_sku`, `product_sku`, `logistic_partner_name`, `return_type` or `expected_qty`. Any other value falls back to `scanned_at`. |
| `direction` | `desc` (default) or `asc` |
| `page` | Starts at 1 |
| `pageSize` | 50 by default, at most 200 |

Response:

```json
{
  "rows": [
    {
      "key": "17",
      "source": "item",
      "scanId": 40,
      "scannedAt": "2026-10-10T05:01:22.000Z",
      "scanDay": "2026-10-10",
      "scanTime": "10:31 AM",
      "scanStatus": "Raised",
      "scannedBy": "SYN Scanner",
      "marketplaceId": 5,
      "marketplace": "Myntra EJ",
      "trackingId": "SYN-AWB-1",
      "originalTrackingId": "SYN-AWB-1",
      "urlTrackingId": "",
      "trackingSource": "return_tracking",
      "forwardTrackingId": "",
      "returnEventId": "SYN-RET-1",
      "scannedTracking": "SYN-AWB-1",
      "orderId": "SYN-ORDER-1",
      "orderItemId": "SYN-LINE-1",
      "displayIdentifierKind": "order_line",
      "marketplaceSku": "SYN-LISTING-1",
      "productSku": "SYN-MASTER-1",
      "productSkuSource": "product_master",
      "marketplaceSkuIdentifier": "",
      "productName": "SYN product",
      "logisticPartner": "Unknown / Pending Verification",
      "partnerMethod": "none",
      "trackingValidation": "not_applicable",
      "matchedTrackingField": "tracking_id",
      "matchedLeg": "return",
      "returnType": "Customer Return",
      "returnTypeRaw": "Return",
      "returnReason": "SYN reason",
      "expectedQty": 1,
      "receivedQty": 0,
      "sourceFile": "SYN-EJ.csv",
      "sourceBatchId": 3,
      "amount": null,
      "claimAmount": null,
      "issues": [
        {
          "categoryCode": "missing_component",
          "categoryLabel": "Missing product or component",
          "subIssueLabel": "Dupatta",
          "qty": 1,
          "notes": "",
          "ticket": { "id": 9, "code": "SYN-TKT-1", "status": "Raised", "rejectionReason": "" }
        }
      ]
    }
  ],
  "total": 1,
  "page": 1,
  "pageSize": 50,
  "sort": "scanned_at",
  "direction": "desc"
}
```

`amount` and `claimAmount` are reserved and always `null`. A line whose product SKU was not resolved has `productSku` empty and `productSkuSource` `unresolved`.

### `GET /api/register/export`

The same filters as `GET /api/register`, and the same rows. The sort is fixed (most recent scan first).

| Parameter | Values | Default |
|---|---|---|
| `format` | `csv` or `xlsx` | `csv` |
| `columns` | `approved`, `extended` or `operational` | `approved` |

The column sets are fixed in `server/register-rules.ts`:

- **approved** (19 columns, in this order): Date, Marketplace, Tracking ID, Order ID, Order Item ID, Marketplace SKU, Product SKU, Marketplace SKU Identification (FNSKU/ASIN/Myntra FSN), Logistic Partner Name, Return Type, Qty, Amount, Return Reason, Return Received Issue, Return Received Sub Issue (Only If Missing), Ticket ID (Only If Return Received Issue), Ticket ID Status, Claim Amount, If Rejected, What the Reason.
- **extended** (23): the approved 19, then Received Qty, Scanned By, Source, Matched Tracking.
- **operational** (37): the extended 23, then Original Tracking ID (file), Link Tracking ID, Scanned Tracking ID, Tracking Source, Forward Tracking ID, Return Event ID, Source File, Import Batch ID, Return Type (as file), Display Identifier Kind, Tracking Validation, Iron Send Qty, Meesho Flyer ID (claim evidence), Flyer Status.

The file is named `return-register-<columns>.<format>`. A cell that begins with `=`, `+`, `-`, `@`, a tab or a carriage return is prefixed with an apostrophe, in both formats. More than 50,000 matching rows return HTTP 400 with `More than 50,000 rows match. Narrow the filters first.`

Errors: 400 `The export format is csv or xlsx.`, and 400 `Choose approved, extended or operational columns.`

### `GET /api/register/options`

```json
{
  "marketplaces": [{ "id": 5, "name": "Myntra EJ" }],
  "scanners": [{ "id": 2, "name": "SYN Scanner" }],
  "partners": ["Delhivery"],
  "issueCategories": [{ "code": "missing_component", "label": "Missing product or component" }],
  "ticketStatuses": ["Draft", "Raised", "Review", "Approved", "Rejected"],
  "today": "2026-10-10",
  "todayLabel": "10 October 2026"
}
```

`marketplaces`, `scanners` and `partners` are limited to the user's accounts.

## Tickets

### `PATCH /api/tickets/:id/status`

```json
{ "status": "Rejected", "reason": "<text>" }
```

The statuses are `Draft`, `Raised`, `Review`, `Approved` and `Rejected`. A rejection needs a reason, and a status cannot be set to the status it already has. The response is `{ "ticket": { "id", "code", "status", "rejectionReason" } }`. A ticket outside the user's accounts returns 404 `That ticket does not exist.`

Errors (400): `Choose a valid ticket status.`, `The ticket is already <status>.`, `A rejection reason is required when a ticket is rejected.`, and a reason longer than 500 characters.

### `GET /api/tickets/:id/history`

```json
{ "history": [{ "fromStatus": "", "toStatus": "Raised", "reason": "Created from a return scan", "changedBy": "SYN Scanner", "changedAt": "2026-10-10T05:01:22.000Z" }] }
```

Oldest first. The first row has an empty `fromStatus`.

## Administrator routes

Every route in this section needs the role `Admin`. Every change is written to `register_audit_log`.

### Users

`GET /api/admin/users` returns `{ "users": [...] }`. Each user has `id`, `initials`, `name`, `email`, `role`, `marketplaces`, `scansToday`, `status` and `lastActive`. There is no route to add a user. Use `npm run user:create`.

### Missing-item sub-issues

`GET /api/admin/issue-options` returns `{ "options": [{ "id", "label", "categoryCode" }] }`, the active options.

`POST /api/admin/issue-options` takes `{ "label": "<name, at most 60 characters>", "categoryCode": "missing_component" }`. The category must be active and must take sub-issues. The response is `{ "option": { "id", "label", "categoryCode" } }`. Errors: 400 `Enter an option name`, 400 `The option name must be 60 characters or fewer`, 400 `Choose a category that takes sub-issues`.

`DELETE /api/admin/issue-options/:id` deactivates the option and returns `{ "ok": true }`. Scans that used it keep their label.

### Issue categories

`GET /api/admin/issue-categories` returns `{ "categories": [{ "code", "label", "isClear", "isMissing", "requiresTicket", "allowsSubIssue", "requiresSubIssue", "active" }] }`. `PATCH /api/admin/issue-categories/:code` takes `{ "active": true }`, `{ "requiresTicket": false }`, or both. It returns `{ "category": { "code", "label", "active", "requiresTicket" } }`. An empty change returns 400 `Nothing to change.` The category codes and their rules are fixed in code. Only the switches change.

### Accounts and system

`GET /api/admin/accounts` returns `{ "accounts": [{ "id", "name", "status", "lastSynced" }] }`, where `status` is `Uploads received` or `No uploads yet`.

`GET /api/admin/system` returns `{ "items": [{ "title", "detail", "status", "tone" }] }`, with the database connection and the count of scanned returns.

### Logistics partners

A partner, a courier name (alias) and a tracking host is switched off, never deleted.

`GET /api/admin/logistics-partners` returns:

```json
{
  "partners": [
    {
      "id": 1,
      "name": "Delhivery",
      "active": true,
      "aliases": [{ "id": 1, "alias": "delhivery", "aliasKey": "delhivery", "marketplace": "All marketplaces", "active": true }],
      "domains": [{ "id": 1, "host": "track.delhivery.com", "active": true }]
    }
  ]
}
```

`POST /api/admin/logistics-partners` takes `{ "name": "<partner name>" }` and returns `{ "partner": { "id", "name", "active" } }`.

`PATCH /api/admin/logistics-partners/:id` takes `{ "active": false }` and returns `{ "partner": { "id", "name", "active" } }`.

`POST /api/admin/logistics-partners/:id/aliases` takes `{ "alias": "<courier name as the file writes it>", "marketplace": "" }`. An empty `marketplace` applies the name to every account. A name gives a mapping for that account only. It returns `{ "alias": { "id", "partnerId", "alias", "marketplace", "active" } }`. The alias is stored in normalized form.

`PATCH /api/admin/logistics-partner-aliases/:id` takes `{ "active": false }` and returns `{ "alias": { "id", "active" } }`.

`POST /api/admin/logistics-partners/:id/domains` takes `{ "host": "track.example.in" }` and returns `{ "domain": { "id", "partnerId", "host", "active" } }`. The host must be a host name only, in lower case, for example `track.example.in`. Anything else returns 400 `Enter a host name only, for example track.example.in.`

`PATCH /api/admin/logistics-partner-domains/:id` takes `{ "active": false }` and returns `{ "domain": { "id", "host", "active" } }`.

### Product SKU master

The VB EXPORT product master (`product_master`): a channel listing SKU to a product SKU, with its category and channel image link. Loading replaces the whole table in one transaction. Nothing is deleted from scan history, and the change is written to `register_audit_log`. The image link from this file is used ahead of the OMSGuru catalog image when a return file is activated.

Each row has a **marketplace scope**. The product SKU lookup uses the account's own rows first and falls back to the `all` rows, so a specific mapping is never blocked; a row for a different account is never used (`marketplaceRank` in `server/marketplace-rules.ts`). The scope comes from the `marketplace` field of the load, else a `Marketplace` column in the file, else `all`.

`GET /api/admin/product-master/template` returns a CSV attachment named `product-sku-master-template.csv`. The only row is `Channel Listing SKU Code,Product SkuCode,Product Category,Channel Image URL`. It has no data rows.

`GET /api/admin/product-master` returns:

```json
{
  "state": {
    "rows": 35064,
    "listings": 35064,
    "masters": 10496,
    "withImage": 35028,
    "lastLoadedAt": "10 Oct, 3:20 PM",
    "marketplaces": [{ "marketplace": "all", "rows": 35064 }],
    "sample": [{ "marketplace": "all", "listingSku": "SYN-LIST-1", "masterSku": "SYN-MASTER-1", "category": "Sarees", "imageUrl": "https://img.example.invalid/a.jpg" }]
  }
}
```

`lastLoadedAt` is `Never loaded` when the table is empty. `marketplaces` lists the scope of each group of rows (`all` for rows that apply to every account).

`POST /api/admin/product-master/preview` takes a multipart form with one `file` field (`.csv`, `.xlsx` or `.xls`, up to 25 MB) and an optional `marketplace` field (a connected account name, or empty/`all` for every account). It returns `{ "preview": {...}, "filename": "...", "marketplace": "<resolved scope>" }`:

```json
{
  "preview": {
    "fatal": "",
    "rows": 35064,
    "listings": 35064,
    "masters": 10496,
    "withImage": 35028,
    "withoutImage": 36,
    "invalidImages": 0,
    "categories": 22,
    "skipped": 0,
    "conflictCount": 9,
    "conflictSample": [{ "listingSku": "KD4-Bahara_M", "marketplace": "all", "masterSkus": ["KD4-Bahara-Navy_M", "KD4-Bahara-Grey_M"] }],
    "scopes": [{ "marketplace": "myntra vb", "rows": 35064 }],
    "sample": [{ "listingSku": "SYN-LIST-1", "masterSku": "SYN-MASTER-1", "category": "Sarees", "imageUrl": "https://img.example.invalid/a.jpg" }]
  },
  "filename": "Product SKU Codes.xlsx",
  "marketplace": "myntra vb"
}
```

A non-empty `fatal` means the file cannot be read (no header row, or a listing SKU column and a product SKU column that are the same). `invalidImages` counts image cells that were present but not an http(s) link; those are left blank, never repaired. `conflictCount` counts listing SKUs that the file gives more than one product SKU for; the last row wins, and up to 20 are listed in `conflictSample`. A conflict is not a blocker, but it is shown before loading, because the other value is not used. `scopes` is the scope the rows will be stored under, with the row count for each. Two listing SKUs that differ only by whitespace count as one, because spaces inside a SKU are dropped when it is matched.

A `marketplace` that is not a connected account returns 400 `Choose a connected marketplace, or All marketplaces.`

`POST /api/admin/product-master/import` takes the same `file` and `marketplace` fields and `confirm=true`. It parses the file again, so a stale preview cannot decide what is stored. It returns `{ "result": { "inserted", "removed", "lastLoadedAt" }, "state": {...} }`. Without `confirm` it returns 409 `Confirm that this replaces the whole product master before loading.` A file with no listing SKU and product SKU pair returns 400 `No row has both a listing SKU and a product SKU. Nothing was loaded.`

Accepted layouts, matched by header name (never by column letter):

- **Product SKU Codes**: `Channel Listing SKU Code`, `Product SkuCode`, `Product Category`, `Channel Image URL`.
- **VB EXPORT product category workbook**: `Marketplace SKU`, `VB EXPORT SKU's`, `VB Export Product Category`, `COGS`, `Weight Slab`, and an optional `Marketplace` scope column.

The scope of the rows comes from, in order: the `marketplace` field of the load; a `Marketplace` column in the file; otherwise `all` (every account). The `Marketplace` column is **not required**: a file without it and without a chosen marketplace loads as `all`. A row for a different account than the one being scanned is never used, and the `all` rows are the fallback, so a specific mapping is never blocked.

## Shopify Real-Time Integration

Shopify return requests and RTO shipments are synchronized continuously from the external Shopify database configured in `SHOPIFY_DATABASE_URL`. Unlike other marketplaces, manual file uploads are not used for Shopify. Access to the external database is strictly **READ-ONLY** (`SET TRANSACTION READ ONLY` and destructive keyword blocking).

### GET `/api/shopify/status`
Returns connection health, sync status, and scannable lookup counts:
```json
{
  "configured": true,
  "connected": true,
  "message": "Connected (Read-Only)",
  "orderCount": 240,
  "lastSyncedLabel": "Synced 12:00 PM",
  "totalActiveScannable": 14
}
```

### POST `/api/shopify/sync`
Triggers an immediate synchronization run from the external Shopify database into local `expected_returns`. Returns:
```json
{
  "ok": true,
  "returnsSynced": 5,
  "rtosSynced": 9,
  "totalActive": 14,
  "lastSyncedAt": "Synced 12:00 PM"
}
```

### GET `/api/shopify/metrics`
Computes the business formula `Created - Received = Pending`, return/RTO channel breakdowns, and daily 14-day history. Enforces Account Scope (Rule 1).
```json
{
  "formula": {
    "created": 14,
    "received": 0,
    "pending": 14
  },
  "breakdown": {
    "returns": { "created": 5, "received": 0, "pending": 5 },
    "rtos": { "created": 9, "received": 0, "pending": 9 }
  },
  "receiptRate": "0.0%",
  "totalActiveScannable": 14,
  "lastSyncedLabel": "Synced 12:00 PM",
  "dailyStats": [
    {
      "date": "2026-10-13",
      "dayLabel": "2026-10-13",
      "createdReturns": 5,
      "createdRtos": 9,
      "totalCreated": 14,
      "receivedReturns": 0,
      "receivedRtos": 0,
      "totalReceived": 0,
      "pending": 14
    }
  ]
}
```

### GET `/api/shopify/records`
Filterable query endpoint. Query parameters:
- `tab`: `all` | `pending` | `received` | `returns` | `rtos`
- `q`: search text (matches Delhivery return AWB, forward AWB, order number, product title, SKU)
- `from`, `to`: creation date filter (`YYYY-MM-DD`)
- `limit`, `offset`: pagination controls
Returns: `{ "rows": ShopifyRecord[], "total": number }`.

### GET `/api/shopify/export`
Generates and downloads a CSV export of Shopify returns and RTOs matching the current filters.

## Iron Send tracking, analytics and live sync

Iron Send is an operational category (`receipt_issue_categories.is_operational`). It is recorded with the scan, but it never makes a scan an issue return (outcome stays `clear`, status `Clear`, no claim), it is never counted in issue figures, and its units are never in the OMSGuru file. The Inward Team records ironed units that came back. Nothing marks them received automatically. Tables: `iron_send_records`, `iron_receive_events`, `iron_batches` (`iron_location`: `khaata` or `in_house`), `iron_settings` (`server/schema-iron.sql`).

| Method | Path | Who | What |
|---|---|---|---|
| GET | `/api/iron?state=open\|pending\|overdue\|partial\|received\|cancelled\|all&marketplaceId=&search=&dateFrom=&dateTo=` | Any signed-in user (scoped) | `{rows: IronRecord[], summary}`. `summary.units` has `sent`, `received`, `pending`, `overdue` separately. |
| GET | `/api/iron/summary?marketplaceId=` | Any signed-in user (scoped) | The summary only. |
| GET | `/api/iron/:id` | Any signed-in user (scoped) | One record with every receive entry. 404 outside scope. |
| POST | `/api/iron/:id/receive` `{qty, notes?, clientKey?}` | Role `Inward` or `Admin` | Records units received back. 403 for any other role (the Return Team only sends). 400 when `qty` is not 1..pending. A repeated `clientKey` returns the first result (`replayed: true`). 409 when the record was cancelled at the bench. |
| PATCH | `/api/admin/iron/settings` `{overdueAfterDays}` | Admin | 1-30 days, default 3. Audited. |
| GET | `/api/iron/batches?state=open\|overdue\|partial\|received\|all&search=` | Any signed-in user (scoped) | Batches with sent/received/pending totals and state. |
| POST | `/api/iron/batches` `{recordIds?, location?, khaataName, challanNo?, expectedDays (1-30; 1-3 for in-house), notes?, clientKey?}` | Return Team (any role except `Inward`) | Makes batch `IRN-YYMMDD-NNN` from pending, unbatched, not-yet-received lines (all such lines when `recordIds` is omitted). `location` is `khaata` (default, sent out) or `in_house` (high-running pieces ironed at the return desk; fixed name "Return desk (in-house)", no challan). 403 for `Inward`; 409 when a chosen line is already batched or received. A repeated `clientKey` returns the same batch. |
| GET | `/api/iron/batches/:id` and `/api/iron/batches/:id/download?format=xlsx\|csv` | Any signed-in user (scoped) | One batch with its lines; the khaata challan sheet (an in-house batch sheet says where the batch is ironed instead). |
| PATCH | `/api/iron/batches/:id` `{khaataName?, challanNo?, notes?}` | Return Team | Audited (`iron.batch_update`). |
| POST | `/api/iron/batches/:id/receive` `{notes?, clientKey?}` | `Inward` or Admin | Receives every pending unit of the batch, one entry per line. Manual; never automatic. |
| GET | `/api/reports/analytics?dateFrom=&dateTo=&marketplaceId=&category=&format=csv` | Any signed-in user (scoped) | Size-, SKU-, marketplace-, date-, week- and reason-wise figures, received issues (Iron Send flagged `operational`), the previous period and insights. Days are IST. Default: last 30 days; at most 366 days. |
| GET | `/api/sync/state` | Any signed-in user | `{cursor, serverTime, liveClients}`. The cursor is the newest `register_audit_log` id. |
| WS | `/api/live` | Session cookie (browser) or `Authorization: Bearer` (Android) | Messages: `hello` and `tick` (every 15 s) with `cursor`; `change` with `cursor`, `kind` (`scan.saved`, `scan.corrected`, `ticket.updated`, `upload.activated`, `iron.received`, `iron.settings`), `marketplaceId`, `shipmentId`, `scanId`, `actorId`. A change is sent only to users whose scope includes its account. 401 without a session. Clients reload through the normal routes; they poll `/api/sync/state` every 3.5-4 s when the socket is down. |

A bench correction (`POST /api/scan/correct`) writes the issues it replaces to `register_audit_log` (`scan.issues_replaced`) before replacing them, and is refused with 409 when the Inward Team has already received ironed units for that return. `POST /api/scan/complete` and `/correct` now also return `scan.marketplaceId`, `scan.shipmentId`, `scan.outcome` and `ironSendQty`; `issueCount` counts return issues only. `shift.ironSend` is today's Iron Send units.

## Recall Scan

Account scoped to the Flipkart account. Details: [RECALL.md](RECALL.md).

| Route | Who | Purpose |
|---|---|---|
| `GET /api/recall?search=&status=&page=` | signed-in user | Totals, the last 20 runs, recalls (50 a page), next run time |
| `GET /api/recall/:id/lines` | signed-in user | A recall's expected items |
| `GET /api/recall/sheet?search=&page=` | signed-in user | Item rows in the sheet's A to Z order, 10 recalls a page; search is a Recall ID, WSN or FSN |
| `GET /api/recall/sheet/export?search=` | signed-in user | The same rows, all matches, as XLSX |
| `POST /api/recall/sync` | Supervisor, Admin | Queue a manual collection; 409 while one is queued or running |
| `POST /api/recall/receive` | signed-in user | `{code}`: open a recall by its Recall ID; answers the receipt (lines, units, boxes, per-FSN `products`, totals) |
| `GET /api/recall/:id/receipt` | signed-in user | The same receipt |
| `POST /api/recall/:id/scan` | signed-in user | `{code, clientScanKey, unlisted, boxId}`: one unit, into a box or none (`null`); `result.kind` is `counted`, `extra`, `duplicate`, `unknown`, `other_recall` or `box` (another box's label: nothing counted) |
| `POST /api/recall/:id/boxes` | signed-in user | `{code}`: open the box with this label, creating it; 409 for an item code; `result.kind` is `box` or `other_recall` |
| `POST /api/recall/:id/boxes/:box/remove` | signed-in user | Mark an empty box removed; 409 if it has scans or files |
| `POST /api/recall/:id/boxes/:box/media` | signed-in user | Multipart `file`: one JPEG, PNG, WebP, MP4 or WebM, up to 200 MB; the same bytes again answer the same id |
| `GET /api/recall/:id/boxes/:box/zip` | signed-in user | All of a box's files as one ZIP, numbered in upload order; 404 when it has none |
| `GET /api/recall/media/:mediaId` | signed-in user | A box's photo or video, with byte ranges |
| `POST /api/recall/:id/units/:unit/issue` | signed-in user | `{categoryCode, subIssueId, notes}`; empty category clears it |
| `POST /api/recall/:id/units/:unit/remove` | who scanned it, Supervisor, Admin | Mark a scan removed |
| `POST /api/recall/:id/complete`, `/reopen` | Supervisor, Admin | Close a recall (unscanned units become short) or open it again |
| `POST /api/automation/recall/next` | active desktop | The work due now: `{run: null}` or `{run: {id, needsBulk, pending}}` |
| `POST /api/automation/recall/runs/:id/bulk` | active desktop | Bulk CSV (`text/csv`, header `x-seller-id`); answers the recalls to download |
| `POST /api/automation/recall/runs/:id/details/:recall` | active desktop | One recall XLSX (`application/octet-stream`) |
| `POST /api/automation/recall/runs/:id/report` | active desktop | `{outcome: "batch" \| "needs_login" \| "failed", error, failures}` |

## Routes outside `/api`

When `dist/` exists (after `npm run build`), every path that does not start with `/api` returns `dist/index.html`, so the web app's own routes work when it is served by the API. The web app is otherwise served by Vite on port 5173, which proxies `/api` to the API.
