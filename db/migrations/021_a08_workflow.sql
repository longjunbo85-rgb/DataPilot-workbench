-- 0.9.5 fixed A08 template only. This migration never modifies old A08
-- receipts, authorization, or legacy three-node workflow records.
CREATE TABLE engineering_a08_workflows (
 id TEXT PRIMARY KEY,
 project_id TEXT NOT NULL UNIQUE REFERENCES projects(id) ON DELETE RESTRICT,
 template TEXT NOT NULL CHECK(template='datapilot.engineering-a08.fixed-workflow.v1'),
 mode TEXT NOT NULL CHECK(mode IN ('batch','individual')),
 selection_json TEXT NOT NULL CHECK(json_valid(selection_json) AND json_type(selection_json)='array'
   AND json_array_length(selection_json) BETWEEN 1 AND 6 AND length(CAST(selection_json AS BLOB))<=2048),
 fixture_hash TEXT NOT NULL CHECK(length(fixture_hash)=64 AND fixture_hash NOT GLOB '*[^0-9a-f]*'),
 scope_hash TEXT NOT NULL CHECK(length(scope_hash)=64 AND scope_hash NOT GLOB '*[^0-9a-f]*'),
 create_request_id TEXT NOT NULL UNIQUE,
 create_request_hash TEXT NOT NULL CHECK(length(create_request_hash)=64 AND create_request_hash NOT GLOB '*[^0-9a-f]*'),
 created_at TEXT NOT NULL,
 UNIQUE(id,project_id)
) STRICT;
CREATE INDEX idx_engineering_a08_workflow_created ON engineering_a08_workflows(created_at DESC,id);
CREATE TRIGGER a08_workflow_scope_immutable BEFORE UPDATE ON engineering_a08_workflows
BEGIN SELECT RAISE(ABORT,'immutable workflow scope'); END;
CREATE TRIGGER a08_workflow_scope_retain BEFORE DELETE ON engineering_a08_workflows
BEGIN SELECT RAISE(ABORT,'retain workflow scope'); END;

CREATE TABLE engineering_a08_workflow_events (
 workflow_id TEXT NOT NULL,
 project_id TEXT NOT NULL,
 revision INTEGER NOT NULL CHECK(revision BETWEEN 1 AND 256),
 request_id TEXT NOT NULL UNIQUE,
 request_hash TEXT NOT NULL CHECK(length(request_hash)=64 AND request_hash NOT GLOB '*[^0-9a-f]*'),
 kind TEXT NOT NULL CHECK(length(kind) BETWEEN 1 AND 48 AND kind NOT GLOB '*[^a-z0-9.-]*'),
 node TEXT CHECK(node IS NULL OR (length(node) BETWEEN 1 AND 48 AND node NOT GLOB '*[^a-z0-9.-]*')),
 group_no INTEGER CHECK(group_no IS NULL OR group_no BETWEEN 1 AND 6),
 payload_json TEXT NOT NULL CHECK(json_valid(payload_json) AND json_type(payload_json)='object'
   AND length(CAST(payload_json AS BLOB))<=131072),
 payload_hash TEXT NOT NULL CHECK(length(payload_hash)=64 AND payload_hash NOT GLOB '*[^0-9a-f]*'),
 previous_hash TEXT NOT NULL CHECK(length(previous_hash)=64 AND previous_hash NOT GLOB '*[^0-9a-f]*'),
 event_hash TEXT NOT NULL UNIQUE CHECK(length(event_hash)=64 AND event_hash NOT GLOB '*[^0-9a-f]*'),
 event_cursor INTEGER NOT NULL CHECK(event_cursor>=1),
 audit_id TEXT NOT NULL UNIQUE REFERENCES audit_events(id) ON DELETE RESTRICT,
 recorded_at TEXT NOT NULL,
 PRIMARY KEY(workflow_id,revision),
 UNIQUE(project_id,event_cursor),
 FOREIGN KEY(workflow_id,project_id) REFERENCES engineering_a08_workflows(id,project_id) ON DELETE RESTRICT,
 FOREIGN KEY(project_id,event_cursor) REFERENCES project_events(project_id,cursor) ON DELETE RESTRICT
) STRICT;

CREATE TABLE engineering_a08_workflow_claims (
 workflow_id TEXT PRIMARY KEY,
 project_id TEXT NOT NULL,
 request_id TEXT NOT NULL UNIQUE,
 request_hash TEXT NOT NULL CHECK(length(request_hash)=64 AND request_hash NOT GLOB '*[^0-9a-f]*'),
 expected_revision INTEGER NOT NULL CHECK(expected_revision BETWEEN 1 AND 255),
 action TEXT NOT NULL CHECK(action IN ('prepare','verify')),
 group_no INTEGER NOT NULL CHECK(group_no BETWEEN 1 AND 6),
 pid INTEGER NOT NULL CHECK(pid>0),
 recorded_at TEXT NOT NULL,
 FOREIGN KEY(workflow_id,project_id) REFERENCES engineering_a08_workflows(id,project_id) ON DELETE RESTRICT
) STRICT;

CREATE TRIGGER a08_workflow_event_next BEFORE INSERT ON engineering_a08_workflow_events
WHEN NEW.revision<>1+(SELECT coalesce(max(revision),0) FROM engineering_a08_workflow_events WHERE workflow_id=NEW.workflow_id)
 OR NEW.previous_hash<>coalesce(
  (SELECT event_hash FROM engineering_a08_workflow_events WHERE workflow_id=NEW.workflow_id ORDER BY revision DESC LIMIT 1),
  (SELECT scope_hash FROM engineering_a08_workflows WHERE id=NEW.workflow_id))
 OR (NEW.revision=1 AND NOT EXISTS(
   SELECT 1 FROM engineering_a08_workflows WHERE id=NEW.workflow_id AND project_id=NEW.project_id
      AND create_request_id=NEW.request_id AND create_request_hash=NEW.request_hash))
 OR NOT EXISTS(SELECT 1 FROM audit_events WHERE project_id=NEW.project_id AND id=NEW.audit_id)
 OR EXISTS(SELECT 1 FROM engineering_a08_workflow_claims
   WHERE workflow_id=NEW.workflow_id AND (request_id<>NEW.request_id OR request_hash<>NEW.request_hash OR expected_revision<>NEW.revision-1))
BEGIN SELECT RAISE(ABORT,'workflow receipt is not the next exact operation'); END;
CREATE TRIGGER a08_workflow_event_immutable BEFORE UPDATE ON engineering_a08_workflow_events
BEGIN SELECT RAISE(ABORT,'immutable workflow receipt'); END;
CREATE TRIGGER a08_workflow_event_retain BEFORE DELETE ON engineering_a08_workflow_events
BEGIN SELECT RAISE(ABORT,'retain workflow receipt'); END;
CREATE TRIGGER a08_workflow_claim_current BEFORE INSERT ON engineering_a08_workflow_claims
WHEN NEW.expected_revision<>coalesce((SELECT max(revision) FROM engineering_a08_workflow_events WHERE workflow_id=NEW.workflow_id),0)
 OR EXISTS(SELECT 1 FROM engineering_a08_workflow_events WHERE request_id=NEW.request_id)
BEGIN SELECT RAISE(ABORT,'workflow step cannot be reserved for this revision'); END;
CREATE TRIGGER a08_workflow_claim_immutable BEFORE UPDATE ON engineering_a08_workflow_claims
BEGIN SELECT RAISE(ABORT,'immutable workflow claim'); END;
CREATE TRIGGER a08_workflow_claim_retain BEFORE DELETE ON engineering_a08_workflow_claims
WHEN NOT EXISTS(SELECT 1 FROM engineering_a08_workflow_events WHERE workflow_id=OLD.workflow_id
 AND request_id=OLD.request_id AND request_hash=OLD.request_hash AND revision=OLD.expected_revision+1)
BEGIN SELECT RAISE(ABORT,'settle a workflow claim with an exact terminal receipt'); END;
