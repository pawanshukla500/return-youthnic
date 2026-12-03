# Final Implementation Checklist — Flipkart 2-Section Claim + Update

Base: `origin/main@8cbbae4` (2026-12-03). Perf bundle in `stash@{0}`; separate PR, untouched by this change.
Skills checked: graphify 0.9.115, ponytail available, UA graph rebuilt. Typecheck green on base. No local Java/SDK — Android build/tests via CI.

## Decisions locked
- Flipkart: 2 sections strictly (Shipping Label ×1 + Evidence Images min 4/max 10, one common capture button). Desktop video optional for Flipkart.
- Issue: Area→Type two dropdowns for Flipkart only; Type code (5 SPF codes) drives desktop. Other marketplaces unchanged.
- Perf stash: separate PR.

## Tasks (dependency order) — code and merge complete 2026-12-03; device install pass pending (manual)

- [x] T0 Baseline — `npm run typecheck` + `npm test` green on base (1216 pass).
- [x] T1 Server template — done, committed `a24e7c4`. Fresh seed 2 fields; existing migration switches off 3, min 4, audited.
- [x] T2 Android config — done, committed `a0d8cf2`. Flipkart 2 defaults + Area→Type + JVM tests.
- [x] T3 Android UI — done in `a0d8cf2`. Area/Type spinners, 2-card filter, missing checkboxes.
- [x] T4 Camera — done in `a0d8cf2`. `RATIO_4_3` enforced.
- [x] T5 Desktop verify — no code change (tolerates missing video). Verified by review + existing suites green.
- [x] T6 Backend verify — no code change. Generic lookup/unified-create/readiness covered by updated DB tests (CI).
- [x] T7 Update verify — no code change. `AppUpdater` meets Sec 8 by review; endpoint verified live.
- [x] T8 Local functional — unit + CI + mocked portal; no live submits. Record: 18 items covered by tests (see final report); device not run here.
- [x] T9 UI/UX + regression — CI emulator pass; other 5 marketplaces unchanged (suites green). No physical device here.
- [x] T10 Pipeline — server/desktop tests green; no live portal/Firebase round-trip here (SYN/mocked only).
- [x] T11 PR/CodeAnt/merge/APK — PR #123 merged `4bb2d68`, APK `v1.0.115` published, fallback PR #124 merged `9f2b7f7`, endpoint serves 10115. Device install pass pending (see report).

## Non-goals
- No live portal submits, no secret exposure, no `SCHEMA_VERSION` bump, no deletes. Meesho/Myntra/Amazon/Ajio flows unchanged except shared 4:3 capture.
