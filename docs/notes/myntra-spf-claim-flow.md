# Myntra SPF claim flow (live Partner Portal)

Read on 2026-12-08 in the desktop app's built-in browser, signed in as ETHNIC JUNCTION (Myntra EJ, `listings2@…`). Nothing was submitted. One test form was filled with synthetic `SYN-TEST` text and two synthetic images to see how the upload boxes behave; both images were removed and the form was left with Cancel (not Save Progress). Searching the order afterwards still showed NO DATA FOUND. The VB account was not opened (separate login); its pages are assumed to be the same, and its trial claim checks that.

The filer is `desktop-agent/src/marketplaces/myntra.ts`; its tests are `desktop-agent/myntra-claim-flow.test.ts` and `desktop-agent/myntra-issues.test.ts`.

## Before the SPF page

- A fresh sign-in shows **Select Relationship Type** with two choices, **OR/SOR/JIT** and **FBM/PPMP/MDirect**, and a **DONE** button. Our accounts are marketplace sellers: pick **FBM/PPMP/MDirect**. With OR/SOR/JIT the SPF page says "Please select a partner from admin page." The choice is kept for the session (a new tab did not ask again), and the top banner then reads `FBM/PPMP/MDirect`.
- The live credentials (`GET /api/automation/credentials`, 2026-12-08) already use `https://partners.myntrainfo.com/`, with `automationMode` autonomous and approval off for both Myntra accounts. Only the server seed in `server/schema-claim-automation.sql` still says `https://partners.myntra.com/returns`, so `resolvePortalLoginUrl` now rewrites that host.

## SPF list: `https://partners.myntrainfo.com/SPF`

- Title **Seller Protection Fund**, buttons **View Upload History**, **Download** and **Create New Claim**, business model tabs **PPMP** and **SJIT** (PPMP is the default).
- Search box: label "Order ID/ Return ID/ Ticket Number", `input[placeholder="Type"]`, then a **Search** button. Status tabs: All Claims, In Review, Rejected, Approved, Paid, Awaiting Seller Response, Awaiting Agent Response.
- Table columns: Style, Ticket Number, Order ID, Order Line ID, Return ID, Issue Category, Created On, Updated On, Status. In the page text a row reads `\t10708346\t100500573078\t11555380135\t100237506042\tWrong Returns-…\t02 Dec 2026\t03 Dec 2026\t\nRejected`. A Return ID can be `---`.
- Formats: Ticket Number 7-8 digits (9787198 … 10708346), Order ID 12 digits (`100…`), Order Line ID 11 digits (`11…`), Return ID 12 digits (`100…`).
- Searching an Order ID or a Ticket Number filters the table to that claim's rows. An order with no claim shows **NO DATA FOUND**. The search is not carried in the URL (it stays `/SPF?model=PPMP`).
- Our server keeps the same numbers: `claims.orderId` is the 12-digit Order ID, `subOrderId` is the 11-digit Order Line ID, and `trackingId` is the return tracking number (`MYSR…`, `MYER…`).

## Create New Claim (modal)

- Title **Create New SPF Claim**, subtitle "Search Style IDs/ Returns eligible for SPF", Business Model PPMP/SJIT, a search box "Order ID/ Return ID/ Tracking ID" (`input[placeholder="Type"]` inside `.aui-modal-modal`) and a **Search** button. An empty search does nothing.
- Result columns: Style, Ticket ID, Order Release ID, Order Line ID, Tracking Number, Return ID, Return Created Date, Action.
  - Not yet claimed: Ticket ID `---`, Action **Apply Claim**, an `<a href="/SPF?type=new&id=<Return ID>">`. An RTO has Return ID `---` and the link uses the Order Release ID.
  - Already claimed: the Ticket ID (e.g. 10708346) and Action **View Claim**.
- Search by our return tracking ID (`MYER1077681099`) found the return although its row shows another tracking number (`MYEC1129448493`, the forward leg), so a row is matched by Order ID and Order Line ID, never by tracking number.
- Unknown order: "Error in fetching claim : No valid orders found /api/spf/fetchNewClaim?fetchAccio=true&id=…".

## New SPF Claim form: `/SPF?type=new&id=<Return ID or Order Release ID>`

A fresh load of this address opens the form directly. It shows the return: Order Release Id, Return ID (customer returns only), Order Line ID, Return Created on, Forward Tracking ID, Return Tracking ID (`--` on an RTO), seller SKU, style ID, MRP and selling price.

| Field | Control | Notes |
|---|---|---|
| Issue Category * | Myntra's own `aui-input-select` (not react-select): a readonly `input[placeholder="Issue Category"]` that shows the choice (and its `title`), a `input[role="combobox"]` whose `aria-controls` names a `ul[role="listbox"]` of `li[role="option"]` | Opens on mousedown/mouseup/click on `.aui-input-select-control`; an option is picked by the same events on its `li`. Both work from a script. |
| Physical Recieved Sku * | `input[placeholder="Physical Received Sku"]` | Only for "Wrong Returns-Received own product" (the label is misspelt on the page). Our job bundle has no received SKU, so the filer hands these claims to a person. |
| Disputed Amount * | `input[type="number"][placeholder="Disputed Amount"]` | Only for "Partial Return". The bundle has no disputed amount, so a person files these. |
| Upload photo proof of shipping label * | hidden `input[type="file"][accept="image/*"]`, single file | "Maximum 1 Images, max size per image should be 5MB". The box closes (no input left) once one photo is in. |
| Upload photo proof of product & outer packing. * | the same, one input per slot | "Maximum 10 Images, max size per image should be 3MB". Each photo takes a slot and a new "Add Image" input appears, so photos go in one at a time and the input must be found again after each one. |
| Upload video proof of damaged product or outer packaging. | hidden `input[type="file"][accept="video/*"]` | "Max size should be 200MB". No asterisk. Not tried live. |
| Additional Info * | `textarea[placeholder="type here"]`, 5 rows, no length limit | React keeps a value set through the native setter plus an `input` event. |
| Declaration | `input.aui-input-checkbox-target` in `.p-applyClaim-module-css-checkBox` | "I confirm that the information & evidences provided by me via this ticket is true…". Not ticked during the read. |
| Cancel / Save Progress / Submit | Submit is `button#btn`, disabled until the form is complete | Cancel goes back to `/SPF?model=PPMP` without asking. The filer never presses Save Progress. |

- The upload boxes have no id or name. Each sits under its heading text, inside `.p-imageVideoProofs-module-css-uploadBox`.
- **Finished uploads (read live 2026-12-10, EJ account, synthetic files, removed again and left with Cancel):** an empty box reads "Add Image" or "Add Video" and holds no picture; while a file goes up it reads "0%" to "100%" and has no input; only once Myntra's storage has the file does it become `p-imageVideoProofs-module-css-imageBox` with a `removeButton`. A video is `<video><source src="…/spf-claims/…">`. The filer counts those boxes, not picture addresses: on a page that is not drawn the picture keeps a blank `data:image/gif` placeholder (claim 824).
- The signed-in login is in the left menu (`.p-Leftnav-module-css-profileEmail`). The Relationship Type button's text is "Done"; CSS shows it in capitals.
- A photo uploads as soon as it is attached: it goes to `https://myntrascmuistaticassets.blob.core.windows.net/spf-claims/<id>_<order>_<time>` and shows as an `img` with that `src` and a **remove** button.
- With the category, 1 label photo, 1 product photo and the text filled (declaration not ticked), Submit stayed disabled. The page's notes ask for at least 5 images, with the order ID and return ID visible on the outer package. The filer uses 1 label photo plus at least 4 product photos.
- All 10 categories are the same set for a customer return and an RTO, word for word as `MYNTRA_SPF_ISSUE_LABELS`: Damaged Returns, Stained Returns, Box Damaged, Shortage in Return, Empty Box, Fake Returns, Partial Return, Wrong Returns-Received other seller's product, Wrong Returns-Received own product, Used Returns. The upload boxes do not change with the category.

## After Submit

Not seen yet (nothing was submitted). The filer does not depend on the confirmation wording: it searches the SPF list by the Order ID before filing (it must show NO DATA FOUND, or no row for this Order Line ID) and again after Submit, and records the 7-8 digit Ticket Number of the row with this Order Line ID. The first trial claim must check this and record the real confirmation text here.

## Ticket status page

`/SPF?ticketId=<ticket>` shows "Ticket Number: <n>" with the status on the next line, and an unknown ticket shows "No orders found" (read 2026-12-05; `checkClaimStatus()` and `readMyntraSpfTicketStatus`).
