# Meesho Return Claim Capture & Desktop Automation Guide

This document explains the end-to-end architecture, field mappings, mobile capture flow, Firebase Storage integration, Return Register Ticket ID linkage, and Windows Desktop EXE Claim Automation Bot for Meesho returns.

---

## 1. Architecture Overview

```
                               ┌────────────────────────────────────────────────────────┐
                               │               Android Warehouse Scanner                │
                               │  - CameraX / Zebra Barcode Scanner                     │
                               │  - Claim Details Capture Activity                      │
                               │  - 480p SD MP4 unboxing video (template ≤25 MB)        │
                               │  - WorkManager Background Evidence Sync                │
                               └───────────────────────────┬────────────────────────────┘
                                                           │
                                                           │ POST /api/claims/unified-create
                                                           ▼
┌────────────────────────────────────────────────────────────────────────────────────────────────────────┐
│                                       Express & PostgreSQL Backend                                     │
│  - Return Register: receipt_scans, receipt_scan_items, receipt_scan_issues                             │
│  - Claim Management: claims, claim_media, claim_status_history, claim_tickets                          │
│  - Automation Queue: claim_automation_jobs, claim_automation_agents, marketplace_credentials           │
│  - Ticket ID Sync: syncClaimTicketToRegister() links Ticket Code & Status directly to Register         │
└───────────────────────────┬────────────────────────────────────────────┬───────────────────────────────┘
                            │                                            │
                            ▼                                            ▼
┌───────────────────────────────────────┐            ┌───────────────────────────────────────────────────┐
│           Web App Register            │            │       Windows Desktop Claim Bot (Electron app)    │
│  - /register (Return Scan Register)   │            │  - Electron claim bot (npm run desktop)           │
│  - Real-time Ticket ID & Status Badge │            │  - Built-in supplier browser (WebContentsView)    │
│  - Approved 19-Column CSV/XLSX Export │            │  - Automates Meesho Supplier Portal Submissions   │
│  - /claims (Claims & Automation Hub)  │            │  - Reads ticket ID from My Tickets -> Database    │
└───────────────────────────────────────┘            └───────────────────────────────────────────────────┘
```

---

## 2. Field Mappings & Pre-filling Rules

All identifiers are derived directly from the loaded marketplace return reports and physically scanned return data:

| Field Name on Meesho Panel | Return App Database Column | Description & Behavior |
| :--- | :--- | :--- |
| **Sub Order Number** | `expected_return_items.display_order_item_id` / `order_line_id` / `receipt_scan_items.order_item_id` | **Order Item ID**. Pre-filled automatically. Has quick copy button. |
| **AWB Number** | `expected_returns.tracking_id` / `receipt_scans.scanned_tracking` | **Tracking ID**. Pre-filled automatically. Has barcode scan fallback. |
| **State of the packet** | Operator-observed condition (`Intact` / `Tampered` / `Unknown`) | The phone's picker starts on **Tampered**, with Intact as the other choice (APK v1.0.176). The desktop picks Intact only when Intact was recorded; anything else, `Unknown` and empty included, is filed as Tampered (owner decision 2026-12-08, "Tampered everywhere"). |
| **Packet ID** | `receipt_scans.flyer_id` | **Meesho Flyer ID**. Pre-filled if scanned during return. Manual edit & barcode scan allowed. If no flyer was scanned, defaults to `"NA"`. |
| **Product SKU Details** | `skus.code`, `product_master`, catalog thumbnail image | Removed Good / Bad counters (as opening a claim implies bad quantity by default). Displays catalog photo, SKU, Master SKU, and badge `Bad Qty: 1 (Issue Claim)`. |

---

## 3. Auto-Generated Description Template (Team Tullipprints)

When the issue is selected, the claim's description in Return App is pre-filled automatically with the exact Tullipprints team format below. **The desktop does not type this text into Meesho** (since 1.3.59): it types the short factual description described in [section 6](#6-desktop-claim-bot-installed-app).

### For "I have received wrong return":
```text
Team,

Please Note This Sub Order ID <subOrderId> Has received Us the wrong please check attached all the proof and video and make sure we claim will be approved

Sub Order ID: <subOrderId>
AWB Number: <awb>
State of the packet: <Intact | Tampered | Unknown — Unknown blocks auto-submit>
Packet ID: <packetId>

Regards,
Return Team Tullipprints
```

### For "Item/s are missing in my return":
```text
Team,

Please Note This Sub Order ID <subOrderId> has arrived with missing item/s: <subIssueLabel>. Please check attached proof and video and make sure our claim will be approved.

Sub Order ID: <subOrderId>
AWB Number: <awb>
State of the packet: <Intact | Tampered | Unknown — Unknown blocks auto-submit>
Packet ID: <packetId>
Claim Amount: Rs. <missingAmount>

Regards,
Return Team Tullipprints
```

---

## 4. Ticket ID Linkage with Return Register

### The Synchronizer: `syncClaimTicketToRegister()`
Located in [`server/claim-automation-service.ts`](../server/claim-automation-service.ts).

1. **On Mobile Claim Creation (`POST /api/claims/unified-create`)**:
   - Creates a pending claim ticket with initial code `CLM-<claimId>`.
   - The same claim sent again after it was filed or closed keeps its ticket and status, and queues no job. A claim in Reclaim is queued and keeps its old ticket until the new one is filed: a `CLM-` placeholder never replaces a marketplace ticket.
   - Links `receipt_scan_issues.claim_ticket_id` to `claim_tickets.id`.
   - Marks the return scan in the Return Register with status `Draft`.
   - Attaches to the saved bench scan only: it never creates a scan and never invents a received line (a scan with no line keeps just its ticket).
2. **On Desktop Automation Bot Submission (`completeJobSubmission`) / Manual Resolve**:
   - The desktop bot extracts the actual Meesho Support Ticket / Claim Reference ID (e.g., `777535617152` — Meesho ticket IDs are digits only, never `M-` prefixed; every one so far has 12 digits, and the reader accepts 9–15).
   - Updates `claim_tickets.ticket_code = marketplaceClaimId` and `status = 'Raised'`.
   - Inserts audit entry in `claim_ticket_history`.
3. **Visibility**:
   - **Return Register Table (`/register`)**: Directly shows the Ticket ID chip and status (`Raised`, `Draft`, `Approved`, `Rejected`).
   - **Approved Export (19 Columns)**: Column 16 (`Ticket ID (Only If Return Received Issue)`) and Column 17 (`Ticket ID Status`) contain the ticket code and status.
   - **Operational Export**: Traceability columns reflect flyer ID, tracking validation, and ticket code.

---

## 5. Firebase Setup & Android SDK Integration

### 1. `google-services.json`
Placed at `android/app/google-services.json`:
- **Project Number:** `1055211807035`
- **Project ID:** `return-scan-app`
- **Firebase Database URL:** `https://return-scan-app-default-rtdb.europe-west1.firebasedatabase.app`
- **Storage Bucket:** `return-scan-app.firebasestorage.app`
- **Client App IDs:** `return.youthnic.app` and `shop.youthnic.returnscan`

### 2. Gradle Configuration
- **Root `android/build.gradle`**:
  ```groovy
  plugins {
      id 'com.android.application' version '8.7.3' apply false
      id 'org.jetbrains.kotlin.android' version '2.0.21' apply false
      id 'com.google.gms.google-services' version '4.4.2' apply false
  }
  ```
- **App `android/app/build.gradle`**:
  ```groovy
  plugins {
      id 'com.android.application'
      id 'org.jetbrains.kotlin.android'
      id 'com.google.gms.google-services'
  }
  dependencies {
      implementation platform("com.google.firebase:firebase-bom:33.5.1")
      implementation "com.google.firebase:firebase-analytics"
      implementation "com.google.firebase:firebase-storage"
  }
  ```

---

> Android Firebase note: the app declares Firebase gradle deps and ships `google-services.json`, but the Android client never calls Firebase directly — evidence uploads go to the server media endpoint and the server archives to Cloud Storage. RTDB on the device is unused (only the desktop AI-assist path writes sync hints).

## 6. Desktop Claim Bot (installed app)

The claim bot runs inside the Return App desktop window (operator guide: [DESKTOP-APP.md](DESKTOP-APP.md)):

```bash
npm run desktop           # dev: bundle and launch from the repo
npm run desktop:pack      # local unpacked build (dist-electron/win-unpacked) for rapid testing
```

Sign in on that window. The bot then keeps polling while the app is running, including after the window is closed to the tray. Scan stays on the website and the phone. The installed app (NSIS, `npm run desktop:dist`) starts with Windows via auto-start plus the `ReturnAppClaimBot` Scheduled Task, which also restarts it after a crash. Supplier logins are set up panel by panel in **Settings** (Connect, Show saved login); see [DESKTOP-APP.md](DESKTOP-APP.md) §2. The server queues Meesho jobs because `meesho` is in `CLAIM_AUTOMATION_MARKETPLACES` (the default), and only the active desktop leases them.

Sign out asks for confirmation first, because it stops the 24/7 bot until the next sign-in.

A refused order is never claimed. When Meesho shows its red packaging-policy "not eligible" message under the AWB field, the job moves to stage `not_eligible`: the browser is closed, the cached evidence is deleted, the bot continues with the next job, and the server sets the claim to `manual_action_required` with the refusal text as a remark. It also clears any marketplace reference and completion time the job may carry from an earlier run, so a refused order never shows a ticket number. The Claims page shows these jobs under the **Not eligible** tab with a **Record Manual Claim** action.

### Filing flow (desktop 1.3.59 – 1.3.63, built from the live Supplier Panel on 2026-12-08)

1. **Checks before the portal opens.** The claim needs an item-numbered sub order (`<order>_<item>`), the AWB and the Packet ID; any one missing stops with `claim_ids_missing` and nothing is filed. A scan with issues on more than one sub order stops with `multiple_sub_orders` (Meesho takes one sub order per ticket).
2. **Sign-in.** A signed-out panel is signed in with the saved login; the desktop presses Log in itself and holds for a person on a captcha or a one-time code ([DESKTOP-APP.md](DESKTOP-APP.md) §2).
3. **One ticket per sub order.** My Tickets rows name no order, so the bot types the claim's exact sub order into the My Tickets search box, which matches only that exact sub order (the bare order number returns nothing). A ticket listed under the claim's issue is recorded (`ticket_recovered`) instead of filing again; one under another issue stops for a person (`duplicate_ticket_found`); a claim reopened as Reclaim files a new ticket beside the earlier one. A search that does not take effect stops with `ticket_search_unsettled` and says why (`no_search_box`, `list_not_loaded`, `search_chip_missing`, `list_not_filtered`, `script_error`, with the page path); nothing is filed and the job is queued again.
4. **The issue page.** Returns/RTO & Exchange (`/support/1`) is one flat list of issue buttons, so the bot clicks the claim's issue by its **exact label** (never partial text, which once hit the "Reduce RTO and returns" side link). If that does not open it, it opens the issue page directly: `/support/1/1` "I have received wrong return", `/support/1/2` "Item/s are missing in my return", `/support/1/139` "I have received a wrong barcoded package in RTO". Then **Raise a Ticket** opens the form, and the form's **Issue** box must name the claim's issue (`issue_mismatch` or `issue_unconfirmed` otherwise).
5. **Fields.** Sub Order Number, AWB, State of the packet (Intact only when recorded, otherwise Tampered), Packet ID, and the Callback Number only when the claim carries one.
6. **Uploads, per form.** Each box counts only when the portal acknowledges the file. The customer-return forms (wrong return, missing items) have boxes ending `_6` (barcode image), `_7` (product images), `_8` (reverse waybill), `_9` (unpacking video, `.mp4` of at most 23 MB) and `_12` (extra attachments); the RTO form has `_6`, `_7`, `_8` and `_10`.
7. **Description** (at most 1000 characters, read back; `description_not_taken` otherwise). It is short and built only from the claim's own data (`meeshoFilingDescription`): one sentence for the issue, for missing items the missing parts and units, then the references, then a line about the attachments. The packet state appears only when it was recorded. Example with synthetic data: *We received a wrong product in the return. Sub Order ID: SYN-1234567890_1, AWB: SYN-AWB-1, Packet ID: SYN-PKT-1, Ordered SKU: SYN-SKU-1. Product images, the reverse waybill and the unpacking video are attached.*
8. **Submit.** An account that needs approval stops at `prepared`. Otherwise the desktop records the `submitting_clicked` checkpoint on the server and presses Submit.
9. **After Submit.** My Tickets is searched again for the sub order, and the one new ticket under the claim's issue is stored (never a sibling sub order's ticket). Several new ones stop for a person. No new ticket stops with `ticket_id_missing`; since 1.3.63 the message quotes what Meesho showed after Submit ("Meesho showed after Submit: …"), and form messages stop with `submit_form_errors`. If the search itself did not take effect, the message says the ticket was not read and must be recorded by hand.
   **Policy refusals (1.3.74; owner, 2026-12-10).** Meesho answers Submit with one of two messages when the order breaks its own packaging policy: "As Per Meesho's Packaging policy, … are not eligible for Wrong/Damaged/Missing/Used Claims" (customer returns) or "As per the updated RTO Claims Policy …, RTO claims can only be raised for orders shipped in genuine barcoded packages where both the AWB and packet barcode have been …" (RTO). When the form is still open and one of them is the only thing Meesho added to the page, the desktop searches My Tickets too. No ticket for the sub order: the job ends `not_eligible` with checkpoint `refused_by_policy`. A new ticket is recorded as usual; any other ticket (a Reclaim's earlier one too), or a search that does not take effect, goes to a person.

   **Such a claim can never be filed (owner, 2026-12-12).** The order's package and label were not linked when it was shipped. The server rejects it: claim **Rejected** with "Package And Label Not Linked - Forward Team Mistake. Ticket ID: NULL. Meesho: <its words>" in the claim's details, history and remarks; the Return Register ticket **NULL**, Rejected, with that reason (stored as `NULL-<scan id>` because ticket codes are unique; the register and the dashboard show "NULL"); and the claim's open operator task closed. The evidence is kept. It applies only to stops in which Meesho kept its form open and so took nothing (`refusedUnderPolicy`): the desktop's refusal, "Meesho kept the claim form open …", and the "Not eligible on Meesho: …" line under the AWB before Submit. A form Meesho closed (it may have taken the claim), a stop saying My Tickets lists a ticket or could not be searched, and any claim that holds a ticket from an earlier filing (a Reclaim) go to a person. At start-up the server finishes the refusals made before this rule: claims an older desktop left waiting, and claims a 1.3.73+ server rejected with Meesho's words and a CLM- ticket; a person's own rejection is left alone (`rejectRefusedByPolicy`).
10. **Retries before Submit only.** A page hiccup before Submit (form not opening, search unsettled, description not taken) returns `failed`, so the server queues the job again until its attempts run out; on a run an operator approved, it stops for a person instead. After `submitting_clicked`, every stop except a policy refusal (step 9) goes to a person: search the sub order on My Tickets first, and never retry blind.

### Result on 2026-12-09 (production, warehouse PC)

- Filed by the desktop with no person: claims 802, 803, 805, 806 (wrong barcoded RTO), 807 and 829, tickets 796798529641, 796798588238, 796798699675, 796798738508, 796798777284 and 796798460825. Each ticket was checked on My Tickets under its own sub order and issue.
- RTO claims 804, 808, 809 and 830 reached Submit, but Meesho raised no ticket (My Tickets: No Results). The owner recorded them as rejected: "Meesho RTO Policy: RTO claims require genuine barcoded packet & AWB barcode scanned". Do not file them again. Meesho's own text for this, first read on 2026-12-10, is in step 9.

### Bot log file

The installed app has no console, so every bot message is also appended to a daily log file at `~/.taskflow-claim-agent/logs/bot-YYYY-MM-DD.log` (UTF-8, async writes, files older than 7 days deleted once a day). No password, token or cookie value is ever logged. This file is the first place to look when a claim does not go through.

### Key Features of the Desktop Bot
1. **Agent Registration & Heartbeat**:
   - Connects to `https://return.youthnic.shop/api/automation/agent/register`.
   - Receives API Key and heartbeat interval.
   - Reports current task and online status.
2. **Automated Polling Queue**:
   - Continuously queries `/api/automation/agent/poll`.
   - When a Meesho claim job is queued or approved, claims the job (`stage = downloading_media` -> `submitting`).
3. **Built-in supplier browser**:
   - The desktop app's own browser (Electron `WebContentsView`, the default) with one persistent profile per panel; `BROWSER_ADAPTER=external` drives Edge/Chrome over the Chrome DevTools Protocol instead.
   - Keeps the Meesho supplier cookies across restarts. While idle, the engine checks the saved session at most every 6 hours without typing anything ([DESKTOP-APP.md](DESKTOP-APP.md) §3).
4. **Sign-in, captcha and one-time codes**:
   - The desktop types the saved login and presses Log in itself, at most twice in 30 minutes.
   - On a captcha, a one-time code or a refused login it holds: the claim waits with `login_required`, the panel shows Needs sign-in, and the claim continues once a person finishes the login in the Browsers tab.
5. **Form submission and the ticket ID**:
   - Follows the filing flow above, then calls `POST /api/automation/jobs/:id/complete` with the ticket read from My Tickets, which triggers `syncClaimTicketToRegister()`.
6. **Local Disk Space Cleanup (`cleanClaimEvidenceFiles`)**:
   - Once the submission completes successfully (`stage === 'completed'`), the agent immediately invokes `cleanClaimEvidenceFiles(claimId)`.
   - Recursively deletes the temporary `claim-${claimId}` directory, removing downloaded photos and unboxing videos so the workstation disk never runs out of space.

---

## 7. Web Claims Portal & Evidence Review (`/claims`)

- **Overview & Analytics**:
  - Live aggregated merchandise values in Indian Rupees (`₹`) via `formatInr()`.
  - Status lifecycle breakdown: `Ready for Claim`, `Submitted`, `Processing`, `Waiting for Approval`, `Approved`, `Rejected`, and `Manual Action Required`.
  - Manual `↻ Refresh` button and auto-reload on tab activation.
- **Desktop Automation Job Tabs** (Claims > Desktop automation):
  - `All` · `In progress` · `Needs manual action` · `Not eligible` · `Filed`.
  - Not-eligible and manual-intervention jobs carry a warning badge with the reason; the claim view offers **Record Manual Claim** for them.
  - A marketplace reference is shown only when the job stage is `completed`.
- **View Details Modal**:
  - Eliminates horizontal scrollbars with responsive styling (`max-width: min(1080px, 95vw)` and `overflow-x: hidden`).
  - 1-click quick-copy pills with visual tooltip (`Copied!`) for Tracking ID, Order ID, and Description.
  - Automation status card showing bot host, stage, attempts, and error logs.
  - Visual Evidence Gallery displaying master catalog photo alongside received photos.
  - High-resolution click-to-zoom Lightbox modal with keyboard `ESC` and backdrop dismissal.
  - Embedded HTML5 `<video>` player streaming 480p unboxing videos directly via `GET /api/claims/:id/media/:mediaId`.

---

## 8. Mobile Capture & Reset Lifecycle (`ClaimCaptureActivity`)

- **Upload Progress Bar**: Visual determinate dialog tracking file-by-file upload (`Uploading evidence files (x of y)...`) with percentage progress. If network jitter occurs, background sync automatically hands off to Android `WorkManager`.
- **Instant Form Reset**: After submission, the operator is prompted with **"File Next Return (Start Again)"**, which calls `resetFormForNextClaim()` to clear all photo slots, video URI, inputs, and claim state back to zero, focusing the barcode input for the next return.

