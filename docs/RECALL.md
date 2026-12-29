# Recall Scan

Marketplace recalls (stock the marketplace sends back from its own warehouses) are kept apart from customer returns and RTO. Flipkart FBF is the first source. This covers collection, storage, the console page, bench receiving and the sheet view.

## Flipkart FBF collection

The desktop engine collects with the Flipkart supplier panel's own session. It reads only; it never creates a recall or requests a report.

1. `GET /napi/fbf/recall/downloadRecallV2Report?sellerId=…`: the bulk CSV (26 columns).
2. `GET /napi/inventory-rest/recall/bulk/download?seller_return_id=…&sellerId=…`: one XLSX (19 columns) for each recall in `PL_DISPATCHED`, `READY_FOR_PICK_UP` or `COMPLETED` that has no items stored yet, and once more for a recall collected before it turned `COMPLETED`.

The column layouts were checked on the live portal on 2026-12-25. The files go to the server unchanged; the server parses and checks them (`server/recall-parse.ts`). A missing or changed column, a web page in place of a file, or a report for another seller account is refused.

- **Schedule:** due from 03:00 India time, once a day. A day the desktop missed (asleep, closed, worker paused) is collected as soon as it asks again. The first collection runs right after the desktop is updated.
- **Once more at Completed:** Dispatched and Delivered Quantity, SPF and reasons can change until then. A recall collected earlier is downloaded again the first run after the bulk report shows `COMPLETED`, including ones that completed before this rule. It happens once, even when the new file is the same. Lines are matched by Return ID, Order ID, WSN, Listing ID, SKU Id and FSN, so bench scans stay on them.
- **Batches:** 20 detail files per turn, in the engine's follow-up slot, so a collection never overlaps filing or a ticket check.
- **Retries:** a recall that fails is tried again in the next run. A run that fails or needs a sign-in is retried after an hour, three attempts in all.
- **Manual:** **Sync now** on the Recall Scan page (Supervisor or Admin); the desktop picks it up within 30 minutes.
- **One desktop:** only the active desktop collects, the same one that files claims.

Run statuses: queued, running, needs_login, partial (some recalls failed), failed, success.

## Bench receiving

**Recall Scan → Scan** uses the Return Scan bench: scan the Recall ID, a box label, then one code for each item. The issue buttons apply to the unit just scanned (or one picked from the list). The rules are in `server/recall-receive.ts`.

- **WSN:** one unit. The same WSN is refused a second time. An export that lists one WSN on two rows expects two units of it.
- **FSN, SKU ID or Listing ID:** a product. Each scan is one unit, counted up to the expected quantity; more is **Extra**. Lines without a WSN are filled first, and the order of scans does not change the result.
- **Expected** is the dispatched quantity, or the requested quantity when Flipkart gives no dispatched one.
- **One scan per item.** An item scanned by both its FSN and its WSN can count twice. The screen says to scan the WSN if there is one, otherwise the FSN.
- **Not on the recall:** nothing is counted until the operator presses **Record as wrong item**. A recall whose items are not collected yet refuses item scans. Wrong and extra units never reduce what is still pending.
- **Issues:** the same categories and "what is missing" choices as Return Scan. A missing-part issue means the unit is not counted as received. Iron Send is recorded on the recall but is **not** listed on the Iron tracking page. No claim or claim ticket is made.
- **Pending and short:** unscanned units stay pending across days. A supervisor or Admin presses **Mark complete**; only then are they short. A completed recall takes no scans until it is reopened.
- **Corrections:** **Remove scan** marks the unit removed (the person who scanned it, a supervisor or an Admin). Issue changes, removals, completion and reopening are written to the audit log.

Not built: unmatched receipts for a consignment with no Recall ID in the system, and recall totals in reports.

## Boxes, photos and videos

- **Box first:** after the Recall ID, the next scan is the box label. Any code that is not an item on the recall and not a Recall ID can be a box label; an item code is refused. **Without a box** takes loose items as before.
- **Changing box:** press **Next box**, or scan the label of a box already opened. An unknown code while a box is open can be opened as a new box or recorded as a wrong item.
- **Counts:** each FSN shows expected, scanned and remaining across all boxes of the recall (**All items → By FSN**, and on the item just scanned).
- **Camera:** **Turn on camera**, **Take photo** and **Record video** need an open box. There is no sound. A recording is cut into 2-minute parts, and leaving the box stops it.
- **Saving:** files upload as they are made and are kept in evidence storage under `recall-evidence/<account>/<recall>/box-<id>/`. A failed one stays on screen with **Retry** while the tab is open; closing the tab is warned about. It is lost if the tab is closed anyway.
- **For a claim:** **All items → Boxes** lists each box with its units, issues, photos and videos to view or download. **Download ZIP** takes all of one box's files at once; if storage has lost one, the download fails rather than leaving a short ZIP. A completed recall still shows them.
- **Kept:** nothing deletes recall photos or videos. An empty box scanned by mistake can be removed; the row stays, marked removed.

## Sheet view

**Recall Scan → Sheet** shows the collected items in the layout of the team's "Flipkart Recall" sheet: one row per item line, columns A to Z, then **Box ID** (`server/recall-sheet.ts`). A screen page holds 10 recalls, newest first. **Download Excel** has every match, oldest first. Search takes a Recall ID, a WSN or an FSN.

| Columns | Source |
|---|---|
| Warehouse ID, Recall ID, Date | the bulk report, refreshed every night; Date is the recall's creation date |
| Product Name to SPF (D to V) | the recall's detail file, as Flipkart wrote it |
| Delivered Status | Received, Part received (n of m), Not received, or blank while still to come. "Not received" without a scan appears only after **Mark complete** |
| Delivered Date | India time of the latest received scan |
| QC Pass Status | the scan's issue, otherwise OK; Iron Send reads OK (Iron Send) |
| Any Remark | the scan's notes |

A scanned unit that counts against no line (wrong or surplus item) is a row of its own, "Extra (not expected)".

## Stored data (`server/schema-recall.sql`)

`recall_sync_runs` (runs, counts, checksums, failures), `recall_orders` (one per recall and account; the destination address is not stored), `recall_status_events` (each status or action-date change), `recall_lines` (expected items), `recall_receipt_units` (one per unit scanned at the bench), `recall_boxes` and `recall_box_media` (each box and its files). Rows that differ only by WSN, and fully equal rows, are each kept; identity does not depend on the row's position in the file.

Downloading a file never credits inventory. Flipkart's "Completed" is not proof that the warehouse checked the units.

The older Google Sheet is not read or written.
