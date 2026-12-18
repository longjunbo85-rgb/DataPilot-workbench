/** Read-only portable metric evidence. SHA-256 is an integrity check, not an identity proof. */
export interface MetricArtifactPin {
  assetId:string; versionId:string; contentHash:string; schemaHash:string; rows:number; fields:string[];
}
export interface MetricArtifactRef {sha256:string;sizeBytes:number}
export interface MetricArtifactAudit {id:string;at:string}
export type MetricArtifactKind='group'|'pair'|'ratio';
export interface MetricArtifactOmission {
  kind:MetricArtifactKind; projectId:string; definitionId:string; revision:number|null; receiptIds:string[];
}
export interface MetricArtifactCounts {
  groupDefinitions:number; groupReceipts:number; pairDefinitions:number; pairReceipts:number;
  /** Present together only in v16+ projects that carry pair-ratio-v1 objects. */
  ratioDefinitions?:number; ratioReceipts?:number;
}
export interface MetricArtifactSummary {
  id:string; kind:MetricArtifactKind; name:string; revision:number|null;
  origin:{projectId:string; definitionId:string; definitionHash:string; rule:string; createdAt:string;
    inputs:MetricArtifactPin[]; audit:MetricArtifactAudit};
  definition:MetricArtifactRef;
  mapped:MetricArtifactPin[];
  receipts:Array<MetricArtifactRef&{id:string;createdAt:string;fingerprint:string;audit:MetricArtifactAudit;receiptHash:string|null;coverageComplete?:boolean}>;
}
export interface MetricArtifactDetail {
  item:MetricArtifactSummary;
  definition:import('./group-metric.js').GroupMetricDefinition|import('./pair-metric.js').PairDefinition|import('./pair-ratio.js').PairRatioDefinition;
  readOnly:true;
  derived:Array<{id:string;definitionHash:string;revision:number|null}>;
  rebind:{fields:Array<{assetId:string;versionId:string;key:string;ready:boolean}>;relationshipRequired:boolean;
    inputsActive:boolean;relationshipIds:string[]};
}
export interface MetricArtifactPreflight {
  completeAllowed:boolean;reason:string|null;estimatedArchiveBytes:number;estimatedTotalBytes:number;
  limits:{zipBytes:number;totalBytes:number;objects:number};
  omitted:MetricArtifactOmission[];
}
