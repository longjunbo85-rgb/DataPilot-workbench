import type { A05LinkStatus } from './a05-linked.js';

/** Offline A05 uses only the canonical A03. No real provider credential,
 * project table reference, unconstrained query or publish action is part of this API. */
export type A05Mode='detail-join'|'contract-grain';
export type A05Phase='inventory'|'review'|'difference'|'paused'|'revoked'|'matched'|'budget'|'cancelled';
export type A05Action='start'|'draft'|'verify'|'pause'|'edit'|'resume'|'revoke'|'grant'|'cancel';
export interface A05Row {
  subjectId:string;contractCount:number;contractAmount:string;
  receiptCount:number;receiptAmount:string;ratePct:string|null;
}
export interface A05Window {
  asOf:string;rows:A05Row[];reference:A05Row[];differenceCount:number;
  differences:{subjectId:string;field:string;actual:string|number|null;expected:string|number|null;delta:string|null}[];
}
export interface A05Evidence {
  inventory:string;sqlSha256:string;planVersion:number;passed:boolean;
  primary:'sqlite-cents-v1';independent:'typescript-ledger-v1';
  june:A05Window;july:A05Window;
}
export interface A05Step {
  revision:number;generation:number;at:string;requestId:string;action:A05Action;
  phase:A05Phase;mode:A05Mode|null;planVersion:number;inventory:string;
  bridgeReceipt?:string;
  result:A05Evidence|null;previous:string|null;commandHash:string;hash:string;
}
export interface A05Attempt {
  requestId:string;tool:'project.counts'|'metric.verify'|null;state:'succeeded'|'blocked';reason:'budget'|null;
}
export interface A05Session {
  runId:string;callLimit:1|2;calls:A05Attempt[];used:number;head:A05Step;history:A05Step[];
}
export interface A05View {
  projectId:string;scope:'fixed-A03';fixture:'verified'|'mismatch'|'unavailable';
  provider:'local';realCalls:0;spentTokens:0;externalWrite:false;published:false;
  sha256:Readonly<Record<'subjects'|'contracts'|'receipts',string>>;
  sql:Record<A05Mode,string>;current:A05Session|null;
  recent:{runId:string;at:string;phase:A05Phase}[];replayed:boolean;link?:A05LinkStatus;
}
export interface A05Impact {
  runId:string;previous:string;mode:A05Mode;sql:string;nextVersion:number;
  reused:string;affected:['june','july'];impactSha256:string;
}
