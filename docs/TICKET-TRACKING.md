# Ticket Tracking Architecture & Operations Guide

This document describes the ticket tracking and follow-up architecture across the PostgreSQL backend, the desktop automation engine, and the bundled Electron desktop renderer in Return App.

---

## 1. Executive Summary & Live Database Audit

**Since the audit below (2026-12-09):** the desktop files Meesho and Flipkart claims itself (`CLAIM_AUTOMATION_MARKETPLACES=meesho,flipkart` since 2026-12-08). Every Flipkart ticket is stored as the **Incident ID** (`IN` + 20 digits): the 25 desktop filings of 7–8 Dec that held an SPF Claim ID were corrected on 2026-12-08, leaving all 228 Flipkart tickets as Incident IDs. The desktop filed its first Meesho claims on 2026-12-09, each ticket found on Meesho My Tickets by its exact sub order ([MEESHO_CLAIM_AUTOMATION.md](MEESHO_CLAIM_AUTOMATION.md) §6). The counts below are the 2026-11 audits and are not refreshed here.

As of **2026-11-23**, Return App tracks **142 total claims** recorded in the live production database (`return-scan_youthnic`):

| Metric | Count | Value (₹) | Key Details |
|---|---|---|---|
| **Total Claims** | 142 | ₹98,400+ | All claims recorded in database |
| **Submitted with Live Tickets** | **115** | **₹77,213.00** | Filed across 4 supplier accounts, actively monitored |
| — Meesho (`VB Exports` / `Ethnic Junction`) | 77 | ₹49,926.00 | 9–15 digit tickets tracked via `/support/ticket/{id}` |
| — Flipkart (`VB Exports`) | 30 | ₹19,231.00 | SPF Incident IDs tracked |
| — Myntra (`VB EXPORT PPMP`) | 6 | ₹6,677.00 | SPF tickets tracked |
| — Myntra (`ETHNIC JUNCTION`) | 2 | ₹1,379.00 | SPF tickets tracked |
| **Ready for Claim** | 17 | — | Scanned and staged for filing |
| **Waiting for Approval / Review** | 6 | — | Under manual or portal review |
| **Approved & Paid Settlements** | **2** | **₹876.57** | Full settlement confirmed with payout amounts |
| **Permanently Rejected in DB** | 0 | ₹0.00 | Zero unhandled rejections |
| **Manual Action Required / Failed** | 2 | — | Edge cases flagged for operator intervention |

### Approved Claims in Live DB (Audited 2026-11-30)

Two Meesho claims were approved (total ₹876.57). Both follow-ups were still `is_active = true` with `error_streak = 2` and `claim_tickets.status = 'Raised'`, because the warehouse desktop agent had not checked in since 2026-11-22 (117 due follow-ups queued across all channels). Fixed in `v1.3.27` so the next portal check closes the follow-up and syncs `claim_tickets` automatically.

Ticket IDs, sub-order IDs and AWBs are customer data and are not recorded in this public repository; look them up in the console (`/claims`) or the database.

---

## 2. Core Architecture & Data Lifecycle

```
[Bench Scan / Return Register]
              │
              ▼
    [Unified Claim Creation]
  (POST /api/claims/unified-create)
              │
              ▼
   [Automation Engine Loop]
 (desktop-agent/src/desktop-app-server.ts)
              │
              ├─────────────────────────────────────────┐
              ▼                                         ▼
     [Claim Filing Cycle]                   [Ticket Follow-up Loop]
    (meesho.ts / flipkart.ts)             (checkClaimStatus every 48h)
              │                                         │
              ▼                                         ▼
    [Submit to Marketplace]                   [Deep-link inspection]
 (Creates claim_automation_follow_ups)    (meesho.ts: /support/ticket/{id})    
              │                                         │
              └────────────────────┬────────────────────┘
                                   │
                                   ▼
                       [Classification Engine]
                     (meesho-scenarios.ts)
                                   │
      ┌────────────────────────────┼────────────────────────────┐
      ▼                            ▼                            ▼
[Action Required]           [Under Review]              [Terminal Status]
(Proof demanded,            (Next check in 48h,         (Approved ₹ / Rejected)
24-48h deadline)            wait for decision)          (is_active = false)
```

### 2.1 The Two Engine Loops
1. **Filing Loop**: Leases filing jobs (claims `ready_for_claim`, `processing`, `reclaim` or `escalated`) for the marketplaces in `CLAIM_AUTOMATION_MARKETPLACES`, opens the panel's persistent supplier profile, fills the form, attaches photo/video evidence, and reads the portal's own ticket ID (Meesho: My Tickets by exact sub order; Flipkart: the Incident ID from the claim's details panel).
2. **Follow-Up Loop**: Leases active rows from `claim_automation_follow_ups` that are due for checking (`next_check_at <= NOW()`). Re-opens the supplier portal using saved session cookies (signing in again when the session has ended, with the login of the latest claim on that panel or the saved login read with the signed-in Admin's sign-in, 1.3.100), inspects ticket status, updates audit records, and triggers desktop OS notifications. When no ticket is due, the same slot may run one read-only **session check** of a saved supplier session (desktop 1.3.64, each panel at most every 6 hours; [DESKTOP-APP.md](DESKTOP-APP.md) §3).

*Rule 14 Enforcement*: The two loops never run concurrently; `poll-guard.ts` ensures only one task operates the supplier browser at a time. Only the active desktop (one PC at a time) gets filing jobs, due follow-ups and claim-agent readings.

### 2.2 How each marketplace's ticket is read (`checkClaimStatus()`)

- **Meesho** (`meesho.ts`): opens the ticket's own page `…/support/ticket/{ticketId}` and classifies its text deterministically (terminal verdicts before progress and action-required states, status chips first; a bare "Resolved" is never read as approval without payout or approval wording). `extractMeeshoResolution` takes the rejection reason or approved amount from the page, and `analyzeMeeshoFollowUpResponse` flags a seller response Meesho asks for (`video_proof`, `clear_waybill`, `outer_box_photo`, `item_details`, `general_reply`). The Support ticket table is the fallback. A signed-out panel is signed in again with the saved login; if that needs a person, the check reports `login_required`.
- **Flipkart** (`flipkart.ts`): the ticket is the **Incident ID** (`IN` + 20 digits). The SPF Claims search never finds an `IN…` ID, so a ticket stored as an Incident ID is read by the claim's tracking ID (sent with the follow-up lease); a stored SPF Claim ID (20–25 digits) is searched directly. The claim lands in one status card (Awaiting your Response, Processing, Approved, Closed for No Response, Not Approved); its details panel gives the approved amount or Flipkart's reason and the claim's Incident ID. A result carrying `incidentId` corrects a stored Claim ID on the server; `incidentChecked: true` with no Incident ID raises a `tracking_failure` operator task (older desktops send neither field).
- **Myntra VB/EJ** (`myntra.ts`): opens `/SPF?ticketId=<ticket>` on the Partner Portal and reads the status line under "Ticket Number".
- **Amazon** (`amazon.ts`, 1.3.84): reads the claim's row on Manage SAFE-T Claims.
- **Ajio**: no reader yet; the follow-up stops with `check_not_supported` instead of guessing.

### 2.3 The nightly run (1.3.92, owner 2026-12-14)

- **When.** One run starts each evening at 23:00 IST (`server/nightly-window.ts`; its window is 23:00-07:00 IST). Every check is scheduled for the start of a run, so the desktop (which checks whatever is due, every 30 minutes when idle and about a minute apart while busy) picks the night's checks up between 23:00 and 23:30 and keeps going past midnight until none is due.
- **Order.** `follow-ups/due` hands checks out one marketplace at a time, account by account, so the desktop keeps one supplier panel open.
- **Next check.** A ticket read waits its interval (`check_interval_hours`, 48 unless a row says otherwise) and is due at the start of the run that interval lands in: read tonight, checked again two nights later. A check that was blocked (signed out, panel held) or failed (page error, not found) is due at the start of the next run. A check that belonged to a run counts from that run, so a long run that spills past 07:00 does not skip a night. A new filing's first check is the run its 48 hours land in.
- **Resume.** A finished check has already moved to a later run and a leased one returns to the queue when its 15-minute lease expires, so an interrupted run carries on where it stopped, and a missed run is caught up as soon as the desktop is on. One desktop at a time leases checks.
- **Start-up.** The server moves every scheduled check not yet due to the start of its run (audited `claim.follow_up_realign`). Once, it cleared the errors desktop 1.3.87's Meesho page timeouts caused (fixed in 1.3.88): Meesho follow-ups stopped as `repeated_errors` before 2026-12-14 12:00 UTC were resumed and active ones had their error count reset (audited `claim.follow_up_rearm`).
- **An open claim is never dropped (1.3.105).** While the claim waits on the marketplace (`submitted`, `under_review`, `escalated`, `reclaim`), three failed reads in a row make the check weekly instead of stopping it; the 30-check budget still applies. At start-up, follow-ups of open claims that had stopped as `repeated_errors` are resumed (audited `claim.follow_up_rearm`).
- **Flipkart Incident ID lookup (1.3.105).** A Flipkart claim stopped after Submit (or found filed) with no Incident ID gets a follow-up with a `CLM-<claim id>` placeholder ticket, first due 30 minutes later (claims already in that state are enrolled at start-up). The desktop reads it by tracking ID and never files. When it reports the Incident ID the server records it as a normal filing (job completed, claim Submitted, register ticket) and closes the claim's open desktop tasks. A read without an Incident ID counts as a miss.
- **Old tasks close (1.3.105).** A `… needs review` task from a ticket check closes when that ticket is read again or the claim is decided; recording a claim's ticket closes every open task the desktop or the claim agent raised for it. Tasks a person raised stay.
- **Tracking state on the PC.** The desktop keeps the state of each ticket it tracks (latest verified status, last check, the marketplace's latest request, reply drafts, retry progress) in `AGENT_DATA_DIR/claim-tracking.json` and backs it up through the server, which writes it to the app's Firebase Realtime Database (project `return-scan-app`, europe-west1) under `claim-tracking/<marketplace>/<account>/<claim id>` with its own service account (`/api/automation/tracking-backup`, `server/tracking-backup.ts`). The server works out every path from its own follow-up row inside the desktop's account scope, so no Firebase token is on the PC and a desktop never reads or changes another account's copies. When a ticket goes final the server saves the claim first, then the desktop deletes the entry here and in Firebase; a failed write or delete is retried. The backup is read once before the desktop first writes to it, so an entry a check rebuilt after the file was lost keeps the reply drafts, status and request its copy holds, and a tracked ticket with no copy is uploaded again. A copy that cannot be read is a failed read, never an empty backup; then only tickets no longer tracked leave the local file and nothing is written. After a failed backup call no other is tried for 10 minutes, and at most 20 queued writes go per pass, so a dead link never slows the night's checks. Every hour the entries are reconciled with the follow-ups the server still tracks: a lost file is restored from Firebase, and any copy of a ticket the server no longer tracks is deleted, so a stale backup never brings back a resolved claim. The database stays the record; the heartbeat shows `trackingBackup` (tickets, pending writes and deletes, last success, last error).

---

## 3. Database Schema

The ticket tracking system spans four synchronized tables in PostgreSQL:

### 3.1 `claims`
The master record of the dispute:
- `id`: Primary key.
- `receipt_scan_id`: Foreign key to `receipt_scans`.
- `marketplace`: `meesho`, `flipkart`, `myntra`, etc.
- `account_name`: Seller account (`VB Exports`, `Ethnic Junction`).
- `sub_order_id_snapshot`: 18-digit sub-order ID (essential for Meesho).
- `awb_snapshot`: Courier return tracking number.
- `claim_amount`: Original requested claim amount.
- `approved_amount`: Actual settlement payout confirmed by marketplace.
- `claim_status`: `ready_for_claim`, `submitted`, `approved`, `rejected`, `manual_action_required`.

### 3.2 `claim_automation_follow_ups`
The automation scheduler table for status checks:
- `claim_id`: Foreign key to `claims`.
- `marketplace_claim_id`: the marketplace's own ticket: Meesho's 9–15 digit ticket (every one so far has 12 digits), Flipkart's Incident ID (`IN` + 20 digits, never the SPF Claim ID), Myntra's 7–8 digit ticket.
- `status_at_last_check`: Full raw text or summary returned by portal.
- `last_checked_at`: Timestamp of previous automated check.
- `next_check_at`: Scheduled timestamp for subsequent check (default +48h).
- `check_count`: Number of automated checks performed.
- `is_active`: Boolean (`true` while open, `false` once resolved or halted).
- `stop_reason`:
  - `ticket_resolved`: Ticket approved, rejected, or paid.
  - `check_not_supported`: Marketplace lacks automated ticket reader.
  - `repeated_errors`: Failed 3+ consecutive checks on a claim that no longer waits on the marketplace (an open one is checked weekly instead).
  - `max_checks_reached`: Exceeded safety inspection limit.

### 3.3 `claim_tickets`
Direct association between return scans and ticket identifiers. Since `v1.3.27`, `recordFollowUpResult()` automatically syncs terminal follow-up verdicts into `claim_tickets` (`Approved` or `Rejected` with `rejection_reason` + `claim_ticket_history`), keeping the Return Register in sync with automated claim tracking.

### 3.4 `claim_automation_jobs`
Execution and audit history of every automated interaction with timestamps, attempt counts, and structured logs.

---

## 4. Desktop Application Integration (`FollowUps.tsx`)

The bundled desktop renderer provides operators with full visibility into all 115+ tickets:

### 4.1 Real-Time StatCards
- **Total Tracked**: Total number of followed-up tickets in the database.
- **Active Tracking**: Tickets currently under automatic 48-hour monitoring.
- **Action Required**: Highlighted count of tickets where the portal requires seller response, clear unboxing videos, or proof within 24–48 hours.
- **Approved / Resolved**: Completed tickets, displaying cumulative settled payout (₹876.57).

### 4.2 Filtering & Search (`filterFollowUps`)
- **Instant Search**: Matches across Ticket ID, Sub-Order ID, AWB, Order Number, Account Name, and last check message.
- **Status Tabs**:
  - `All`: View every recorded ticket.
  - `Action Required`: Filter for tickets demanding immediate operator response.
  - `Active`: Show tickets actively awaiting portal decisions.
  - `Resolved`: Show tickets with completed resolutions (approved or rejected).
- **Portal Filter Pills**: Filter by `Meesho`, `Flipkart`, `Myntra`, `Amazon`, `Ajio`, or `All`.

### 4.3 1-Click Ticket ID Copy
Every Ticket ID features a dedicated clipboard copy button with visual checkmark feedback, allowing instant pasting into portal support pages.

### 4.4 Order Context Display
Displays the marketplace badge, account name, order number, 18-digit Meesho sub-order ID, AWB, and approved settlement amount badges (`+₹<amount>`).

### 4.5 Immediate Check Trigger (`Check tickets now`, `v1.3.27`)
The **Follow-ups** header includes a **Check tickets now** button that calls `POST /api/follow-ups/poll-now` (`engineFollowUpNow()`) to lease and inspect the next due ticket immediately, even if the scheduler is paused or `FOLLOWUP_NIGHTLY_ONLY=1` is set (returns `409` if a worker cycle or browser hold is active).

---

## 5. Meesho Scenarios & Response Detection

`desktop-agent/src/marketplaces/meesho-scenarios.ts` holds the deterministic rules (no model involved):

- **Filing scenarios** (`MEESHO_SCENARIOS`): `customer_wrong_return`, `customer_missing_items`, `customer_damaged_return`, `customer_used_return`, `courier_wrong_barcode`, `courier_damaged_rto`, resolved from the claim's issue code by `resolveMeeshoScenario()`.
- **Seller-response detection** (`analyzeMeeshoFollowUpResponse()`): when the ticket text asks for a new unboxing video, a clear waybill image, outer-box photos, item details, or any reply, the reading is marked action-required (`responseType`: `video_proof`, `clear_waybill`, `outer_box_photo`, `item_details`, `general_reply`) and the desktop raises an OS notification.
- **Terminal states** (`isMeeshoTicketTerminal()`): approved, rejected, paid, reconciled, closed and resolved count as final. The server stops a follow-up once the ticket is approved, rejected, paid or reconciled (`ticket_resolved`); any other reading keeps it active with the next check 48 hours out.

What happens next for each reading (wait, close, draft a reply or an appeal, or hand to a person) is decided by the claim agent on the desktop; see [CLAIM-AGENT.md](CLAIM-AGENT.md).

---

## 6. Verification and Invariants

1. **Rule 1 (Account Scope)**: Follow-ups always filter by the authenticated user's assigned accounts.
2. **Rule 8 (No Secrets)**: Zero credentials, tokens, or environment variables are stored in tickets or follow-up logs.
3. **Rule 13 (Hardware Limits)**: Follow-up checks run under the 256MB V8 heap limit with headless Chromium processes terminated cleanly.
4. **Rule 14 (One Engine, Shared Leases)**: Filing and follow-ups never conflict over browser resources.


---

## 7. Meesho Claims Summary

Aggregate counts for the **104 Meesho claims** in the production database (`return-scan_youthnic`) at the 2026-11-30 audit:

- **Submitted with active 12-digit Meesho tickets**: 77 claims (total claimed: ₹49,926.00)
- **Approved settlements with payouts**: 2 claims (total paid: ₹876.57)
- **Ready for claim (queued for filing)**: 17 claims
- **Waiting for approval (staged)**: 6 claims
- **Manual intervention required / failed**: 2 claims (one with the parcel condition unverified, one with a page error)

The per-claim directory (sub-order IDs, AWBs, ticket IDs) was removed on 2026-11-30: it is customer data and does not belong in a public repository (rule 9). Use the console (`/claims`, the Follow-ups tab) or a scoped database query to see individual claims.
