import type { DatabaseSync } from 'node:sqlite';
import type { ProjectBackup } from '@datapilot/contracts';

interface ProjectBackupRow {
  id: string;
  project_id: string;
  file_name: string;
  format_version: number;
  project_revision: number;
  size_bytes: number;
  sha256: string;
  created_at: string;
  created_by: string;
}

function mapBackup(row: ProjectBackupRow): ProjectBackup {
  return {
    id: row.id,
    projectId: row.project_id,
    fileName: row.file_name,
    formatVersion: row.format_version,
    projectRevision: row.project_revision,
    sizeBytes: row.size_bytes,
    sha256: row.sha256,
    createdAt: row.created_at,
    createdBy: row.created_by
  };
}

export class ProjectBackupRepository {
  constructor(private readonly db: DatabaseSync) {}

  list(projectId: string): ProjectBackup[] {
    const rows = this.db
      .prepare(
        `SELECT id, project_id, file_name, format_version, project_revision, size_bytes,
                sha256, created_at, created_by
         FROM project_backups
         WHERE project_id = ?
         ORDER BY created_at DESC, id DESC`
      )
      .all(projectId) as unknown as ProjectBackupRow[];
    return rows.map(mapBackup);
  }

  findById(projectId: string, backupId: string): ProjectBackup | null {
    const row = this.db
      .prepare(
        `SELECT id, project_id, file_name, format_version, project_revision, size_bytes,
                sha256, created_at, created_by
         FROM project_backups
         WHERE project_id = ? AND id = ?`
      )
      .get(projectId, backupId) as ProjectBackupRow | undefined;
    return row ? mapBackup(row) : null;
  }

  insert(backup: ProjectBackup): void {
    this.db
      .prepare(
        `INSERT INTO project_backups
           (id, project_id, file_name, format_version, project_revision, size_bytes, sha256,
            created_at, created_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        backup.id,
        backup.projectId,
        backup.fileName,
        backup.formatVersion,
        backup.projectRevision,
        backup.sizeBytes,
        backup.sha256,
        backup.createdAt,
        backup.createdBy
      );
  }
}
