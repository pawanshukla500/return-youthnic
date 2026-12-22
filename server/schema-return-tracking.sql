-- Additive schema for Return Tracking & Marketplace SPF Claim Aging (Myntra EJ/VB, Flipkart, etc.)
-- Safe to re-run. Nothing is dropped or deleted. SCHEMA_VERSION in db.ts is not bumped.

CREATE TABLE IF NOT EXISTS return_tracking_records (
  id serial PRIMARY KEY,
  marketplace_id integer NOT NULL REFERENCES marketplaces(id) ON DELETE RESTRICT,
  seller_id text NOT NULL DEFAULT '',
  order_id text NOT NULL,
  order_line_id text NOT NULL DEFAULT '',
  seller_order_id text NOT NULL DEFAULT '',
  return_id text NOT NULL DEFAULT '',
  tracking_id text NOT NULL,
  forward_tracking_number text NOT NULL DEFAULT '',
  return_tracking_number text NOT NULL DEFAULT '',
  return_type text NOT NULL DEFAULT 'Return',
  portal_status text NOT NULL DEFAULT '',
  portal_sub_status text NOT NULL DEFAULT '',
  return_reason text NOT NULL DEFAULT '',
  order_created_date date,
  return_created_date date,
  order_rto_date date,
  effective_return_date date NOT NULL,
  portal_delivery_date date,
  sku text NOT NULL DEFAULT '',
  myntra_sku_code text NOT NULL DEFAULT '',
  quantity integer NOT NULL DEFAULT 1 CHECK (quantity > 0),
  model text NOT NULL DEFAULT 'PPMP',
  warehouse_id text NOT NULL DEFAULT '',
  upload_batch_id integer REFERENCES upload_batches(id) ON DELETE SET NULL,

  -- Physical Warehouse Inward Reconciliation
  is_physically_received boolean NOT NULL DEFAULT false,
  physical_scan_id integer REFERENCES receipt_scans(id) ON DELETE SET NULL,
  physical_scanned_at timestamptz,
  physical_scanned_by integer REFERENCES users(id) ON DELETE SET NULL,
  physical_outcome text NOT NULL DEFAULT '',

  -- SPF Claim Policy Lifecycle & Aging
  claim_eligibility_status text NOT NULL DEFAULT 'transit',
  claim_filing_deadline date,
  claim_id integer REFERENCES claims(id) ON DELETE SET NULL,
  claim_ticket_code text NOT NULL DEFAULT '',

  raw_data jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Indexes for high-performance dashboard filtering and lookup
CREATE INDEX IF NOT EXISTS return_tracking_mkt_idx ON return_tracking_records (marketplace_id);
CREATE INDEX IF NOT EXISTS return_tracking_mkt_status_idx ON return_tracking_records (marketplace_id, claim_eligibility_status);
CREATE INDEX IF NOT EXISTS return_tracking_trk_idx ON return_tracking_records (tracking_id);
CREATE INDEX IF NOT EXISTS return_tracking_fwd_idx ON return_tracking_records (forward_tracking_number);
CREATE INDEX IF NOT EXISTS return_tracking_ret_idx ON return_tracking_records (return_tracking_number);
CREATE INDEX IF NOT EXISTS return_tracking_order_idx ON return_tracking_records (order_id);
CREATE INDEX IF NOT EXISTS return_tracking_effective_date_idx ON return_tracking_records (effective_return_date);
CREATE INDEX IF NOT EXISTS return_tracking_batch_idx ON return_tracking_records (upload_batch_id);

-- The original AWB-dependent unique key (marketplace, order, line, tracking) is retired below in favour of
-- return_tracking_identity_uidx.

-- Connect return tracking records to claims system (nullable receipt_scan_id for Return Not Received / RNR claims)
ALTER TABLE claims ALTER COLUMN receipt_scan_id DROP NOT NULL;
ALTER TABLE claims ADD COLUMN IF NOT EXISTS return_tracking_id integer REFERENCES return_tracking_records(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS claims_return_tracking_idx ON claims (return_tracking_id);

-- ---------------------------------------------------------------------------------------------------------------
-- Myntra EJ/VB return tracking v2 (November 2026 cohort onward). Additive: new columns, link tables and indexes.
-- Identity: customer return = account + return_id + order_line_id; RTO = account + order_line_id + order_rto_date.
-- ---------------------------------------------------------------------------------------------------------------
ALTER TABLE return_tracking_records ALTER COLUMN effective_return_date DROP NOT NULL;
ALTER TABLE return_tracking_records ADD COLUMN IF NOT EXISTS identity_key text NOT NULL DEFAULT '';
ALTER TABLE return_tracking_records ADD COLUMN IF NOT EXISTS return_type_normalized text NOT NULL DEFAULT '';
ALTER TABLE return_tracking_records ADD COLUMN IF NOT EXISTS raw_type text NOT NULL DEFAULT '';
ALTER TABLE return_tracking_records ADD COLUMN IF NOT EXISTS effective_date_source text NOT NULL DEFAULT '';
ALTER TABLE return_tracking_records ADD COLUMN IF NOT EXISTS review_reasons text[] NOT NULL DEFAULT '{}';
ALTER TABLE return_tracking_records ADD COLUMN IF NOT EXISTS return_mode text NOT NULL DEFAULT '';
ALTER TABLE return_tracking_records ADD COLUMN IF NOT EXISTS brand text NOT NULL DEFAULT '';
ALTER TABLE return_tracking_records ADD COLUMN IF NOT EXISTS partner_warehouse_code text NOT NULL DEFAULT '';
ALTER TABLE return_tracking_records ADD COLUMN IF NOT EXISTS order_group_id text NOT NULL DEFAULT '';
ALTER TABLE return_tracking_records ADD COLUMN IF NOT EXISTS exchange_id text NOT NULL DEFAULT '';
ALTER TABLE return_tracking_records ADD COLUMN IF NOT EXISTS store_packet_id text NOT NULL DEFAULT '';
ALTER TABLE return_tracking_records ADD COLUMN IF NOT EXISTS seller_packet_id text NOT NULL DEFAULT '';
ALTER TABLE return_tracking_records ADD COLUMN IF NOT EXISTS master_sku text NOT NULL DEFAULT '';
ALTER TABLE return_tracking_records ADD COLUMN IF NOT EXISTS portal_last_modified_at timestamptz;
ALTER TABLE return_tracking_records ADD COLUMN IF NOT EXISTS portal_snapshot_at timestamptz;
ALTER TABLE return_tracking_records ADD COLUMN IF NOT EXISTS portal_snapshot_conflict boolean NOT NULL DEFAULT false;
ALTER TABLE return_tracking_records ADD COLUMN IF NOT EXISTS snapshot_hash text NOT NULL DEFAULT '';
ALTER TABLE return_tracking_records ADD COLUMN IF NOT EXISTS first_batch_id integer REFERENCES upload_batches(id) ON DELETE SET NULL;
ALTER TABLE return_tracking_records ADD COLUMN IF NOT EXISTS first_receipt_at timestamptz;
ALTER TABLE return_tracking_records ADD COLUMN IF NOT EXISTS actual_delivered_at timestamptz;
ALTER TABLE return_tracking_records ADD COLUMN IF NOT EXISTS actual_delivery_source text NOT NULL DEFAULT '';
ALTER TABLE return_tracking_records ADD COLUMN IF NOT EXISTS operator_note text NOT NULL DEFAULT '';
ALTER TABLE return_tracking_records ADD COLUMN IF NOT EXISTS operator_note_by integer REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE return_tracking_records ADD COLUMN IF NOT EXISTS operator_note_at timestamptz;

-- Backfill the persisted label and the correct age origin from the saved source dates (never order_created_date).
UPDATE return_tracking_records SET
  raw_type = CASE WHEN raw_type = '' THEN return_type ELSE raw_type END,
  return_type_normalized = CASE WHEN upper(return_type) = 'RTO' THEN 'Courier Return' ELSE 'Customer Return' END,
  effective_date_source = CASE WHEN upper(return_type) = 'RTO' THEN 'order_rto_date' ELSE 'return_created_date' END,
  effective_return_date = CASE WHEN upper(return_type) = 'RTO' THEN order_rto_date ELSE return_created_date END,
  review_reasons = CASE
    WHEN (CASE WHEN upper(return_type) = 'RTO' THEN order_rto_date ELSE return_created_date END) IS NULL
      THEN array_append(review_reasons, 'legacy_effective_date_unverified')
    ELSE review_reasons END
WHERE return_type_normalized = '';

UPDATE return_tracking_records SET identity_key = CASE
    WHEN upper(return_type) = 'RTO' AND order_rto_date IS NOT NULL AND order_line_id <> ''
      THEN 'T|' || order_line_id || '|' || to_char(order_rto_date, 'YYYY-MM-DD')
    WHEN upper(return_type) <> 'RTO' AND return_id <> '' AND order_line_id <> ''
      THEN 'R|' || return_id || '|' || order_line_id
    ELSE 'L|' || id::text END
WHERE identity_key = '';

-- Collision review: a legacy duplicate keeps its row but gets a unique key and a review reason.
WITH dup AS (
  SELECT id, row_number() OVER (PARTITION BY marketplace_id, identity_key ORDER BY id) AS n
  FROM return_tracking_records
)
UPDATE return_tracking_records r SET
  identity_key = r.identity_key || '#dup-' || r.id::text,
  review_reasons = array_append(r.review_reasons, 'identity_duplicate')
FROM dup WHERE dup.id = r.id AND dup.n > 1;

CREATE UNIQUE INDEX IF NOT EXISTS return_tracking_identity_uidx ON return_tracking_records (marketplace_id, identity_key);
-- The AWB-dependent key is retired once every row has an identity key (an AWB can change on the same event).
DROP INDEX IF EXISTS return_tracking_record_uidx;
CREATE INDEX IF NOT EXISTS return_tracking_mkt_effective_idx ON return_tracking_records (marketplace_id, effective_return_date);
CREATE INDEX IF NOT EXISTS return_tracking_mkt_order_idx ON return_tracking_records (marketplace_id, order_id);
CREATE INDEX IF NOT EXISTS return_tracking_mkt_line_idx ON return_tracking_records (marketplace_id, order_line_id);

-- Batch provenance for tracking reports.
ALTER TABLE upload_batches ADD COLUMN IF NOT EXISTS report_kind text NOT NULL DEFAULT '';
ALTER TABLE upload_batches ADD COLUMN IF NOT EXISTS file_hash text NOT NULL DEFAULT '';
ALTER TABLE upload_batches ADD COLUMN IF NOT EXISTS report_from date;
ALTER TABLE upload_batches ADD COLUMN IF NOT EXISTS report_to date;
ALTER TABLE upload_batches ADD COLUMN IF NOT EXISTS export_at timestamptz;
ALTER TABLE upload_batches ADD COLUMN IF NOT EXISTS export_precision text NOT NULL DEFAULT '';
ALTER TABLE upload_batches ADD COLUMN IF NOT EXISTS header_map_version text NOT NULL DEFAULT '';
ALTER TABLE upload_batches ADD COLUMN IF NOT EXISTS header_map jsonb NOT NULL DEFAULT '{}';
ALTER TABLE upload_batches ADD COLUMN IF NOT EXISTS uploaded_by integer REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE upload_batches ADD COLUMN IF NOT EXISTS result_counts jsonb NOT NULL DEFAULT '{}';
CREATE INDEX IF NOT EXISTS upload_batches_tracking_hash_idx ON upload_batches (marketplace_id, report_kind, file_hash);
-- The month (YYYY-MM) a person said a tracking report belongs to. Empty on reports imported before it was asked.
ALTER TABLE upload_batches ADD COLUMN IF NOT EXISTS report_month text NOT NULL DEFAULT '';
CREATE INDEX IF NOT EXISTS upload_batches_tracking_month_idx ON upload_batches (marketplace_id, report_kind, report_month);
ALTER TABLE upload_rows ADD COLUMN IF NOT EXISTS return_tracking_id integer REFERENCES return_tracking_records(id) ON DELETE SET NULL;

-- Account-scoped AWB aliases (return or forward leg). One alias can point at several lines of one parcel.
CREATE TABLE IF NOT EXISTS return_tracking_awb_aliases (
  id serial PRIMARY KEY,
  marketplace_id integer NOT NULL REFERENCES marketplaces(id) ON DELETE RESTRICT,
  alias_kind text NOT NULL CHECK (alias_kind IN ('return', 'forward')),
  raw_value text NOT NULL DEFAULT '',
  normalized text NOT NULL,
  tracking_record_id integer NOT NULL REFERENCES return_tracking_records(id) ON DELETE CASCADE,
  source_batch_id integer REFERENCES upload_batches(id) ON DELETE SET NULL,
  first_seen_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (marketplace_id, alias_kind, normalized, tracking_record_id)
);
CREATE INDEX IF NOT EXISTS return_tracking_alias_lookup_idx ON return_tracking_awb_aliases (marketplace_id, normalized);

-- Physical receipt links. Replaying a scan never multiplies receipts (unique per scan, item and record).
CREATE TABLE IF NOT EXISTS return_tracking_scan_links (
  id serial PRIMARY KEY,
  marketplace_id integer NOT NULL REFERENCES marketplaces(id) ON DELETE RESTRICT,
  tracking_record_id integer NOT NULL REFERENCES return_tracking_records(id) ON DELETE CASCADE,
  receipt_scan_id integer NOT NULL REFERENCES receipt_scans(id) ON DELETE RESTRICT,
  receipt_scan_item_id integer,
  method text NOT NULL,
  matched_value text NOT NULL DEFAULT '',
  actor_id integer REFERENCES users(id) ON DELETE SET NULL,
  received_at timestamptz NOT NULL,
  confirmed_quantity integer CHECK (confirmed_quantity IS NULL OR confirmed_quantity >= 0),
  evidence jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS return_tracking_scan_link_uidx
  ON return_tracking_scan_links (receipt_scan_id, tracking_record_id, COALESCE(receipt_scan_item_id, 0));
CREATE INDEX IF NOT EXISTS return_tracking_scan_link_record_idx ON return_tracking_scan_links (tracking_record_id);

-- Scans that could not be matched with certainty. Kept with their original time and reason for later reconciliation.
CREATE TABLE IF NOT EXISTS return_tracking_intake_reviews (
  id serial PRIMARY KEY,
  marketplace_id integer NOT NULL REFERENCES marketplaces(id) ON DELETE RESTRICT,
  receipt_scan_id integer NOT NULL UNIQUE REFERENCES receipt_scans(id) ON DELETE RESTRICT,
  scanned_value text NOT NULL DEFAULT '',
  reason text NOT NULL,
  candidate_ids integer[] NOT NULL DEFAULT '{}',
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved')),
  scanned_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz
);

-- Candidates a person checked and ruled out. Kept apart from candidate_ids, which every later report writes again.
ALTER TABLE return_tracking_intake_reviews ADD COLUMN IF NOT EXISTS released_ids integer[] NOT NULL DEFAULT '{}';

-- Which account/model/warehouse combinations return parcels to our bench and use the SPF policy. Admin-managed,
-- switched off rather than deleted. Anything not listed stays in review.
CREATE TABLE IF NOT EXISTS return_tracking_policy_scopes (
  id serial PRIMARY KEY,
  marketplace_id integer NOT NULL REFERENCES marketplaces(id) ON DELETE RESTRICT,
  model text NOT NULL,
  warehouse_id text NOT NULL,
  receiving_site text NOT NULL DEFAULT '',
  active boolean NOT NULL DEFAULT true,
  note text NOT NULL DEFAULT '',
  updated_by integer REFERENCES users(id) ON DELETE SET NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (marketplace_id, model, warehouse_id)
);

-- SPF claim fields. Draft = spf_state 'draft'; Submitted only with the Myntra SPF ticket number.
ALTER TABLE claims ADD COLUMN IF NOT EXISTS spf_state text NOT NULL DEFAULT '';
ALTER TABLE claims ADD COLUMN IF NOT EXISTS spf_category text NOT NULL DEFAULT '';
ALTER TABLE claims ADD COLUMN IF NOT EXISTS spf_policy_version text NOT NULL DEFAULT '';
ALTER TABLE claims ADD COLUMN IF NOT EXISTS spf_deadline date;
ALTER TABLE claims ADD COLUMN IF NOT EXISTS spf_order_id text NOT NULL DEFAULT '';
ALTER TABLE claims ADD COLUMN IF NOT EXISTS spf_ticket_number text NOT NULL DEFAULT '';
ALTER TABLE claims ADD COLUMN IF NOT EXISTS spf_submitted_at timestamptz;
CREATE UNIQUE INDEX IF NOT EXISTS claims_spf_order_active_uidx ON claims (marketplace_id, spf_order_id)
  WHERE spf_order_id <> '' AND spf_state IN ('draft', 'submitted');
CREATE INDEX IF NOT EXISTS claims_spf_deadline_idx ON claims (spf_deadline) WHERE spf_state IN ('draft', 'submitted');

-- One late-receipt follow-up per return event.
ALTER TABLE operator_tasks ADD COLUMN IF NOT EXISTS task_key text NOT NULL DEFAULT '';
ALTER TABLE operator_tasks ADD COLUMN IF NOT EXISTS return_tracking_id integer NOT NULL DEFAULT 0;
ALTER TABLE operator_tasks ADD COLUMN IF NOT EXISTS external_reference text NOT NULL DEFAULT '';
CREATE UNIQUE INDEX IF NOT EXISTS operator_tasks_task_key_uidx ON operator_tasks (task_key) WHERE task_key <> '';

-- SPF v5.1 status, in IST calendar days with the creation (or delivery) date as day 0. Single source for list,
-- counters, export and draft validation; server/return-tracking.ts computeSpfAging mirrors it and a DB test
-- compares the two. A return came back on the earlier of Myntra's delivery and the bench receipt (LEAST skips NULLs).
CREATE OR REPLACE FUNCTION return_tracking_spf_status(
  effective date, received_at timestamptz, delivered_at timestamptz, portal_delivered boolean,
  spf_state text, blocked boolean, ref date
) RETURNS text LANGUAGE sql IMMUTABLE AS $fn$
  SELECT CASE
    WHEN spf_state = 'submitted' AND LEAST(delivered_at, received_at) IS NOT NULL THEN 'received_after_filing'
    WHEN spf_state = 'submitted' THEN 'claim_submitted'
    WHEN LEAST(delivered_at, received_at) IS NOT NULL AND effective IS NOT NULL THEN
      CASE
        WHEN (LEAST(delivered_at, received_at) AT TIME ZONE 'Asia/Kolkata')::date - effective > 120 THEN
          CASE WHEN blocked THEN 'needs_verification'
               WHEN ref <= (LEAST(delivered_at, received_at) AT TIME ZONE 'Asia/Kolkata')::date + 7
               THEN 'delayed_rts_eligible' ELSE 'delayed_rts_expired' END
        WHEN (LEAST(delivered_at, received_at) AT TIME ZONE 'Asia/Kolkata')::date - effective >= 61 THEN 'received_late'
        ELSE 'received'
      END
    WHEN effective IS NULL OR blocked OR effective > ref THEN 'needs_verification'
    WHEN spf_state = 'draft' THEN 'claim_draft'
    WHEN portal_delivered THEN 'portal_delivered_discrepancy'
    WHEN ref - effective < 60 THEN 'awaiting_receipt'
    WHEN ref - effective <= 120 THEN 'eligible_rnr'
    ELSE 'expired_unclaimed'
  END
$fn$;
