-- A citation is not a business signature. No raw document, credential, execution
-- authority or mutable "current" flag is copied into the application database.
CREATE TABLE metric_document_links (
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
  id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  audit_id TEXT NOT NULL UNIQUE REFERENCES audit_events(id),
  kind TEXT NOT NULL CHECK(kind IN ('group','pair','ratio','triple')),
  definition_id TEXT NOT NULL,
  definition_hash TEXT NOT NULL CHECK(length(definition_hash)=64 AND definition_hash NOT GLOB '*[^0-9a-f]*'),
  definition_revision INTEGER,
  document_id TEXT NOT NULL,
  document_revision INTEGER NOT NULL CHECK(document_revision BETWEEN 1 AND 8),
  document_sha256 TEXT NOT NULL CHECK(length(document_sha256)=64 AND document_sha256 NOT GLOB '*[^0-9a-f]*'),
  from_line INTEGER NOT NULL CHECK(from_line BETWEEN 1 AND 1200),
  to_line INTEGER NOT NULL CHECK(to_line BETWEEN from_line AND min(1200,from_line+11)),
  reason TEXT NOT NULL CHECK(length(trim(reason)) BETWEEN 1 AND 240),
  created_at TEXT NOT NULL,
  PRIMARY KEY(project_id,id),
  UNIQUE(project_id,request_id),
  CHECK((kind IN ('pair','ratio') AND definition_revision IS NULL) OR
        (kind IN ('group','triple') AND definition_revision IS NOT NULL AND definition_revision BETWEEN 1 AND 1000000))
) STRICT;

-- In SQLite NULL values are distinct in unique indices. A fixed definition
-- has no revision, so use zero here (never an admissible numbered revision).
CREATE UNIQUE INDEX idx_metric_document_target ON metric_document_links(
  project_id,kind,definition_id,definition_hash,ifnull(definition_revision,0),
  document_id,document_revision,from_line,to_line
);
CREATE INDEX idx_metric_document_source ON metric_document_links(project_id,document_id,document_revision);

CREATE TRIGGER metric_document_require_confirmation BEFORE INSERT ON metric_document_links
WHEN NOT EXISTS (
  SELECT 1 FROM audit_events a
   WHERE a.id=NEW.audit_id AND a.project_id=NEW.project_id
     AND a.action='knowledge.metric-document.link' AND a.outcome='success'
     AND json_extract(a.safe_metadata,'$.linkId')=NEW.id
     AND json_extract(a.safe_metadata,'$.definitionId')=NEW.definition_id
     AND json_extract(a.safe_metadata,'$.documentId')=NEW.document_id
) OR NOT EXISTS (
  SELECT 1 FROM group_metric_definitions g WHERE NEW.kind='group' AND g.project_id=NEW.project_id
    AND g.definition_id=NEW.definition_id AND g.revision=NEW.definition_revision AND g.definition_hash=NEW.definition_hash
  UNION ALL
  SELECT 1 FROM metric_registry_definitions t WHERE NEW.kind='triple' AND t.project_id=NEW.project_id
    AND t.definition_id=NEW.definition_id AND t.revision=NEW.definition_revision AND t.definition_hash=NEW.definition_hash
  UNION ALL
  SELECT 1 FROM pair_metric_definitions p WHERE NEW.kind='pair' AND p.project_id=NEW.project_id
    AND p.id=NEW.definition_id AND p.definition_hash=NEW.definition_hash
  UNION ALL
  SELECT 1 FROM pair_ratio_definitions r WHERE NEW.kind='ratio' AND r.project_id=NEW.project_id
    AND r.id=NEW.definition_id AND r.definition_hash=NEW.definition_hash
)
BEGIN SELECT RAISE(ABORT,'requires confirmed same-project metric citation'); END;

CREATE TRIGGER metric_document_links_no_update BEFORE UPDATE ON metric_document_links
BEGIN SELECT RAISE(ABORT,'immutable document citation'); END;
CREATE TRIGGER metric_document_links_no_delete BEFORE DELETE ON metric_document_links
BEGIN SELECT RAISE(ABORT,'immutable document citation'); END;
