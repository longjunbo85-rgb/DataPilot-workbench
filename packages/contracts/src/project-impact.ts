import type { CatalogRef, CatalogSource } from './metric-catalog.js';
import type { DocumentRangePointer } from './knowledge-documents.js';
import type { MetricEvidenceTarget } from './metric-evidence.js';

/** Exact, project-scoped references. No title matching, writable plan or authority. */
export type ProjectImpactSource=
  {kind:'field';assetId:string;versionId:string;fieldKey:string;revision?:number}|
  {kind:'relationship';id:string}|
  {kind:'document';id:string;revision:number;sha256:string};
export type ProjectImpactTarget=Exclude<MetricEvidenceTarget,{origin:'trial'}>|
  ({kind:'history';origin:'history';historyId:string;definitionHash:string}&
    ({receiptId?:never;fingerprint?:never}|{receiptId:string;fingerprint:string}));
export type ProjectImpactRelation='inferred'|'signed'|'design'|'execution'|'history';
export type ProjectImpactState='current'|'changed'|'missing'|'historical'|'unchecked';
export type ProjectImpactMetric=CatalogRef & {name:string};
export interface ProjectImpactNode {
  id:string;
  kind:'asset'|'field'|'relationship'|'document'|'definition'|'receipt'|'history';
  title:string;
  relation:ProjectImpactRelation;
  state:ProjectImpactState;
  reason:string;
  fingerprint:string|null;
  source?:ProjectImpactSource;
  target?:ProjectImpactTarget;
  unit?:string;
  currentUnit?:string;
  document?:DocumentRangePointer;
  version?:{assetId:string;versionId:string};
  children:ProjectImpactNode[];
}
export interface ProjectImpactCoverage {
  /** Exact sources or stored definitions that fit the bounded query. */
  examined:number; matched:number; limited:boolean;
}
export interface ProjectImpactResult {
  projectId:string;source:ProjectImpactNode;
  items:{metric:ProjectImpactMetric;state:CatalogSource;action:'recompute'|'review-only'|'none'|'history-only';
    reason:string;uses:ProjectImpactNode[]}[];
  coverage:ProjectImpactCoverage;
  fingerprint:string; usedForExecution:false;
}
export interface ProjectUpstreamResult {
  projectId:string;metric:ProjectImpactMetric;tree:ProjectImpactNode;
  coverage:ProjectImpactCoverage;
  fingerprint:string; usedForExecution:false;
}
