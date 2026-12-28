-- Recall Scan, Flipkart FBF first. The desktop engine downloads the recall reports with the Flipkart panel's session;
-- the server parses and stores them (server/recall.ts). Recall data is kept apart from customer returns and RTO.
-- Additive only: IF NOT EXISTS, no drops.

CREATE TABLE IF NOT EXISTS recall_sync_runs (
  id serial PRIMARY KEY,
  marketplace_id integer NOT NULL REFERENCES marketplaces(id) ON DELETE RESTRICT,
  adapter text NOT NULL DEFAULT 'flipkart_fbf',
  trigger text NOT NULL,
  status text NOT NULL,
  requested_by integer REFERENCES users(id) ON DELETE SET NULL,
  agent_id integer REFERENCES claim_automation_agents(id) ON DELETE SET NULL,
  seller_id text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  started_at timestamptz,
  finished_at timestamptz,
  attempts integer NOT NULL DEFAULT 0,
  bulk_received_at timestamptz,
  bulk_filename text NOT NULL DEFAULT '',
  bulk_checksum text NOT NULL DEFAULT '',
  parser_version text NOT NULL DEFAULT '',
  bulk_rows integer,
  eligible_rows integer,
  skipped_recalls integer,
  status_counts jsonb NOT NULL DEFAULT '{}',
  imported_recalls integer NOT NULL DEFAULT 0,
  imported_lines integer NOT NULL DEFAULT 0,
  failed jsonb NOT NULL DEFAULT '[]',
  warning text NOT NULL DEFAULT '',
  error text NOT NULL DEFAULT '',
  CONSTRAINT recall_sync_runs_trigger_check CHECK (trigger IN ('schedule', 'manual')),
  CONSTRAINT recall_sync_runs_status_check CHECK (status IN ('queued', 'running', 'needs_login', 'partial', 'failed', 'success'))
);
CREATE INDEX IF NOT EXISTS recall_sync_runs_latest ON recall_sync_runs (marketplace_id, adapter, id DESC);

-- One row per recall and account. recall_key is the numeric ID; source_recall_id keeps the marketplace's spelling.
CREATE TABLE IF NOT EXISTS recall_orders (
  id serial PRIMARY KEY,
  marketplace_id integer NOT NULL REFERENCES marketplaces(id) ON DELETE RESTRICT,
  adapter text NOT NULL DEFAULT 'flipkart_fbf',
  recall_key text NOT NULL,
  source_recall_id text NOT NULL,
  source_status text NOT NULL,
  recall_type text NOT NULL DEFAULT '',
  warehouse_id text NOT NULL DEFAULT '',
  requested_units integer,
  confirmed_units integer,
  packed_units integer,
  created_at_source timestamptz,
  action_at timestamptz,
  source_row jsonb NOT NULL DEFAULT '{}',
  detail_checksum text NOT NULL DEFAULT '',
  detail_imported_at timestamptz,
  detail_run_id integer REFERENCES recall_sync_runs(id) ON DELETE SET NULL,
  detail_error text NOT NULL DEFAULT '',
  detail_failed_run_id integer REFERENCES recall_sync_runs(id) ON DELETE SET NULL,
  first_seen_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (marketplace_id, adapter, recall_key)
);

-- A row each time a recall's status or action date changes.
CREATE TABLE IF NOT EXISTS recall_status_events (
  id serial PRIMARY KEY,
  recall_order_id integer NOT NULL REFERENCES recall_orders(id) ON DELETE RESTRICT,
  run_id integer REFERENCES recall_sync_runs(id) ON DELETE SET NULL,
  status text NOT NULL,
  action_at timestamptz,
  seen_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS recall_status_events_order ON recall_status_events (recall_order_id, id);

-- Expected lines from the recall's detail workbook. line_key is a hash of the row's identifiers and occurrence tells
-- equal rows apart, so a reordered export lands on the same lines. A line a later export drops is kept, superseded.
CREATE TABLE IF NOT EXISTS recall_lines (
  id serial PRIMARY KEY,
  recall_order_id integer NOT NULL REFERENCES recall_orders(id) ON DELETE RESTRICT,
  line_key text NOT NULL,
  occurrence integer NOT NULL,
  sku_id text NOT NULL DEFAULT '',
  fsn text NOT NULL DEFAULT '',
  listing_id text NOT NULL DEFAULT '',
  wsn text NOT NULL DEFAULT '',
  order_id text NOT NULL DEFAULT '',
  return_id text NOT NULL DEFAULT '',
  product_name text NOT NULL DEFAULT '',
  size text NOT NULL DEFAULT '',
  color text NOT NULL DEFAULT '',
  brand text NOT NULL DEFAULT '',
  requested_qty integer,
  dispatched_qty integer,
  delivered_qty integer,
  source_row jsonb NOT NULL DEFAULT '{}',
  superseded_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (recall_order_id, line_key, occurrence)
);

-- Bench receiving. One row per unit scanned; a mistake is marked removed, never deleted. What a unit counts against is
-- worked out when read (server/recall-receive.ts). Completing a recall is what makes a shortage final.
ALTER TABLE recall_orders ADD COLUMN IF NOT EXISTS received_closed_at timestamptz;
ALTER TABLE recall_orders ADD COLUMN IF NOT EXISTS received_closed_by integer REFERENCES users(id) ON DELETE SET NULL;

CREATE TABLE IF NOT EXISTS recall_receipt_units (
  id serial PRIMARY KEY,
  recall_order_id integer NOT NULL REFERENCES recall_orders(id) ON DELETE RESTRICT,
  recall_line_id integer REFERENCES recall_lines(id) ON DELETE RESTRICT,
  client_scan_key text NOT NULL UNIQUE,
  kind text NOT NULL,
  code text NOT NULL,
  category_code text REFERENCES receipt_issue_categories(code),
  category_label text NOT NULL DEFAULT '',
  sub_issue_id integer REFERENCES missing_component_options(id) ON DELETE SET NULL,
  sub_issue_label text NOT NULL DEFAULT '',
  notes text NOT NULL DEFAULT '',
  received_by integer REFERENCES users(id) ON DELETE SET NULL,
  received_at timestamptz NOT NULL DEFAULT now(),
  voided_at timestamptz,
  voided_by integer REFERENCES users(id) ON DELETE SET NULL,
  CONSTRAINT recall_receipt_units_kind_check CHECK (kind IN ('wsn', 'product', 'unlisted'))
);
CREATE INDEX IF NOT EXISTS recall_receipt_units_order ON recall_receipt_units (recall_order_id, id);

-- Box-wise receiving: a unit may name the box it was found in, and photos and videos are kept per box for claims.
CREATE TABLE IF NOT EXISTS recall_boxes (
  id serial PRIMARY KEY,
  recall_order_id integer NOT NULL REFERENCES recall_orders(id) ON DELETE RESTRICT,
  code text NOT NULL,
  created_by integer REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  voided_at timestamptz,
  voided_by integer REFERENCES users(id) ON DELETE SET NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS recall_boxes_code ON recall_boxes (recall_order_id, code) WHERE voided_at IS NULL;
ALTER TABLE recall_receipt_units ADD COLUMN IF NOT EXISTS box_id integer REFERENCES recall_boxes(id) ON DELETE RESTRICT;

CREATE TABLE IF NOT EXISTS recall_box_media (
  id serial PRIMARY KEY,
  box_id integer NOT NULL REFERENCES recall_boxes(id) ON DELETE RESTRICT,
  storage_object_path text NOT NULL,
  content_hash text NOT NULL,
  size_bytes bigint NOT NULL,
  mime_type text NOT NULL,
  original_filename text NOT NULL,
  uploaded_by integer REFERENCES users(id) ON DELETE SET NULL,
  uploaded_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (box_id, content_hash)
);
