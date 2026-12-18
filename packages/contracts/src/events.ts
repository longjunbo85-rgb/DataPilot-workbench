import type { IsoUtcDateTime, UUID } from './ids.js';

/**
 * 项目内单调递增的事件游标。客户端断线后按最后 cursor 续读；
 * 服务端按 cursor 升序返回，游标只能前进，不能重排。
 */
export interface TaskEvent {
  cursor: number;
  projectId: UUID;
  taskId: UUID | null;
  type: string;
  occurredAt: IsoUtcDateTime;
  safePayload: Record<string, unknown>;
}

export interface ProjectEventCursor {
  projectId: UUID;
  cursor: number;
}

export interface EventPageQuery {
  after?: number;
  limit?: number;
}
