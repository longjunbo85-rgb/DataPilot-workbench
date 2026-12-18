-- T4: immutable candidate snapshot and single signed decision.
CREATE TABLE t4_relationships (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
  spec_json TEXT NOT NULL CHECK(json_valid(spec_json)),
  knowledge_json TEXT NOT NULL CHECK(json_valid(knowledge_json)),
  report_json TEXT NOT NULL CHECK(json_valid(report_json)),
  created_at TEXT NOT NULL,
  confirmed_at TEXT,
  reason TEXT,
  CHECK ((confirmed_at IS NULL AND reason IS NULL) OR
         (confirmed_at IS NOT NULL AND reason IS NOT NULL AND length(trim(reason)) > 0))
) STRICT;
CREATE INDEX idx_t4_relationships_project ON t4_relationships(project_id,created_at DESC);
