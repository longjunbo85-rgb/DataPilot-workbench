import type { IsoUtcDateTime, Sha256Hex, UUID } from './ids.js';
import type { StageId } from './version.js';

export type EvidenceKind =
  | 'screenshot'
  | 'test-log'
  | 'report'
  | 'manifest'
  | 'run-record'
  | 'other';

export type RedactionLevel = 'none' | 'partial' | 'full';

/**
 * 证据元数据只描述证据的位置与指纹，不复制原始数据。
 * 导出前必须按 redaction 级别复核路径、凭据与业务明细。
 */
export interface EvidenceMetadata {
  id: UUID;
  projectId: UUID | null;
  stage: StageId;
  kind: EvidenceKind;
  uri: string;
  sha256: Sha256Hex;
  sizeBytes: number;
  redaction: RedactionLevel;
  createdBy: string;
  createdAt: IsoUtcDateTime;
}

export interface AcceptanceDifference {
  key: string;
  expected: string | null;
  actual: string | null;
  delta: string | null;
}
