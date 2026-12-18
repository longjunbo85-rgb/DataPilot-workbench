import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { AuditOutcome, UUID } from '@datapilot/contracts';

export interface AppendAuditInput {
  projectId: UUID | null;
  actorId: string;
  subject: string;
  action: string;
  outcome: AuditOutcome;
  safeMetadata?: Record<string, unknown>;
}

export interface AuditRecord {
  id: UUID;
  cursor: number;
}

const MAX_SAFE_METADATA_BYTES = 8192;

/**
 * 审计事件只追加，不更新、不删除。
 * cursor 使用 AUTOINCREMENT 序列，保证全局单调递增。
 */
export class AuditRepository {
  constructor(private readonly db: DatabaseSync) {}

  append(input: AppendAuditInput): AuditRecord {
    const metadata = input.safeMetadata ?? {};
    const serialized = JSON.stringify(metadata);
    if (Buffer.byteLength(serialized, 'utf8') > MAX_SAFE_METADATA_BYTES) {
      throw new Error(`审计 safeMetadata 超过 ${MAX_SAFE_METADATA_BYTES} 字节限制`);
    }

    const id = randomUUID();
    const result = this.db
      .prepare(
        `INSERT INTO audit_events (id, project_id, actor_id, subject, action, outcome, safe_metadata, occurred_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        input.projectId,
        input.actorId,
        input.subject,
        input.action,
        input.outcome,
        serialized,
        new Date().toISOString()
      );

    return { id, cursor: Number(result.lastInsertRowid) };
  }
}
