-- Standalone simulation ledger only, not a workspace migration. The ledger itself is the budget,
-- so there is no second counter that can drift during cancellation/restart.
CREATE TABLE agent_provider_budgets (
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
  run_id TEXT NOT NULL,
  token_limit INTEGER NOT NULL CHECK(token_limit BETWEEN 0 AND 1000000),
  call_limit INTEGER NOT NULL CHECK(call_limit BETWEEN 0 AND 100),
  PRIMARY KEY(project_id,run_id)
) STRICT;
CREATE TABLE agent_provider_calls (
  project_id TEXT NOT NULL, run_id TEXT NOT NULL, request_id TEXT NOT NULL,
  request_hash TEXT NOT NULL CHECK(length(request_hash)=64),
  provider TEXT NOT NULL CHECK(provider IN ('local','openai-compatible','deepseek','ollama')),
  evidence TEXT NOT NULL CHECK(evidence IN ('local','simulated') AND (evidence='local')=(provider='local')),
  state TEXT NOT NULL CHECK(state IN ('blocked','reserved','succeeded','failed')),
  tool TEXT CHECK(tool IN ('project.counts','metric.verify')),
  reason TEXT,
  reserved_tokens INTEGER NOT NULL CHECK(reserved_tokens BETWEEN 0 AND 1120),
  charged_tokens INTEGER NOT NULL CHECK(charged_tokens>=0),
  reported_tokens INTEGER CHECK(reported_tokens>=0),
  accounting TEXT NOT NULL CHECK(accounting IN ('none','reserved','measured','conservative','overrun')),
  started_at INTEGER NOT NULL, deadline_at INTEGER NOT NULL, finished_at INTEGER,
  PRIMARY KEY(project_id,request_id),
  FOREIGN KEY(project_id,run_id) REFERENCES agent_provider_budgets(project_id,run_id),
  CHECK((state='succeeded')=(tool IS NOT NULL) AND (state='succeeded')=(reason IS NULL)),
  CHECK((state='reserved')=(finished_at IS NULL) AND (state='reserved')=(accounting='reserved')),
  CHECK(state NOT IN ('blocked','reserved') OR charged_tokens=0),
  CHECK((state='blocked' OR provider='local')=(reserved_tokens=0)),
  CHECK(provider<>'local' OR (charged_tokens=0 AND reported_tokens IS NULL)),
  CHECK(accounting<>'conservative' OR charged_tokens=reserved_tokens),
  CHECK(accounting<>'measured' OR (reported_tokens IS NOT NULL AND reported_tokens=charged_tokens AND charged_tokens<=reserved_tokens)),
  CHECK(accounting<>'overrun' OR charged_tokens>=reserved_tokens)
) STRICT;
CREATE INDEX idx_agent_provider_run ON agent_provider_calls(project_id,run_id,started_at);
CREATE TRIGGER agent_provider_immutable_budget BEFORE UPDATE ON agent_provider_budgets
BEGIN SELECT RAISE(ABORT,'immutable provider allowance'); END;
CREATE TRIGGER agent_provider_no_refund BEFORE DELETE ON agent_provider_calls
BEGIN SELECT RAISE(ABORT,'immutable provider ledger'); END;
CREATE TRIGGER agent_provider_terminal BEFORE UPDATE ON agent_provider_calls
WHEN OLD.state<>'reserved' OR NEW.state NOT IN ('succeeded','failed') OR
     OLD.project_id<>NEW.project_id OR OLD.run_id<>NEW.run_id OR OLD.request_id<>NEW.request_id OR
     OLD.request_hash<>NEW.request_hash OR OLD.provider<>NEW.provider OR OLD.evidence<>NEW.evidence OR
     OLD.reserved_tokens<>NEW.reserved_tokens OR OLD.started_at<>NEW.started_at OR OLD.deadline_at<>NEW.deadline_at
BEGIN SELECT RAISE(ABORT,'provider reservation already settled'); END;
