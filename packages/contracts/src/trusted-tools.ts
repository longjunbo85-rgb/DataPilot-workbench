import type { MetricDocumentTarget } from './metric-document-links.js';
import type { ProjectImpactSource,ProjectImpactTarget } from './project-impact.js';

export type TrustedToolTarget=
  {tool:'evidence.read';target:ProjectImpactTarget}|
  ({tool:'impact.read'}&({target:ProjectImpactTarget;source?:never}|{source:ProjectImpactSource;target?:never}))|
  {tool:'metric.group.verify';definition:MetricDocumentTarget&{kind:'group'}}|
  {tool:'metric.pair.verify';definition:MetricDocumentTarget&{kind:'pair'}}|
  {tool:'metric.ratio.verify';definition:MetricDocumentTarget&{kind:'ratio'}};
export type TrustedToolName=TrustedToolTarget['tool'];
export interface TrustedToolBinding {fingerprint:string}
export interface TrustedToolResult {
  kind:'evidence'|'impact'|'verification';
  fingerprint:string;
  /** Bounded result status; no document bytes, SQL, or raw row values. */
  summary:string;
  reference:ProjectImpactTarget|null;
  createdReceipt?:boolean;
}
export interface TrustedToolPolicy {
  tool:TrustedToolName;permission:string;effect:'read'|'write-receipt';label:string;
}
export type TrustedToolState='planned'|'authorized'|'confirmation'|'completed'|'blocked'|'paused'|'revoked'|'stopped';
export type TrustedToolBlock='budget'|'stale'|'unavailable'|'reconcile';
export type TrustedToolCommand='grant'|'prepare'|'execute'|'pause'|'resume'|'revoke'|'stop';
export interface TrustedToolPlan {
  toolPolicy:2;target:TrustedToolTarget;scopeHash:string;
  /** Public operation identity; separate from the internal replay key. */
  operationId:string;
  callLimit:0|1;createdAt:string;expiresAt:string;
}
export interface TrustedToolRun {
  id:string;projectId:string;protocol:2;revision:number;generation:number;
  state:TrustedToolState;plan:TrustedToolPlan;planHash:string;
  nonce:string|null;nonceExpiresAt:string|null;calls:0|1;
  result:TrustedToolResult|null;reason:string|null;block:TrustedToolBlock|null;
  createdAt:string;updatedAt:string;
}
export interface TrustedToolMutation {run:TrustedToolRun;replayed:boolean}
