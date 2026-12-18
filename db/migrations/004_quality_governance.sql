-- T3 质量治理引擎。
-- 规则版本冻结、检测批次、异常明细、数据变更台账与清洗计划。

CREATE TABLE quality_rules (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  name TEXT NOT NULL,
  description TEXT,
  kind TEXT NOT NULL,
  scope TEXT NOT NULL,
  severity TEXT NOT NULL CHECK (severity IN ('blocking', 'warning', 'info')),
  args TEXT NOT NULL CHECK (json_valid(args)),
  current_version INTEGER NOT NULL DEFAULT 1 CHECK (current_version >= 1),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (project_id, name),
  FOREIGN KEY (project_id) REFERENCES projects (id) ON DELETE RESTRICT
) STRICT;

CREATE INDEX idx_quality_rules_project ON quality_rules (project_id, updated_at DESC);

CREATE TABLE quality_rule_versions (
  id TEXT PRIMARY KEY,
  rule_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  version INTEGER NOT NULL CHECK (version >= 1),
  kind TEXT NOT NULL,
  scope TEXT NOT NULL,
  severity TEXT NOT NULL CHECK (severity IN ('blocking', 'warning', 'info')),
  args TEXT NOT NULL CHECK (json_valid(args)),
  status TEXT NOT NULL DEFAULT 'signed' CHECK (status IN ('signed', 'superseded')),
  created_at TEXT NOT NULL,
  UNIQUE (rule_id, version),
  FOREIGN KEY (rule_id) REFERENCES quality_rules (id) ON DELETE CASCADE
) STRICT;

CREATE TABLE quality_rule_mappings (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  rule_id TEXT NOT NULL,
  rule_version_id TEXT NOT NULL,
  asset_id TEXT NOT NULL,
  asset_version_id TEXT NOT NULL,
  field_keys TEXT NOT NULL CHECK (json_valid(field_keys)),
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  created_at TEXT NOT NULL,
  UNIQUE (rule_version_id, asset_version_id),
  FOREIGN KEY (rule_id) REFERENCES quality_rules (id) ON DELETE CASCADE,
  FOREIGN KEY (asset_version_id) REFERENCES asset_versions (id) ON DELETE CASCADE
) STRICT;

CREATE INDEX idx_quality_mappings_asset ON quality_rule_mappings (asset_version_id);

CREATE TABLE quality_batches (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  asset_id TEXT NOT NULL,
  asset_version_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (
    status IN ('queued', 'running', 'completed', 'failed', 'cancelled')
  ),
  rule_snapshot TEXT NOT NULL CHECK (json_valid(rule_snapshot)),
  counts TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(counts)),
  score TEXT,
  progress_scanned INTEGER NOT NULL DEFAULT 0 CHECK (progress_scanned >= 0),
  progress_total INTEGER NOT NULL DEFAULT 0 CHECK (progress_total >= 0),
  error_message TEXT,
  created_at TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT,
  cancel_requested_at TEXT,
  FOREIGN KEY (asset_version_id) REFERENCES asset_versions (id) ON DELETE RESTRICT
) STRICT;

CREATE INDEX idx_quality_batches_project ON quality_batches (project_id, created_at DESC);
CREATE INDEX idx_quality_batches_asset ON quality_batches (asset_version_id, created_at DESC);

CREATE TABLE quality_issues (
  id TEXT PRIMARY KEY,
  batch_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  rule_id TEXT NOT NULL,
  rule_version_id TEXT NOT NULL,
  rule_name TEXT NOT NULL,
  rule_kind TEXT NOT NULL,
  severity TEXT NOT NULL CHECK (severity IN ('blocking', 'warning', 'info')),
  issue_code TEXT NOT NULL,
  asset_version_id TEXT NOT NULL,
  field_key TEXT,
  part_id TEXT,
  part_ordinal INTEGER,
  source_row INTEGER NOT NULL,
  record_number INTEGER NOT NULL,
  business_key TEXT,
  raw_value TEXT,
  message TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open' CHECK (
    status IN ('open', 'accepted', 'ignored', 'resolved')
  ),
  created_at TEXT NOT NULL,
  FOREIGN KEY (batch_id) REFERENCES quality_batches (id) ON DELETE CASCADE
) STRICT;

CREATE INDEX idx_quality_issues_batch ON quality_issues (batch_id, severity, created_at);
CREATE INDEX idx_quality_issues_rule ON quality_issues (batch_id, rule_version_id);
CREATE INDEX idx_quality_issues_record ON quality_issues (batch_id, record_number);

CREATE TABLE quality_data_changes (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  batch_id TEXT,
  issue_id TEXT,
  from_version_id TEXT NOT NULL,
  to_version_id TEXT NOT NULL,
  part_id TEXT,
  source_row INTEGER NOT NULL,
  field_key TEXT,
  before_value TEXT,
  after_value TEXT,
  reason TEXT NOT NULL,
  action TEXT NOT NULL,
  created_at TEXT NOT NULL,
  FOREIGN KEY (from_version_id) REFERENCES asset_versions (id) ON DELETE RESTRICT,
  FOREIGN KEY (to_version_id) REFERENCES asset_versions (id) ON DELETE RESTRICT
) STRICT;

CREATE INDEX idx_quality_changes_to ON quality_data_changes (to_version_id, created_at);

CREATE TABLE cleaning_plans (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  asset_id TEXT NOT NULL,
  asset_version_id TEXT NOT NULL,
  batch_id TEXT,
  status TEXT NOT NULL CHECK (status IN ('previewed', 'executed', 'stale')),
  options TEXT NOT NULL CHECK (json_valid(options)),
  preview TEXT NOT NULL CHECK (json_valid(preview)),
  result_version_id TEXT,
  recheck TEXT,
  stale_reason TEXT,
  created_at TEXT NOT NULL,
  executed_at TEXT,
  FOREIGN KEY (asset_version_id) REFERENCES asset_versions (id) ON DELETE RESTRICT
) STRICT;

CREATE INDEX idx_cleaning_plans_project ON cleaning_plans (project_id, created_at DESC);
