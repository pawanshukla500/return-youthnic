# Central claim agent

The claim agent decides the next step for every marketplace ticket and drafts replies and appeals. It runs on the
Hostinger server in its own container, `Claim-Agent`. **It never opens a marketplace page.** Filing claims and
reading tickets for Meesho, Flipkart, Myntra (both accounts) and the rest stays in the Windows desktop app, on the
warehouse computer, exactly as before. The agent only reads what the desktop reported.

## What it does

Every 5 minutes (`AGENT_POLL_SECONDS`) it looks for ticket readings with no decision yet. A reading is one
successful check the desktop reported (`claim_automation_follow_ups.history`, outcome `status_read`). For each:

1. **Rules first, free.** Approved, paid or reconciled: `close`. Under review, submitted, escalated or reopened:
   `wait`. Rejected: `appeal`. The marketplace asks for something (action required, upload the video, share the
   invoice): `reply`. Rejected again after two appeal drafts: `operator`.
2. **Memory.** For a reply or an appeal it loads up to 3 operator-approved procedures for the marketplace
   (`ai_memory_procedures`, status `approved` only) and up to 4 settled claims on the same marketplace, same issue
   first, then by word overlap (PostgreSQL full-text ranking), with the last draft written for each and its outcome.
3. **Model.** It asks a low-cost model for one JSON answer: the action, the draft, a one-line reason and anything a
   person must add. Wording no rule recognises is sent to the cheapest model to classify.
4. **Check.** The answer is refused if it is not that JSON, picks an action the task does not allow, or the draft
   holds a link, an email address, or any number of 4 or more digits that is not in the claim record. A refused
   answer moves on to the next model.
5. **Store.** One row per reading in `claim_agent_decisions` (unique on follow-up and reading number, so a restart
   never decides twice). The claim and the follow-up are never changed by the agent.

When a ticket reaches approved or rejected, the agent writes that outcome on the drafts written earlier for it, so
later cases see which drafts preceded an approval. Whether a person actually sent a draft is not recorded.

A person reviews every draft. In the web console, **Claims → View details → Ticket tracking** shows the latest
agent suggestion, the reason, anything to add, and a **Copy draft** button to paste into the marketplace ticket.

## Models, cost and budget

| Provider | Model (default) | Key | Price per 1M tokens (input / output) |
|---|---|---|---|
| DeepSeek | `deepseek-flash` | `DEEPSEEK_API_KEY` | $0.15 / $0.60 off-peak, double at peak (01:00-04:00 and 06:00-10:00 UTC, weekdays) |
| Z.ai | `glm-5.3-flash` | `ZAI_API_KEY` | $0.15 / $0.50 |
| Meta | `muse-spark-1.3-contributor` | `META_API_KEY` + `AGENT_ALLOW_CONTRIBUTOR_MODELS=1` | $0.10 / $0.20 |

Prices were read from each provider's official page on 2026-12-04. Muse Spark's contributor tier lets Meta use the
inputs to improve its products, and claim context includes order details, so it is off unless both settings are set.
The prompt never includes the customer's name.

- **Routing.** Appeals (rejection analysis) try DeepSeek, then GLM, then Muse Spark. Everything else goes cheapest
  first at the current hour. A provider that rate-limits or fails backs off for 1 minute, doubling to 30 minutes, and
  goes to the back of the list; a success resets it.
- **Cost.** Every model call is written to `ai_provider_usage` with its tokens (cached ones at the cached rate), its
  estimated USD and the claim id, and the decision row keeps the cost of the answer it used.
- **Budget.** Before each call the agent sums today's and this month's spend (India time) across all AI usage. At
  `AGENT_DAILY_BUDGET_USD` (default 0.5) or `AGENT_MONTHLY_BUDGET_USD` (default 10) it stops calling models and hands
  the ticket to a person, saying so. 0 turns model calls off.
- **Caching.** The fixed instructions go first in every call, so DeepSeek's and Z.ai's automatic prefix caching
  applies. Long ticket histories are shortened by collapsing repeated readings and keeping the last eight states.

With no key set the agent still runs: rules decide, and tickets that need a draft go to a person with the reason
"no AI provider key is set on the server".

## Turning it on

Add the keys as repository secrets (**Settings → Secrets and variables → Actions**): `DEEPSEEK_API_KEY`, and
optionally `ZAI_API_KEY` and `META_API_KEY`. Optional repository variables: `AGENT_DAILY_BUDGET_USD`,
`AGENT_MONTHLY_BUDGET_USD`, `AGENT_ALLOW_CONTRIBUTOR_MODELS`. The next deploy writes the keys to `agent.env`, which
only the Claim-Agent container loads (the public Return-App process never holds them), and the variables to `.env`.
A blank secret never overwrites a value already on the server. Other settings are in `.env.example`.

## Container and health

`docker-compose.production.yml` service `claim-agent`: the same image as the web app, `node server/agent-dist.js`,
`restart: unless-stopped`, 0.5 CPU and 192 MB, started after `Return-App` is healthy (the web app applies the schema;
the agent never runs DDL). No published port and no Traefik route; it talks only to PostgreSQL and, outbound over
HTTPS, to the model APIs. `GET http://127.0.0.1:3010/health` inside the container is the Docker health check: healthy
once a cycle finished within three poll intervals. It reports models by name, provider back-off and spend, never keys.
All state is in PostgreSQL, so restarts, deploys and desktop updates lose nothing, and every unresolved ticket stays
in `claim_automation_follow_ups` until it is resolved.

Admins can read `GET /api/admin/claim-agent`: budget and spend, decisions in the last 7 days by action, and the time
of the last decision. Which models the agent calls is in its start-up log line and its health endpoint.

## What was left out, and why

The server is one 2-CPU, 8 GB VPS shared by six apps and one PostgreSQL 17.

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
- No live model call has been made: there were no provider keys on the server when this was built.
