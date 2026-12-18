-- 006: immutable single-asset plans; previews are not attempts or output assets.
-- The T0 tasks.id remains the durable task identifier. A retry creates a new
-- attempt, not a rewritten plan or a mutation to the input asset.
CREATE TABLE etl_execution_plans (
  task_id TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE RESTRICT,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
  input_asset_id TEXT NOT NULL REFERENCES assets(id) ON DELETE RESTRICT,
  input_version_id TEXT NOT NULL REFERENCES asset_versions(id) ON DELETE RESTRICT,
  plan_json TEXT NOT NULL CHECK (json_valid(plan_json)),
  plan_hash TEXT NOT NULL CHECK (length(plan_hash)=64),
  UNIQUE(project_id, task_id),
  UNIQUE(project_id, task_id, input_version_id)
) STRICT;

-- One live confirmation per task. Only the token digest is retained.
CREATE TABLE etl_previews (
  project_id TEXT NOT NULL,
  task_id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL CHECK (length(token_hash)=64),
  result_hash TEXT NOT NULL CHECK (length(result_hash)=64),
  expires_at TEXT NOT NULL,
  FOREIGN KEY(project_id, task_id) REFERENCES etl_execution_plans(project_id, task_id)
) STRICT;

CREATE TABLE etl_attempts (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  token_hash TEXT NOT NULL CHECK (length(token_hash)=64),
  status TEXT NOT NULL CHECK (status IN ('succeeded','failed')),
  started_at TEXT NOT NULL,
  finished_at TEXT NOT NULL,
  input_rows INTEGER CHECK (input_rows IS NULL OR input_rows>=0),
  output_rows INTEGER CHECK (output_rows IS NULL OR output_rows>=0),
  result_hash TEXT CHECK (result_hash IS NULL OR length(result_hash)=64),
  error_message TEXT,
  CHECK ((status='succeeded' AND error_message IS NULL AND input_rows IS NOT NULL
            AND output_rows IS NOT NULL AND result_hash IS NOT NULL)
     OR (status='failed' AND error_message IS NOT NULL AND output_rows IS NULL AND result_hash IS NULL)),
  UNIQUE(project_id, request_id),
  UNIQUE(project_id, task_id, id, status),
  FOREIGN KEY(project_id, task_id) REFERENCES etl_execution_plans(project_id, task_id)
) STRICT;
CREATE INDEX idx_etl_attempts_task ON etl_attempts(project_id,task_id,started_at DESC,id);

-- Only a successful attempt can have an output artifact. The actual
-- version-level lineage is distinct from a plan's design dependencies.
CREATE TABLE etl_artifacts (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  attempt_id TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'succeeded' CHECK (status='succeeded'),
  asset_id TEXT NOT NULL REFERENCES assets(id) ON DELETE RESTRICT,
  version_id TEXT NOT NULL UNIQUE REFERENCES asset_versions(id) ON DELETE RESTRICT,
  asset_name TEXT NOT NULL,
  content_hash TEXT NOT NULL CHECK (length(content_hash)=64),
  schema_hash TEXT NOT NULL CHECK (length(schema_hash)=64),
  UNIQUE(project_id,task_id,id,version_id),
  FOREIGN KEY(project_id,task_id,attempt_id,status) REFERENCES etl_attempts(project_id,task_id,id,status)
) STRICT;

CREATE TABLE etl_lineage_edges (
  artifact_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  input_version_id TEXT NOT NULL,
  output_version_id TEXT NOT NULL,
  granularity TEXT NOT NULL CHECK (granularity='version'),
  CHECK (input_version_id<>output_version_id),
  FOREIGN KEY(project_id,task_id,input_version_id) REFERENCES etl_execution_plans(project_id,task_id,input_version_id),
  FOREIGN KEY(project_id,task_id,artifact_id,output_version_id) REFERENCES etl_artifacts(project_id,task_id,id,version_id)
) STRICT;
CREATE INDEX idx_etl_lineage_input ON etl_lineage_edges(project_id,input_version_id);
