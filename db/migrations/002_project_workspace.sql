-- T1 多项目工作区扩展。
-- 所有新增列均有默认值或可为空，兼容 T0 已存在的 projects 记录，不要求删除数据库。

ALTER TABLE projects ADD COLUMN description TEXT;
ALTER TABLE projects ADD COLUMN template_id TEXT NOT NULL DEFAULT 'blank';
ALTER TABLE projects ADD COLUMN template_version INTEGER NOT NULL DEFAULT 1;
ALTER TABLE projects ADD COLUMN project_type TEXT NOT NULL DEFAULT 'blank';
ALTER TABLE projects ADD COLUMN layers TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(layers));
ALTER TABLE projects ADD COLUMN config TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(config));
ALTER TABLE projects ADD COLUMN directory_name TEXT NOT NULL DEFAULT '';
ALTER TABLE projects ADD COLUMN last_opened_at TEXT;
ALTER TABLE projects ADD COLUMN archived_at TEXT;
ALTER TABLE projects ADD COLUMN restore_source_sha256 TEXT CHECK (
  restore_source_sha256 IS NULL OR length(restore_source_sha256) = 64
);
ALTER TABLE projects ADD COLUMN restore_source_backup_id TEXT;

UPDATE projects
SET directory_name = 'project-' || id
WHERE directory_name = '';

CREATE UNIQUE INDEX idx_projects_directory ON projects (directory_name);
CREATE INDEX idx_projects_workspace_status ON projects (workspace_id, status);
CREATE INDEX idx_projects_last_opened ON projects (last_opened_at);

CREATE TABLE project_backups (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  file_name TEXT NOT NULL,
  format_version INTEGER NOT NULL CHECK (format_version >= 1),
  project_revision INTEGER NOT NULL CHECK (project_revision >= 1),
  size_bytes INTEGER NOT NULL CHECK (size_bytes >= 0),
  sha256 TEXT NOT NULL CHECK (length(sha256) = 64),
  created_at TEXT NOT NULL,
  created_by TEXT NOT NULL,
  FOREIGN KEY (project_id) REFERENCES projects (id) ON DELETE RESTRICT
) STRICT;

CREATE INDEX idx_project_backups_project_created
  ON project_backups (project_id, created_at DESC);
