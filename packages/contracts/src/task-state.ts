export const TASK_STATES = [
  'draft',
  'queued',
  'running',
  'paused',
  'cancel_requested',
  'cancelled',
  'reconcile',
  'validating',
  'verified',
  'blocked',
  'approval',
  'published',
  'stale',
  'failed'
] as const;

export type TaskState = (typeof TASK_STATES)[number];

/**
 * 与架构文档 §6 状态机一致。未列出的迁移一律视为非法，不得由 UI 或工具自行放行。
 */
export const TASK_STATE_TRANSITIONS: Record<TaskState, readonly TaskState[]> = {
  draft: ['queued'],
  queued: ['running', 'blocked'],
  running: ['paused', 'cancel_requested', 'reconcile', 'validating', 'failed'],
  paused: ['queued'],
  cancel_requested: ['cancelled', 'reconcile'],
  cancelled: [],
  reconcile: ['paused', 'validating'],
  validating: ['verified', 'blocked'],
  verified: ['approval', 'published', 'stale'],
  blocked: ['queued'],
  approval: ['published', 'stale'],
  published: [],
  stale: ['draft'],
  failed: ['queued']
};

export const TERMINAL_TASK_STATES: readonly TaskState[] = ['cancelled', 'published'];

export function canTransitionTask(from: TaskState, to: TaskState): boolean {
  return TASK_STATE_TRANSITIONS[from].includes(to);
}

export function isTerminalTaskState(state: TaskState): boolean {
  return TERMINAL_TASK_STATES.includes(state);
}

export const TASK_STATE_LABELS: Record<TaskState, string> = {
  draft: '草稿',
  queued: '排队中',
  running: '执行中',
  paused: '已暂停',
  cancel_requested: '取消请求中',
  cancelled: '已取消',
  reconcile: '待对账',
  validating: '验收中',
  verified: '已验收',
  blocked: '受阻',
  approval: '待签认',
  published: '已发布',
  stale: '已过期',
  failed: '失败'
};
