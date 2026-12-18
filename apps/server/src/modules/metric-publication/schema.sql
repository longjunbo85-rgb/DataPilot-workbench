-- Project-local publication by explicit confirmation of an immutable reviewed receipt.
-- Never creates a data asset, writes an external table, or dispatches a message.
CREATE TABLE metric_local_publications (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  definition_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  receipt_id TEXT NOT NULL UNIQUE REFERENCES metric_registry_reviews(receipt_id) ON DELETE RESTRICT,
  definition_hash TEXT NOT NULL CHECK(length(definition_hash)=64),
  fingerprint TEXT NOT NULL CHECK(length(fingerprint)=64),
  review_hash TEXT NOT NULL CHECK(length(review_hash)=64),
  eligible INTEGER NOT NULL DEFAULT 1 CHECK(eligible=1),
  published_at TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  reason TEXT NOT NULL CHECK(length(reason) BETWEEN 1 AND 300),
  archive_json TEXT NOT NULL CHECK(json_valid(archive_json)),
  archive_bytes INTEGER NOT NULL CHECK(archive_bytes=length(CAST(archive_json AS BLOB)) AND archive_bytes<=6356992),
  archive_hash TEXT NOT NULL CHECK(length(archive_hash)=64),
  publication_hash TEXT NOT NULL CHECK(length(publication_hash)=64),
  UNIQUE(project_id,id),
  UNIQUE(project_id,definition_id,revision),
  FOREIGN KEY(project_id,definition_id,revision,definition_hash,fingerprint)
    REFERENCES metric_registry_definitions(project_id,definition_id,revision,definition_hash,expected_fingerprint),
  FOREIGN KEY(project_id,definition_id,revision,receipt_id,fingerprint,eligible)
    REFERENCES metric_registry_receipts(project_id,definition_id,revision,id,fingerprint,eligible),
  FOREIGN KEY(project_id,definition_id,revision)
    REFERENCES metric_registry_reviews(project_id,definition_id,revision),
  CHECK(json_extract(archive_json,'$.definition.projectId') IS project_id AND
        json_extract(archive_json,'$.definition.id') IS definition_id AND
        json_extract(archive_json,'$.definition.revision') IS revision AND
        json_extract(archive_json,'$.definition.definitionHash') IS definition_hash AND
        json_extract(archive_json,'$.review.receiptId') IS receipt_id AND
        json_extract(archive_json,'$.review.reviewHash') IS review_hash AND
        json_extract(archive_json,'$.review.fingerprint') IS fingerprint AND
        json_extract(archive_json,'$.report.projectId') IS project_id AND
        json_extract(archive_json,'$.report.fingerprint') IS fingerprint AND
        json_extract(archive_json,'$.report.mode') IS 'contract-grain' AND
        json_extract(archive_json,'$.report.status') IS 'matched' AND
        json_extract(archive_json,'$.report.verified') IS 1 AND
        json_extract(archive_json,'$.report.eligibleForReview') IS 1 AND
        json_extract(archive_json,'$.report.issueCount') IS 0 AND
        json_extract(archive_json,'$.report.differenceCount') IS 0 AND
        json_array_length(archive_json,'$.report.missingSignatures') IS 0 AND
        coalesce(json_array_length(archive_json,'$.report.rows'),0)>0)
) STRICT;
CREATE INDEX idx_metric_publication_page ON metric_local_publications(project_id,published_at DESC,id DESC);

-- The initial review and local publication have separate request IDs and audit events.
CREATE TABLE metric_local_publication_requests (
  project_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  publication_id TEXT NOT NULL,
  request_hash TEXT NOT NULL CHECK(length(request_hash)=64),
  PRIMARY KEY(project_id,request_id),
  FOREIGN KEY(project_id,publication_id) REFERENCES metric_local_publications(project_id,id)
) STRICT;
CREATE TRIGGER metric_publication_requires_current_review BEFORE INSERT ON metric_local_publications
WHEN NOT EXISTS (
  SELECT 1 FROM metric_registry_reviews r
  JOIN metric_registry_requests q ON q.project_id=r.project_id AND q.definition_id=r.definition_id
    AND q.revision=r.revision AND q.receipt_id=r.receipt_id AND q.action='review'
  WHERE r.project_id=NEW.project_id AND r.definition_id=NEW.definition_id AND r.revision=NEW.revision
    AND r.receipt_id=NEW.receipt_id AND r.review_hash=NEW.review_hash AND r.fingerprint=NEW.fingerprint
    AND r.eligible=1 AND r.revision=(SELECT max(d.revision) FROM metric_registry_definitions d
      WHERE d.project_id=r.project_id AND d.definition_id=r.definition_id)
) OR EXISTS (
  SELECT 1 FROM metric_local_publications old WHERE old.id=NEW.id OR old.receipt_id=NEW.receipt_id
    OR (old.project_id=NEW.project_id AND old.definition_id=NEW.definition_id AND old.revision=NEW.revision)
)
BEGIN SELECT RAISE(ABORT,'current unpublished review required'); END;
CREATE TRIGGER metric_publication_unique_request BEFORE INSERT ON metric_local_publication_requests
WHEN EXISTS (SELECT 1 FROM metric_registry_requests q
  WHERE q.project_id=NEW.project_id AND q.request_id=NEW.request_id)
OR EXISTS (SELECT 1 FROM metric_local_publication_requests q
  WHERE q.project_id=NEW.project_id AND q.request_id=NEW.request_id)
BEGIN SELECT RAISE(ABORT,'independent request required'); END;
CREATE TRIGGER metric_publication_no_update BEFORE UPDATE ON metric_local_publications
BEGIN SELECT RAISE(ABORT,'immutable publication'); END;
CREATE TRIGGER metric_publication_no_delete BEFORE DELETE ON metric_local_publications
BEGIN SELECT RAISE(ABORT,'immutable publication'); END;
CREATE TRIGGER metric_publication_request_no_update BEFORE UPDATE ON metric_local_publication_requests
BEGIN SELECT RAISE(ABORT,'immutable publication request'); END;
CREATE TRIGGER metric_publication_request_no_delete BEFORE DELETE ON metric_local_publication_requests
BEGIN SELECT RAISE(ABORT,'immutable publication request'); END;
