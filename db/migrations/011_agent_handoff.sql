-- T8: append-only, read-only LOCAL grant epochs. There is no remote cancellation
-- or write/publish authority. The orchestrator owns tasks.state and its audit.
CREATE TABLE agent_handoff_leases (
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
  run_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE RESTRICT,
  generation INTEGER NOT NULL CHECK(generation BETWEEN 1 AND 9007199254740991),
  request_id TEXT,
  action TEXT NOT NULL CHECK(action IN ('init','pause','resume','revoke','grant','stop')),
  revision INTEGER NOT NULL CHECK(revision BETWEEN 0 AND 9007199254740991),
  paused INTEGER NOT NULL CHECK(paused IN (0,1)),
  granted INTEGER NOT NULL CHECK(granted IN (0,1)),
  stopped INTEGER NOT NULL CHECK(stopped IN (0,1)),
  occurred_at TEXT NOT NULL,
  PRIMARY KEY(project_id,run_id,generation),
  UNIQUE(project_id,request_id),
  CHECK((action='init')=(request_id IS NULL) AND (action='init')=(generation=1)),
  CHECK(request_id IS NULL OR length(request_id)=36),
  CHECK((action IN ('init','resume') AND granted=1 AND paused=0 AND stopped=0)
    OR (action IN ('pause','grant') AND granted=1 AND paused=1 AND stopped=0)
    OR (action='revoke' AND granted=0 AND paused=1 AND stopped=0)
    OR (action='stop' AND granted=0 AND paused=0 AND stopped=1))
) STRICT, WITHOUT ROWID;

CREATE VIEW agent_handoff_current AS
 SELECT l.* FROM agent_handoff_leases l
 WHERE l.generation=(SELECT max(previous.generation) FROM agent_handoff_leases previous
    WHERE previous.project_id=l.project_id AND previous.run_id=l.run_id);

-- No DELETE/UPDATE/REPLACE may erase a revoked epoch. The run's identity and
-- task type cannot be changed to route a controlled run through T7 instead.
CREATE TRIGGER agent_handoff_no_update BEFORE UPDATE ON agent_handoff_leases
BEGIN SELECT RAISE(ABORT,'immutable local grant'); END;
CREATE TRIGGER agent_handoff_no_delete BEFORE DELETE ON agent_handoff_leases
BEGIN SELECT RAISE(ABORT,'immutable local grant'); END;
CREATE TRIGGER agent_handoff_task_identity BEFORE UPDATE OF id,project_id,type ON tasks
WHEN (NEW.id<>OLD.id OR NEW.project_id<>OLD.project_id OR NEW.type<>OLD.type)
 AND EXISTS(SELECT 1 FROM agent_handoff_leases WHERE project_id=OLD.project_id AND run_id=OLD.id)
BEGIN SELECT RAISE(ABORT,'immutable controlled run identity'); END;

-- Check the old task revision and grant in the same transaction, BEFORE
-- the caller commits the matching step and increments tasks.expected_version.
CREATE TRIGGER agent_handoff_transition BEFORE INSERT ON agent_handoff_leases
WHEN EXISTS(SELECT 1 FROM agent_handoff_leases WHERE project_id=NEW.project_id AND request_id=NEW.request_id)
  OR NOT EXISTS(
    SELECT 1 FROM tasks t JOIN projects p ON p.id=t.project_id
    LEFT JOIN agent_handoff_current l ON l.project_id=t.project_id AND l.run_id=t.id
    WHERE t.id=NEW.run_id AND t.project_id=NEW.project_id AND t.type='agent.control.read.v1'
      AND p.status='active' AND t.expected_version=NEW.revision
      AND ((NEW.action='init' AND l.generation IS NULL AND t.state='draft' AND NEW.revision IN (0,1))
        OR (NEW.generation=l.generation+1 AND l.stopped=0 AND NEW.revision>=1
          AND (l.action='init' OR l.revision<NEW.revision)
          AND ((NEW.action='pause' AND t.state IN ('draft','queued','approval') AND l.paused=0 AND l.granted=1)
            OR (NEW.action='resume' AND t.state='paused' AND l.paused=1 AND l.granted=1)
            OR (NEW.action='revoke' AND t.state IN ('draft','queued','approval','paused') AND l.granted=1)
            OR (NEW.action='grant' AND t.state='paused' AND l.paused=1 AND l.granted=0)
            OR (NEW.action='stop' AND t.state IN ('draft','queued','approval','paused'))))))
BEGIN SELECT RAISE(ABORT,'invalid local grant transition'); END;

-- The T7 provider reserves in a separate transaction. Recheck its live permit
-- at insertion, even if a pause/revocation raced with a queued suggestion.
-- Matching the queued command id/epoch belongs to the controller's trigger.
CREATE TRIGGER agent_handoff_provider_guard BEFORE INSERT ON agent_provider_calls
WHEN (EXISTS(SELECT 1 FROM tasks WHERE id=NEW.run_id AND type='agent.control.read.v1')
       OR EXISTS(SELECT 1 FROM agent_handoff_leases WHERE project_id=NEW.project_id AND run_id=NEW.run_id))
  AND NOT EXISTS(
    SELECT 1 FROM tasks t JOIN projects p ON p.id=t.project_id
      JOIN agent_handoff_current l ON l.project_id=t.project_id AND l.run_id=t.id
      JOIN agent_provider_budgets b ON b.project_id=t.project_id AND b.run_id=t.id
    WHERE t.id=NEW.run_id AND t.project_id=NEW.project_id AND t.type='agent.control.read.v1'
      AND p.status='active' AND t.state='queued' AND t.expected_version>l.revision
      AND l.granted=1 AND l.paused=0 AND l.stopped=0
      AND b.token_limit=0 AND NEW.provider='local' AND NEW.evidence='local'
      AND NEW.state IN ('succeeded','blocked') AND NEW.reserved_tokens=0 AND NEW.charged_tokens=0)
BEGIN SELECT RAISE(ABORT,'local selection not authorized'); END;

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
