# Claim agent

The claim agent decides the next step for every marketplace ticket and drafts replies and appeals. **It runs in the
Windows desktop app's automation engine on the warehouse PC, not on the Hostinger server.** The owner's rule
(2026-12-05): the VPS does no claim compute. It only stores and serves data: it hands the desktop each claim's
inputs, and it stores what the desktop sends back. Filing claims and reading tickets already worked that way; since
this change the decide step does too.

**It never opens a marketplace page and never sends a draft.** Filing and ticket reading do every portal action;
a person copies a draft from the console and sends it.

## Who does what

| | Desktop engine (warehouse PC) | Return App server (VPS) |
|---|---|---|
| Ticket readings | Reads the ticket on the supplier panel and reports it (`/api/automation/follow-ups/*`) | Stores the reading in `claim_automation_follow_ups.history` |
| Decide step | Rules, model calls, answer checks (`desktop-agent/src/claim-agent/`) | Nothing |
| Model keys | Saved in **AI Center → Providers**, encrypted with the OS store (DPAPI) via `writeSecretFile` | None. Deploys delete any key an older deploy left there |
| Budget | Stops calling models at the cap, counting spend made during the pass | Holds the caps (`AGENT_DAILY_BUDGET_USD`, `AGENT_MONTHLY_BUDGET_USD`) and today's spend |
| Records | Posts each decision with its model calls | Writes `claim_agent_decisions`, `ai_provider_usage` (with the claim id) and `ai_agent_runs` |

## The bridge

Two routes, authenticated like the follow-up routes (`X-Agent-UUID` and `X-Agent-Key` of an authorized desktop
agent) and limited to the accounts of the user who registered that agent:

- `GET /api/automation/claim-agent/pending?limit=5` returns `{ tickets, budget, spent }`. A ticket is one reading with
  no decision yet, or whose decision asked for a retry that is now due: the claim record, the evidence sent with the
  claim counted by kind from `claim_media` ("photo x4, unboxing_video x1"; files purged after filing still count,
  files replaced before filing do not), the ticket history, up to 3
  operator-approved procedures for the marketplace (`ai_memory_procedures`, status `approved`, the one matching the
  ticket wording first) and up to 4 settled claims on the same marketplace (same issue first, then PostgreSQL
  full-text ranking) with the last draft written for each. New readings come before retries, oldest first; at most 20.
- `POST /api/automation/claim-agent/decisions` stores one decision. The follow-up must be in the agent's scope (404
  otherwise) and the reading must exist (409 otherwise); the claim id is always read from the database. A decision
  for a reading that a newer reading has replaced is ignored. The decision is saved first, one per reading (a second
  post is ignored, a due retry is replaced). Only when it was saved: a final reading (approved, paid, reconciled,
  rejected) stamps its outcome on the drafts written earlier for that ticket, each model call becomes an
  `ai_provider_usage` row, and a model decision is logged in `ai_agent_runs` with stage `desktop`. So a repeated post
  never counts its model calls twice. Answers `{ ok: true, saved }`; `saved: false` means nothing was stored.

The server code is `server/claim-agent/store.ts` (the routes are in `server/claim-automation-routes.ts`).

## What the desktop does

Every 5 minutes (`AGENT_POLL_SECONDS` in the engine environment) while the worker is running, the engine asks for up
to 5 pending readings and decides each:

1. **Rules first, free.** Approved, paid or reconciled: `close`. Under review, submitted, escalated or reopened:
   `wait`. Rejected: `appeal`. The marketplace asks for something (action required, upload the video, share the
   invoice): `reply`. Rejected again after two appeal drafts: `operator`.
2. **Model.** For a reply or an appeal it asks a low-cost model for one JSON answer, with the procedures and cases
   the server sent: the action, the draft, a one-line reason and anything a person must add. Wording no rule
   recognises is sent to the cheapest model to classify.
3. **Check.** The answer is refused if it is not that JSON, picks an action the task does not allow, or the draft
   holds a link, an email address, or any number of 4 or more digits that is not in the claim record. A refused
   answer moves on to the next model.
4. **Once per request.** The marketplace repeats a request on every check until someone answers it. When the last
   reply or appeal drafted for this ticket answered the same wording and no different reading came in between
   (`lastDraft` from the server), that draft is reused by rule, with no model call, as long as it still passes the
   check above against today's record (a corrected ticket number makes an old draft draft anew). Wording only a model
   could read that was answered with a reply before keeps that reply too.
5. **Post.** One decision per reading goes back through the bridge. If no model could be asked (no key saved, budget
   reached, every provider failing) the reading goes to a person with the reason and the server hands it out again
   an hour later. The reason names the failure (1.3.93): "no answer within 90 s", or "connection failed" with the
   connection's error code (a DNS, TLS or refused-connection problem on the PC).

The pass opens no browser. It never runs alongside a filing cycle or a ticket check, and neither of those starts
while it runs (`shouldRunDecideCycle` and `shouldRunPollCycle` in `desktop-agent/src/poll-guard.ts`). A pass starts
no new reading after 2 minutes, every server call times out after 20 seconds and every model call after 45 (90 for Muse Ember, which reasons first; 1.3.93), and a
6-minute watchdog resets a pass that still hangs. Like the filing and follow-up chains, it stops when the worker is
paused. Each decision is logged as a `[claim-agent]` line in the desktop log. Only the active desktop (one PC at a time,
see [API.md](API.md)) gets readings: any other desktop receives an empty `tickets` list.

A hand-off to a person (`operator`: wording no rule or model could read, no model answer, a request the record cannot
answer, or a rejection after two appeal drafts) also opens one operator task for the claim, "<marketplace>: ticket for
claim #N needs a person", with the reason (1.3.93); a later hand-off for the same claim reuses it. Close, wait, reply
and appeal decisions open no task.

A person reviews every draft. In the web console, **Claims → View details → Ticket tracking** shows the latest
agent suggestion, the reason, anything to add, and a **Copy draft** button to paste into the marketplace ticket.
The console refreshes when a decision is stored.

## Models, cost and budget

| Provider | Model (default) | Key (AI Center → Providers) | Price per 1M tokens (input / output) |
|---|---|---|---|
| DeepSeek | `deepseek-flash` | DeepSeek | $0.15 / $0.60 off-peak, double at peak (01:00-04:00 and 06:00-10:00 UTC, weekdays) |
| Z.ai | `glm-5.3-flash` | Z.ai | $0.15 / $0.50 |
| Meta | `muse-ember-1.1` (primary, 1.3.92) | Meta | $0.07 / $0.35 (free until 15 Dec 2026) |

Prices were read from each provider's official page on 2026-12-04 (Muse Ember on 2026-12-14). Muse Ember 1.1 runs in
Meta's Standard mode, where inputs are not used to train Meta models, so a saved Meta key is enough (owner,
2026-12-14). It reasons before it answers and defaults to its maximum effort, so the desktop asks for low effort and a
completion budget that covers reasoning and answer. Muse Spark's contributor tier (retired by Meta on 16 Dec 2026)
lets Meta use the inputs; an `AGENT_META_MODEL` override to a contributor model still needs
`AGENT_ALLOW_CONTRIBUTOR_MODELS=1`. The
prompt never includes the customer's name. Model IDs can be changed with `AGENT_DEEPSEEK_MODEL`, `AGENT_GLM_MODEL`
and `AGENT_META_MODEL` in the engine environment; an ID with no known price is costed high so the budget errs safe.

- **Routing.** Muse Ember 1.1 is tried first for every task. After it, appeals (rejection analysis) try DeepSeek,
  then GLM; everything else goes cheapest first at the current hour. A provider that rate-limits or fails backs off for 1 minute, doubling to 30 minutes, and
  goes to the back of the list; a success resets it.
- **Cost.** Every model call is written to `ai_provider_usage` with its tokens (cached ones at the cached rate), its
  estimated USD and the claim id, and the decision row keeps the cost of the answer it used.
- **Budget.** The server sums today's and this month's spend (India time) across all AI usage and sends it with the
  caps. During a pass the desktop adds the cost of every call it makes, so the cap holds before the server sees the
  new rows. At the cap it stops calling models and hands the ticket to a person, saying so. 0 turns model calls off.
- **Caching.** The fixed instructions go first in every call, so DeepSeek's and Z.ai's automatic prefix caching
  applies. Long ticket histories are shortened by collapsing repeated readings and keeping the last eight states.

With no key saved the agent still runs: rules decide, and tickets that need a draft go to a person with the reason
"no AI provider key is saved in the desktop app".

## Turning it on

1. On the warehouse PC, open the desktop app → **AI Center → Providers**, paste the DeepSeek key (and optionally the
   Z.ai and Meta keys) and use **Test connection**. Spaces, line breaks and invisible characters a copy brings along
   are dropped from a key on save and on every read (1.3.94). Keys are encrypted with Windows DPAPI and never leave the PC
   except in the call to that provider.
2. Optional, on the server: repository variables `AGENT_DAILY_BUDGET_USD` and `AGENT_MONTHLY_BUDGET_USD` (defaults
   0.5 and 10). The next deploy writes them to the server's `.env`.

The `DEEPSEEK_API_KEY`, `ZAI_API_KEY` and `META_API_KEY` repository secrets are no longer read by any workflow and
can be deleted.

Admins can read `GET /api/admin/claim-agent`: budget and spend, decisions in the last 7 days by action, and the time
of the last decision. Which models the agent calls is in the desktop log and in AI Center.

## History

PR #145 (2026-12-05) first ran the agent on the server as its own container, `Claim-Agent`. It was moved into the
desktop engine the same day: the container, the `agent-dist.js` bundle and the deploy plumbing that wrote model keys
to the server were removed. Deploys after this change delete the old `agent.env` and any model key line from the
server's `.env`, and `--remove-orphans` takes the old container down. All state was already in PostgreSQL, so
nothing was lost: readings left undecided are decided by the desktop on its first pass.

The server agent read evidence from `claims.evidence_summary`, which nothing writes, so every model saw "Evidence on
file: none recorded" and handed each rejected ticket to a person (claims 92, 94, 331, 364, 367, 372, 374, 383, 397,
417 and likely 357, 411 on 2026-12-05). Evidence now comes from `claim_media`. A guarded one-time update in
`server/schema-claim-agent.sql` queues exactly those decisions again (matched by the server agent's own
`ai_agent_runs` row, stage `server`), so the desktop decides them with the real evidence.

## What was left out, and why

- **LangGraph / LangChain.** The workflow state already lives in `claim_automation_follow_ups` and survives restarts;
  a graph runtime would keep a second copy of it.
- **pgvector.** It needs the shared database image swapped (a restart for every app on it) and an embedding API,
  which DeepSeek does not offer. At hundreds of settled claims, same-issue matching plus full-text ranking finds the
  relevant cases.
- **Langfuse.** Self-hosting needs ClickHouse, Redis and object storage. `ai_provider_usage`, `ai_agent_runs` and the
  decision rows already record tokens, cost, latency, model and outcome.
- **Crawl4AI.** Marketplace policies sit behind the supplier login, which only the desktop holds.
- **Mem0.** Shared procedure memory is `ai_memory_procedures`, where AI suggestions stay pending until an operator
  approves them; Mem0 would duplicate it without that approval step.

## Not built yet

- The desktop cannot reply to, reopen or appeal a ticket on any marketplace; it only reads status. Sending a draft
  is done by a person. Automating it needs each marketplace's ticket reply page mapped on a logged-in desktop first,
  and a dry run before any live send.
- The move to the desktop was tested with fake model answers and a fake bridge, not with a live model call.
- The desktop dashboard does not show the agent's state yet; read the `[claim-agent]` lines in the desktop log.
