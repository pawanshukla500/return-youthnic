-- Claim Automation & Multi-Marketplace Evidence Templates
-- Additive only. Safe to re-run. Nothing is dropped or deleted. SCHEMA_VERSION is not bumped.

-- 1. Marketplace credentials for Windows Desktop EXE automation
CREATE TABLE IF NOT EXISTS marketplace_credentials (
  id serial PRIMARY KEY,
  marketplace_id integer REFERENCES marketplaces(id) ON DELETE SET NULL,
  account_name text NOT NULL CHECK (btrim(account_name) <> ''),
  portal_url text NOT NULL DEFAULT '',
  username_encrypted text NOT NULL DEFAULT '',
  password_encrypted text NOT NULL DEFAULT '',
  auth_state jsonb NOT NULL DEFAULT '{}',
  automation_mode text NOT NULL DEFAULT 'assisted',
  require_approval_before_submit boolean NOT NULL DEFAULT true,
  auto_prepare boolean NOT NULL DEFAULT true,
  is_active boolean NOT NULL DEFAULT true,
  last_login_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS marketplace_credentials_mkt_idx ON marketplace_credentials (marketplace_id);
CREATE UNIQUE INDEX IF NOT EXISTS marketplace_credentials_acc_uidx ON marketplace_credentials (account_name) WHERE is_active = true;

-- 2. Windows Desktop EXE Automation Agents (Heartbeats, online/offline status, versions)
CREATE TABLE IF NOT EXISTS claim_automation_agents (
  id serial PRIMARY KEY,
  agent_uuid text NOT NULL UNIQUE,
  agent_name text NOT NULL CHECK (btrim(agent_name) <> ''),
  hostname text NOT NULL DEFAULT '',
  platform text NOT NULL DEFAULT 'win32',
  version text NOT NULL DEFAULT '1.0.0',
  status text NOT NULL DEFAULT 'offline',
  last_heartbeat_at timestamptz NOT NULL DEFAULT now(),
  current_task_info jsonb NOT NULL DEFAULT '{}',
  api_key_hash text NOT NULL,
  registered_by_user_id integer REFERENCES users(id) ON DELETE SET NULL,
  is_authorized boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS claim_automation_agents_status_idx ON claim_automation_agents (status);
CREATE INDEX IF NOT EXISTS claim_automation_agents_heartbeat_idx ON claim_automation_agents (last_heartbeat_at DESC);
ALTER TABLE claim_automation_agents ADD COLUMN IF NOT EXISTS registered_by_user_id integer REFERENCES users(id) ON DELETE SET NULL;

-- 3. Claim Automation Jobs (Processing queue, browser execution, screenshots, approval)
CREATE TABLE IF NOT EXISTS claim_automation_jobs (
  id serial PRIMARY KEY,
  claim_id integer NOT NULL REFERENCES claims(id) ON DELETE RESTRICT,
  marketplace_credential_id integer REFERENCES marketplace_credentials(id) ON DELETE SET NULL,
  agent_id integer REFERENCES claim_automation_agents(id) ON DELETE SET NULL,
  stage text NOT NULL DEFAULT 'queued',
  browser_mode text NOT NULL DEFAULT 'visible',
  attempts integer NOT NULL DEFAULT 0,
  max_attempts integer NOT NULL DEFAULT 3,
  marketplace_claim_id text NOT NULL DEFAULT '',
  submission_screenshot_path text NOT NULL DEFAULT '',
  manual_action_reason text NOT NULL DEFAULT '',
  logs jsonb NOT NULL DEFAULT '[]',
  started_at timestamptz,
  completed_at timestamptz,
  lease_expires_at timestamptz,
  last_error text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS claim_automation_jobs_claim_idx ON claim_automation_jobs (claim_id);
CREATE INDEX IF NOT EXISTS claim_automation_jobs_stage_idx ON claim_automation_jobs (stage);
CREATE INDEX IF NOT EXISTS claim_automation_jobs_agent_idx ON claim_automation_jobs (agent_id);
CREATE INDEX IF NOT EXISTS claim_automation_jobs_stage_created_idx ON claim_automation_jobs (stage, created_at ASC) WHERE stage IN ('queued', 'approved');
ALTER TABLE claim_automation_jobs ADD COLUMN IF NOT EXISTS lease_expires_at timestamptz;
ALTER TABLE claim_automation_jobs ADD COLUMN IF NOT EXISTS last_error text NOT NULL DEFAULT '';
ALTER TABLE claim_automation_jobs ADD COLUMN IF NOT EXISTS checkpoint text NOT NULL DEFAULT '';
ALTER TABLE claim_automation_jobs ADD COLUMN IF NOT EXISTS next_retry_at timestamptz;
ALTER TABLE claim_automation_jobs ADD COLUMN IF NOT EXISTS failure_reason text NOT NULL DEFAULT '';
CREATE INDEX IF NOT EXISTS claim_automation_jobs_lease_idx ON claim_automation_jobs (lease_expires_at)
  WHERE lease_expires_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS claim_automation_jobs_next_retry_idx ON claim_automation_jobs (next_retry_at)
  WHERE next_retry_at IS NOT NULL;

-- 4. Additional claim snapshot and description fields on claims table
ALTER TABLE claims ADD COLUMN IF NOT EXISTS customer_name_snapshot text NOT NULL DEFAULT '';
ALTER TABLE claims ADD COLUMN IF NOT EXISTS total_price_snapshot numeric(12,2) NOT NULL DEFAULT 0;
ALTER TABLE claims ADD COLUMN IF NOT EXISTS shipped_date date;
ALTER TABLE claims ADD COLUMN IF NOT EXISTS sku_snapshot text NOT NULL DEFAULT '';
ALTER TABLE claims ADD COLUMN IF NOT EXISTS claim_content text NOT NULL DEFAULT '';
ALTER TABLE claims ADD COLUMN IF NOT EXISTS manual_notes text NOT NULL DEFAULT '';
ALTER TABLE claims ADD COLUMN IF NOT EXISTS evidence_summary jsonb NOT NULL DEFAULT '{}';

-- 5. Seed default portal URLs and credentials placeholders for active marketplaces
INSERT INTO marketplace_credentials (marketplace_id, account_name, portal_url, automation_mode, require_approval_before_submit, auto_prepare)
SELECT m.id, m.name,
  CASE
    WHEN m.name = 'Meesho' THEN 'https://supplier.meesho.com/panel/v3/new/root/login'
    WHEN m.name = 'Flipkart' THEN 'https://seller.flipkart.com/index.html#dashboard/returns-v2'
    WHEN m.name LIKE 'Myntra%' THEN 'https://partners.myntra.com/returns'
    WHEN m.name = 'Ajio' THEN 'https://supplier.ajio.com/returns'
    WHEN m.name = 'Amazon' THEN 'https://sellercentral.amazon.in/safet-claims'
    ELSE 'https://supplier.portal.local'
  END,
  CASE WHEN m.name = 'Meesho' THEN 'autonomous' ELSE 'assisted' END,
  CASE WHEN m.name = 'Meesho' THEN false ELSE true END,
  true
FROM marketplaces m
WHERE m.name IN ('Myntra VB', 'Myntra EJ', 'Meesho', 'Ajio', 'Flipkart', 'Amazon')
ON CONFLICT DO NOTHING;

-- Migrate the seeded default Meesho credential from assisted -> autonomous once (preserving custom/SYN credentials
-- and leaving Flipkart, Myntra, Ajio, Amazon approval-required).
WITH updated_meesho AS (
  UPDATE marketplace_credentials mc
  SET automation_mode = 'autonomous',
      require_approval_before_submit = false,
      updated_at = now()
  FROM marketplaces m
  WHERE m.id = mc.marketplace_id
    AND LOWER(m.name) = 'meesho'
    AND mc.account_name = 'Meesho'
    AND mc.automation_mode = 'assisted'
    AND mc.require_approval_before_submit = true
    AND NOT EXISTS (
      SELECT 1 FROM register_audit_log WHERE action = 'marketplace_credential.meesho_autonomous_migration'
    )
  RETURNING mc.id, mc.account_name
)
INSERT INTO register_audit_log (actor_user_id, action, entity_type, entity_id, details)
SELECT NULL, 'marketplace_credential.meesho_autonomous_migration', 'marketplace_credential', u.id::text,
       jsonb_build_object(
         'accountName', u.account_name,
         'automationMode', 'autonomous',
         'requireApprovalBeforeSubmit', false,
         'reason', 'Default Meesho account runs autonomously with saved desktop cookies.'
       )
FROM updated_meesho u;

-- 6. Ensure default claim templates exist for all marketplaces
-- Myntra VB, Myntra EJ, Meesho, Ajio: Images + Unpacking Video
-- Flipkart: Images Only at first; the Unpacking Video slot is added below (owner decision 2026-11-20)
INSERT INTO claim_templates (marketplace_id, name, description, is_active, sort_order)
SELECT m.id, 'Standard Claim Template', 'Default claim evidence template for ' || m.name, true, 1
FROM marketplaces m
WHERE m.name IN ('Myntra VB', 'Myntra EJ', 'Meesho', 'Ajio', 'Flipkart', 'Amazon')
ON CONFLICT DO NOTHING;

-- Standard evidence field slots for Myntra VB, Myntra EJ: SPF evidence (Shipping Label + Product & Outer Packing + damaged video)
INSERT INTO claim_template_fields (template_id, field_key, field_label, field_type, required, min_count, max_count, max_file_size_mb, sort_order)
SELECT t.id, v.field_key, v.field_label, v.field_type, v.required, v.min_count, v.max_count, v.max_file_size_mb, v.sort_order
FROM claim_templates t
JOIN marketplaces m ON m.id = t.marketplace_id
CROSS JOIN (VALUES
  ('shipping_label', 'Shipping Label', 'image', true, 1, 1, 5, 1),
  ('product_outer_packing', 'Product & Outer Packing', 'image', true, 4, 10, 3, 2),
  ('damaged_product_outer_packaging_video', 'Damaged Product or Outer Packaging', 'video', true, 1, 1, 200, 3)
) AS v(field_key, field_label, field_type, required, min_count, max_count, max_file_size_mb, sort_order)
WHERE m.name IN ('Myntra VB', 'Myntra EJ')
ON CONFLICT (template_id, field_key) DO NOTHING;

-- Standard evidence field slots for Ajio (Images + Unpacking Video)
INSERT INTO claim_template_fields (template_id, field_key, field_label, field_type, required, min_count, max_count, max_file_size_mb, sort_order)
SELECT t.id, v.field_key, v.field_label, v.field_type, v.required, v.min_count, v.max_count, v.max_file_size_mb, v.sort_order
FROM claim_templates t
JOIN marketplaces m ON m.id = t.marketplace_id
CROSS JOIN (VALUES
  ('product_images', 'Image of product received', 'image', true, 1, 10, 25, 1),
  ('barcode_image', 'Barcode Image', 'image', false, 0, 1, 25, 2),
  ('reverse_waybill', 'Reverse Waybill', 'image', true, 1, 1, 25, 3),
  ('unboxing_video', 'Unpacking Video', 'video', true, 1, 1, 100, 4),
  ('attachments', 'Attachments', 'document', false, 0, 5, 25, 5)
) AS v(field_key, field_label, field_type, required, min_count, max_count, max_file_size_mb, sort_order)
WHERE m.name = 'Ajio'
ON CONFLICT (template_id, field_key) DO NOTHING;

-- Standard evidence field slots for Amazon's seeded Standard Claim Template only (never touches Admin-created templates)
-- Amazon SAFE-T 3-category Image Store: Contents + Package/Label (max 2 each) + Serial (max 1, optional). No video slot.
INSERT INTO claim_template_fields (template_id, field_key, field_label, field_type, required, min_count, max_count, max_file_size_mb, sort_order)
SELECT t.id, v.field_key, v.field_label, v.field_type, v.required, v.min_count, v.max_count, v.max_file_size_mb, v.sort_order
FROM claim_templates t
JOIN marketplaces m ON m.id = t.marketplace_id
CROSS JOIN (VALUES
  ('return_contents', 'Contents of the Return', 'image', true, 1, 2, 25, 1),
  ('return_package_with_shipping_label', 'Returned Package with Shipping Label', 'image', true, 1, 2, 25, 2),
  ('item_serial_number', 'Serial Number of the Item', 'image', false, 0, 1, 25, 3)
) AS v(field_key, field_label, field_type, required, min_count, max_count, max_file_size_mb, sort_order)
WHERE m.name = 'Amazon' AND t.name = 'Standard Claim Template' AND t.created_by IS NULL
ON CONFLICT (template_id, field_key) DO NOTHING;

-- Standard evidence field slots for Flipkart — 2-section Claim Image Store (owner decision 2026-12-03):
-- Shipping Label (single) + Evidence Images (minimum 4) via one common capture button. No video slot.
INSERT INTO claim_template_fields (template_id, field_key, field_label, field_type, required, min_count, max_count, max_file_size_mb, sort_order)
SELECT t.id, v.field_key, v.field_label, v.field_type, v.required, v.min_count, v.max_count, v.max_file_size_mb, v.sort_order
FROM claim_templates t
JOIN marketplaces m ON m.id = t.marketplace_id
CROSS JOIN (VALUES
  ('product_images', 'Evidence Images', 'image', true, 4, 10, 25, 1),
  ('reverse_waybill', 'Shipping Label', 'image', true, 1, 1, 25, 2)
) AS v(field_key, field_label, field_type, required, min_count, max_count, max_file_size_mb, sort_order)
WHERE m.name = 'Flipkart' AND t.created_by IS NULL
ON CONFLICT (template_id, field_key) DO NOTHING;

-- Existing Flipkart databases: narrow the Standard Claim Template to the 2-section store above.
-- Switched off, never deleted; existing rows are otherwise left as they are. Seeded rows only, once:
-- a field an Admin already edited (any audit row for it) is left as it is.
WITH narrowed AS (
  UPDATE claim_template_fields f
  SET is_active = false
  FROM claim_templates t
  JOIN marketplaces m ON m.id = t.marketplace_id
  WHERE f.template_id = t.id
    AND m.name = 'Flipkart'
    AND t.name = 'Standard Claim Template'
    AND t.created_by IS NULL
    AND f.field_key IN ('barcode_image', 'unboxing_video', 'attachments')
    AND f.is_active = true
    AND NOT EXISTS (
      SELECT 1 FROM register_audit_log a
      WHERE a.entity_type = 'claim_template_field' AND a.entity_id = f.id::text
    )
  RETURNING f.id, f.field_key
)
INSERT INTO register_audit_log (actor_user_id, action, entity_type, entity_id, details)
SELECT NULL, 'claim_template_field.flipkart_two_section', 'claim_template_field', n.id::text,
       jsonb_build_object(
         'fieldKey', n.field_key, 'isActive', false,
         'reason', 'Flipkart 2-section Claim Image Store: Shipping Label + Evidence Images (min 4). The row is kept.'
       )
FROM narrowed n;

WITH relabelled AS (
  UPDATE claim_template_fields f
  SET field_label = CASE f.field_key WHEN 'product_images' THEN 'Evidence Images' ELSE 'Shipping Label' END,
      min_count = CASE f.field_key WHEN 'product_images' THEN 4 ELSE f.min_count END
  FROM claim_templates t
  JOIN marketplaces m ON m.id = t.marketplace_id
  WHERE f.template_id = t.id
    AND m.name = 'Flipkart'
    AND t.name = 'Standard Claim Template'
    AND t.created_by IS NULL
    AND f.field_key IN ('product_images', 'reverse_waybill')
    AND NOT EXISTS (
      SELECT 1 FROM register_audit_log a
      WHERE a.entity_type = 'claim_template_field' AND a.entity_id = f.id::text
    )
    AND (
      f.field_label <> CASE f.field_key WHEN 'product_images' THEN 'Evidence Images' ELSE 'Shipping Label' END
      OR (f.field_key = 'product_images' AND f.min_count <> 4)
    )
  RETURNING f.id, f.field_key
)
INSERT INTO register_audit_log (actor_user_id, action, entity_type, entity_id, details)
SELECT NULL, 'claim_template_field.flipkart_two_section', 'claim_template_field', r.id::text,
       jsonb_build_object(
         'fieldKey', r.field_key,
         'reason', 'Flipkart 2-section Claim Image Store: Evidence Images minimum 4, Shipping Label single.'
       )
FROM relabelled r;

-- Existing Myntra VB/EJ databases: Myntra's SPF form needs a Shipping Label plus at least 4 product photos (5 images),
-- so a claim with fewer can never be filed: raise the seeded Product & Outer Packing minimum to 4 (owner, 2026-12-14).
-- Audited; a field an Admin has already edited (any audit row) is left as the Admin set it.
WITH raised AS (
  UPDATE claim_template_fields f
  SET min_count = 4
  FROM claim_templates t
  JOIN marketplaces m ON m.id = t.marketplace_id
  WHERE f.template_id = t.id
    AND m.name IN ('Myntra VB', 'Myntra EJ')
    AND t.name = 'Standard Claim Template'
    AND t.created_by IS NULL
    AND f.field_key = 'product_outer_packing'
    AND f.min_count < 4
    AND NOT EXISTS (
      SELECT 1 FROM register_audit_log a
      WHERE a.entity_type = 'claim_template_field' AND a.entity_id = f.id::text
    )
  RETURNING f.id, f.field_key
)
INSERT INTO register_audit_log (actor_user_id, action, entity_type, entity_id, details)
SELECT NULL, 'claim_template_field.myntra_spf_min', 'claim_template_field', r.id::text,
       jsonb_build_object(
         'fieldKey', r.field_key, 'minCount', 4,
         'reason', 'Myntra SPF form needs a Shipping Label plus at least 4 product photos.'
       )
FROM raised r;

-- Existing Amazon databases: narrow the Standard Claim Template to the SAFE-T 3-category store above.
-- Switched off, never deleted. The mobile app only shows the 3 SAFE-T keys, so the five legacy
-- slots are switched off even when an Admin edited them before; an audited required slot left
-- active would block the server Ready gate on evidence the app can never capture. Admin-added
-- custom fields are left untouched on reapply (the gate and app ignore them for Amazon).
WITH amazon_narrowed AS (
  UPDATE claim_template_fields f
  SET is_active = false
  FROM claim_templates t
  JOIN marketplaces m ON m.id = t.marketplace_id
  WHERE f.template_id = t.id
    AND m.name = 'Amazon'
    AND t.name = 'Standard Claim Template'
    AND t.created_by IS NULL
    AND f.field_key IN ('product_images', 'barcode_image', 'reverse_waybill', 'unboxing_video', 'attachments')
    AND f.is_active = true
  RETURNING f.id, f.field_key
)
INSERT INTO register_audit_log (actor_user_id, action, entity_type, entity_id, details)
SELECT NULL, 'claim_template_field.amazon_safe_t', 'claim_template_field', n.id::text,
       jsonb_build_object(
         'fieldKey', n.field_key, 'isActive', false,
         'reason', 'Amazon SAFE-T 3-category Claim Image Store: Contents + Package/Label (max 2 each) + Serial (max 1, optional). The row is kept.'
       )
FROM amazon_narrowed n;

-- Existing Myntra databases: narrow the Standard Claim Template to the SPF 3-slot store above.
WITH myntra_narrowed AS (
  UPDATE claim_template_fields f
  SET is_active = false
  FROM claim_templates t
  JOIN marketplaces m ON m.id = t.marketplace_id
  WHERE f.template_id = t.id
    AND m.name IN ('Myntra VB', 'Myntra EJ')
    AND t.name = 'Standard Claim Template'
    AND t.created_by IS NULL
    AND f.field_key IN ('product_images', 'barcode_image', 'reverse_waybill', 'unboxing_video', 'attachments')
    AND f.is_active = true
  RETURNING f.id, f.field_key
)
INSERT INTO register_audit_log (actor_user_id, action, entity_type, entity_id, details)
SELECT NULL, 'claim_template_field.myntra_spf', 'claim_template_field', n.id::text,
       jsonb_build_object(
         'fieldKey', n.field_key, 'isActive', false,
         'reason', 'Myntra SPF store: Shipping Label + Product & Outer Packing + damaged video. The row is kept.'
       )
FROM myntra_narrowed n;

-- One claim template per marketplace (owner decision 2026-11-20; Amazon enabled for Claim Image Store 2026-12-02).
-- Switched off, never deleted; fields are not touched.
--  - Myntra VB, Myntra EJ, Ajio, Flipkart: the older 'Default claim template' (schema-claims.sql) is switched off so the
--    'Standard Claim Template' above is the one they use, but only while that Standard template is active and has an
--    active required field.
--  - Amazon: populated with the SAFE-T 3-category evidence fields above and enabled once (unless an Admin explicitly edited it).
--  - Meesho is not touched.
-- Only seeded rows are touched (created_by NULL), and only once: a template with any Admin edit audit row is left as it is.
WITH switched AS (
  UPDATE claim_templates t
  SET is_active = false, updated_at = now()
  FROM marketplaces m
  WHERE m.id = t.marketplace_id
    AND t.is_active = true
    AND t.created_by IS NULL
    AND NOT EXISTS (
      SELECT 1 FROM register_audit_log a
      WHERE (a.entity_type = 'claim_template' AND a.entity_id = t.id::text)
         OR (a.entity_type = 'claim_template_field'
             AND a.entity_id IN (SELECT f.id::text FROM claim_template_fields f WHERE f.template_id = t.id))
    )
    AND (
      m.name IN ('Myntra VB', 'Myntra EJ', 'Ajio', 'Flipkart')
      AND t.name = 'Default claim template'
      AND EXISTS (
        SELECT 1 FROM claim_templates s
        JOIN claim_template_fields sf ON sf.template_id = s.id AND sf.is_active = true AND sf.required = true
        WHERE s.marketplace_id = t.marketplace_id AND s.name = 'Standard Claim Template' AND s.is_active = true
      )
    )
  RETURNING t.id, t.name, m.name AS marketplace_name
)
INSERT INTO register_audit_log (actor_user_id, action, entity_type, entity_id, details)
SELECT NULL, 'claim_template.seed_switch_off', 'claim_template', s.id::text,
       jsonb_build_object(
         'template', s.name, 'marketplace', s.marketplace_name, 'isActive', false,
         'reason', 'One claim template per marketplace (owner decision 2026-11-20). The template and its fields are kept.'
       )
FROM switched s;

-- Re-enable Amazon's seeded Standard Claim Template once on databases where an earlier migration switched it off
-- while it had no fields. Never overrides an explicit Admin update (claim_template.update) and runs at most once.
WITH amazon_enabled AS (
  UPDATE claim_templates t
  SET is_active = true, updated_at = now()
  FROM marketplaces m
  WHERE m.id = t.marketplace_id
    AND m.name = 'Amazon'
    AND t.name = 'Standard Claim Template'
    AND t.is_active = false
    AND t.created_by IS NULL
    AND EXISTS (
      SELECT 1 FROM claim_template_fields sf
      WHERE sf.template_id = t.id AND sf.is_active = true AND sf.required = true
    )
    AND NOT EXISTS (
      SELECT 1 FROM register_audit_log a
      WHERE a.entity_type = 'claim_template'
        AND a.entity_id = t.id::text
        AND a.action IN ('claim_template.update', 'claim_template.amazon_image_store_enable')
    )
  RETURNING t.id, t.name, m.name AS marketplace_name
)
INSERT INTO register_audit_log (actor_user_id, action, entity_type, entity_id, details)
SELECT NULL, 'claim_template.amazon_image_store_enable', 'claim_template', e.id::text,
       jsonb_build_object(
         'template', e.name, 'marketplace', e.marketplace_name, 'isActive', true,
         'reason', 'Enable Amazon Standard Claim Template with 5 evidence slots for Mobile Claim Image Store (2026-12-02).'
       )
FROM amazon_enabled e;

-- 7. Claim follow-ups (ticket tracking)
-- After a claim is filed the marketplace ticket is not final. A follow-up row is created when the filing job
-- completes, and the desktop re-opens the supplier portal on a cadence (default every 48 hours), reads the
-- ticket status, and writes it back here until the ticket reaches a terminal state or the check is stopped.
-- Additive only: no existing table or column is touched.
CREATE TABLE IF NOT EXISTS claim_automation_follow_ups (
  id serial PRIMARY KEY,
  claim_id integer NOT NULL REFERENCES claims(id) ON DELETE RESTRICT,
  job_id integer REFERENCES claim_automation_jobs(id) ON DELETE SET NULL,
  marketplace_id integer REFERENCES marketplaces(id) ON DELETE SET NULL,
  marketplace_credential_id integer REFERENCES marketplace_credentials(id) ON DELETE SET NULL,
  marketplace_claim_id text NOT NULL DEFAULT '',
  account_name text NOT NULL DEFAULT '',
  stage text NOT NULL DEFAULT 'scheduled',
  is_active boolean NOT NULL DEFAULT true,
  stop_reason text NOT NULL DEFAULT '',
  status_at_last_check text NOT NULL DEFAULT '',
  last_checked_at timestamptz,
  next_check_at timestamptz NOT NULL DEFAULT now(),
  check_interval_hours integer NOT NULL DEFAULT 48,
  check_count integer NOT NULL DEFAULT 0,
  error_streak integer NOT NULL DEFAULT 0,
  lease_expires_at timestamptz,
  agent_id integer REFERENCES claim_automation_agents(id) ON DELETE SET NULL,
  last_error text NOT NULL DEFAULT '',
  history jsonb NOT NULL DEFAULT '[]',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS claim_automation_follow_ups_claim_idx ON claim_automation_follow_ups (claim_id);
CREATE INDEX IF NOT EXISTS claim_automation_follow_ups_marketplace_idx ON claim_automation_follow_ups (marketplace_id);
CREATE UNIQUE INDEX IF NOT EXISTS claim_automation_follow_ups_claim_uidx ON claim_automation_follow_ups (claim_id);
CREATE INDEX IF NOT EXISTS claim_automation_follow_ups_due_idx ON claim_automation_follow_ups (next_check_at ASC)
  WHERE is_active = true;
CREATE INDEX IF NOT EXISTS claim_automation_follow_ups_lease_idx ON claim_automation_follow_ups (lease_expires_at)
  WHERE lease_expires_at IS NOT NULL;

-- Ticket wording a supervisor taught (POST /api/claims/:id/teach-status). When a check reads text the rules leave
-- unclear, an active phrase equal to its normalized form (normalizeTicketPhrase) decides it. Rows are switched off
-- with is_active, never deleted.
CREATE TABLE IF NOT EXISTS claim_status_phrases (
  id serial PRIMARY KEY,
  marketplace_id integer REFERENCES marketplaces(id),
  phrase text NOT NULL,
  verdict text NOT NULL CHECK (verdict IN ('approved', 'rejected', 'under_review')),
  created_by integer REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  is_active boolean NOT NULL DEFAULT true,
  UNIQUE (marketplace_id, phrase)
);

-- Amazon SAFE-T details recorded on the phone (owner's document "Amazon SAFE-T Claim Coding Agent Prompt" §3-4,
-- 2026-12-12): the sub-reason (ADMGD-a…f for a damaged or used return, MSNG-a for missing parts), the observed condition,
-- and each missing part with its quantity and amount. The INR total stays in missing_item_amount; amount_basis says
-- what it is based on. A damaged, used or missing-part Amazon claim without them is never ready_for_claim.
ALTER TABLE claims ADD COLUMN IF NOT EXISTS safet_sub_reason text NOT NULL DEFAULT '';
ALTER TABLE claims ADD COLUMN IF NOT EXISTS observed_condition text NOT NULL DEFAULT '';
ALTER TABLE claims ADD COLUMN IF NOT EXISTS missing_parts jsonb NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE claims ADD COLUMN IF NOT EXISTS amount_basis text NOT NULL DEFAULT '';
-- A return of two or more items: what is claimed for each (asin, issueCode, quantity, claimId), chosen in Claims → View
-- details. The desktop files one SAFE-T claim per item (amazon-safet.ts).
ALTER TABLE claims ADD COLUMN IF NOT EXISTS safet_items jsonb NOT NULL DEFAULT '[]'::jsonb;
