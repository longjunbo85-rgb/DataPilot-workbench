-- v2 controlled workbench commands. No changes to model registry v1, grants,
-- task interpretation, or any existing proof decoder.
CREATE TABLE trusted_tool_runs (
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
  run_id TEXT NOT NULL UNIQUE REFERENCES tasks(id) ON DELETE RESTRICT,
  policy_version INTEGER NOT NULL CHECK(policy_version=2),
  private_key TEXT NOT NULL UNIQUE CHECK(length(private_key)=36),
  tool TEXT NOT NULL CHECK(tool IN ('evidence.read','impact.read','metric.group.verify','metric.pair.verify','metric.ratio.verify')),
  call_limit INTEGER NOT NULL CHECK(call_limit IN (0,1)),
  plan_hash TEXT NOT NULL CHECK(length(plan_hash)=64 AND plan_hash NOT GLOB '*[^0-9a-f]*'),
  plan_json TEXT NOT NULL CHECK(json_valid(plan_json) AND length(CAST(plan_json AS BLOB))<=8192),
  PRIMARY KEY(project_id,run_id),
  CHECK(json_extract(plan_json,'$.toolPolicy') IS policy_version
    AND json_extract(plan_json,'$.target.tool') IS tool AND json_extract(plan_json,'$.callLimit') IS call_limit
    AND json_type(plan_json,'$.scopeHash') IS 'text' AND length(json_extract(plan_json,'$.scopeHash'))=64
    AND json_type(plan_json,'$.operationId') IS 'text' AND length(json_extract(plan_json,'$.operationId'))=36
    AND json_type(plan_json,'$.createdAt') IS 'text' AND json_type(plan_json,'$.expiresAt') IS 'text')
) STRICT;

CREATE TABLE trusted_tool_steps (
  project_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK(revision BETWEEN 1 AND 64),
  generation INTEGER NOT NULL CHECK(generation BETWEEN 1 AND revision),
  request_id TEXT NOT NULL CHECK(length(request_id)=36),
  request_hash TEXT NOT NULL CHECK(length(request_hash)=64 AND request_hash NOT GLOB '*[^0-9a-f]*'),
  action TEXT NOT NULL CHECK(action IN ('create','grant','prepare','execute','pause','resume','revoke','stop')),
  state TEXT NOT NULL CHECK(state IN ('planned','authorized','confirmation','completed','blocked','paused','revoked','stopped')),
  calls INTEGER NOT NULL CHECK(calls IN (0,1)),
  nonce TEXT UNIQUE CHECK(length(nonce)=64 AND nonce NOT GLOB '*[^0-9a-f]*'),
  nonce_expires TEXT,
  outcome_json TEXT CHECK(outcome_json IS NULL OR (json_valid(outcome_json) AND length(CAST(outcome_json AS BLOB))<=8192)),
  outcome_hash TEXT CHECK(outcome_hash IS NULL OR (length(outcome_hash)=64 AND outcome_hash NOT GLOB '*[^0-9a-f]*')),
  block TEXT CHECK(block IN ('budget','stale','unavailable','reconcile')),
  occurred_at TEXT NOT NULL,
  audit_id TEXT NOT NULL UNIQUE REFERENCES audit_events(id),
  event_cursor INTEGER NOT NULL,
  PRIMARY KEY(project_id,run_id,revision),
  UNIQUE(project_id,request_id),
  UNIQUE(project_id,event_cursor),
  FOREIGN KEY(project_id,run_id) REFERENCES trusted_tool_runs(project_id,run_id),
  FOREIGN KEY(project_id,event_cursor) REFERENCES project_events(project_id,cursor),
  CHECK((revision=1)=(action='create')),
  CHECK((state='confirmation')=(nonce IS NOT NULL) AND (nonce IS NULL)=(nonce_expires IS NULL)),
  CHECK((state='completed')=(outcome_json IS NOT NULL) AND (outcome_hash IS NULL)=(outcome_json IS NULL)),
  CHECK((state='blocked')=(block IS NOT NULL)),
  CHECK(action='execute' OR calls=0),
  CHECK(state<>'completed' OR calls=1)
) STRICT, WITHOUT ROWID;

CREATE TRIGGER trusted_tool_plan_scope BEFORE INSERT ON trusted_tool_runs
WHEN NOT EXISTS (
  SELECT 1 FROM tasks t JOIN projects p ON p.id=t.project_id
  WHERE t.project_id=NEW.project_id AND t.id=NEW.run_id AND t.type='agent.trusted.tools.v2'
    AND t.state='draft' AND t.expected_version=0 AND p.status='active'
)
BEGIN SELECT RAISE(ABORT,'trusted v2 requires a new exactly scoped task'); END;

CREATE TRIGGER trusted_tool_plan_immutable BEFORE UPDATE ON trusted_tool_runs
BEGIN SELECT RAISE(ABORT,'immutable trusted v2 plan'); END;
CREATE TRIGGER trusted_tool_plan_no_delete BEFORE DELETE ON trusted_tool_runs
BEGIN SELECT RAISE(ABORT,'immutable trusted v2 plan'); END;
CREATE TRIGGER trusted_tool_step_immutable BEFORE UPDATE ON trusted_tool_steps
BEGIN SELECT RAISE(ABORT,'immutable trusted v2 history'); END;
CREATE TRIGGER trusted_tool_step_no_delete BEFORE DELETE ON trusted_tool_steps
BEGIN SELECT RAISE(ABORT,'immutable trusted v2 history'); END;

CREATE TRIGGER trusted_tool_task_identity BEFORE UPDATE OF id,project_id,type ON tasks
WHEN (NEW.id<>OLD.id OR NEW.project_id<>OLD.project_id OR NEW.type<>OLD.type)
  AND EXISTS(SELECT 1 FROM trusted_tool_runs p WHERE p.project_id=OLD.project_id AND p.run_id=OLD.id)
BEGIN SELECT RAISE(ABORT,'immutable trusted v2 task identity'); END;

CREATE TRIGGER trusted_tool_step_scope BEFORE INSERT ON trusted_tool_steps
WHEN NOT EXISTS (
  SELECT 1 FROM tasks t
  JOIN projects p ON p.id=t.project_id
  JOIN trusted_tool_runs r ON r.project_id=t.project_id AND r.run_id=t.id
  JOIN audit_events a ON a.project_id=t.project_id AND a.id=NEW.audit_id
  JOIN project_events e ON e.project_id=t.project_id AND e.task_id=t.id AND e.cursor=NEW.event_cursor
  LEFT JOIN trusted_tool_steps s ON s.project_id=t.project_id AND s.run_id=t.id AND s.revision=t.expected_version
  WHERE t.project_id=NEW.project_id AND t.id=NEW.run_id AND t.type='agent.trusted.tools.v2'
  AND t.expected_version=NEW.revision-1 AND NEW.calls<=r.call_limit AND p.status='active'
  AND a.subject='trusted-tool:'||NEW.run_id AND a.actor_id='local-user'
  AND a.action='agent.trusted.v2.'||NEW.action AND e.type=a.action AND e.occurred_at=NEW.occurred_at
  AND a.outcome=(CASE NEW.state WHEN 'blocked' THEN (CASE NEW.block WHEN 'reconcile' THEN 'failure' ELSE 'denied' END) ELSE 'success' END)
  AND json_extract(a.safe_metadata,'$.requestId') IS NEW.request_id
  AND json_extract(a.safe_metadata,'$.planHash') IS r.plan_hash
  AND json_extract(a.safe_metadata,'$.revision') IS NEW.revision
  AND json_extract(e.safe_payload,'$.requestId') IS NEW.request_id
  AND json_extract(e.safe_payload,'$.revision') IS NEW.revision
  AND json_extract(e.safe_payload,'$.planHash') IS r.plan_hash
  AND (
    (NEW.action='create' AND s.revision IS NULL AND t.expected_version=0 AND t.state='draft'
      AND NEW.state='planned' AND NEW.generation=1)
    OR (s.revision IS NOT NULL AND s.state NOT IN ('completed','blocked','stopped')
      AND NEW.generation=s.generation+(CASE WHEN NEW.action IN ('pause','resume','revoke','stop') THEN 1 ELSE 0 END)
      AND t.state=CASE s.state
        WHEN 'planned' THEN 'draft' WHEN 'authorized' THEN 'queued' WHEN 'confirmation' THEN 'approval'
        WHEN 'paused' THEN 'paused' WHEN 'revoked' THEN 'paused' END
      AND ((NEW.action='grant' AND s.state IN ('planned','revoked') AND NEW.state='authorized')
        OR (NEW.action='prepare' AND s.state='authorized' AND NEW.state='confirmation')
        OR (NEW.action='execute' AND s.state='confirmation' AND NEW.state IN ('completed','blocked')
          AND s.nonce_expires>NEW.occurred_at AND json_extract(r.plan_json,'$.expiresAt')>NEW.occurred_at)
        OR (NEW.action='pause' AND s.state IN ('authorized','confirmation') AND NEW.state='paused')
        OR (NEW.action='resume' AND s.state='paused' AND NEW.state='planned')
        OR (NEW.action='revoke' AND s.state IN ('authorized','confirmation','paused') AND NEW.state='revoked')
        OR (NEW.action='stop' AND NEW.state='stopped'))))
)
BEGIN SELECT RAISE(ABORT,'invalid trusted v2 transition or scope'); END;

-- Never let a new tool run be treated as a provider request, even offline.
CREATE TRIGGER trusted_tool_no_provider_budget BEFORE INSERT ON agent_provider_budgets
WHEN EXISTS(SELECT 1 FROM tasks WHERE project_id=NEW.project_id AND id=NEW.run_id AND type='agent.trusted.tools.v2')
BEGIN SELECT RAISE(ABORT,'trusted v2 tools have no provider budget'); END;
CREATE TRIGGER trusted_tool_no_provider_calls BEFORE INSERT ON agent_provider_calls
WHEN EXISTS(SELECT 1 FROM tasks WHERE project_id=NEW.project_id AND id=NEW.run_id AND type='agent.trusted.tools.v2')
BEGIN SELECT RAISE(ABORT,'trusted v2 tools have no provider dispatch'); END;

-- An explicit successful same-source repair may seal a compact paired proof.
-- Asking, browsing or reopening proofs never inserts this table or original data.
CREATE TABLE trusted_metric_repair_receipts (
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
  id TEXT NOT NULL,
  scope_hash TEXT NOT NULL CHECK(length(scope_hash)=64 AND scope_hash NOT GLOB '*[^0-9a-f]*'),
  before_fingerprint TEXT NOT NULL CHECK(length(before_fingerprint)=64 AND before_fingerprint NOT GLOB '*[^0-9a-f]*'),
  after_fingerprint TEXT NOT NULL CHECK(length(after_fingerprint)=64 AND after_fingerprint NOT GLOB '*[^0-9a-f]*'),
  body_sha256 TEXT NOT NULL CHECK(length(body_sha256)=64 AND body_sha256 NOT GLOB '*[^0-9a-f]*'),
  body_bytes INTEGER NOT NULL CHECK(body_bytes BETWEEN 1 AND 6291456 AND body_bytes=length(CAST(body_json AS BLOB))),
  body_json TEXT NOT NULL CHECK(json_valid(body_json)),
  summary_json TEXT NOT NULL CHECK(json_valid(summary_json) AND length(CAST(summary_json AS BLOB))<=16384),
  summary_sha256 TEXT NOT NULL CHECK(length(summary_sha256)=64 AND summary_sha256 NOT GLOB '*[^0-9a-f]*'),
  recorded_at TEXT NOT NULL,
  PRIMARY KEY(project_id,id),
  UNIQUE(project_id,scope_hash,before_fingerprint,after_fingerprint),
  CHECK(json_extract(body_json,'$.format') IS 'datapilot.trusted-repair.v1' AND
        json_extract(body_json,'$.projectId') IS project_id AND json_extract(body_json,'$.scopeHash') IS scope_hash AND
        json_extract(body_json,'$.beforeFingerprint') IS before_fingerprint AND json_extract(body_json,'$.afterFingerprint') IS after_fingerprint AND
        json_extract(summary_json,'$.id') IS id AND json_extract(summary_json,'$.sha256') IS body_sha256 AND
        json_extract(summary_json,'$.confirmedAt') IS recorded_at)
) STRICT;
CREATE INDEX idx_trusted_metric_repair_latest ON trusted_metric_repair_receipts(project_id,recorded_at DESC,id);
CREATE TRIGGER trusted_repair_no_update BEFORE UPDATE ON trusted_metric_repair_receipts
BEGIN SELECT RAISE(ABORT,'immutable paired repair receipt'); END;
CREATE TRIGGER trusted_repair_no_delete BEFORE DELETE ON trusted_metric_repair_receipts
BEGIN SELECT RAISE(ABORT,'retain paired repair receipt'); END;
