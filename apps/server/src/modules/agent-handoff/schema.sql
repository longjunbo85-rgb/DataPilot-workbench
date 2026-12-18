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
