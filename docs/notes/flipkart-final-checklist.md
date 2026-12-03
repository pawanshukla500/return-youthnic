# Final Implementation Checklist — Flipkart 2-Section Claim + Update

Base: `origin/main@8cbbae4` (2026-12-03). Perf bundle in `stash@{0}`; separate PR, untouched by this change.
Skills checked: graphify 0.9.115, ponytail available, UA graph rebuilt. Typecheck green on base. No local Java/SDK — Android build/tests via CI.

## Decisions locked
- Flipkart: 2 sections strictly (Shipping Label ×1 + Evidence Images min 4/max 10, one common capture button). Desktop video optional for Flipkart.
- Issue: Area→Type two dropdowns for Flipkart only; Type code (5 SPF codes) drives desktop. Other marketplaces unchanged.
- Perf stash: separate PR.

## Tasks (dependency order)

- [ ] T0 Baseline — `npm run typecheck` + `npm test` green on base.
- [ ] T1 Server template — `server/schema-claim-automation.sql`: fresh Flipkart seed = 2 active fields (product min4, reverse_waybill); migration switches off barcode/video/attachments + bumps product min to 4 (idempotent, audited, no delete). Run template/readiness tests.
- [ ] T2 Android config — `ClaimMarketplaceConfig`: Flipkart 2-field defaults + Area→Type model + mapping helpers. JVM tests for defaults, areas, auto-select, min4 validation.
- [ ] T3 Android UI — Area + Type spinners (Flipkart only, auto-synced), filter server fields to 2 for Flipkart, missing-component checkboxes (from lookup missingItems) feeding description + amount. Layout + UI tests.
- [ ] T4 Camera — `ClaimPhotoCaptureActivity`: enforce 4:3 on `ImageCapture` (TargetAspectRatio), keep guided continuous multi-shot. Test for 4:3 + multi-shot slot stepping.
- [ ] T5 Desktop verify — `FlipkartAutomation` handles missing video (no required-video gate). Add/extend test if gap; no version bump unless `desktop-agent/` code changes.
- [ ] T6 Backend verify — `lookupReturnForClaim`, `unified-create` duplicate prevention, ticket-ID sync, readiness `pending→ready` with 2-section template. Tests only.
- [ ] T7 Update verify — `AppUpdater`: start/foreground/background checks, version compare, dialog (current/latest/notes/size), Remind Later, mandatory, progress, SHA-256, install permission, no repeats, failure handling. Fix only real gaps.
- [ ] T8 Local functional (Sec 2, 18 items) — unit + CI + mocked portal; no live Flipkart submits. Record each item pass/not-run.
- [ ] T9 UI/UX + regression (Sec 3–4) — 6 marketplaces, 2-section, gallery/counter, progress, keyboard, back, data retention. Record emulator/device limits.
- [ ] T10 Pipeline (Sec 5, 11 steps) — scan→label/evidence→Firebase→PG→Ready→bot→SPF form→mappings→ticket→sync. Record each step evidence.
- [ ] T11 PR/CodeAnt/merge/APK — feature branch, PR, CodeAnt cycle, CI green, merge, post-merge build, signed APK via Actions, release `v1.0.N`, `data/return-scan-release.json` + `server/mobile-release.ts`, notification verification.

## Non-goals
- No live portal submits, no secret exposure, no `SCHEMA_VERSION` bump, no deletes. Meesho/Myntra/Amazon/Ajio flows unchanged except shared 4:3 capture.
