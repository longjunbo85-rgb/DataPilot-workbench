-- T0 初始化迁移：仅创建本阶段已定义生命周期的核心对象。
-- 资产版本、规则、质量批次、指标、工作流等表在对应阶段按生命周期增量迁移。

CREATE TABLE projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
  workspace_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
  idempotency_key TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (workspace_id, name),
  UNIQUE (idempotency_key)
) STRICT;

CREATE INDEX idx_projects_created ON projects (created_at, id);
CREATE INDEX idx_projects_status ON projects (status);

CREATE TABLE tasks (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  type TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'draft' CHECK (
    state IN (
      'draft', 'queued', 'running', 'paused', 'cancel_requested', 'cancelled',
      'reconcile', 'validating', 'verified', 'blocked', 'approval', 'published',
      'stale', 'failed'
    )
  ),
  expected_version INTEGER NOT NULL DEFAULT 0 CHECK (expected_version >= 0),
  idempotency_key TEXT NOT NULL,
  priority INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (project_id, idempotency_key),
  FOREIGN KEY (project_id) REFERENCES projects (id) ON DELETE RESTRICT
) STRICT;

CREATE INDEX idx_tasks_project_state ON tasks (project_id, state, priority);
CREATE INDEX idx_tasks_created ON tasks (created_at);

CREATE TABLE project_events (
  project_id TEXT NOT NULL,
  cursor INTEGER NOT NULL CHECK (cursor >= 1),
  id TEXT NOT NULL UNIQUE,
  task_id TEXT,
  type TEXT NOT NULL,
  occurred_at TEXT NOT NULL,
  safe_payload TEXT NOT NULL CHECK (json_valid(safe_payload)),
  PRIMARY KEY (project_id, cursor),
  FOREIGN KEY (project_id) REFERENCES projects (id) ON DELETE CASCADE,
  FOREIGN KEY (task_id) REFERENCES tasks (id) ON DELETE SET NULL
) STRICT;

CREATE INDEX idx_project_events_occurred ON project_events (project_id, occurred_at);

CREATE TABLE permission_grants (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  scope TEXT NOT NULL CHECK (scope IN ('read', 'self_approve', 'full')),
  actions TEXT NOT NULL CHECK (json_valid(actions)),
  target_ref TEXT,
  granted_at TEXT NOT NULL,
  expires_at TEXT,
  revoked_at TEXT,
  FOREIGN KEY (project_id) REFERENCES projects (id) ON DELETE RESTRICT
) STRICT;

CREATE INDEX idx_permission_grants_project ON permission_grants (project_id, actor_id);
CREATE INDEX idx_permission_grants_expiry ON permission_grants (expires_at);

CREATE TABLE audit_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  project_id TEXT,
  actor_id TEXT NOT NULL,
  subject TEXT NOT NULL,
  action TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('success', 'failure', 'denied')),
  safe_metadata TEXT NOT NULL CHECK (json_valid(safe_metadata)),
  occurred_at TEXT NOT NULL,
  FOREIGN KEY (project_id) REFERENCES projects (id) ON DELETE SET NULL
) STRICT;

CREATE INDEX idx_audit_project_seq ON audit_events (project_id, seq);
CREATE INDEX idx_audit_occurred ON audit_events (occurred_at);

CREATE TABLE evidence_records (
  id TEXT PRIMARY KEY,
  project_id TEXT,
  stage TEXT NOT NULL,
  kind TEXT NOT NULL,
  uri TEXT NOT NULL,
  sha256 TEXT NOT NULL CHECK (length(sha256) = 64),
  size_bytes INTEGER NOT NULL CHECK (size_bytes >= 0),
  redaction TEXT NOT NULL CHECK (redaction IN ('none', 'partial', 'full')),
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  FOREIGN KEY (project_id) REFERENCES projects (id) ON DELETE SET NULL
) STRICT;

CREATE INDEX idx_evidence_project_stage ON evidence_records (project_id, stage);
