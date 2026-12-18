-- Local single-table checks. A separate namespace cannot inherit contract-metric approval or publication.
CREATE TABLE group_metric_definitions (
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
  definition_id TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK(revision BETWEEN 1 AND 50),
  name TEXT NOT NULL CHECK(length(name) BETWEEN 1 AND 80),
  meaning TEXT NOT NULL CHECK(length(meaning) BETWEEN 1 AND 240),
  query_json TEXT NOT NULL CHECK(json_valid(query_json) AND length(CAST(query_json AS BLOB))<=4096),
  scope_json TEXT NOT NULL CHECK(json_valid(scope_json) AND length(CAST(scope_json AS BLOB))<=8192),
  expected_fingerprint TEXT NOT NULL CHECK(length(expected_fingerprint)=64),
  definition_hash TEXT NOT NULL CHECK(length(definition_hash)=64),
  created_at TEXT NOT NULL,
  PRIMARY KEY(project_id,definition_id,revision),
  UNIQUE(project_id,definition_id,revision,definition_hash,expected_fingerprint)
) STRICT;
CREATE INDEX idx_group_metric_project_created ON group_metric_definitions(project_id,created_at DESC,definition_id);
CREATE TRIGGER group_metric_require_input BEFORE INSERT ON group_metric_definitions
WHEN NOT EXISTS (
  SELECT 1 FROM asset_versions v JOIN assets a ON v.asset_id=a.id AND v.project_id=a.project_id
  WHERE v.id=json_extract(NEW.query_json,'$.versionId') AND a.id=json_extract(NEW.query_json,'$.assetId')
    AND a.project_id=NEW.project_id AND a.active_version_id=v.id AND v.status='sealed'
    AND v.content_hash=json_extract(NEW.scope_json,'$.contentHash')
    AND v.schema_hash=json_extract(NEW.scope_json,'$.schemaHash')
)
BEGIN SELECT RAISE(ABORT,'group metric input must be sealed in the same project'); END;
CREATE TRIGGER group_metric_next_revision BEFORE INSERT ON group_metric_definitions
WHEN NEW.revision<>1+coalesce((SELECT max(revision) FROM group_metric_definitions
  WHERE project_id=NEW.project_id AND definition_id=NEW.definition_id),0)
BEGIN SELECT RAISE(ABORT,'group metric revision is not consecutive'); END;

CREATE TABLE group_metric_receipts (
  project_id TEXT NOT NULL,
  definition_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  id TEXT NOT NULL UNIQUE,
  definition_hash TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  report_json TEXT NOT NULL CHECK(json_valid(report_json)),
  report_bytes INTEGER NOT NULL CHECK(report_bytes=length(CAST(report_json AS BLOB)) AND report_bytes<=6291712),
  created_at TEXT NOT NULL,
  PRIMARY KEY(project_id,definition_id,revision),
  UNIQUE(project_id,definition_id,revision,id),
  FOREIGN KEY(project_id,definition_id,revision,definition_hash,fingerprint)
    REFERENCES group_metric_definitions(project_id,definition_id,revision,definition_hash,expected_fingerprint),
  CHECK(json_extract(report_json,'$.projectId') IS project_id AND
        json_extract(report_json,'$.fingerprint') IS fingerprint AND
        json_extract(report_json,'$.version') IS 'group-check-v1' AND
        json_extract(report_json,'$.differences') IS 0 AND
        json_type(report_json,'$.verified') IS 'true' AND json_type(report_json,'$.published') IS 'false')
) STRICT;

CREATE TABLE group_metric_requests (
  project_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  action TEXT NOT NULL CHECK(action IN ('save','execute')),
  request_hash TEXT NOT NULL CHECK(length(request_hash)=64),
  definition_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  receipt_id TEXT,
  CHECK((action='save')=(receipt_id IS NULL)),
  PRIMARY KEY(project_id,request_id),
  FOREIGN KEY(project_id,definition_id,revision)
    REFERENCES group_metric_definitions(project_id,definition_id,revision),
  FOREIGN KEY(project_id,definition_id,revision,receipt_id)
    REFERENCES group_metric_receipts(project_id,definition_id,revision,id)
) STRICT;
CREATE TRIGGER group_metric_definitions_no_update BEFORE UPDATE ON group_metric_definitions
BEGIN SELECT RAISE(ABORT,'immutable grouped definition'); END;
CREATE TRIGGER group_metric_definitions_no_delete BEFORE DELETE ON group_metric_definitions
BEGIN SELECT RAISE(ABORT,'immutable grouped definition'); END;
CREATE TRIGGER group_metric_receipts_no_update BEFORE UPDATE ON group_metric_receipts
BEGIN SELECT RAISE(ABORT,'immutable grouped receipt'); END;
CREATE TRIGGER group_metric_receipts_no_delete BEFORE DELETE ON group_metric_receipts
BEGIN SELECT RAISE(ABORT,'immutable grouped receipt'); END;
CREATE TRIGGER group_metric_requests_no_update BEFORE UPDATE ON group_metric_requests
BEGIN SELECT RAISE(ABORT,'immutable grouped request'); END;
CREATE TRIGGER group_metric_requests_no_delete BEFORE DELETE ON group_metric_requests
BEGIN SELECT RAISE(ABORT,'immutable grouped request'); END;
