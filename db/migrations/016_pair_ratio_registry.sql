-- Separate v1 double-table ratio definition/receipt. 014 and 015 remain identical.
CREATE TABLE pair_ratio_definitions (
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
  id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  origin_audit_id TEXT NOT NULL UNIQUE REFERENCES audit_events(id),
  definition_json TEXT NOT NULL CHECK(json_valid(definition_json) AND length(CAST(definition_json AS BLOB))<=12288),
  definition_hash TEXT NOT NULL CHECK(length(definition_hash)=64),
  fingerprint TEXT NOT NULL CHECK(length(fingerprint)=64),
  PRIMARY KEY(project_id,id),
  UNIQUE(project_id,request_id),
  UNIQUE(project_id,fingerprint),
  UNIQUE(project_id,id,definition_hash,fingerprint),
  CHECK(json_extract(definition_json,'$.projectId') IS project_id AND
        json_extract(definition_json,'$.id') IS id AND
        json_extract(definition_json,'$.rule') IS 'pair-ratio-v1' AND
        json_extract(definition_json,'$.query.rule') IS 'pair-ratio-v1' AND
        json_extract(definition_json,'$.originAuditId') IS origin_audit_id AND
        json_extract(definition_json,'$.expectedFingerprint') IS fingerprint AND
        json_extract(definition_json,'$.definitionHash') IS definition_hash)
) STRICT;

CREATE TRIGGER pair_ratio_require_input BEFORE INSERT ON pair_ratio_definitions
WHEN NOT EXISTS (
    SELECT 1 FROM audit_events AS e JOIN t4_relationships AS r ON r.project_id=e.project_id
    WHERE e.project_id=NEW.project_id AND e.id=NEW.origin_audit_id AND e.action='metric.pair-ratio.save'
      AND e.outcome='success' AND json_extract(e.safe_metadata,'$.definitionId')=NEW.id
      AND json_extract(e.safe_metadata,'$.fingerprint')=NEW.fingerprint
      AND r.id=json_extract(NEW.definition_json,'$.query.relationId')
      AND r.confirmed_at=json_extract(NEW.definition_json,'$.confirmedAt')
) OR 2<>(
    SELECT count(DISTINCT a.id) FROM json_each(NEW.definition_json,'$.source') s
    JOIN asset_versions v ON v.id=json_extract(s.value,'$.versionId')
    JOIN assets a ON a.id=v.asset_id AND a.project_id=v.project_id
    WHERE a.project_id=NEW.project_id AND v.status='sealed' AND a.active_version_id=v.id
      AND a.id=json_extract(s.value,'$.assetId') AND v.content_hash=json_extract(s.value,'$.contentHash')
      AND v.schema_hash=json_extract(s.value,'$.schemaHash')
)
BEGIN SELECT RAISE(ABORT,'requires same-project confirmed ratio inputs'); END;

CREATE TABLE pair_ratio_receipts (
  project_id TEXT NOT NULL,
  definition_id TEXT NOT NULL,
  id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  definition_hash TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  audit_id TEXT NOT NULL UNIQUE REFERENCES audit_events(id),
  created_at TEXT NOT NULL,
  receipt_hash TEXT NOT NULL CHECK(length(receipt_hash)=64),
  report_json TEXT NOT NULL CHECK(json_valid(report_json)),
  report_bytes INTEGER NOT NULL CHECK(report_bytes=length(CAST(report_json AS BLOB)) AND report_bytes<=6291456),
  coverage_complete INTEGER NOT NULL CHECK(coverage_complete IN (0,1)),
  PRIMARY KEY(project_id,definition_id,id),
  UNIQUE(project_id,request_id),
  FOREIGN KEY(project_id,definition_id,definition_hash,fingerprint)
    REFERENCES pair_ratio_definitions(project_id,id,definition_hash,fingerprint),
  CHECK(json_extract(report_json,'$.projectId') IS project_id AND
        json_extract(report_json,'$.rule') IS 'pair-ratio-v1' AND
        json_extract(report_json,'$.fingerprint') IS fingerprint AND
        json_type(report_json,'$.verified') IS 'true' AND json_type(report_json,'$.published') IS 'false' AND
        json_type(report_json,'$.coverageComplete') IS (CASE coverage_complete WHEN 1 THEN 'true' ELSE 'false' END))
) STRICT;
CREATE TRIGGER pair_ratio_require_event BEFORE INSERT ON pair_ratio_receipts
WHEN NOT EXISTS (
  SELECT 1 FROM audit_events e WHERE e.project_id=NEW.project_id AND e.id=NEW.audit_id
    AND e.action='metric.pair-ratio.execute' AND e.outcome='success'
    AND json_extract(e.safe_metadata,'$.definitionId')=NEW.definition_id
    AND json_extract(e.safe_metadata,'$.receiptId')=NEW.id
    AND json_extract(e.safe_metadata,'$.fingerprint')=NEW.fingerprint
)
BEGIN SELECT RAISE(ABORT,'requires same-project ratio execution audit'); END;

CREATE TRIGGER pair_ratio_definitions_no_update BEFORE UPDATE ON pair_ratio_definitions
BEGIN SELECT RAISE(ABORT,'immutable pair ratio definition'); END;
CREATE TRIGGER pair_ratio_definitions_no_delete BEFORE DELETE ON pair_ratio_definitions
BEGIN SELECT RAISE(ABORT,'immutable pair ratio definition'); END;
CREATE TRIGGER pair_ratio_receipts_no_update BEFORE UPDATE ON pair_ratio_receipts
BEGIN SELECT RAISE(ABORT,'immutable pair ratio receipt'); END;
CREATE TRIGGER pair_ratio_receipts_no_delete BEFORE DELETE ON pair_ratio_receipts
BEGIN SELECT RAISE(ABORT,'immutable pair ratio receipt'); END;
