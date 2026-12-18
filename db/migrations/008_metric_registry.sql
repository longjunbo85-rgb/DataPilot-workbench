-- T6 local registry. No production publication or mutating an earlier receipt.
-- The verified report is immutable; freshness is recomputed when opened or reviewed.
CREATE TABLE metric_registry_definitions (
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
  definition_id TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK(revision BETWEEN 1 AND 1000000),
  name TEXT NOT NULL CHECK(length(name) BETWEEN 1 AND 80),
  query_json TEXT NOT NULL CHECK(json_valid(query_json)),
  expected_fingerprint TEXT NOT NULL CHECK(length(expected_fingerprint)=64),
  definition_hash TEXT NOT NULL CHECK(length(definition_hash)=64),
  created_at TEXT NOT NULL,
  PRIMARY KEY(project_id,definition_id,revision),
  UNIQUE(project_id,definition_id,revision,definition_hash,expected_fingerprint)
) STRICT;
CREATE INDEX idx_metric_registry_list ON metric_registry_definitions(project_id,created_at DESC,definition_id);
CREATE TRIGGER metric_registry_next_revision BEFORE INSERT ON metric_registry_definitions
WHEN NEW.revision <> 1 + coalesce((SELECT max(revision) FROM metric_registry_definitions
  WHERE project_id=NEW.project_id AND definition_id=NEW.definition_id),0)
BEGIN SELECT RAISE(ABORT,'metric revision is not consecutive'); END;

CREATE TABLE metric_registry_receipts (
  project_id TEXT NOT NULL,
  definition_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  id TEXT NOT NULL UNIQUE,
  definition_hash TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('blocked','mismatch','teaching-only','matched')),
  verified INTEGER NOT NULL CHECK(verified IN (0,1) AND verified=(status='matched')),
  eligible INTEGER NOT NULL CHECK(eligible IN (0,1) AND eligible<=verified),
  report_json TEXT NOT NULL CHECK(json_valid(report_json)),
  report_bytes INTEGER NOT NULL CHECK(report_bytes=length(CAST(report_json AS BLOB)) AND report_bytes<=6291712),
  created_at TEXT NOT NULL,
  PRIMARY KEY(project_id,definition_id,revision),
  UNIQUE(project_id,definition_id,revision,id),
  UNIQUE(project_id,definition_id,revision,id,fingerprint,eligible),
  FOREIGN KEY(project_id,definition_id,revision,definition_hash,fingerprint)
    REFERENCES metric_registry_definitions(project_id,definition_id,revision,definition_hash,expected_fingerprint),
  CHECK(json_extract(report_json,'$.projectId') IS project_id AND
        json_extract(report_json,'$.fingerprint') IS fingerprint AND json_extract(report_json,'$.status') IS status AND
        json_extract(report_json,'$.verified') IS verified AND json_extract(report_json,'$.eligibleForReview') IS eligible),
  CHECK(eligible=0 OR (json_extract(report_json,'$.mode') IS 'contract-grain' AND
        json_array_length(report_json,'$.missingSignatures') IS 0 AND
        json_extract(report_json,'$.issueCount') IS 0 AND json_extract(report_json,'$.differenceCount') IS 0))
) STRICT;

CREATE TABLE metric_registry_reviews (
  project_id TEXT NOT NULL,
  definition_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  receipt_id TEXT NOT NULL UNIQUE,
  fingerprint TEXT NOT NULL,
  eligible INTEGER NOT NULL DEFAULT 1 CHECK(eligible=1),
  actor_id TEXT NOT NULL,
  reason TEXT NOT NULL CHECK(length(reason) BETWEEN 1 AND 300),
  reviewed_at TEXT NOT NULL,
  review_hash TEXT NOT NULL CHECK(length(review_hash)=64),
  PRIMARY KEY(project_id,definition_id,revision),
  FOREIGN KEY(project_id,definition_id,revision,receipt_id,fingerprint,eligible)
    REFERENCES metric_registry_receipts(project_id,definition_id,revision,id,fingerprint,eligible)
) STRICT;

-- One idempotency namespace across all three operations, scoped to the project.
CREATE TABLE metric_registry_requests (
  project_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  action TEXT NOT NULL CHECK(action IN ('save','execute','review')),
  request_hash TEXT NOT NULL CHECK(length(request_hash)=64),
  definition_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  receipt_id TEXT,
  CHECK((action='save')=(receipt_id IS NULL)),
  PRIMARY KEY(project_id,request_id),
  FOREIGN KEY(project_id,definition_id,revision)
    REFERENCES metric_registry_definitions(project_id,definition_id,revision),
  FOREIGN KEY(project_id,definition_id,revision,receipt_id)
    REFERENCES metric_registry_receipts(project_id,definition_id,revision,id)
) STRICT;
CREATE TRIGGER metric_definitions_no_update BEFORE UPDATE ON metric_registry_definitions
BEGIN SELECT RAISE(ABORT,'immutable metric definitions'); END;
CREATE TRIGGER metric_definitions_no_delete BEFORE DELETE ON metric_registry_definitions
BEGIN SELECT RAISE(ABORT,'immutable metric definitions'); END;
CREATE TRIGGER metric_receipts_no_update BEFORE UPDATE ON metric_registry_receipts
BEGIN SELECT RAISE(ABORT,'immutable metric receipts'); END;
CREATE TRIGGER metric_receipts_no_delete BEFORE DELETE ON metric_registry_receipts
BEGIN SELECT RAISE(ABORT,'immutable metric receipts'); END;
CREATE TRIGGER metric_reviews_no_update BEFORE UPDATE ON metric_registry_reviews
BEGIN SELECT RAISE(ABORT,'immutable metric reviews'); END;
CREATE TRIGGER metric_reviews_no_delete BEFORE DELETE ON metric_registry_reviews
BEGIN SELECT RAISE(ABORT,'immutable metric reviews'); END;
CREATE TRIGGER metric_requests_no_update BEFORE UPDATE ON metric_registry_requests
BEGIN SELECT RAISE(ABORT,'immutable metric requests'); END;
CREATE TRIGGER metric_requests_no_delete BEFORE DELETE ON metric_registry_requests
BEGIN SELECT RAISE(ABORT,'immutable metric requests'); END;
