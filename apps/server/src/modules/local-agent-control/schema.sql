-- T8 controlled local plans. A task is local execution metadata, never a business write.
-- Project scope and the immutable metric revision are part of the foreign key.
CREATE TABLE agent_control_runs (
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
  run_id TEXT NOT NULL UNIQUE REFERENCES tasks(id) ON DELETE RESTRICT,
  call_limit INTEGER NOT NULL CHECK(call_limit BETWEEN 1 AND 8),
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

CREATE TABLE agent_control_commands (
  project_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  action TEXT NOT NULL CHECK(action IN ('create','suggest','execute','pause','resume','revoke','grant','stop')),
  request_hash TEXT NOT NULL CHECK(length(request_hash)=64),
  PRIMARY KEY(project_id,request_id),
  UNIQUE(project_id,run_id,request_id),
  FOREIGN KEY(project_id,run_id) REFERENCES agent_control_runs(project_id,run_id)
) STRICT;

-- The cursor and audit entry are written in the same transaction as every
-- transition. Phase one of a suggestion records a recoverable dispatch intent.
CREATE TABLE agent_control_steps (
  project_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK(revision BETWEEN 1 AND 256),
  generation INTEGER NOT NULL CHECK(generation BETWEEN 1 AND revision),
  request_id TEXT NOT NULL,
  event_cursor INTEGER NOT NULL,
  audit_id TEXT NOT NULL UNIQUE REFERENCES audit_events(id),
  kind TEXT NOT NULL CHECK(kind IN ('planned','selecting','suggested','executed','blocked','stopped','paused','resumed','revoked','granted')),
  tool TEXT CHECK(tool IN ('project.counts','metric.verify')),
  step INTEGER NOT NULL CHECK(step BETWEEN 0 AND 2),
  reason TEXT CHECK(reason IN ('budget','provider','invalid-tool','stale','unavailable','mismatch','teaching-only','bad-input')),
  result_json TEXT CHECK(result_json IS NULL OR (json_valid(result_json) AND length(result_json)<=512)),
  occurred_at TEXT NOT NULL,
  PRIMARY KEY(project_id,run_id,revision),
  UNIQUE(project_id,event_cursor),
  UNIQUE(project_id,run_id,request_id,kind),
  FOREIGN KEY(project_id,event_cursor) REFERENCES project_events(project_id,cursor),
  FOREIGN KEY(project_id,run_id,request_id) REFERENCES agent_control_commands(project_id,run_id,request_id),
  CHECK((kind='planned')=(step=0) AND (kind='planned')=(tool IS NULL)),
  CHECK((kind='blocked')=(reason IS NOT NULL)),
  CHECK((kind='executed' AND result_json IS NOT NULL) OR
    (kind<>'executed' AND (kind='blocked' OR result_json IS NULL)))
) STRICT;
CREATE UNIQUE INDEX idx_agent_control_one_exec ON agent_control_steps(project_id,run_id,step)
  WHERE kind IN ('executed','blocked');
CREATE UNIQUE INDEX idx_agent_control_one_suggestion ON agent_control_steps(project_id,run_id,step,generation)
  WHERE kind='suggested';
-- The provider commits outside the orchestration transaction. A token cannot
-- cross into another selection, even after an intervening pause + resume.
CREATE TRIGGER agent_control_live_selection BEFORE INSERT ON agent_provider_calls
WHEN EXISTS (SELECT 1 FROM tasks WHERE id=NEW.run_id AND type='agent.control.read.v1')
AND NOT EXISTS (
  SELECT 1 FROM tasks t JOIN agent_control_steps s ON s.run_id=t.id AND s.project_id=t.project_id
  JOIN agent_handoff_leases l ON l.project_id=s.project_id AND l.run_id=s.run_id AND l.generation=s.generation
  WHERE t.project_id=NEW.project_id AND t.id=NEW.run_id AND t.type='agent.control.read.v1' AND t.state='queued'
    AND s.request_id=NEW.request_id AND s.kind='selecting' AND s.revision=t.expected_version
    AND (NEW.tool=s.tool OR (NEW.tool IS NULL AND NEW.state='blocked'))
    AND l.generation=(SELECT max(generation) FROM agent_handoff_leases
      WHERE project_id=t.project_id AND run_id=t.id)
)
BEGIN SELECT RAISE(ABORT,'inactive controlled selection'); END;

CREATE TRIGGER agent_control_runs_no_update BEFORE UPDATE ON agent_control_runs
BEGIN SELECT RAISE(ABORT,'immutable local agent plan'); END;
CREATE TRIGGER agent_control_runs_no_delete BEFORE DELETE ON agent_control_runs
BEGIN SELECT RAISE(ABORT,'immutable local agent plan'); END;
CREATE TRIGGER agent_control_commands_no_update BEFORE UPDATE ON agent_control_commands
BEGIN SELECT RAISE(ABORT,'immutable local agent command'); END;
CREATE TRIGGER agent_control_commands_no_delete BEFORE DELETE ON agent_control_commands
BEGIN SELECT RAISE(ABORT,'immutable local agent command'); END;
CREATE TRIGGER agent_control_steps_no_update BEFORE UPDATE ON agent_control_steps
BEGIN SELECT RAISE(ABORT,'immutable local agent step'); END;
CREATE TRIGGER agent_control_steps_no_delete BEFORE DELETE ON agent_control_steps
BEGIN SELECT RAISE(ABORT,'immutable local agent step'); END;
