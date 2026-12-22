# AJIO and Flipkart return tracking

Added 2026-12-22 (`web-app` 1.3.97) on the Return tracking page (`/tracking`), next to Myntra. Myntra is unchanged and has its own note: [myntra-return-tracking.md](myntra-return-tracking.md).

Nothing here files a claim. A person files on the marketplace and records the ticket. The desktop engine does not file or follow up these claims.

## Code

| Part | File |
|---|---|
| Claim windows and per-marketplace facts | `server/return-tracking-policy.ts` |
| Workbook parsers | `server/return-tracking-profiles.ts`, `server/xlsx-stream.ts` |
| Background import jobs | `server/return-tracking-imports.ts` |
| Saving, scan matching, status, snapshot | `server/return-tracking.ts` |
| Drafts, tickets, verified status, claim files | `server/return-tracking-claims.ts` |
| Status rule | SQL function `return_tracking_market_status` in `server/schema-return-tracking.sql` |
| Screen | `src/pages/ReturnTracking.tsx`, `src/pages/tracking/WorkbookImport.tsx`, `DeliveredSnapshot.tsx` |

## Report layouts

Both are `.xlsx`, up to 50 MB and 300,000 rows. Only the rows really present are read; the sheet's declared size is ignored.

| | AJIO Dropship | Flipkart |
|---|---|---|
| Sheet read | `DropShipRtvReports` | `Returns` (never `Help`) |
| One line is | RETURN ORDER NUMBER + JioCode | `return_id` (without `RI:`) + `order_item_id` (without `OI:`) |
| Month and day 0 | Return Created Date (IST) | `return_approval_date` |
| Account | the POB ID, confirmed once by an Admin | chosen by the person uploading (the file names no seller); audited |
| Order ID | Cust Order No | none in the file; taken from the order lookup data when known, else empty |
| Model (coverage) | Fulfillment type, warehouse = DC code | `FBF` or `NON_FBF`, no warehouse |
| Portal delivery signals | Return Status `RETURN_DELIVERED`, a valid Return Delivered Date, or 3PL status Return/Shipment Delivered | `return_completion_type` = `Delivered` only |
| Skipped or set aside | quantity 0 (counted, not stored) | rows outside the chosen month |

Raw values are kept next to the normalised ones (`SKU:` and `RTr:` prefixes included). Numeric ID cells that could have lost digits, and formula cells, are refused.

## Importing

1. Choose the account, the month and the file. Add the export date and time if known: a newer export updates older lines, an older one does not, and two exports whose order is unknown are reported as conflicts instead of applied.
2. **Preview** reads the file in the background and shows counts, refused lines and sample lines. Nothing is saved.
3. **Import** saves. The job continues if the dialog is closed.

Uploading the same file for the same account, month and export time again changes nothing. A line missing from a newer report is not deleted. A blank in a newer report does not erase recorded delivery evidence.

**Recovery.** A job holds a 3 minute lease; after a restart it is taken up again from the stored file, at most 3 times, then shows **Failed** with **Try again**. A failed commit changes nothing. The uploaded workbook is deleted from the database when the import completes or is cancelled; a failed one is kept for **Try again**.

## Coverage

Nothing on AJIO or Flipkart is claimed until an Admin switches it on under **Claim coverage**, per account, model and warehouse. Undecided lines read **Coverage not decided**; switched-off lines read **Tracked, no claim**. Myntra's decisions are untouched.

## Status, in order (first match wins)

| Status | When |
|---|---|
| Received after filing / Claim submitted | a ticket is recorded |
| Virtual return | AJIO `Virtual_Shipped`: delivered, never claimed |
| Received / Received late | a bench scan is linked |
| Cancelled | cancelled in the report or verified so |
| Needs verification | no usable date, a blocking review reason, a contradiction (delivered and cancelled), Lost, or refused |
| Waiting for ticket / Draft | a draft exists |
| Delivered, not scanned | Without coverage: portal delivered, tracked only. AJIO with coverage: dispute up to 7 days after the delivery date; a delivery without a date is shown for urgent checking with no deadline. Flipkart: shown as a discrepancy, no deadline |
| Expired | past day 90 (AJIO) or 120 (Flipkart) |
| Completed, delivery unverified | Flipkart `completed` with no completion type |
| Awaiting receipt | before day 60 |
| Tracked only / Coverage not decided | replacement, self ship, or coverage off / undecided |
| Verify portal status | Flipkart without a status a person confirmed |
| Claim now | days 60 to 90 (AJIO) or 60 to 120 (Flipkart), both ends included |

AJIO claims about what arrived (short, empty box, damaged, different article) are bench claims with a 72 hour limit from delivery; the row shows that limit. They are made on the bench, not here.

## Filing by hand

- **Verify status (Flipkart).** Look the item up in Flipkart Returns and record the status on the row. Only **Return Approved** or **Expect Physical Delivery** allows a claim.
- **Prepare claim** saves a local draft. **Download claim file** (one account at a time): Flipkart gets `Order Item IDs` in column A plus an audit sheet; copy column A into Flipkart's own SPF format. AJIO gets the claims and their lines.
- **Mark submitted** records an upload reference while there is no ticket, so the row is not offered again. A claim marked this way is not voided when the parcel arrives or a newer report says delivered: it raises a task, like a filed claim.
- **Record ticket.** Flipkart takes only the Incident ID (`IN` + 20 digits). AJIO's ticket format is not confirmed, so any plain reference is accepted after a confirmation.

## Delivered view

It shows counts by account, month, return type and fulfilment, counted at the moment of the request; no rows are loaded until **Show the delivered returns**. A return is in exactly one of matched, scanned only, portal only, or virtual. "Scan missing" counts portal-delivered, unscanned lines only where coverage is on.

## Known limits

- The counts are a live query with no stored snapshot. Every read works out the status of every stored line, so pages get slow as history grows (see **Measured**). Filtering in SQL before the status is worked out, or a status column refreshed daily, is the next step.
- A bench scan made while a report is being saved is not matched at once (scanning never waits). It is matched when that import finishes; after a restart, by the next import.
- AJIO lines marked `delivery_status_conflict` (delivered date with an in-transit status) are flagged for review and still counted delivered.
- When two lines in one file claim the same identity with different content, both are refused; the preview's unit totals still include the first.

## Measured

2026-12-22, a 4-core Linux PC, PostgreSQL 16.2, Node 22 with the server's `--max-old-space-size=384`, synthetic Flipkart data. One run each; production hardware was not measured.

| Import of 100,000 lines (6.2 MB) | First | Newer file, 1,000 lines changed |
|---|---|---|
| Preview (read and check) | 10.3 s | 9.4 s |
| Import (save and match) | 61 s | 55 s |
| Slowest bench scan while reading / saving | 44 / 10 ms | 53 / 13 ms |
| Peak process memory (heap) | 575 MB (229 MB) | 628 MB (238 MB) |

The event loop was never held longer than 44 ms, and the import list answered within 103 ms. Most scans made while saving are matched when the import finishes.

| Page load, slowest of 7 | 100,000 lines | 1,000,000 lines |
|---|---|---|
| Not delivered | 0.7 s | 4.6 s |
| Claim now | 1.1 s | 8.7 s |
| Delivered counts | 0.15 s | 6.4 s |
| Search by AWB | 1.0 s | 9.3 s |

The target was under 1 second: at 100,000 lines the list pages sit around it (0.6 to 1.1 s), at 1,000,000 they miss it badly.

## Not confirmed (do not guess these)

- Flipkart: whether FBF returns are physically expected or claimable; the official SPF upload and result layout; the day 60 and 120 boundaries; how export statuses map to portal statuses; any dispute deadline.
- AJIO: ticket format, how claims group, live ticket follow-up, replacement and self-ship coverage.
- Flipkart: what the SKU marker prefix means and which sites receive these returns.
