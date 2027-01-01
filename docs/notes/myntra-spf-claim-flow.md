# Myntra SPF claim flow (live Partner Portal)

Read on 2026-12-08 in the desktop app's built-in browser, signed in as ETHNIC JUNCTION (Myntra EJ). Nothing was submitted. One test form was filled with synthetic `SYN-TEST` text and two synthetic images to see how the upload boxes behave; both images were removed and the form was left with Cancel (not Save Progress). Searching the order afterwards still showed NO DATA FOUND. The VB account was not opened (separate login) that day. Its trial claim on 2026-12-10 went through the same pages and was filed ([live result](#live-result-2026-12-10)); no EJ claim has been filed by the desktop yet.

The filer is `desktop-agent/src/marketplaces/myntra.ts`; its tests are `desktop-agent/myntra-claim-flow.test.ts` and `desktop-agent/myntra-issues.test.ts`.

## Before the SPF page

- A fresh sign-in shows **Select Relationship Type** with two choices, **OR/SOR/JIT** and **FBM/PPMP/MDirect**, and a **DONE** button. Our accounts are marketplace sellers: pick **FBM/PPMP/MDirect**. With OR/SOR/JIT the SPF page says "Please select a partner from admin page." The choice is kept for the session (a new tab did not ask again), and the top banner then reads `FBM/PPMP/MDirect`.
- The live credentials (`GET /api/automation/credentials`, 2026-12-08) already use `https://partners.myntrainfo.com/`, with `automationMode` autonomous and approval off for both Myntra accounts. Only the server seed in `server/schema-claim-automation.sql` still says `https://partners.myntra.com/returns`, so `resolvePortalLoginUrl` now rewrites that host.

## SPF list: `https://partners.myntrainfo.com/SPF`

- Title **Seller Protection Fund**, buttons **View Upload History**, **Download** and **Create New Claim**, business model tabs **PPMP** and **SJIT** (PPMP is the default).
- Search box: label "Order ID/ Return ID/ Ticket Number", `input[placeholder="Type"]`, then a **Search** button. Status tabs: All Claims, In Review, Rejected, Approved, Paid, Awaiting Seller Response, Awaiting Agent Response.
- Table columns: Style, Ticket Number, Order ID, Order Line ID, Return ID, Issue Category, Created On, Updated On, Status. In the page text a row reads `\t107…\t100…\t11…\t100…\tWrong Returns-…\t02 Dec 2026\t03 Dec 2026\t\nRejected`. A Return ID can be `---`.
- Formats: Ticket Number 7-8 digits (978… … 107…), Order ID 12 digits (`100…`), Order Line ID 11 digits (`11…`), Return ID 12 digits (`100…`).
- Searching an Order ID or a Ticket Number filters the table to that claim's rows. An order with no claim shows **NO DATA FOUND**. The search is not carried in the URL (it stays `/SPF?model=PPMP`).
- Our server keeps the same numbers: `claims.orderId` is the 12-digit Order ID, `subOrderId` is the 11-digit Order Line ID, and `trackingId` is the return tracking number (`MYSR…`, `MYER…`).

## Create New Claim (modal)

- Title **Create New SPF Claim**, subtitle "Search Style IDs/ Returns eligible for SPF", Business Model PPMP/SJIT, a search box "Order ID/ Return ID/ Tracking ID" (`input[placeholder="Type"]` inside `.aui-modal-modal`) and a **Search** button. An empty search does nothing.
- The box empties itself just after it opens: its page code (React 17) resets the order in a start-up step that runs a moment after the box is drawn. An order typed before that is wiped and **Search** stays disabled (read and reproduced live 2026-12-10; on a fresh page the first typing was wiped and the second kept). The filer types again until Search takes the press (1.3.72). Myntra then answered in 0.3 to 0.6 seconds.
- Result columns: Style, Ticket ID, Order Release ID, Order Line ID, Tracking Number, Return ID, Return Created Date, Action.
  - Not yet claimed: Ticket ID `---`, Action **Apply Claim**, an `<a href="/SPF?type=new&id=<Return ID>">`. An RTO has Return ID `---` and the link uses the Order Release ID.
  - Already claimed: the Ticket ID (e.g. 107…) and Action **View Claim**.
- Search by our return tracking ID (`MYER…`) found the return although its row shows another tracking number (`MYEC…`, the forward leg), so a row is matched by Order ID and Order Line ID, never by tracking number.
- Unknown order: "Error in fetching claim : No valid orders found /api/spf/fetchNewClaim?fetchAccio=true&id=…".

## New SPF Claim form: `/SPF?type=new&id=<Return ID or Order Release ID>`

A fresh load of this address opens the form directly. It shows the return: Order Release Id, Return ID (customer returns only), Order Line ID, Return Created on, Forward Tracking ID, Return Tracking ID (`--` on an RTO), seller SKU, style ID, MRP and selling price.

| Field | Control | Notes |
|---|---|---|
| Issue Category * | Myntra's own `aui-input-select` (not react-select): a readonly `input[placeholder="Issue Category"]` that shows the choice (and its `title`), a `input[role="combobox"]` whose `aria-controls` names a `ul[role="listbox"]` of `li[role="option"]` | Opens on mousedown/mouseup/click on `.aui-input-select-control`; an option is picked by the same events on its `li`. Both work from a script. |
| Physical Recieved Sku * | `input[placeholder="Physical Received Sku"]` | Only for "Wrong Returns-Received own product" (the label is misspelt on the page). Our job bundle has no received SKU, so the filer hands these claims to a person. |
| Disputed Amount * | `input[type="number"][placeholder="Disputed Amount"]` | Only for "Partial Return". Filled from the job's `partialReturn.amount` (see [Disputed Amount](#disputed-amount-partial-return)) and read back. Checked live 2026-12-10 with test values: it keeps `350` and `350.50`. |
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

## Submit and the confirmation box

Read from the page's own code on 2026-12-10, after claim 824's first Submit filed nothing:

1. The form's **Submit** (`button#btn`) only opens a box (`.aui-modal-modal`): **Confirm Submission**, "Are you sure you want to submit?", "You cannot edit/remove images or comments once submitted.", with its own **Submit** and **Cancel**. Opening it files nothing.
2. The box's **Submit** sends the claim. The page shows "Submitting...", then either
   - "Claim submitted successfully, redirecting..." and, 5 seconds later, `/SPF?ticketId=<the new ticket>`; or
   - a banner **Failed to submit** with Myntra's reason. The form stays open and nothing is filed.

The filer opens the box, records `submitting_clicked` on the server, presses the box's Submit once, waits up to a minute for one of the two answers, then searches the SPF list for the Order ID and takes the ticket on this claim's Order Line ID (the redirect's ticket is the fallback). A ticket number inside a refusal is another claim's and is never recorded. Additional Info holds only the job's facts; internal remarks are never sent. Stops: `submit_disabled` (the form's Submit stayed off; since 1.3.106 the reason names the empty or rejected fields, Myntra's own message and the uploads showing, with emails and long numbers masked), `submit_confirm_missing` (nothing submitted), `submit_refused` (with Myntra's words), `ticket_id_missing` (confirmed, no ticket found yet). Every retry searches the list first, so a claim Myntra kept is recorded, never filed twice.

### Live result (2026-12-10)

The warehouse PC filed one Myntra VB claim (824, "Wrong Returns-Received other seller's product": 1 label, 4 photos, 1 video) on desktop 1.3.71, from an approved run. Seen live, not only read from the code: the confirmation box, "Claim submitted successfully, redirecting...", the redirect to the new ticket's own page about 6 seconds after the press, and the new ticket on the SPF list for the claim's Order Line ID. The Ticket Number was created by that run, not recovered; it is saved on the claim, the register and the ticket follow-up. Pickup to saved ticket took 33 seconds.

Not seen live yet: Partial Return with its Disputed Amount, "Failed to submit", a claim on the EJ account, and any claim after the first status check.

While the label photo uploads, Myntra also tries to read the order, line or tracking number on it and sends the result with the claim (`isOCRVerified`). An unreadable label does not block Submit, but a clear one helps the review.

## Disputed Amount (Partial Return)

- A missing-parts claim (`missing_items`) maps to **Partial Return**. The server resolves the amount for the claim's own Order Line ID (`server/partial-return.ts`): each missing part recorded at the bench scan times its units, from the amounts in **Admin → Missing-item sub-issues**, in whole paise. A pair such as Top + Dupatta is one option with its own amount, never the sum of the single parts. Parts on another line of the order never count.
- The job carries `claim.partialReturn = { amount, parts, problem }` only for Myntra missing-parts claims, so older jobs and other marketplaces keep their shape. A desktop before 1.3.70 still stops these claims for a person.
- No safe amount (none set, the option was removed in Admin, no part was recorded at the bench, the parts are on another line, or more missing units than ordered) stops as `disputed_amount_missing` with the reason, before the portal opens.

## Ticket status page

`/SPF?ticketId=<ticket>` shows "Ticket Number: <n>" with the status on the next line, and an unknown ticket shows "No orders found" (read 2026-12-05; `checkClaimStatus()` and `readMyntraSpfTicketStatus`).

## Reference screenshots

Supplied by the owner from a VB walkthrough (2026-12-10), order data masked. They show the form and its controls before Submit; they are references, not proof of a filed claim.

| Screen | Screenshot |
|---|---|
| Support → Seller Protection Fund | ![Support menu with Seller Protection Fund](screenshots/myntra-spf/01-support-menu.webp) |
| SPF list: Create New Claim and the Order ID / Return ID / Ticket Number search | ![SPF list](screenshots/myntra-spf/02-spf-list.webp) |
| Create New SPF Claim search (PPMP) | ![Create New SPF Claim search](screenshots/myntra-spf/03-new-claim-search.webp) |
| The matching return and Apply Claim (Ticket ID `---`: not claimed yet) | ![Matching return with Apply Claim](screenshots/myntra-spf/04-claimable-return.webp) |
| Shipping label, product photos and video boxes | ![Evidence boxes](screenshots/myntra-spf/05-evidence-slots.webp) |
| Additional Info, declaration, Cancel / Save Progress / Submit | ![Declaration and Submit](screenshots/myntra-spf/06-declaration-submit.webp) |
