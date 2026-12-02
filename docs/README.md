# Docs index

Start at [AGENTS.md](../AGENTS.md), then [notes/agent-handoff.md](notes/agent-handoff.md) (current state, verification, handoff protocol).

## Branches
Four permanent branches only, never a new one (AGENTS.md rule 22): `main` (protected, PR only), `mobile-app` (`android/`), `desktop-app` (`desktop/`, `desktop-agent/`, installer), `web-app` (`src/`, `server/`, CI, docs). Workflow: [DEVELOPMENT.md](DEVELOPMENT.md#branch-and-pull-request-conventions); per-area flow in [MOBILE-APP.md §5](MOBILE-APP.md#5-branch-pull-request--release-flow), [DESKTOP-APP.md](DESKTOP-APP.md#how-releases-are-made-why-an-update-always-exists) and [DEPLOYMENT_DOCKER_HOSTINGER.md §5](DEPLOYMENT_DOCKER_HOSTINGER.md#5-ongoing-updates-via-github-pr-and-actions).

## System
- [ARCHITECTURE.md](ARCHITECTURE.md) — modules, routes, schema, schedulers, mobile/desktop clients.
- [API.md](API.md) — route contract, auth, automation agent routes, error shapes.
- [REGISTER.md](REGISTER.md) — register rules, tickets, lookup, exports.
- [CONFIGURATION.md](CONFIGURATION.md) — environment variables (names only, never values).
- [TESTING.md](TESTING.md) — suite layout (77 wired files), DB gating, what is not covered.

## Desktop
- [DESKTOP-APP.md](DESKTOP-APP.md) — install, setup, daily operation, updates, troubleshooting.
- [LINUX-SERVER.md](LINUX-SERVER.md) — headless engine modes, deploy, operations.
- [MEESHO_CLAIM_AUTOMATION.md](MEESHO_CLAIM_AUTOMATION.md) — Meesho filing flow, evidence, ticket sync.

## Mobile (Android)
- [MOBILE-APP.md](MOBILE-APP.md) — Claim Image Store, Brandfetch vector logos, CameraX Guided Photo Studio, quality checks, post-capture issue switching, APK OTA updates, and the `mobile-app` branch → PR → release flow.

## Operations
- [DEPLOYMENT_DOCKER_HOSTINGER.md](DEPLOYMENT_DOCKER_HOSTINGER.md), [PRODUCTION-DEPLOYMENT.md](PRODUCTION-DEPLOYMENT.md) — production deploys.
- [DEVELOPMENT.md](DEVELOPMENT.md), [GETTING-STARTED.md](GETTING-STARTED.md) — local setup.
- [database-connection.md](notes/database-connection.md) — Postgres access rules.

## Notes (decisions and evidence)
- [notes/agent-handoff.md](notes/agent-handoff.md) — the handoff: state, milestones, risks, session log.
- [notes/claim-state-machine.md](notes/claim-state-machine.md) — the 14-state claim lifecycle and follow-ups.
- [notes/claims-automation.md](notes/claims-automation.md) — automation architecture and Meesho flow.
- [notes/meesho-portal-map-v1.md](notes/meesho-portal-map-v1.md) — Meesho portal map (reference, not live-verified).
- [notes/portal-pathways-m9.md](notes/portal-pathways-m9.md) — Meesho+Myntra pathways from reference scripts.
- [notes/ai-center-m6.md](notes/ai-center-m6.md) — AI Center build record.
- [notes/windows-m9.md](notes/windows-m9.md) — M9 authorization fix evidence.
- [notes/m9-uat.md](notes/m9-uat.md) — installed-app UAT results (T1–T5 pass).
- [notes/phase1-register-status.md](notes/phase1-register-status.md), [notes/phase1-audit-matrix.md](notes/phase1-audit-matrix.md) — historical phase records.
