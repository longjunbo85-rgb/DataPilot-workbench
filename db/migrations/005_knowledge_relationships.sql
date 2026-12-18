-- T4 project knowledge and version-pinned relationships.

-- Project-scoped, append-only field dictionary. An opinion never overwrites a signed record.
CREATE TABLE t4_knowledge_events (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
  asset_id TEXT NOT NULL REFERENCES assets(id) ON DELETE RESTRICT,
  asset_version_id TEXT NOT NULL REFERENCES asset_versions(id) ON DELETE RESTRICT,
  field_key TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK (revision >= 1),
  kind TEXT NOT NULL CHECK (kind IN ('candidate','decision')),
  definition TEXT,
  unit TEXT,
  source_ref TEXT,
  candidate_id TEXT,
  reason TEXT,
  actor_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (project_id, asset_id, asset_version_id, field_key, revision),
  UNIQUE (project_id, asset_id, asset_version_id, field_key, id),
  FOREIGN KEY (asset_id, field_key) REFERENCES asset_fields(asset_id, stable_key) ON DELETE RESTRICT,
  FOREIGN KEY (project_id, asset_id, asset_version_id, field_key, candidate_id)
    REFERENCES t4_knowledge_events(project_id, asset_id, asset_version_id, field_key, id) ON DELETE RESTRICT,
  CHECK (
    (kind='candidate' AND definition IS NOT NULL AND length(trim(definition)) BETWEEN 1 AND 2000
      AND unit IS NOT NULL AND length(unit) <= 60
      AND source_ref IS NOT NULL AND length(trim(source_ref)) BETWEEN 1 AND 500
      AND candidate_id IS NULL AND reason IS NULL)
    OR
    (kind='decision' AND candidate_id IS NOT NULL AND reason IS NOT NULL
      AND length(trim(reason)) BETWEEN 1 AND 1000 AND definition IS NULL
      AND unit IS NULL AND source_ref IS NULL)
  )
) STRICT;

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
