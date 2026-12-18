-- Local Wiki metadata only. Source facts are computed on demand, never cached
-- as rows or copied report values. Revisions append; refresh cannot overwrite notes.
CREATE TABLE project_wiki_revisions (
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
  section TEXT NOT NULL CHECK(section IN ('overview','assets','relationships','metrics','history')),
  revision INTEGER NOT NULL CHECK(revision BETWEEN 1 AND 64),
  reason TEXT NOT NULL CHECK(reason IN ('note','refresh','import')),
  request_id TEXT NOT NULL,
  request_hash TEXT NOT NULL CHECK(length(request_hash)=64 AND request_hash NOT GLOB '*[^0-9a-f]*'),
  saved_fingerprint TEXT CHECK(saved_fingerprint IS NULL OR
    (length(saved_fingerprint)=64 AND saved_fingerprint NOT GLOB '*[^0-9a-f]*')),
  note_json TEXT NOT NULL CHECK(json_valid(note_json) AND length(CAST(note_json AS BLOB))<=32768),
  refs_json TEXT NOT NULL CHECK(json_valid(refs_json) AND length(CAST(refs_json AS BLOB))<=65536),
  recorded_at TEXT NOT NULL,
  PRIMARY KEY(project_id,section,revision),
  UNIQUE(project_id,request_id)
) STRICT;
CREATE INDEX idx_project_wiki_history ON project_wiki_revisions(project_id,recorded_at DESC,section,revision DESC);
CREATE TRIGGER wiki_revision_must_be_next BEFORE INSERT ON project_wiki_revisions
WHEN NEW.revision<>1+(SELECT coalesce(max(w.revision),0) FROM project_wiki_revisions w
  WHERE w.project_id=NEW.project_id AND w.section=NEW.section)
BEGIN SELECT RAISE(ABORT,'wiki revision must follow current revision'); END;
CREATE TRIGGER wiki_no_overwrite BEFORE UPDATE ON project_wiki_revisions
BEGIN SELECT RAISE(ABORT,'immutable Wiki revision'); END;
CREATE TRIGGER wiki_no_delete BEFORE DELETE ON project_wiki_revisions
BEGIN SELECT RAISE(ABORT,'retain Wiki revision'); END;

-- The optional portable selection's historical link notes stay non-operative.
CREATE TABLE project_wiki_portable_history (
  project_id TEXT PRIMARY KEY REFERENCES projects(id),
  origin_project_id TEXT NOT NULL,
  imported_at TEXT NOT NULL,
  payload_json TEXT NOT NULL CHECK(json_valid(payload_json) AND length(CAST(payload_json AS BLOB))<=524288)
) STRICT;
