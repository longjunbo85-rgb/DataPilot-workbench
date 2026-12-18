-- A08 contains synthetic fixed-scope evidence only. It is not a generic scheduler.
CREATE TABLE engineering_a08_runs (
 id TEXT PRIMARY KEY, project_id TEXT NOT NULL UNIQUE REFERENCES projects(id) ON DELETE RESTRICT,
 request_id TEXT NOT NULL UNIQUE, create_hash TEXT NOT NULL CHECK(length(create_hash)=64),
 scope_hash TEXT NOT NULL CHECK(length(scope_hash)=64 AND scope_hash NOT GLOB '*[^0-9a-f]*'),
 mode TEXT NOT NULL CHECK(mode IN ('batch','individual')), fault_kind TEXT,
 fault_group INTEGER, revision INTEGER NOT NULL CHECK(revision BETWEEN 1 AND 1000),
 state TEXT NOT NULL CHECK(state IN ('active','cancelled','completed','completed-with-issues')),
 authority TEXT NOT NULL CHECK(authority IN ('granted','revoked')),
 in_flight_id TEXT, in_flight_pid INTEGER,
 created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
 CHECK((fault_kind IS NULL AND fault_group IS NULL) OR
       (fault_kind IS NOT NULL AND fault_kind IN ('missing-shard','duplicate-dimension','signature-change','same-total-wrong-group')
        AND fault_group IS NOT NULL AND fault_group BETWEEN 1 AND 6 AND (fault_kind<>'missing-shard' OR fault_group=6))),
 CHECK((in_flight_id IS NULL AND in_flight_pid IS NULL) OR (in_flight_id IS NOT NULL AND in_flight_pid>0 AND state='active')),
 CHECK(authority='granted' OR state='cancelled'),
 UNIQUE(id,project_id)
) STRICT;
CREATE INDEX idx_a08_recent ON engineering_a08_runs(updated_at DESC,id);
CREATE TRIGGER a08_scope_no_change BEFORE UPDATE ON engineering_a08_runs
WHEN NEW.id<>OLD.id OR NEW.project_id<>OLD.project_id OR NEW.request_id<>OLD.request_id
  OR NEW.create_hash<>OLD.create_hash OR NEW.scope_hash<>OLD.scope_hash OR NEW.mode<>OLD.mode
  OR NEW.fault_kind IS NOT OLD.fault_kind OR NEW.fault_group IS NOT OLD.fault_group OR NEW.created_at<>OLD.created_at
BEGIN SELECT RAISE(ABORT,'immutable synthetic A08 scope'); END;

CREATE TABLE engineering_a08_groups (
 run_id TEXT NOT NULL REFERENCES engineering_a08_runs(id) ON DELETE RESTRICT,
 group_no INTEGER NOT NULL CHECK(group_no BETWEEN 1 AND 6),
 status TEXT NOT NULL CHECK(status IN ('pending','prepared','failed')),
 prepared_json TEXT CHECK(prepared_json IS NULL OR (json_valid(prepared_json) AND length(CAST(prepared_json AS BLOB))<=32768)),
 prepared_hash TEXT CHECK(prepared_hash IS NULL OR length(prepared_hash)=64),
 diagnostic_json TEXT CHECK(diagnostic_json IS NULL OR (json_valid(diagnostic_json) AND length(CAST(diagnostic_json AS BLOB))<=8192)),
 reason TEXT,
 PRIMARY KEY(run_id,group_no),
 CHECK((prepared_json IS NULL)=(prepared_hash IS NULL)),
 CHECK(status<>'prepared' OR prepared_json IS NOT NULL),
 CHECK((status='failed')=(reason IS NOT NULL))
) STRICT;
CREATE TRIGGER a08_group_basis_no_overwrite BEFORE UPDATE ON engineering_a08_groups
WHEN (OLD.prepared_json IS NOT NULL AND (NEW.prepared_json IS NOT OLD.prepared_json OR NEW.prepared_hash IS NOT OLD.prepared_hash))
 OR OLD.status='failed'
BEGIN SELECT RAISE(ABORT,'immutable A08 group inputs'); END;

CREATE TABLE engineering_a08_tasks (
 run_id TEXT NOT NULL, project_id TEXT NOT NULL, group_no INTEGER NOT NULL,
 metric TEXT NOT NULL CHECK(metric IN ('count','amount')),
 task_id TEXT NOT NULL UNIQUE REFERENCES tasks(id) ON DELETE RESTRICT,
 code TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('pending','passed','failed')),
 receipt_json TEXT CHECK(receipt_json IS NULL OR (json_valid(receipt_json) AND length(CAST(receipt_json AS BLOB))<=1048576)),
 receipt_hash TEXT CHECK(receipt_hash IS NULL OR length(receipt_hash)=64),
 reason TEXT, finished_at TEXT,
 PRIMARY KEY(run_id,group_no,metric), UNIQUE(run_id,code),
 FOREIGN KEY(run_id,project_id) REFERENCES engineering_a08_runs(id,project_id) ON DELETE RESTRICT,
 FOREIGN KEY(run_id,group_no) REFERENCES engineering_a08_groups(run_id,group_no) ON DELETE RESTRICT,
 CHECK(code=printf('A08-G%02d-%s',group_no,upper(metric))),
 CHECK((status='pending' AND finished_at IS NULL AND receipt_json IS NULL AND receipt_hash IS NULL AND reason IS NULL)
 OR (status='passed' AND finished_at IS NOT NULL AND receipt_json IS NOT NULL AND receipt_hash IS NOT NULL AND reason IS NULL)
 OR (status='failed' AND finished_at IS NOT NULL AND receipt_json IS NULL AND receipt_hash IS NULL AND reason IS NOT NULL))
) STRICT;
CREATE TRIGGER a08_task_no_overwrite BEFORE UPDATE ON engineering_a08_tasks
WHEN OLD.status<>'pending' OR NEW.run_id<>OLD.run_id OR NEW.project_id<>OLD.project_id OR NEW.group_no<>OLD.group_no
  OR NEW.metric<>OLD.metric OR NEW.task_id<>OLD.task_id OR NEW.code<>OLD.code
BEGIN SELECT RAISE(ABORT,'immutable A08 metric receipt'); END;

CREATE TABLE engineering_a08_commands (
 request_id TEXT PRIMARY KEY,
 run_id TEXT NOT NULL REFERENCES engineering_a08_runs(id) ON DELETE RESTRICT,
 request_hash TEXT NOT NULL CHECK(length(request_hash)=64 AND request_hash NOT GLOB '*[^0-9a-f]*'),
 command TEXT NOT NULL CHECK(command IN ('create','advance','cancel','resume','revoke')),
 expected_revision INTEGER NOT NULL CHECK(expected_revision BETWEEN 0 AND 1000),
 revision INTEGER NOT NULL CHECK(revision BETWEEN 1 AND 1000),
 status TEXT NOT NULL CHECK(status IN ('reserved','completed','interrupted')),
 at TEXT NOT NULL, event_cursor INTEGER,
 audit_id TEXT REFERENCES audit_events(id) ON DELETE RESTRICT,
 CHECK((status='reserved' AND event_cursor IS NULL AND audit_id IS NULL) OR
       (status<>'reserved' AND event_cursor>0 AND audit_id IS NOT NULL))
) STRICT;
CREATE INDEX idx_a08_commands_run ON engineering_a08_commands(run_id,revision,request_id);
CREATE TRIGGER a08_command_terminal BEFORE UPDATE ON engineering_a08_commands
WHEN OLD.status<>'reserved' OR NEW.request_id<>OLD.request_id OR NEW.run_id<>OLD.run_id
  OR NEW.request_hash<>OLD.request_hash OR NEW.command<>OLD.command OR NEW.expected_revision<>OLD.expected_revision
  OR NEW.revision<>OLD.revision OR NEW.at<>OLD.at
BEGIN SELECT RAISE(ABORT,'immutable A08 command record'); END;
