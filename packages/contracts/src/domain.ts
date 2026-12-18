import type { IsoUtcDateTime, Sha256Hex, UUID } from './ids.js';
import type { AcceptanceDifference } from './evidence.js';

/**
 * T0 只锁定核心对象契约，不创建全部业务表。
 * 其余对象（FieldMapping、Rule、QualityBatch、Artifact、Workflow、AgentRun 等）
 * 在对应阶段按生命周期设计增量迁移，避免提前写入无生命周期保障的表。
 */

export type DataSourceKind =
  | 'local_file'
  | 'local_directory'
  | 'sqlite'
  | 'mysql'
  | 'postgresql'
  | 'hdfs'
  | 'hive'
  | 'other';

export interface DataSource {
  id: UUID;
  projectId: UUID;
  kind: DataSourceKind;
  capabilityRev: number;
  /** 仅保存凭据引用，不保存凭据明文。 */
  credentialRef: string | null;
  scope: string;
  status: 'enabled' | 'disabled';
  createdAt: IsoUtcDateTime;
}

export interface Asset {
  id: UUID;
  projectId: UUID;
  sourceId: UUID;
  name: string;
  activeVersionId: UUID | null;
  createdAt: IsoUtcDateTime;
  updatedAt: IsoUtcDateTime;
}

export type VersionStatus = 'draft' | 'sealed' | 'archived';

export interface Coverage {
  declaredParts: number | null;
  acceptedParts: number;
  missingParts: number;
  scannedRows: number;
  rejectedRows: number;
  /** 未读取或无法定界的区间，必须显式保留而不是默认为完整。 */
  unreadRanges: string[];
}

export interface AssetVersion {
  id: UUID;
  assetId: UUID;
  parentId: UUID | null;
  versionNumber: number;
  schemaHash: Sha256Hex;
  contentHash: Sha256Hex;
  coverage: Coverage;
  status: VersionStatus;
  createdAt: IsoUtcDateTime;
  sealedAt: IsoUtcDateTime | null;
}

/** 跨模块引用资产版本时使用，避免只传 versionId 而丢失内容指纹。 */
export interface DataVersionRef {
  assetId: UUID;
  versionId: UUID;
  contentHash: Sha256Hex;
  schemaHash: Sha256Hex;
}

export type PhysicalPartStatus = 'accepted' | 'quarantined' | 'missing';

export interface PhysicalPart {
  id: UUID;
  assetVersionId: UUID;
  /** 原始文件引用（内容寻址），不保存可变绝对路径。 */
  sourceRef: string;
  ordinal: number;
  partitionKey: string | null;
  sha256: Sha256Hex;
  encoding: string;
  status: PhysicalPartStatus;
  createdAt: IsoUtcDateTime;
}

export interface TypeProfile {
  physicalType: string;
  logicalType: string;
  businessMeaning: string | null;
  constraints: string[];
  nullable: boolean;
  sampleValues: string[];
}

export interface Field {
  id: UUID;
  assetId: UUID;
  stableKey: string;
  name: string;
  ordinal: number;
  typeProfile: TypeProfile | null;
  createdAt: IsoUtcDateTime;
}

export type RelationCardinality = 'one_to_one' | 'one_to_many' | 'many_to_many' | 'unknown';
export type RelationStatus = 'candidate' | 'confirmed' | 'superseded';

export interface Relation {
  id: UUID;
  projectId: UUID;
  scope: string;
  leftAssetVersionId: UUID;
  rightAssetVersionId: UUID;
  cardinality: RelationCardinality;
  joinKeys: string[];
  /** 时间关系必须包含时区、窗口与历史行优先规则。 */
  timeCondition: string | null;
  status: RelationStatus;
  evidence: string | null;
  createdAt: IsoUtcDateTime;
}

export type KnowledgeStatus = 'candidate' | 'conflicted' | 'confirmed' | 'superseded';

export interface KnowledgeEntry {
  id: UUID;
  /** global 知识为 null；项目知识必须绑定 projectId。 */
  projectId: UUID | null;
  topicKey: string;
  version: number;
  title: string;
  body: string;
  evidenceRef: string | null;
  visibility: 'project' | 'global';
  status: KnowledgeStatus;
  createdAt: IsoUtcDateTime;
}

export type RuleScope =
  | 'field'
  | 'record'
  | 'cross_field'
  | 'table'
  | 'cross_part'
  | 'cross_table'
  | 'business';

export type RuleSeverity = 'blocking' | 'warning' | 'info';

export interface RuleVersion {
  id: UUID;
  ruleId: UUID;
  projectId: UUID;
  version: number;
  scope: RuleScope;
  severity: RuleSeverity;
  args: Record<string, unknown>;
  status: 'draft' | 'signed' | 'superseded';
  createdAt: IsoUtcDateTime;
}

export interface TimeWindow {
  timezone: string;
  startInclusive: IsoUtcDateTime;
  endExclusive: IsoUtcDateTime;
}

export interface MetricVersion {
  id: UUID;
  metricId: UUID;
  projectId: UUID;
  version: number;
  businessKey: string;
  grain: string[];
  fixedWindow: TimeWindow | null;
  formula: string;
  unit: string;
  nullPolicy: string;
  status: 'draft' | 'signed' | 'superseded';
  createdAt: IsoUtcDateTime;
}

export type AcceptanceVerdict = 'passed' | 'failed' | 'blocked' | 'stale';

export interface Acceptance {
  id: UUID;
  projectId: UUID;
  artifactId: UUID;
  oracleVersion: string;
  verdict: AcceptanceVerdict;
  evidenceRef: string;
  differences: AcceptanceDifference[];
  createdAt: IsoUtcDateTime;
}

export type AuditOutcome = 'success' | 'failure' | 'denied';

export interface AuditEvent {
  id: UUID;
  projectId: UUID | null;
  cursor: number;
  actorId: string;
  subject: string;
  action: string;
  outcome: AuditOutcome;
  safeMetadata: Record<string, unknown>;
  occurredAt: IsoUtcDateTime;
}
