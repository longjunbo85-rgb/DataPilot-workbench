-- T7 fixed plans only. A task is local execution metadata, never a business write.
-- Project scope and the immutable metric revision are part of the foreign key.
CREATE TABLE local_agent_runs (
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
  run_id TEXT NOT NULL UNIQUE REFERENCES tasks(id) ON DELETE RESTRICT,
  call_limit INTEGER NOT NULL CHECK(call_limit IN (1,2)),
  definition_id TEXT,
  metric_revision INTEGER,
  definition_hash TEXT,
  expected_fingerprint TEXT,
  plan_hash TEXT NOT NULL CHECK(length(plan_hash)=64),
  PRIMARY KEY(project_id,run_id),
  FOREIGN KEY(project_id,definition_id,metric_revision,definition_hash,expected_fingerprint)
   REFERENCES metric_registry_definitions(project_id,definition_id,revision,definition_hash,expected_fingerprint),
  CHECK((definition_id IS NULL AND metric_revision IS NULL AND definition_hash IS NULL AND expected_fingerprint IS NULL) OR
    (definition_id IS NOT NULL AND metric_revision IS NOT NULL AND definition_hash IS NOT NULL AND expected_fingerprint IS NOT NULL))
) STRICT;

CREATE TABLE local_agent_commands (
  project_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  action TEXT NOT NULL CHECK(action IN ('create','suggest','execute','stop')),
  request_hash TEXT NOT NULL CHECK(length(request_hash)=64),
  PRIMARY KEY(project_id,request_id),
  UNIQUE(project_id,run_id,request_id),
  FOREIGN KEY(project_id,run_id) REFERENCES local_agent_runs(project_id,run_id)
) STRICT;

-- The cursor and audit entry are written in the same transaction as every
-- transition. Phase one of a suggestion records a recoverable dispatch intent.
CREATE TABLE local_agent_steps (
  project_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK(revision BETWEEN 1 AND 7),
  request_id TEXT NOT NULL,
  event_cursor INTEGER NOT NULL,
  audit_id TEXT NOT NULL UNIQUE REFERENCES audit_events(id),
  kind TEXT NOT NULL CHECK(kind IN ('planned','selecting','suggested','executed','blocked','stopped')),
  tool TEXT CHECK(tool IN ('project.counts','metric.verify')),
  step INTEGER NOT NULL CHECK(step BETWEEN 0 AND 2),
  reason TEXT CHECK(reason IN ('budget','provider','invalid-tool','stale','unavailable','mismatch','teaching-only','bad-input')),
  result_json TEXT CHECK(result_json IS NULL OR (json_valid(result_json) AND length(result_json)<=512)),
  occurred_at TEXT NOT NULL,
  PRIMARY KEY(project_id,run_id,revision),
  UNIQUE(project_id,event_cursor),
  UNIQUE(project_id,run_id,request_id,kind),
  FOREIGN KEY(project_id,event_cursor) REFERENCES project_events(project_id,cursor),
  FOREIGN KEY(project_id,run_id,request_id) REFERENCES local_agent_commands(project_id,run_id,request_id),
  CHECK((kind='planned')=(step=0) AND (kind='planned')=(tool IS NULL)),
  CHECK((kind='blocked')=(reason IS NOT NULL)),
  CHECK((kind='executed' AND result_json IS NOT NULL) OR
    (kind<>'executed' AND (kind='blocked' OR result_json IS NULL)))
) STRICT;
CREATE UNIQUE INDEX idx_local_agent_one_exec ON local_agent_steps(project_id,run_id,step)
  WHERE kind IN ('executed','blocked');
CREATE UNIQUE INDEX idx_local_agent_one_suggestion ON local_agent_steps(project_id,run_id,step)
  WHERE kind='suggested';
CREATE INDEX idx_local_agent_tasks ON tasks(project_id,type,updated_at DESC,id);

CREATE TRIGGER local_agent_runs_no_update BEFORE UPDATE ON local_agent_runs
BEGIN SELECT RAISE(ABORT,'immutable local agent plan'); END;
CREATE TRIGGER local_agent_runs_no_delete BEFORE DELETE ON local_agent_runs
BEGIN SELECT RAISE(ABORT,'immutable local agent plan'); END;
CREATE TRIGGER local_agent_commands_no_update BEFORE UPDATE ON local_agent_commands
BEGIN SELECT RAISE(ABORT,'immutable local agent command'); END;
CREATE TRIGGER local_agent_commands_no_delete BEFORE DELETE ON local_agent_commands
BEGIN SELECT RAISE(ABORT,'immutable local agent command'); END;
CREATE TRIGGER local_agent_steps_no_update BEFORE UPDATE ON local_agent_steps
BEGIN SELECT RAISE(ABORT,'immutable local agent step'); END;
CREATE TRIGGER local_agent_steps_no_delete BEFORE DELETE ON local_agent_steps
BEGIN SELECT RAISE(ABORT,'immutable local agent step'); END;
