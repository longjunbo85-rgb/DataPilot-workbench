-- T2 数据资产与接入引擎。
-- 仅新增表，不修改 T0/T1 已有表结构，历史项目与备份保持可用。

CREATE TABLE data_sources (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  name TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'local_file' CHECK (
    kind IN ('local_file', 'local_directory', 'sqlite', 'mysql', 'postgresql', 'hdfs', 'hive', 'other')
  ),
  scope TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'enabled' CHECK (status IN ('enabled', 'disabled')),
  credential_ref TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (project_id, name),
  FOREIGN KEY (project_id) REFERENCES projects (id) ON DELETE RESTRICT
) STRICT;

CREATE INDEX idx_data_sources_project ON data_sources (project_id, created_at);

CREATE TABLE assets (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  source_id TEXT NOT NULL,
  name TEXT NOT NULL,
  description TEXT,
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
  active_version_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (project_id, name),
  FOREIGN KEY (project_id) REFERENCES projects (id) ON DELETE RESTRICT,
  FOREIGN KEY (source_id) REFERENCES data_sources (id) ON DELETE RESTRICT
) STRICT;

CREATE INDEX idx_assets_project ON assets (project_id, updated_at DESC);
CREATE INDEX idx_assets_source ON assets (source_id);

CREATE TABLE asset_versions (
  id TEXT PRIMARY KEY,
  asset_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  version_number INTEGER NOT NULL CHECK (version_number >= 1),
  parent_id TEXT,
  schema_hash TEXT NOT NULL CHECK (length(schema_hash) = 64),
  content_hash TEXT NOT NULL CHECK (length(content_hash) = 64),
  coverage TEXT NOT NULL CHECK (json_valid(coverage)),
  profile TEXT NOT NULL CHECK (json_valid(profile)),
  status TEXT NOT NULL DEFAULT 'sealed' CHECK (status IN ('draft', 'sealed', 'archived')),
  source_batch_id TEXT,
  note TEXT,
  created_at TEXT NOT NULL,
  sealed_at TEXT,
  UNIQUE (asset_id, version_number),
  FOREIGN KEY (asset_id) REFERENCES assets (id) ON DELETE RESTRICT
) STRICT;

CREATE INDEX idx_asset_versions_project ON asset_versions (project_id, created_at DESC);
CREATE INDEX idx_asset_versions_asset ON asset_versions (asset_id, version_number DESC);

CREATE TABLE physical_parts (
  id TEXT PRIMARY KEY,
  asset_version_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
  partition_key TEXT,
  source_name TEXT NOT NULL,
  source_path TEXT,
  source_ref TEXT NOT NULL,
  sha256 TEXT NOT NULL CHECK (length(sha256) = 64),
  size_bytes INTEGER NOT NULL CHECK (size_bytes >= 0),
  format TEXT NOT NULL CHECK (format IN ('csv', 'xlsx')),
  encoding TEXT NOT NULL,
  delimiter TEXT,
  sheet_name TEXT,
  row_count INTEGER NOT NULL DEFAULT 0 CHECK (row_count >= 0),
  accepted_rows INTEGER NOT NULL DEFAULT 0 CHECK (accepted_rows >= 0),
  rejected_rows INTEGER NOT NULL DEFAULT 0 CHECK (rejected_rows >= 0),
  status TEXT NOT NULL DEFAULT 'accepted' CHECK (status IN ('accepted', 'quarantined', 'missing')),
  created_at TEXT NOT NULL,
  UNIQUE (asset_version_id, ordinal),
  FOREIGN KEY (asset_version_id) REFERENCES asset_versions (id) ON DELETE CASCADE
) STRICT;

CREATE TABLE asset_fields (
  id TEXT PRIMARY KEY,
  asset_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  stable_key TEXT NOT NULL,
  name TEXT NOT NULL,
  ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
  logical_type TEXT NOT NULL,
  confirmed_type TEXT,
  nullable INTEGER NOT NULL DEFAULT 1 CHECK (nullable IN (0, 1)),
  type_profile TEXT NOT NULL CHECK (json_valid(type_profile)),
  created_at TEXT NOT NULL,
  UNIQUE (asset_id, stable_key),
  FOREIGN KEY (asset_id) REFERENCES assets (id) ON DELETE CASCADE
) STRICT;

CREATE TABLE field_mappings (
  id TEXT PRIMARY KEY,
  asset_version_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  field_id TEXT NOT NULL,
  source_column TEXT NOT NULL,
  source_ordinal INTEGER NOT NULL CHECK (source_ordinal >= 0),
  type_profile TEXT NOT NULL CHECK (json_valid(type_profile)),
  UNIQUE (asset_version_id, field_id),
  FOREIGN KEY (asset_version_id) REFERENCES asset_versions (id) ON DELETE CASCADE,
  FOREIGN KEY (field_id) REFERENCES asset_fields (id) ON DELETE CASCADE
) STRICT;

CREATE TABLE ingest_batches (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  source_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (
    status IN ('staging', 'ready', 'committing', 'completed', 'failed', 'cancelled')
  ),
  request TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(request)),
  summary TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(summary)),
  error_message TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  finished_at TEXT,
  FOREIGN KEY (project_id) REFERENCES projects (id) ON DELETE RESTRICT,
  FOREIGN KEY (source_id) REFERENCES data_sources (id) ON DELETE RESTRICT
) STRICT;

CREATE INDEX idx_ingest_batches_project ON ingest_batches (project_id, created_at DESC);

CREATE TABLE ingest_files (
  id TEXT PRIMARY KEY,
  batch_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  name TEXT NOT NULL,
  relative_path TEXT NOT NULL,
  size_bytes INTEGER NOT NULL CHECK (size_bytes >= 0),
  sha256 TEXT NOT NULL CHECK (length(sha256) = 64),
  format TEXT NOT NULL CHECK (format IN ('csv', 'xlsx')),
  encoding TEXT NOT NULL,
  delimiter TEXT,
  sheet_name TEXT,
  header TEXT NOT NULL CHECK (json_valid(header)),
  row_count INTEGER NOT NULL DEFAULT 0 CHECK (row_count >= 0),
  duplicate_of TEXT,
  content_conflict INTEGER NOT NULL DEFAULT 0 CHECK (content_conflict IN (0, 1)),
  status TEXT NOT NULL CHECK (
    status IN ('staged', 'parsed', 'duplicate', 'rejected', 'imported')
  ),
  error_message TEXT,
  meta TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(meta)),
  created_at TEXT NOT NULL,
  UNIQUE (batch_id, relative_path),
  FOREIGN KEY (batch_id) REFERENCES ingest_batches (id) ON DELETE CASCADE
) STRICT;

CREATE INDEX idx_ingest_files_batch ON ingest_files (batch_id, created_at);
CREATE INDEX idx_ingest_files_sha ON ingest_files (project_id, sha256);

CREATE TABLE ingest_groups (
  id TEXT PRIMARY KEY,
  batch_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  table_name TEXT NOT NULL,
  mode TEXT NOT NULL DEFAULT 'row_parts' CHECK (mode IN ('row_parts', 'field_split')),
  completeness TEXT NOT NULL DEFAULT 'unknown' CHECK (
    completeness IN ('complete', 'incomplete', 'unknown')
  ),
  declared_parts INTEGER CHECK (declared_parts IS NULL OR declared_parts >= 1),
  confidence TEXT NOT NULL CHECK (confidence IN ('high', 'medium', 'low')),
  plan TEXT NOT NULL CHECK (json_valid(plan)),
  created_at TEXT NOT NULL,
  UNIQUE (batch_id, table_name),
  FOREIGN KEY (batch_id) REFERENCES ingest_batches (id) ON DELETE CASCADE
) STRICT;

CREATE TABLE project_objects (
  project_id TEXT NOT NULL,
  sha256 TEXT NOT NULL CHECK (length(sha256) = 64),
  relative_path TEXT NOT NULL,
  size_bytes INTEGER NOT NULL CHECK (size_bytes >= 0),
  created_at TEXT NOT NULL,
  PRIMARY KEY (project_id, sha256),
  FOREIGN KEY (project_id) REFERENCES projects (id) ON DELETE RESTRICT
) STRICT;

CREATE TABLE parse_rejects (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  asset_version_id TEXT NOT NULL,
  part_id TEXT NOT NULL,
  source_row INTEGER NOT NULL CHECK (source_row >= 0),
  reason TEXT NOT NULL,
  detail TEXT NOT NULL,
  raw_line TEXT NOT NULL,
  created_at TEXT NOT NULL,
  FOREIGN KEY (asset_version_id) REFERENCES asset_versions (id) ON DELETE CASCADE
) STRICT;

CREATE INDEX idx_parse_rejects_version ON parse_rejects (asset_version_id, source_row);
