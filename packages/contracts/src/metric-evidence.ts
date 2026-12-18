import type {MetricDocumentLink,MetricDocumentTarget} from './metric-document-links.js';
export type MetricEvidenceKind='group'|'pair'|'ratio'|'triple';
export type MetricEvidenceTarget=
  {kind:MetricEvidenceKind;origin:'trial';query:unknown;fingerprint:string}|
  {kind:MetricEvidenceKind;origin:'receipt';definitionId:string;receiptId:string;fingerprint:string}|
  {kind:MetricEvidenceKind;origin:'definition';definitionId:string;definitionHash:string;revision:number|null};
export type EvidenceInput={role:string;assetId:string;versionId:string;contentHash:string;fields:string[];rows:number};
export type EvidenceCoordinate={role:string;assetId:string;versionId:string;part:number;row:number;label:string};
export interface MetricEvidenceResult {
  projectId:string;target:MetricEvidenceTarget;title:string;
  state:'current'|'historical'|'stale'|'unavailable';stateReason:string;
  rule:string;summary:{conclusion:string;period:string;unit:string;coverage:string;independent:string;next:string};
  metric:MetricDocumentTarget|null;inputs:EvidenceInput[];
  coordinates:EvidenceCoordinate[];coordinatesLimited:boolean;links:MetricDocumentLink[];
  inspectedRows:false;usedForExecution:false;
}
export interface MetricEvidenceRows {
  projectId:string;
  items:Array<{coordinate:EvidenceCoordinate;status:'present'|'unavailable';reason:string|null;
    values:Array<{field:string;raw:string;truncated:boolean}>}>;
  usedForExecution:false;
}
