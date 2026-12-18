import type { UUID } from './ids.js';

export type ToolRiskLevel = 'read' | 'write' | 'publish';
export type ToolOutcome = 'succeeded' | 'blocked' | 'failed' | 'cancelled' | 'unknown';

/**
 * 工具请求契约（架构 §5）。
 * 工具只能由服务端在授权、版本与幂等键校验后派发；客户端不能直接指定执行器。
 */
export interface ToolInvocationRequest {
  toolId: string;
  projectId: UUID;
  taskId: UUID;
  expectedRevision: number;
  idempotencyKey: string;
  args: Record<string, unknown>;
}

export interface ToolUsage {
  inputTokens: number | null;
  outputTokens: number | null;
  /** 金额使用十进制字符串，避免浮点误差；未知时保持 null。 */
  estimatedCost: string | null;
  currency: string | null;
}

export interface ToolInvocationResult {
  toolId: string;
  projectId: UUID;
  taskId: UUID;
  attemptId: UUID;
  outcome: ToolOutcome;
  artifactRefs: UUID[];
  checkpoint: string | null;
  receipt: string | null;
  usage: ToolUsage | null;
  /** 已脱敏的执行摘要，不包含原始数据行或凭据。 */
  safeLog: string[];
}

export interface ToolDefinition {
  toolId: string;
  version: number;
  riskLevel: ToolRiskLevel;
  inputSchemaRef: string;
  outputSchemaRef: string;
  idempotency: 'required' | 'optional';
  supportsCancel: boolean;
  maxDurationMs: number | null;
}
