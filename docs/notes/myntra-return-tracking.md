# Myntra EJ/VB return tracking

`/tracking` tracks the November 2026 cohort onward. Upload one seller report per file: seller `45833` resolves to Myntra EJ, and `10708` to Myntra VB. Names in the filename never select an account.

## Import

Preview the CSV, inspect the account, dates, counts, column mapping and error list, then confirm import. The commit checks the preview's SHA-256 file hash. Uploading the same file again with the same export time changes nothing. All source rows remain in upload history, including review, quarantine, duplicate and out-of-range rows.

Customer returns use `return_created_date`; Courier Returns (RTO) use `order_rto_date`. The source is displayed next to Return Creation Date. `1970-01-01`, including timestamp forms, is empty. No order-created-date fallback is used. Slash dates, LMDO included, require confirmation that the source profile is M/D/YYYY; until it is confirmed, a file with slash creation dates is refused, because it would replace known dates with none.

Customer identity is account + return ID + order line ID. RTO identity is account + order line ID + RTO date. AWBs are aliases, not identity keys. Fully represented scientific notation expands to text; rounded notation requires review. A verified newer RTO correction keeps the established record and links.

Saved scans are matched after the report is committed, one small transaction each, so a bench scan waits for the save at most (about 3 seconds for 8,238 lines), never for the matching. Every import matches all of the account's scans that still miss a link, so scans left out by a restart or an error are linked by the next import. The result screen says how many scans failed.

Supply the actual report export timestamp where available. A time in the future is refused, and a report is never read as older than the newest LMDO in it, so a date typed without its time does not lose to that morning's report. `reportOrder()` decides each row once: a newer report wins, an older one does not overwrite, and an equal or unknown order with different content is flagged. Only a date typed with its time is exact. A date alone, or a time read from the newest LMDO, is the earliest the report can be, so such content counts as possibly as new as its upload and a later report must be newer than that upload to replace it; two LMDO times are compared as they are. The result screen says how many changed returns were not updated because the report does not look newer, also on a second try; uploading the same file with its real export time then applies them. A return date that arrives or changes after the parcel came back runs the receipt rules again (late-delivery task, draft cancelled).

A dated `lmdo_last_modified_on` is the Myntra delivery date, for both PPMP and FBM, Customer Returns and RTO (owner, 2026-12-11). On import the accepted snapshot's LMDO becomes `actual_delivered_at` with `actual_delivery_source = 'lmdo_last_modified_on'`. It drives SPF aging, late-delivery tasks, RNR draft invalidation and delayed RTS. It is not a warehouse receipt: `first_receipt_at` stays separate. A blank LMDO never creates a delivery. A later snapshot with a blank LMDO does not erase an earlier delivery date, and an LMDO never replaces delivery evidence from another source. An LMDO value that cannot be parsed, or that is after the reference day, sends the row to review (`invalid_lmdo_timestamp`, `future_lmdo_timestamp`) and is not used as a delivery. Delivery evidence from another source is shown as Verified delivery. An identical re-upload that fills in LMDO deliveries is reported as a change, not as idempotent. Portal status Delivered without an LMDO date is still a portal-delivered discrepancy.

## Month, delivery, guides and live notice (2026-12-22)

- **The month is required.** Both upload routes (`/upload/preview`, `/upload/commit`) take `reportMonth` (`YYYY-MM`, from 2026-11 to the current month; `reportMonthError`). A line whose own return date is in another month is kept in upload history as `outside_range` with reason `other_month` and is never imported; a file with no line in the chosen month is refused and names the months it does hold. The month is stored in `upload_batches.report_month` (additive column, default empty for older batches) and is part of the re-upload check, so the same file chosen for another month is a new import. Not to be confused with the page filter `reportMonth`, which is the month of the return's creation date.
- **Reports by month.** `GET /api/returns/tracking/uploads` lists the committed reports and the months from the rollout to today; the page shows an account by month grid and offers Upload or Upload again from each cell. For an older batch without a chosen month the grid derives the month from `report_from`.
- **Delivered or not.** Each row carries `deliveryState`: `delivered` (a dated LMDO delivery or a bench receipt), `portal_delivered` (the portal status only, not proof) or `not_delivered`. The summary adds `opensSoon` (not delivered, SPF window opens within 7 days, day 53 to 59; status filter `opens_soon`).
- **Notice.** After a new (not idempotent) import the server publishes `tracking.report` on `/api/live` with `notDelivered`, `claimNow`, `dueSoon`, `opensSoon` for that account (scoped like every live event). The page shows it as a banner and reloads. The persistent copy is the page's Needs attention list, worked out from the summary on every load; there is no scheduler, so a return that crosses day 60 overnight shows on the next load, not as a push.
- **Claim guides per marketplace live in one file**: `server/return-tracking-marketplaces.ts` (`claimGuideFor`, served with each account's live coverage by `GET /api/returns/tracking/marketplace-guides`). Add Ajio or another marketplace by adding one entry there; the page, dialog and tests read it. Myntra VB and EJ share one entry. What Myntra's SPF form asks for an undelivered (RNR) claim is listed under `unconfirmed` until someone confirms it on the live form.

## Receipts and coverage

Scan saving, upload-after-scan and Admin reconciliation share the same account-scoped matcher. Customer forward-AWB scans do not prove receipt. RTO forward AWBs can match. A scan made with the Order ID or the line ID is a receipt when the lookup row it chose carries the return AWB; a lookup row that carries only the forward AWB is not. Ambiguous events, partial receipts, every other line of a parcel the bench opened that was short or missing, and a tracked order line scanned under an AWB the report does not know create intake review records rather than guessing. Scan links are unique; the earliest verified receipt is retained.

A return named by an open intake review may already be in the building, so it is not claimed (`scanned_at_bench_unconfirmed`). After checking, a person presses **It is not this return** in the row's Details (`POST /api/returns/tracking/:id/not-at-bench`, audited). The answer is kept in `released_ids`, so a later report does not undo it.

When a return has both a Myntra delivery and a bench receipt, the earlier one is the day it came back, in SQL (`LEAST`) and in TypeScript (`arrivalDay`).

An Admin decides per account, model and warehouse on `/tracking` → **Claim coverage** (`GET` and `POST /api/returns/tracking/policy-scopes`; the GET lists every combination seen in the reports with `active` true, false or null). Scopes are switched on or off, never deleted, and every change is audited.

- **Claim:** the returns are offered for SPF claims.
- **Track only:** the returns stay in the records and are never offered (`claims_switched_off`); they are not counted as needing verification.
- **Not decided:** nothing is claimed, and the page says how many returns in a claim window wait for the decision (`claimBlocked`, view `claim_blocked`).

Owner decision (2026-12-11): SPF claims only for Myntra VB, PPMP, warehouse 14417. The FBM warehouses are tracked and never claimed. Set in production the same day: 14417 on Claim, all 40 FBM warehouses of the November report on Track only. A warehouse that first appears later starts undecided.

Admin `POST /api/returns/tracking/reconcile` takes `marketplaceId` and reconciles existing scans. Operator notes are separate from generated delivery remarks and are audited.

## SPF v5.1

All aging uses IST calendar dates, with creation as day zero:

- No verified receipt: day 60 through day 120 inclusive is eligible for RNR.
- Expiring soon means at most 20 days remain, including the deadline day.
- Receipt on days 61–120 creates a late-receipt task and invalidates an unsubmitted RNR draft.
- Verified delivery after day 120 can qualify for delayed RTS/RTO, through delivery date + 7 inclusive.
- Portal-only Delivered requires POD/handover/scan verification, not an automatic claim.
- Preparing a claim saves a local Draft. Recording a 7–8 digit Partner Portal SPF ticket marks it Submitted and starts its ticket checks. This page does not file claims in Myntra, and the desktop never does either for these claims: it files bench claims only.
- A ticket is recorded with the day the claim was filed (`filedOn`, today unless changed), and the return is judged as it stood on that day. A draft cancelled because the parcel came back later can still take its ticket; the received-after-filing task is then raised. A claim filed straight from the claim file is recorded with **Record its ticket** in Details, draft and ticket together. Myntra's ticket is a fact: when the data does not fit it (delivered before the filing day, outside the window, switched-off warehouse, a bench claim on the order), the app refuses it once, gives every reason together, and saves it after the person confirms with **Myntra gave me this ticket** (`confirmed: true`). An SPF ticket never goes onto a bench claim. An SPF claim's ticket number belongs to it alone, except between the two corrections that put a crosswise mix-up right; two bench claims of one order may share the order's one ticket. A wrong number is corrected with **Correct it** in Details while the claim is open, and the history keeps both numbers. On a decided claim, use Reclaim. The claim is saved in the category that applied on the filing day. A ticket entered in Claims marks the tracking rows too.
- A rejected SPF claim is filed again through **Reclaim** in Claims: a person files it on Myntra and enters the new ticket there, which replaces the old one.
- One claim per account/order: any other live claim of the order, a bench claim included, takes it out of claim demand and the row names that claim. A bench claim Myntra rejected paid nothing and frees the order; a rejected SPF claim keeps it (Reclaim). Whether Myntra accepts a second claim on an order after rejecting one is not known. The desktop queue refuses a bench claim whose order already has a filed SPF claim that was not rejected, also after Reclaim. Eligible lines are grouped. Receipt after filing retains the existing ticket and creates a follow-up task.

Acceptance dates: 2026-11-01 + 60 = 2026-12-31; + 120 = 2027-03-01; + 121 = 2027-03-02. 2026-11-30 + 60 = 2027-01-29.

Tracking-backed claims remain visible in Claims list, detail and export without a receipt scan. Tracking filters apply to list and CSV; count tables count distinct account/order pairs separately by stored return type, with lines and units shown separately.

## Action queue and claim file

The page opens on **Tracking queue**, excluding dated deliveries, verified receipts and portal-only Delivered records. **Delivered records** retains them without a claim-demand highlight unless they qualify for a timely delayed RTS/RTO claim. **All records** remains available. Account buttons select Myntra EJ or VB and preserve the other filters. The return-volume tables are collapsed by default and explicitly cover all statuses.

Only eligible RNR, timely delayed RTS/RTO and in-window undelivered drafts are highlighted. Portal-only delivery, normal delivery, expired claims and verification problems are not claim demand. **SPF claim demand** selects those candidates and excludes orders with any other live claim.

The header shows the date of each account's newest Myntra report and warns when it is more than 3 days old; a claimable row warns when that return was last in an older report. Deliveries after the report are not known here, so upload a fresh report before filing.

**Download SPF claim file** uses `GET /api/returns/tracking/export?format=spf`. It retains account, dates, report month, return type, model, warehouse and search filters, but replaces status and receipt-state filters with policy claimability. It exports one row per account/Order ID, collecting candidate line IDs, return IDs, AWBs and SKUs, summing candidate quantities and using the earliest candidate deadline and its category/date basis. It includes policy version 5.1, category, window-opening date (IST), deadline, evidence requirements, the Myntra report date the claim relies on, Partner Portal filing channel, policy checks and a factual draft description. No candidates produces a header-only file. Normal CSV export still exports the selected record view.

This is a preparation file, not a marketplace bulk-upload template or an evidence bundle. Confirm Forward QC video on VMS for NPR, previous tickets, coverage, OTC/Swipe handovers, refused delivery and possible clawback before filing via Partner Portal → Support → Seller Protection Fund. Damage, partial, wrong-item and shortage claims require inspection evidence and must not be inferred from return aging; their seven-day windows are not automatically classified by this tracker.

## Validation boundary

Fixtures are synthetic. On 2026-12-11 the real VB November report (seller 10708) was imported into a local test database only: 8,238 rows, 7,334 accepted, 904 review, 0 fatal. 7,581 rows received an LMDO delivery date, which equals the number of dated LMDO cells in the file, all with status Delivered or Ret Delivered. No EJ original file was tested. The synthetic VB cohort has 8,238 lines: 5,419 Customer Returns and 2,819 Courier Returns. Warehouse policy coverage and live Partner Portal filing require operational confirmation.
