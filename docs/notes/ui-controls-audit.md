# UI controls audit (2026-10-10)

Scope: every button, toggle, select, tab, filter, link-like control and modal in `src/`. Each control is listed with where it is, what it calls, and its status. The 2026-10-08 audit was replaced. Its scan-screen rows described an earlier version of the screen, so they no longer matched the code.

How it was checked: by reading the code on 2026-10-10. **Nothing was run in a browser, and nothing was compiled.** The sessions that made these changes had no shell. Run `npm run typecheck` and `npm run build` first. Then run `npm run dev`, open each page as an administrator and as a scanner, and try each control below.

Status key:

- **Works (code):** calls the route shown, and the route exists in `server/`.
- **Local:** changes only what is on the screen, or what will be sent with the next request.
- **Label:** looks like a control but is not one. Listed so that it is not mistaken for one.
- **Disabled:** shown disabled, with a title that says why.
- **Dead path:** code that no page reaches today. It must be wired or removed before a page uses it.

## Shell (`src/shell.tsx`, `src/App.tsx`)

| Control | Where | Calls or effect | Status |
|---|---|---|---|
| Overview, Scan returns, Return register, Claims, Data uploads | Sidebar | Opens `/`, `/scan`, `/register`, `/claims`, `/uploads`. The address stays on refresh | Local |
| Admin | Sidebar, administrators only | Opens `/admin`. Other roles do not see the item, and the page says `Only an administrator can open this page.` | Local |
| Claims count | Claims item in the sidebar | The claims badge from the server | Label |
| Sign out | Sidebar, bottom | `POST /api/auth/logout`, then removes the token and returns to sign-in | Works (code) |
| Collapse menu | Sidebar, bottom | Collapses the sidebar (`aria-expanded`) | Local |
| Header date | Header | The date from the server | Label |
| Notifications bell | Header | None | Disabled (title: Notifications are not connected yet) |
| Scan return | Header, on every page except Scan | Opens `/scan` | Local |

## Sign in (`src/pages/Login.tsx`)

| Control | Where | Calls or effect | Status |
|---|---|---|---|
| Email address, Password | Form | Required fields. The email is not pre-filled | Local |
| Show / Hide | Password field | Shows or hides the password (`aria-pressed`) | Local |
| Sign in | Form | `POST /api/auth/login`. A 401 shows `Incorrect email or password.` | Works (code) |

## Overview (`src/pages/Dashboard.tsx`)

| Control | Where | Calls or effect | Status |
|---|---|---|---|
| Last 7 days | Return volume header | A label. The chart always covers seven days | Label |
| View report | Top return reasons | Opens Return register | Local |
| Chart settings | Issues by marketplace | None | Disabled (title: Chart settings are not available yet) |
| View all | High-risk SKUs | None | Disabled (title: The full SKU list is not available yet) |
| View all returns | Recent scans | Opens Return register | Local |
| Recent-scan rows | Recent scans (compact table in `src/returns-table.tsx`) | Read-only | Local |

The figures on this page are read from `GET /api/dashboard`, limited to the accounts the user can see.

## Claims (`src/pages/Claims.tsx`)

| Control | Where | Calls or effect | Status |
|---|---|---|---|
| Overview & Analytics, Claims List, Templates | Main page tabs | Switches active tab view | Local |
| ↻ Refresh | Overview header | Reloads `GET /api/claims` metrics and status distribution | Works (code) |
| Export CSV | Overview marketplace table | Saves marketplace claim summary as CSV | Works (code) |
| Search filter | Claims list | Filters table by AWB, Order ID, Product Name, SKU | Local |
| Status filter | Claims list | Filters by claim status (`ready_for_claim`, `submitted`, `approved`, etc.) | Works (code) |
| Marketplace filter | Claims list | Filters by account in user scope | Works (code) |
| ↻ Refresh | Claims list header | Reloads `GET /api/claims/queue` | Works (code) |
| View Details | Claims table row | Opens `ClaimDetailModal` with full evidence & job details | Local |
| Copy pills (AWB, Order, Description) | ClaimDetailModal | Copies text to clipboard and flashes `Copied!` tooltip | Local |
| Media thumbnail click | ClaimDetailModal gallery | Opens full-screen click-to-zoom Lightbox modal | Local |
| Lightbox Close (× / ESC) | Lightbox modal | Closes the full-screen photo zoom view | Local |
| HTML5 Video Player | ClaimDetailModal unboxing slot | Native video playback streaming 480p SD unboxing video via `/api/claims/:id/media/:mediaId` | Works (code) |
| Close modal (× / ESC) | ClaimDetailModal | Closes the details modal | Local |


## Scan returns (`src/pages/ScanReturns.tsx`, parts in `src/pages/scan/`)

Redesigned 2026-12-04 (`web-app`). One screen with no page scroll from 1280×720 up: scan line, status strip, the returned product, the issue tray, and a right column (shift, workstation, recent scans, unboxing camera). Only one dialog is open at a time (`ScanDialog`), and a dialog never opens on top of another: the OBD warning and the Meesho flyer are steps inside the verification dialog when they start there.

| Control | Where | Calls or effect | Status |
|---|---|---|---|
| Marketplace account | Scan line | `Auto detect`, or an account from `GET /api/accounts`. Sent with the lookup | Works (browser, mock API) |
| Scan input | Scan line | Typed or scanned AWB / Order ID. Autofocus. Enter looks up. Cleared only when submitted, so the next barcode is never cut | Works (browser, mock API) |
| Look up | Scan line | `POST /api/scan/lookup` | Works (browser, mock API) |
| Continuous | Scan line | On (default, `scanner_continuous_mode`): the bench goes to the next parcel after each save. Off: it pauses on the saved parcel; Enter, an empty Look up, or Next parcel continues | Works (browser, mock API) |
| Sound | Scan line | Mutes or turns on the tones (`scanner_sound_enabled`) | Local |
| Fullscreen | Scan line | Browser fullscreen | Local |
| Listening / Scans queue | Status strip | Click focuses the scan box. "Scans queue" while a dialog is open: barcodes wait in the buffer (10 max; a full buffer says which barcode was not taken) | Local |
| Product photo | Product | Click zooms in place; the search icon opens the photo full size | Local |
| ‹ Item N of M › | Product, multi-item returns | Shows another item of the return | Local |
| Issue buttons | Tray, single item with quantity 1 | The return is already saved as normal; one tap records the issue on the same scan (`POST /api/scan/correct`). Missing Item (needs what is missing) and any ticket category open Issue details first. Normal Return reverts an issue. Flipkart: an issue the OBD remarks do not record opens the OBD warning first. Meesho: a real issue opens the flyer step first | Works (browser, mock API) |
| Issue details | Tray, after an issue | What is missing, ticket, note on the issue, note for the claim team; saves through `/api/scan/correct` | Works (browser, mock API) |
| Verify items / Update issues | Tray, multi-SKU or quantity > 1 | Opens the verification dialog (new return, or the saved one) | Works (browser, mock API) |
| Next parcel | Tray, Continuous off | Goes on to the next buffered parcel or back to ready | Local |
| Item rail, ‹ › and ← → | Verification dialog | Moves between items | Local |
| − / + per issue | Verification dialog | Units of this item with that issue. Missing lowers Received; every other issue takes healthy units. Never more than the item's quantity | Local |
| Detail / Choose what is missing | Verification dialog, issue with units | Sub-issue for the category | Local |
| Item healthy | Verification dialog | All units of this item received with no issue; moves to the next unchecked item | Local |
| Mark all healthy | Verification dialog footer | Every item healthy | Local |
| Confirm & save / Save changes | Verification dialog footer | `POST /api/scan/complete` (new) or `/api/scan/correct` (saved). Off until every item is checked. Enter saves, but a scanner's Enter never does | Works (browser, mock API) |
| Cancel / × / Esc | Verification dialog | Asks once: Discard (nothing saved) or Keep verifying | Local |
| Record for review / Record for review & save | OBD warning | Saves the issue; the server stores the scan as not OBD-verified | Works (browser, mock API) |
| Go back / Back to items | OBD warning, flyer step | Nothing saved; the screen returns to what is saved | Local |
| Save with flyer / Flyer unavailable | Meesho flyer step | The next barcode fills the flyer field and saves; or saves with flyer unavailable | Works (browser, mock API) |
| Use {account} / Cancel | Choose dialog | Lookup again with the chosen `shipmentId`; Cancel scans the next parcel | Works (browser, mock API) |
| Retry save (Enter) / Set aside, scan next / Keep as saved | Save failed dialog | Retries with the same scan key; or leaves the parcel (a failed issue change keeps the saved return as it is) | Works (browser, mock API) |
| Retry lookup / Open uploads / Clear | Alert card (lookup failed, not found, duplicate) | Not blocking: the next barcode replaces it. Duplicates and not-found scans also stay in Recent scans | Local |
| Unboxing evidence switch | Right column | On: camera preview and Connect webcam, Photo, Stop, Disconnect. Off: the card collapses to one line | Local |

The evidence panel says that the video is recorded on this workstation only. Only the number of photos, and whether a video exists, is sent with the save. The video is not uploaded, and it is not linked to the return.

"Works (browser, mock API)" means checked in headless Chromium against a local mock of the scan API with SYN- data (2026-12-04), not against a real database; the database side is covered by `server/tests/register-db.test.ts` in CI.

## Return register (`src/pages/Reports.tsx`)

| Control | Where | Calls or effect | Status |
|---|---|---|---|
| Tracking ID, Order ID, SKU | Filter bar | `GET /api/register` with the filter, after a 250 ms pause | Works (code) |
| Marketplace | Filter bar | Account filter. Only accounts the user can see are offered | Works (code) |
| Logistic partner | Filter bar | Partner filter | Works (code) |
| Received issue | Filter bar | Category filter, or `no_issue` | Works (code) |
| Ticket status | Filter bar | Ticket status filter | Works (code) |
| Scanner | Filter bar | Scanner filter | Works (code) |
| From, To | Filter bar | Scan-day range in IST | Works (code) |
| Clear filters | Filter bar | Resets the filters. Disabled when none is set | Works (code) |
| Columns (n of 23) | Filter bar | Shows or hides the column chooser on this screen | Local |
| Column checkboxes | Column chooser | Hides or shows a column on this screen only | Local |
| Export choice | Filter bar | `approved` (19 columns, the default) or `operational` (34 columns). Used by the next export | Local |
| Export CSV | Filter bar | `GET /api/register/export?format=csv&columns=…`. Disabled when no row matches | Works (code) |
| Export Excel | Filter bar | `GET /api/register/export?format=xlsx&columns=…`. Disabled when no row matches | Works (code) |
| Sortable column headers | Table | `GET /api/register` with `sort` and `direction`. The screen's keys map to a fixed list on the server | Works (code) |
| Details | Each row, and mobile cards (All fields) | Opens the record view | Local |
| Previous, Next | Pagination | `GET /api/register` with `page`. Disabled at either end | Works (code) |
| New status, Reason | Record view, for each ticket | Local. A rejection needs a reason | Local |
| Save ticket status | Record view | `PATCH /api/tickets/:id/status`. Disabled when nothing changed, or when a rejection has no reason | Works (code) |
| Ticket history | Record view | `GET /api/tickets/:id/history`, read-only | Works (code) |
| Close (×) | Record view | Closes the modal | Local |

The date chips from earlier versions were removed. The register filters by IST scan day, through labeled From and To date fields. Empty dates include every scan day. A From date after the To date shows a note and matches no rows.

## Data uploads (`src/pages/Uploads.tsx`)

| Control | Where | Calls or effect | Status |
|---|---|---|---|
| File type | Upload form | Switches between return-master preview/activation and scanner-list validation; discards the current preview | Works (code) |
| Marketplace | Upload form | The accounts from `GET /api/accounts`. Changing it discards the preview | Local |
| Drop zone | Upload form | Click, Enter or Space opens the file picker. A dropped file is previewed. Return mode is locked until an account is chosen; scanner mode is not | Works (code) |
| File picker (hidden input) | Behind the drop zone | Return mode calls `POST /api/uploads/preview`; scanner mode calls `POST /api/uploads/scanner-list/preview` | Works (code) |
| Confirmation checkbox | Preview, when the preview lists confirmations | Must be ticked before activation. Sent as `confirm` | Local |
| Activate | Footer | `POST /api/uploads/import`. Disabled unless the server said the file can be activated, any confirmation is ticked, and no request is in progress | Works (code) |
| Worksheet account selectors | Scanner-list preview | Select a verified account per worksheet before revalidation | Works (code) |
| Validate against active lookups | Scanner-list preview | Re-runs validation with the selected worksheet account mappings. Creates no scans and activates no data | Works (code) |
| Export CSV | Scanner-list preview and return exceptions | Downloads the structured validation results from the current preview | Works (code) |
| Download generic template | Template card | `GET /api/uploads/template` | Works (code) |
| Upload history | Table | `GET /api/uploads`, read-only | Works (code) |

The return preview shows what the server checked: the format, the missing required columns, scannable/pending/rejected counts, grouped searchable exceptions with line numbers, the tracking differences, logistics partners, product SKU mapping, blockers, and confirmations. The scanner preview shows per-worksheet mapping and matched, unmatched, ambiguous, previously scanned, malformed and duplicate counts. The screen shows only the missing required columns, not the full list of headers found. The server returns the full list.

## Admin (`src/pages/Admin.tsx`, administrators only)

| Control | Where | Calls or effect | Status |
|---|---|---|---|
| Tabs: Users, Issue configuration, Logistics partners, Product SKU master, Marketplace accounts, System | Tab bar | Shows the tab (`aria-pressed`). Partner rows are cards, so aliases and hosts sit under the partner instead of on top of the next row | Local |
| Download template | Product SKU master | `GET /api/admin/product-master/template`. A header-only CSV | Works (code) |
| Drop zone and file picker | Product SKU master | `POST /api/admin/product-master/preview`. Click, Enter, Space, or a dropped file | Works (code) |
| Replace the whole product master, Load | Product SKU master | `POST /api/admin/product-master/import`. Disabled until the file has rows and the box is ticked, with a title that says why | Works (code) |
| + Add user | Users | None. Users are created with `npm run user:create` | Disabled (title: Adding users is not available yet. Use npm run user:create) |
| New option name, + Add option | Issue configuration | `POST /api/admin/issue-options` | Works (code) |
| Remove option (×) | Issue configuration | Asks for confirmation, then `DELETE /api/admin/issue-options/:id` | Works (code) |
| Category: Active | Issue configuration | `PATCH /api/admin/issue-categories/:code`. Disabled for "No issue" | Works (code) |
| Category: Needs a ticket ID | Issue configuration | `PATCH /api/admin/issue-categories/:code`. Disabled for "No issue" | Works (code) |
| New partner name, + Add partner | Logistics partners | `POST /api/admin/logistics-partners` | Works (code) |
| Switch off / Switch on (partner) | Logistics partners | `PATCH /api/admin/logistics-partners/:id` | Works (code) |
| Courier name, account, + Add courier name | Per partner | `POST /api/admin/logistics-partners/:id/aliases`. An empty account means every account | Works (code) |
| Switch off / Switch on (courier name) | Per courier name | `PATCH /api/admin/logistics-partner-aliases/:id` | Works (code) |
| Tracking host, + Add host | Not on the screen. The route remains | `POST /api/admin/logistics-partners/:id/domains` | Works (code). The Admin screen does not call it |
| Switch off / Switch on (host) | Not on the screen. The route remains | `PATCH /api/admin/logistics-partner-domains/:id` | Works (code). The Admin screen does not call it |
| + Connect account | Marketplace accounts | None | Disabled (title: Connecting accounts is not available yet) |
| Manage | Marketplace accounts, per account | None | Disabled (title: Account management is not available yet) |

The Admin page states that return type mappings, header aliases and validation exceptions are not built.

## Dead paths and stale wording

- **Editable ticket cell** (`src/returns-table.tsx`, the full table, not the compact one). It saves on blur or Enter. No page renders it today. Without an `onTicket` handler its save does nothing, because `noTicketSave` returns without a server call. Wire it to `PATCH /api/tickets/:id/status`, or remove it, before a page uses it.
- **`MARKETPLACES`** (`src/marketplaces.ts`) is no longer used for account lists. Only `MARKETPLACE_CLASS` is used, by `src/ui.tsx`. Remove the list or keep it for badges only.
- **`src/index.css`** still defines a `.demo-note` class and a default swatch colour. Neither is shown to users.

## Changes since 2026-10-08

- The Admin page and its navigation item are shown to administrators only. The admin routes check the role.
- The scan screen sends the scanned AWB with each save. Accounts come from `GET /api/accounts`. The match, the logistic partner and the source file are shown.
- Uploads are previewed, checked, and then activated on the server. Only scannable return rows activate; pending/rejected rows remain in history, and partial activation needs confirmation. Scanner lists are validation-only.
- The register exports the approved 19 columns by default, or the operational set. The record view shows the traceability fields.
- The Admin page has a logistics partner tab, for the partner name, its mark, and courier names. Tracking hosts are not shown. A name that starts with a known alias, such as `delhiveryexpress`, is that partner.

## Server follow-ups from 2026-10-08

1. **Admin routes have no role check.** Done in code on 2026-10-10. Every admin route uses `requireAdmin`.
2. **Date filters on Reports.** Done in code. From and To filter by IST scan day.
3. **`/api/returns/export`.** Removed. The register export replaces it.
4. **Figure definitions** on the Overview, Claims, Reports and scan screens (clear rate, approval rate, open claim, and the seven-day average) are still proposals. They need the user's confirmation.

## Not verified

- Nothing has been compiled or run in this environment.
- The browser flows have not been exercised: the camera and recording, the save path, the upload preview and activation, and the register export.
- The figures on the Overview, Claims and Return register have not been checked against real data.
- The UI tests (`/gsd-add-tests`) were not run. The workflow needs a numbered phase, and this project has no `.planning/` folder. There is no UI test runner in the project.
