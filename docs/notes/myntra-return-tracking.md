# Myntra EJ/VB return tracking

`/tracking` tracks the November 2026 cohort onward. Upload one seller report per file: seller `45833` resolves to Myntra EJ, and `10708` to Myntra VB. Names in the filename never select an account.

## Import

Preview the CSV, inspect the account, dates, counts, column mapping and error list, then confirm import. The commit checks the preview's SHA-256 file hash. Re-uploading identical bytes is idempotent within the account. All source rows remain in upload history, including review, quarantine, duplicate and out-of-range rows.

Customer returns use `return_created_date`; Courier Returns (RTO) use `order_rto_date`. The source is displayed next to Return Creation Date. `1970-01-01`, including timestamp forms, is empty. No order-created-date fallback is used. Slash dates require confirmation that the source profile is M/D/YYYY.

Customer identity is account + return ID + order line ID. RTO identity is account + order line ID + RTO date. AWBs are aliases, not identity keys. Fully represented scientific notation expands to text; rounded notation requires review. A verified newer RTO correction keeps the established record and links.

Supply the actual report export timestamp where available. Newer snapshots win; older snapshots do not overwrite. Unknown or equal ordering with different content is flagged.

A dated `lmdo_last_modified_on` is the Myntra delivery date, for both PPMP and FBM, Customer Returns and RTO (owner, 2026-12-11). On import the accepted snapshot's LMDO becomes `actual_delivered_at` with `actual_delivery_source = 'lmdo_last_modified_on'`. It drives SPF aging, late-delivery tasks, RNR draft invalidation and delayed RTS. It is not a warehouse receipt: `first_receipt_at` stays separate. A blank LMDO never creates a delivery. A later snapshot with a blank LMDO does not erase an earlier delivery date, and an LMDO never replaces delivery evidence from another source. An LMDO value that cannot be parsed, or that is after the reference day, sends the row to review (`invalid_lmdo_timestamp`, `future_lmdo_timestamp`) and is not used as a delivery. Delivery evidence from another source is shown as Verified delivery. An identical re-upload that fills in LMDO deliveries is reported as a change, not as idempotent. Portal status Delivered without an LMDO date is still a portal-delivered discrepancy.

## Receipts and coverage

Scan saving, upload-after-scan and Admin reconciliation share the same account-scoped matcher. Customer forward-AWB scans do not prove receipt. RTO forward AWBs can match. Ambiguous events and zero/missing line receipts create intake review records rather than guessing. Scan links are unique; the earliest verified receipt is retained.

An Admin must confirm each covered model/warehouse combination using `GET` and `POST /api/returns/tracking/policy-scopes`. POST takes `marketplaceId`, `model`, `warehouseId`, optional `receivingSite`, `active` and `note`. Scopes are switched on/off, never deleted, and changes are audited. Unconfirmed coverage blocks SPF preparation, including FBM.

Admin `POST /api/returns/tracking/reconcile` takes `marketplaceId` and reconciles existing scans. Operator notes are separate from generated delivery remarks and are audited.

## SPF v5.1

All aging uses IST calendar dates, with creation as day zero:

- No verified receipt: day 60 through day 120 inclusive is eligible for RNR.
- Expiring soon means at most 20 days remain, including the deadline day.
- Receipt on days 61–120 creates a late-receipt task and invalidates an unsubmitted RNR draft.
- Verified delivery after day 120 can qualify for delayed RTS/RTO, through delivery date + 7 inclusive.
- Portal-only Delivered requires POD/handover/scan verification, not an automatic claim.
- Preparing a claim saves a local Draft. Recording a 7–8 digit Partner Portal SPF ticket marks it Submitted. This page does not file claims in Myntra.
- One active claim per account/order; eligible lines are grouped. Receipt after filing retains the existing ticket and creates a follow-up task.

Acceptance dates: 2026-11-01 + 60 = 2026-12-31; + 120 = 2027-03-01; + 121 = 2027-03-02. 2026-11-30 + 60 = 2027-01-29.

Tracking-backed claims remain visible in Claims list, detail and export without a receipt scan. Tracking filters apply to list and CSV; count tables count distinct account/order pairs separately by stored return type, with lines and units shown separately.

## Validation boundary

Fixtures are synthetic. On 2026-12-11 the real VB November report (seller 10708) was imported into a local test database only: 8,238 rows, 7,334 accepted, 904 review, 0 fatal. 7,581 rows received an LMDO delivery date, which equals the number of dated LMDO cells in the file, all with status Delivered or Ret Delivered. No EJ original file was tested. The synthetic VB cohort has 8,238 lines: 5,419 Customer Returns and 2,819 Courier Returns. Warehouse policy coverage and live Partner Portal filing require operational confirmation.
