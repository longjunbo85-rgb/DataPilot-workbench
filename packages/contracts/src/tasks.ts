import type { IsoUtcDateTime, UUID } from './ids.js';
import type { TaskState } from './task-state.js';

export const TASK_TYPES = [
  'project.create',
  'asset.import',
  'quality.run',
  'sql.pilot',
  'metric.verify',
  'workflow.run',
  'agent.run'
] as const;

export type TaskType = (typeof TASK_TYPES)[number] | (string & {});

export interface Task {
  id: UUID;
  projectId: UUID;
  type: TaskType;
  state: TaskState;
  /** 乐观并发版本；提交动作时必须携带并匹配。 */
  expectedVersion: number;
  idempotencyKey: string;
  priority: number;
  createdAt: IsoUtcDateTime;
  updatedAt: IsoUtcDateTime;
}

export interface TaskAttempt {
  id: UUID;
  taskId: UUID;
  /** 同一任务内从 1 单调递增。 */
  number: number;
  leaseOwner: string | null;
  leaseExpiresAt: IsoUtcDateTime | null;
  checkpoint: string | null;
  receipt: string | null;
  startedAt: IsoUtcDateTime | null;
  endedAt: IsoUtcDateTime | null;
  exitCode: number | null;
  errorCode: string | null;
}

export interface TaskDependency {
  taskId: UUID;
  upstreamTaskId: UUID;
  inputRef: string;
}
