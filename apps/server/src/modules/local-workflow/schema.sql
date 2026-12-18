-- T9: immutable, project-scoped local workflow plans. There is no implicit
-- scheduler, external connection descriptor, publication or arbitrary command.
CREATE TABLE local_workflow_definitions (
  project_id TEXT NOT NULL REFERENCES projects(id),
  workflow_id TEXT NOT NULL UNIQUE,
  template TEXT NOT NULL CHECK(template='metric-check-v1'),
  definition_id TEXT NOT NULL,
  metric_revision INTEGER NOT NULL,
  definition_hash TEXT NOT NULL,
  expected_fingerprint TEXT NOT NULL,
  nodes_json TEXT NOT NULL CHECK(json_valid(nodes_json) AND json_array_length(nodes_json)=3 AND length(nodes_json)<=512),
  plan_hash TEXT NOT NULL CHECK(length(plan_hash)=64),
  created_at TEXT NOT NULL,
  PRIMARY KEY(project_id,workflow_id),
  UNIQUE(project_id,plan_hash),
  FOREIGN KEY(project_id,definition_id,metric_revision,definition_hash,expected_fingerprint)
    REFERENCES metric_registry_definitions(project_id,definition_id,revision,definition_hash,expected_fingerprint)
) STRICT;
CREATE INDEX idx_local_workflow_list ON local_workflow_definitions(project_id,created_at DESC,workflow_id);

CREATE TABLE local_workflow_runs (
  project_id TEXT NOT NULL,
  workflow_id TEXT NOT NULL,
  run_id TEXT NOT NULL UNIQUE REFERENCES tasks(id),
  PRIMARY KEY(project_id,run_id),
  UNIQUE(project_id,workflow_id,run_id),
  FOREIGN KEY(project_id,workflow_id) REFERENCES local_workflow_definitions(project_id,workflow_id)
) STRICT;
CREATE TRIGGER local_workflow_task_guard BEFORE INSERT ON local_workflow_runs
WHEN NOT EXISTS (SELECT 1 FROM tasks WHERE project_id=NEW.project_id AND id=NEW.run_id
  AND type='workflow.local.read.v1' AND state='draft' AND expected_version=0)
BEGIN SELECT RAISE(ABORT,'wrong workflow task'); END;

-- One durable idempotency key and one audit/event pair per command. Each
-- downstream attempt pins the exact successful upstream receipt, not a label.
CREATE TABLE local_workflow_receipts (
  project_id TEXT NOT NULL,
  workflow_id TEXT NOT NULL,
  run_id TEXT,
  request_id TEXT NOT NULL,
  request_hash TEXT NOT NULL CHECK(length(request_hash)=64),
  revision INTEGER NOT NULL CHECK(revision BETWEEN 0 AND 65),
  kind TEXT NOT NULL CHECK(kind IN ('saved','expanded','executed','waiting','blocked','stopped')),
  tool TEXT CHECK(tool IN ('project.counts','metric.verify','reference.summary')),
  reason TEXT CHECK(reason IN ('resource','unavailable','stale','mismatch','teaching-only','bad-input')),
  result_json TEXT CHECK(result_json IS NULL OR (json_valid(result_json) AND length(result_json)<=768)),
  basis_json TEXT CHECK(basis_json IS NULL OR (json_valid(basis_json) AND length(basis_json)<=512)),
  gate_json TEXT CHECK(gate_json IS NULL OR (json_valid(gate_json) AND length(gate_json)<=768)),
  dependency_hash TEXT,
  receipt_hash TEXT NOT NULL CHECK(length(receipt_hash)=64),
  event_cursor INTEGER NOT NULL,
  audit_id TEXT NOT NULL UNIQUE REFERENCES audit_events(id),
  occurred_at TEXT NOT NULL,
  PRIMARY KEY(project_id,request_id),
  UNIQUE(project_id,event_cursor),
  UNIQUE(project_id,run_id,revision),
  UNIQUE(project_id,run_id,receipt_hash),
  FOREIGN KEY(project_id,event_cursor) REFERENCES project_events(project_id,cursor),
  FOREIGN KEY(project_id,workflow_id) REFERENCES local_workflow_definitions(project_id,workflow_id),
  FOREIGN KEY(project_id,workflow_id,run_id) REFERENCES local_workflow_runs(project_id,workflow_id,run_id),
  FOREIGN KEY(project_id,run_id,dependency_hash) REFERENCES local_workflow_receipts(project_id,run_id,receipt_hash),
  CHECK((kind='saved')=(run_id IS NULL) AND (kind='saved')=(revision=0) AND (kind='expanded')=(revision=1)),
  CHECK((kind IN ('executed','waiting','blocked'))=(tool IS NOT NULL)),
  CHECK((tool IS NULL)=(gate_json IS NULL)),
  CHECK((tool IS 'metric.verify' OR tool IS 'reference.summary')=(dependency_hash IS NOT NULL)),
  CHECK((kind='waiting')=(reason IS 'resource') AND (kind IN ('waiting','blocked'))=(reason IS NOT NULL)),
  CHECK(kind='blocked' OR (kind='executed')=(result_json IS NOT NULL)),
  CHECK((kind='executed' AND tool IS 'metric.verify')=(basis_json IS NOT NULL)),
  CHECK(tool IS NULL OR (json_extract(gate_json,'$.tool') IS tool AND
    (kind='waiting' OR (json_extract(gate_json,'$.allowed') IS 1 AND
    json_extract(gate_json,'$.source') IS 'local' AND json_extract(gate_json,'$.state') IS 'fresh'))))
) STRICT;
CREATE UNIQUE INDEX idx_local_workflow_once ON local_workflow_receipts(project_id,run_id,tool)
  WHERE kind IN ('executed','blocked');
CREATE TRIGGER local_workflow_dependencies BEFORE INSERT ON local_workflow_receipts
WHEN NEW.dependency_hash IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM local_workflow_receipts r WHERE r.project_id=NEW.project_id AND r.run_id=NEW.run_id
    AND r.receipt_hash=NEW.dependency_hash AND r.kind='executed' AND r.revision<NEW.revision
    AND r.tool=CASE NEW.tool WHEN 'metric.verify' THEN 'project.counts' WHEN 'reference.summary' THEN 'metric.verify' END)
BEGIN SELECT RAISE(ABORT,'missing committed workflow dependency'); END;
CREATE TRIGGER local_workflow_plan_no_update BEFORE UPDATE ON local_workflow_definitions
BEGIN SELECT RAISE(ABORT,'immutable workflow definition'); END;
CREATE TRIGGER local_workflow_plan_no_delete BEFORE DELETE ON local_workflow_definitions
BEGIN SELECT RAISE(ABORT,'immutable workflow definition'); END;
CREATE TRIGGER local_workflow_run_no_update BEFORE UPDATE ON local_workflow_runs
BEGIN SELECT RAISE(ABORT,'immutable workflow expansion'); END;
CREATE TRIGGER local_workflow_run_no_delete BEFORE DELETE ON local_workflow_runs
BEGIN SELECT RAISE(ABORT,'immutable workflow expansion'); END;
CREATE TRIGGER local_workflow_receipt_no_update BEFORE UPDATE ON local_workflow_receipts
BEGIN SELECT RAISE(ABORT,'immutable workflow receipt'); END;
CREATE TRIGGER local_workflow_receipt_no_delete BEFORE DELETE ON local_workflow_receipts
BEGIN SELECT RAISE(ABORT,'immutable workflow receipt'); END;
