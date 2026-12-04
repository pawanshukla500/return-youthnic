<!-- Updated 2026-12-02 from android/ and server/ source code. -->
# Native Android Return Scanner & Guided Claim Studio

The warehouse Android client (`android/`) is a native Kotlin application built with CameraX, Google Play Services ML Kit barcode scanning, WorkManager resilient uploads, and Youthnic Emerald UI/UX.

## Key Capabilities & Workflow

```mermaid
flowchart LR
  Home[ChannelActivity<br/>Return Channels + Claims Card] --> Store[ClaimStoreActivity<br/>6 Marketplace Cards + SVG Brand Logos]
  Home --> Scan[ScannerActivity<br/>Continuous Barcode Verification]
  Scan -->|File Claim| Capture
  Store -->|Tap Marketplace| Capture[ClaimCaptureActivity<br/>Step 1 Return Details + TAT]
  Capture -->|Proceed| Step2[Step 2 Click Images<br/>Readiness Card + Dynamic Slot Cards]
  Step2 -->|Auto-Capture or Click Photo| Studio[ClaimPhotoCaptureActivity<br/>CameraX Guided Photo Studio]
  Studio -->|Quality Gate Passed| Step2
  Step2 -->|Record Video| Video[ClaimVideoCaptureActivity<br/>480p SD MP4 under 25 MB]
  Step2 -->|Submit Claim| API[POST /api/claims/unified-create<br/>+ ClaimEvidenceUploadWorker]
```

## 1. Claim Image Store & Brandfetch Vector Logos

- **Marketplace Directory ([ClaimStoreActivity](file:///d:/Return%20APP%20-%20New/android/app/src/main/java/shop/youthnic/returnscan/ui/ClaimStoreActivity.kt)):** Opened from the Home `Claims` card (`ChannelActivity`). Queries `GET /api/accounts`, filters channels through [ClaimMarketplaceConfig.storeEntriesForAccounts](file:///d:/Return%20APP%20-%20New/android/app/src/main/java/shop/youthnic/returnscan/claim/ClaimMarketplaceConfig.kt), and renders card-based access for all 6 active marketplaces: **Meesho**, **Myntra VB**, **Myntra EJ**, **Amazon**, **Ajio**, and **Flipkart**.
- **Zero-Network-Flash SVG Vector Logos ([MarketplaceBrandUi](file:///d:/Return%20APP%20-%20New/android/app/src/main/java/shop/youthnic/returnscan/ui/MarketplaceBrandUi.kt)):** Uses 8 API-23-compatible `<vector>` drawables (`ic_logo_meesho.xml`, `ic_logo_myntra.xml`, `ic_logo_amazon.xml`, `ic_logo_ajio.xml`, `ic_logo_flipkart.xml`, `ic_logo_shopify.xml`, `ic_logo_marketplace_default.xml`, `ic_claim_store.xml`, verified `< 20 KB` combined) with explicit `VB` / `EJ` account badge pills so warehouse operators identify accounts immediately offline.
- **Logo picker on the claim screen:** `ClaimCaptureActivity`'s **Select Marketplace** spinner uses `MarketplaceBrandUi.logoSpinnerAdapter` with the `item_marketplace_option.xml` row, so the closed spinner and every dropdown row show the same bundled vector logo beside the marketplace name.
- **Brandfetch identities (checked with Brandfetch `brand_search`, 2026-12-02):**

  | Marketplace | Domain | Brandfetch brand ID |
  |---|---|---|
  | Meesho | meesho.com | `idyeTDctmi` |
  | Myntra VB, Myntra EJ | myntra.com | `idDW82Qwj2` |
  | Amazon | amazon.in | `idomDO5Jzv` (was `idawOgYOsG`, which is amazon.com) |
  | Ajio | ajio.com | `idr5xgDFc2` |
  | Flipkart | flipkart.com | `idWdImNSUt` |

  `ClaimMarketplaceConfigTest.brandfetchIdentitiesMatchTheirVerifiedDomains` pins these, and `ClaimImageStoreUiTest` checks each `ic_logo_*.xml` names the same ID and domain. The vectors ship inside the APK and never load over the network. This project's Brandfetch key has no API credits, so `get_brand_data` cannot return Brandfetch's own SVG files to re-check the artwork against.
- **Emulator test (`ClaimImageStoreFlowTest`, `android/app/src/androidTest/`):** runs the real app on an API 30 emulator the way an operator does: home **Claims** card → store (six cards, Myntra VB/EJ pills) → for each marketplace, its claim screen → search a `SYN-` return → **Proceed** → **Click Images** → guided camera. Each logo (store card, claim header, Select Marketplace row, step 2, camera header) is compared pixel for pixel with that marketplace's vector drawable. A second test checks that the store lists only the signed-in user's claim marketplaces. The server is a local MockWebServer (`GET /api/accounts`, `GET /api/claims/return-lookup`), and the job builds with `API_URL` on a closed local port, so nothing reaches production. It runs in the `ui-test` job of `return-scan-apk.yml` for pull requests and manual runs, and uploads the screenshots and report as the `claim-image-store-ui` artifact.
- **Marketplace Context Safety:** Selecting or switching a marketplace in `ClaimCaptureActivity` cancels any in-flight `lookupOrder` request, clears stale `lookupData` and `selectedTemplate`, drops prior marketplace draft captures, and rebuilds the active template slots before allowing submission.

## 2. Automated CameraX Guided Claim Photo Studio

[ClaimPhotoCaptureActivity](file:///d:/Return%20APP%20-%20New/android/app/src/main/java/shop/youthnic/returnscan/ui/ClaimPhotoCaptureActivity.kt) replaces blind external OEM camera launches as the default photo capture path (`TakePicture` remains accessible as a fallback via the top `Sys` button).

### Live & Post-Capture Quality Verification
[ClaimPhotoQuality](file:///d:/Return%20APP%20-%20New/android/app/src/main/java/shop/youthnic/returnscan/util/ClaimPhotoQuality.kt) and [EvidencePhotoQualityCheck](file:///d:/Return%20APP%20-%20New/android/app/src/main/java/shop/youthnic/returnscan/util/EvidencePhotoQualityCheck.kt) enforce focus, lighting, contrast, glare, and resolution checks before evidence leaves the device:

1. **Live Telemetry (`ImageAnalysis` at ~4 Hz / 250 ms):**
   - Samples the Y-plane onto a `160x120` grid without per-frame Bitmap allocation.
   - Evaluates the center 70% region of interest (ignoring dark packing-table edges):
     - **Brightness range:** mean luma `45.0..225.0`, shadow pixels `<= 22` at most `78%`, glare pixels `>= 250` at most `45%`.
     - **Sharpness & contrast:** 4-neighbor discrete Laplacian mean `>= 4.5` and contrast stddev `>= 12.0`.
   - Turns the viewfinder border Emerald (`#10B981`) when sharp & well-lit or Amber (`#F59E0B`) with real-time guidance (`Too dark — turn on Torch`, `Strong glare detected`, `Hold phone steady`).
2. **Hardware Controls:**
   - **Tap-to-Focus (`FocusMeteringAction`):** Tapping anywhere on `PreviewView` focuses and meters on that region and animates the Emerald focus ring.
   - **Torch & Zoom:** Toggleable flash torch (`Torch On/Off`) for dim benches and `1x` / `1.6x` linear zoom (`0f` / `0.35f`).
   - **Optional Auto-Snap (`Auto-Snap: ON/OFF`):** When turned on, holding a steady sharp frame (`score >= 78`) for `4` consecutive analysis ticks automatically captures the photo with haptic/audio feedback (`Cue`) and a `2.2s` cooldown.
3. **Post-Capture Verification Gate:**
   - Downscales and normalizes EXIF orientation off the main thread via [EvidencePhoto.downscaleInPlace](file:///d:/Return%20APP%20-%20New/android/app/src/main/java/shop/youthnic/returnscan/util/EvidencePhoto.kt) (`MAX_LONG_EDGE = 1600`, `JPEG_QUALITY = 80`) and verifies minimum full capture dimensions (`>= 800x480`), template `maxFileSizeMb`, and `evaluateJpegFile`.
   - Opens an instant preview card inside the studio:
     - **Passed (`>= 70%`):** Offers **`Use Photo · Next Required →`** / **`Use Photo & Finish ✓`** (via `ClaimPhotoQuality.nextPendingPhotoSlot`), **`+ Another Photo`** (when `maxCount` permits), and **`Retake`**.
     - **Flagged (`< 60%`):** Highlights **`Retake Clear Photo`** first, with a secondary `Keep Anyway` escape hatch so operators are never hard-locked on unusual surfaces.

### Guided Step 2 Readiness & Simple Submit
- Step 2 (`Click Images` in [ClaimCaptureActivity](file:///d:/Return%20APP%20-%20New/android/app/src/main/java/shop/youthnic/returnscan/ui/ClaimCaptureActivity.kt)) displays `cardGuidedCaptureBanner` with live `requiredDone / requiredTotal` progress, a single-tap **`Auto-Capture Next: <Slot> →`** CTA that launches into the next missing required slot, video routing when only an unpacking video remains, and a prominent Emerald Submit button once all required evidence is verified.
- **Flipkart fast path (APK v1.0.118):** Tapping File Claim on the verification sheet opens the claim form straight at step 2 (no Accept/tabs, never auto-submits), with State/Packet/Title/video hidden and Issue Area defaulting to Main Product. Capture runs in a single-shutter fast mode (1 Shipping Label, then min 4 Evidence; auto-save per click, no Auto-Snap/Done/review) with 4:3 preview. Other marketplaces keep the guided studio.
- **Amazon SAFE-T fast path (this APK):** File a Claim opens the standard form; capture runs in a single-shutter fast mode (Contents of the Return 2, Returned Package with Shipping Label 2, Serial Number 1 optional; auto-save per click, no Auto-Snap/Done/review, no video) with 4:3 preview. Other marketplaces keep the guided studio.

## 3. Post-Capture Issue Switching & Safe Re-Queueing

If the operator discovers after capturing photos or creating a pre-submission claim that the return issue is **Missing** (`missing_items`) or **Damaged** (`damaged_return`) rather than **Wrong Return** (`wrong_return`):

- They can switch the issue directly in **Step 1 (`spinnerMeeshoIssue`)** — with a 1-tap `Update Issue & Queue Claim Now` shortcut (`btnQuickUpdateQueue`) when required evidence is already saved server-side — or inline in **Step 2 (`spinnerStep2Issue`)**.
- Both spinners share a synchronized selection listener (`suppressIssueSelection`) that updates the claim title and generated portal description in place.
- Calling `POST /api/claims/unified-create` routes existing claims through [updateExistingClaimForSubmission](file:///d:/Return%20APP%20-%20New/server/claim-automation-service.ts):
  - Updates `claim_reason`, `claim_title`, `claim_description`, `marketplace_issue_code`, and `marketplace_issue_label`.
  - Updates the linked `receipt_scan_issues` row in the Return Register (`syncClaimTicketToRegister`).
  - Moves eligible pre-submission claims with complete evidence back to `ready_for_claim` and resets pre-submission desktop jobs (`queued` / `prepared` / `approved` / `failed` / `manual_intervention_required` / `not_eligible`) to `stage = 'queued'`.
  - Blocks (`409 Conflict`) automatic issue mutation when a desktop worker holds a live submission lease or when a portal ticket has already been submitted (`submitted`, `under_review`, `approved`, `rejected`, `reconciled`, `paid` or `completed` with a marketplace ticket ID), requiring explicit `Reclaim` from the Web Console instead.

## 4. Video Capture, Resilient Uploads & OTA Releases

- **480p SD Video (`ClaimVideoCaptureActivity`):** Records MP4 up to `150 s`, auto-stops at `24 MB`, and rejects files over `25 MB`.
- **Crash-Safe Drafts & Foreground Upload Queue (`EvidenceDraftStore`, `ClaimEvidenceUploadWorker`):** Persists pending/shrunk files across process death, caps concurrent uploads at `PARALLEL_UPLOADS = 2`, promotes files `>= 2 MB` to a foreground `dataSync` service, retries transient errors with exponential backoff, and cleans local files only after server confirmation.
- **OTA Release Sync (`AppUpdater.kt`, `.github/workflows/return-scan-apk.yml`):** Release APKs are published exclusively from `main` using GitHub repository secrets (`ANDROID_KEYSTORE_B64`, `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS`, `ANDROID_KEY_PASSWORD`) and served to devices via `GET /api/app/latest`.

## 5. Branch, Pull Request & Release Flow

Android work happens only on the permanent **`mobile-app`** branch (AGENTS.md rule 22). Never create another branch: GitHub ruleset `#28555883` rejects it (`GH013`).

1. Sync `mobile-app` from `main` before editing:
   ```powershell
   git fetch origin
   git checkout mobile-app
   git merge --ff-only origin/mobile-app
   git merge origin/main
   ```
2. Commit, push `mobile-app`, and open a Pull Request into `main`:
   ```powershell
   git push origin mobile-app
   gh pr create --base main --head mobile-app
   ```
3. The PR runs `Build Native Android Return Scanner APK` (`testDebugUnitTest`, `lintDebug`, `assembleRelease`, APK uploaded as a workflow artifact, never published), `Claim Image Store on emulator` (the emulator test above; not required by `main`, never gates a release) and `Verify Web & API`, which `main` requires.
4. Merge with a standard merge commit (never squash or rebase), then fast-forward `mobile-app` from `origin/main`.
5. The `push: main` run signs and publishes `v1.0.<run>` (`versionCode` `10000 + run`). It needs all four signing secrets. All four are set (2026-12-03; `v1.0.99` was the first release after #76). If one goes missing, the signing step fails before anything is published.
6. After a publish, bump the offline fallback (`data/return-scan-release.json` and `DEFAULT_RELEASE` in `server/mobile-release.ts`, kept identical by `server/tests/mobile-app.test.ts`) to the new version in a `mobile-app` PR (rule 12). That change does not start another APK build: the APK workflow runs only for `android/**` and its own file.
