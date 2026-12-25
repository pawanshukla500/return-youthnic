# Recall Scan

Marketplace recalls (stock the marketplace sends back from its own warehouses) are kept apart from customer returns and RTO. Flipkart FBF is the first source. Receiving recalls at the bench is not built yet; this covers collection, storage and the console page.

## Flipkart FBF collection

The desktop engine collects with the Flipkart supplier panel's own session. It reads only; it never creates a recall or requests a report.

1. `GET /napi/fbf/recall/downloadRecallV2Report?sellerId=…`: the bulk CSV (26 columns).
2. `GET /napi/inventory-rest/recall/bulk/download?seller_return_id=…&sellerId=…`: one XLSX (19 columns) for each recall in `PL_DISPATCHED`, `READY_FOR_PICK_UP` or `COMPLETED` that has no items stored yet.

The column layouts were checked on the live portal on 2026-12-25. The files go to the server unchanged; the server parses and checks them (`server/recall-parse.ts`). A missing or changed column, a web page in place of a file, or a report for another seller account is refused.

- **Schedule:** due from 03:00 India time, once a day. A day the desktop missed (asleep, closed, worker paused) is collected as soon as it asks again. The first collection runs right after the desktop is updated.
- **Batches:** 20 detail files per turn, in the engine's follow-up slot, so a collection never overlaps filing or a ticket check.
- **Retries:** a recall that fails is tried again in the next run. A run that fails or needs a sign-in is retried after an hour, three attempts in all.
- **Manual:** **Sync now** on the Recall Scan page (Supervisor or Admin); the desktop picks it up within 30 minutes.
- **One desktop:** only the active desktop collects, the same one that files claims.

Run statuses: queued, running, needs_login, partial (some recalls failed), failed, success.

## Stored data (`server/schema-recall.sql`)

`recall_sync_runs` (runs, counts, checksums, failures), `recall_orders` (one per recall and account; the destination address is not stored), `recall_status_events` (each status or action-date change), `recall_lines` (expected items). Rows that differ only by WSN, and fully equal rows, are each kept; identity does not depend on the row's position in the file.

Downloading a file never credits inventory. Flipkart's "Completed" is not proof that the warehouse checked the units.

The older Google Sheet is not read or written.
