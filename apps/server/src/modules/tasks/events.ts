import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { TaskEvent, UUID } from '@datapilot/contracts';
import { queryProjectActivity, type ProjectActivityQuery } from '../projects/activity.js';

export interface AppendEventInput {
  projectId: UUID;
  taskId: UUID | null;
  type: string;
  safePayload?: Record<string, unknown>;
}

export interface EventPage {
  items: TaskEvent[];
  nextCursor: number | null;
}

interface EventRow {
  cursor: number;
  project_id: string;
  task_id: string | null;
  type: string;
  occurred_at: string;
  safe_payload: string;
}

const MAX_SAFE_PAYLOAD_BYTES = 8192;

function mapEvent(row: EventRow): TaskEvent {
  return {
    cursor: row.cursor,
    projectId: row.project_id,
    taskId: row.task_id,
    type: row.type,
    occurredAt: row.occurred_at,
    safePayload: JSON.parse(row.safe_payload) as Record<string, unknown>
  };
}

/** 项目事件游标存储。append 必须在调用方事务内执行，保证与业务写入原子提交。 */
export class TaskEventRepository {
  constructor(private readonly db: DatabaseSync) {}

  append(input: AppendEventInput): TaskEvent {
    const safePayload = input.safePayload ?? {};
    const serialized = JSON.stringify(safePayload);
    if (Buffer.byteLength(serialized, 'utf8') > MAX_SAFE_PAYLOAD_BYTES) {
      throw new Error(`事件 safePayload 超过 ${MAX_SAFE_PAYLOAD_BYTES} 字节限制`);
    }

    const row = this.db
      .prepare(
        'SELECT COALESCE(MAX(cursor), 0) + 1 AS next_cursor FROM project_events WHERE project_id = ?'
      )
      .get(input.projectId) as { next_cursor: number };

    const event: TaskEvent = {
      cursor: row.next_cursor,
      projectId: input.projectId,
      taskId: input.taskId,
      type: input.type,
      occurredAt: new Date().toISOString(),
      safePayload
    };

    this.db
      .prepare(
        `INSERT INTO project_events (project_id, cursor, id, task_id, type, occurred_at, safe_payload)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        event.projectId,
        event.cursor,
        randomUUID(),
        event.taskId,
        event.type,
        event.occurredAt,
        serialized
      );

    return event;
  }

  /** Tail snapshot for the dashboard. Fetch only the last N from the project
   * cursor index; keep the same ascending order as the incremental feed. */
  recent(projectId: UUID, limit: number): EventPage {
    const rows = this.db.prepare(
      `SELECT project_id, cursor, task_id, type, occurred_at, safe_payload
       FROM project_events WHERE project_id = ?
       ORDER BY cursor DESC LIMIT ?`
    ).all(projectId, limit) as unknown as EventRow[];
    return { items: rows.reverse().map(mapEvent), nextCursor: null };
  }

  activity(projectId:UUID,query:ProjectActivityQuery) {
    return queryProjectActivity(this.db,projectId,query);
  }

  list(projectId: UUID, after: number, limit: number): EventPage {
    const rows = this.db
      .prepare(
        `SELECT cursor, project_id, task_id, type, occurred_at, safe_payload
         FROM project_events
         WHERE project_id = ? AND cursor > ?
         ORDER BY cursor ASC
         LIMIT ?`
      )
      .all(projectId, after, limit + 1) as unknown as EventRow[];

    const hasMore = rows.length > limit;
    const visible = hasMore ? rows.slice(0, limit) : rows;
    const last = visible.at(-1);

    return {
      items: visible.map(mapEvent),
      nextCursor: hasMore && last ? last.cursor : null
    };
  }
}
