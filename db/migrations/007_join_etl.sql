-- Prototype fragment. Apply once on top of v6 only in an isolated test DB.
-- Actual task definitions, confirmation tokens, attempts and artifacts use v6.
-- The v6 plan input is the left anchor; neither dependency is inferred from names.
CREATE TABLE etl_join_inputs (
  project_id TEXT NOT NULL,
  task_id TEXT PRIMARY KEY,
  relationship_id TEXT NOT NULL REFERENCES t4_relationships(id) ON DELETE RESTRICT,
  left_asset_id TEXT NOT NULL REFERENCES assets(id) ON DELETE RESTRICT,
  left_version_id TEXT NOT NULL REFERENCES asset_versions(id) ON DELETE RESTRICT,
  right_asset_id TEXT NOT NULL REFERENCES assets(id) ON DELETE RESTRICT,
  right_version_id TEXT NOT NULL REFERENCES asset_versions(id) ON DELETE RESTRICT,
  CHECK(left_asset_id<>right_asset_id AND left_version_id<>right_version_id),
  FOREIGN KEY(project_id,task_id,left_version_id)
    REFERENCES etl_execution_plans(project_id,task_id,input_version_id) ON DELETE RESTRICT,
  UNIQUE(project_id,task_id,left_version_id,right_version_id)
) STRICT;

-- One mandatory pair per successful artifact; a single INSERT records BOTH edges.
CREATE TABLE etl_join_runs (
  project_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  artifact_id TEXT PRIMARY KEY,
  execution_id TEXT NOT NULL UNIQUE,
  fingerprint TEXT NOT NULL CHECK(length(fingerprint)=64),
  left_version_id TEXT NOT NULL,
  right_version_id TEXT NOT NULL,
  output_version_id TEXT NOT NULL UNIQUE,
  accepted_impact INTEGER NOT NULL CHECK(accepted_impact IN (0,1)),
  CHECK(output_version_id<>left_version_id AND output_version_id<>right_version_id),
  FOREIGN KEY(project_id,task_id,left_version_id,right_version_id)
    REFERENCES etl_join_inputs(project_id,task_id,left_version_id,right_version_id) ON DELETE RESTRICT,
  FOREIGN KEY(project_id,task_id,artifact_id,output_version_id)
    REFERENCES etl_artifacts(project_id,task_id,id,version_id) ON DELETE RESTRICT
) STRICT;

CREATE VIEW etl_join_lineage_edges AS
SELECT project_id,task_id,artifact_id,execution_id,'left' AS side,left_version_id AS input_version_id,
       output_version_id,'version' AS granularity FROM etl_join_runs
UNION ALL
SELECT project_id,task_id,artifact_id,execution_id,'right',right_version_id,output_version_id,'version'
  FROM etl_join_runs;
