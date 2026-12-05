-- Claim agent decisions. The agent runs in the desktop engine: it reads the ticket readings the desktop reported,
-- decides the next step and drafts any reply or appeal on the warehouse PC, and posts the result here through
-- /api/automation/claim-agent/decisions. A person reviews every draft. Additive only: IF NOT EXISTS, no drops.

CREATE TABLE IF NOT EXISTS claim_agent_decisions (
  id serial PRIMARY KEY,
  follow_up_id integer NOT NULL REFERENCES claim_automation_follow_ups(id) ON DELETE RESTRICT,
  claim_id integer NOT NULL REFERENCES claims(id) ON DELETE RESTRICT,
  check_count integer NOT NULL,
  status_text text NOT NULL DEFAULT '',
  normalized_status text NOT NULL DEFAULT '',
  action text NOT NULL,
  decided_by text NOT NULL DEFAULT 'rules',
  draft_text text NOT NULL DEFAULT '',
  rationale text NOT NULL DEFAULT '',
  missing jsonb NOT NULL DEFAULT '[]',
  similar_claim_ids integer[] NOT NULL DEFAULT '{}',
  procedure_ids integer[] NOT NULL DEFAULT '{}',
  provider text NOT NULL DEFAULT '',
  model text NOT NULL DEFAULT '',
  cost_usd numeric NOT NULL DEFAULT 0,
  outcome text NOT NULL DEFAULT '',
  outcome_at timestamptz,
  -- Set when no model could be asked (no key, budget reached, providers down): the reading is decided again
  -- after this time, and the new decision replaces this one. NULL means final.
  retry_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT claim_agent_decisions_action_check CHECK (action IN ('wait', 'reply', 'appeal', 'operator', 'close')),
  CONSTRAINT claim_agent_decisions_decided_by_check CHECK (decided_by IN ('rules', 'model'))
);

-- One decision per ticket reading, so a restart or a second agent never decides the same reading twice.
CREATE UNIQUE INDEX IF NOT EXISTS claim_agent_decisions_reading_uidx ON claim_agent_decisions (follow_up_id, check_count);
CREATE INDEX IF NOT EXISTS claim_agent_decisions_claim_idx ON claim_agent_decisions (claim_id);
CREATE INDEX IF NOT EXISTS claim_agent_decisions_created_idx ON claim_agent_decisions (created_at);

-- Per-claim AI cost. 0 means the call was not for one claim (a connection test, a desktop call).
ALTER TABLE ai_provider_usage ADD COLUMN IF NOT EXISTS claim_id integer NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS ai_provider_usage_claim_idx ON ai_provider_usage (claim_id) WHERE claim_id > 0;

-- 2026-12-05: the server-side agent (PR #145) read evidence from claims.evidence_summary, which nothing writes, so
-- every model saw "Evidence on file: none recorded" and handed each rejected ticket to a person. Queue exactly those
-- decisions once, so the desktop decides them again with the evidence in claim_media. They are matched by the server
-- agent's own run row (stage 'server', written seconds after the decision). The desktop's new decision replaces the
-- row with a new created_at, so this never matches it again. Advisory rows only: no claim or follow-up changes.
UPDATE claim_agent_decisions d SET retry_at = now()
WHERE d.decided_by = 'model' AND d.action = 'operator' AND d.retry_at IS NULL
  AND EXISTS (
    SELECT 1 FROM ai_agent_runs r
    WHERE r.claim_id = d.claim_id AND r.stage = 'server' AND r.agent_function LIKE 'claim-agent:%' AND r.result = 'operator'
      AND r.created_at BETWEEN d.created_at - interval '1 minute' AND d.created_at + interval '1 minute'
  );
