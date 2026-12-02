## Target Branch & Scope

- [ ] Opened from one of the three permanent working branches — **never** an ad-hoc branch (Rule 22):
  - `web-app` (Web console `src/`, Server/API `server/`, schemas, scripts, CI, docs)
  - `desktop-app` (Windows desktop `desktop/`, `desktop-agent/`, `deploy/engine/`, `build/`)
  - `mobile-app` (Native Android `android/`, `data/return-scan-release.json`, `server/mobile-release.ts`)
- [ ] Targets `main` (merged with a standard **merge commit**, never squash/rebase, so the working branch fast-forwards cleanly from `main`)

## Summary

<!-- What changed and why -->

## Verification

- [ ] `npm run typecheck` passed (all 4 tsconfig projects)
- [ ] `npm run build` passed
- [ ] `npm test` passed (note skipped DB tests if `TEST_DATABASE_URL` is unset locally; CI runs them against PostgreSQL 16)
- [ ] If touching `desktop/`, `desktop-agent/`, or installer packaging: bumped `package.json` version (Rule 20)
- [ ] No secrets, `.env` contents, or real customer/order/AWB/ticket IDs added (Rules 8 & 9 — use `SYN-` only in tests and `[redacted]` in docs)
- [ ] Updated `docs/notes/agent-handoff.md` session log and ran `graphify update .`
