/** Fixed local engineering acceptance. These contracts are not a workflow designer. */
export const A08_TEMPLATE='datapilot.engineering-a08.v1' as const;
export type A08Mode='batch'|'individual';
export type A08Metric='count'|'amount';
export type A08FaultKind='missing-shard'|'duplicate-dimension'|'signature-change'|'same-total-wrong-group';
export type A08Fault={kind:A08FaultKind;group:number};
export type A08State='active'|'cancelled'|'completed'|'completed-with-issues';
export type A08Authority='granted'|'revoked';
export type A08TaskState='pending'|'passed'|'failed';
export type A08GroupStatus='pending'|'prepared'|'failed';
export type A08Next={action:'prepare'|'verify';group:number;metrics:A08Metric[]};
export interface A08Diagnostic {
  group:number;fault:string|null;stage:string;nativeCheck:string;nativeCode:string;
  assessment?:{nativeMatched:boolean;actualRows:number;actualAmountFen:string|null;
    positionMismatches:number;mismatchedCategories:string[]};
}
export interface A08Source {
  assetId:string;versionId:string;batchId:string;contentHash?:string;schemaHash?:string;
  rows?:number;table?:string;declaredParts?:number|null;
  parts?:Array<{ordinal:number;sha256:string;rows:number;period:string|null;name:string}>;
}
export interface A08MetricResult {
  id:string;kind:A08Metric;unit:'行'|'分';value:string;byCategory:{key:string;value:string}[];fingerprint:string;
}
export interface A08MetricReceipt {
  result:A08MetricResult;expected:{value:string;byCategory:{key:string;value:string}[]};
  algorithm:'sqlite-and-ledger-and-fixture-oracle';scanId:string;scanFingerprint:string;traceDigest:string;
  elapsedMs:number;
  native:{rule:string;versionPins:unknown;scannedRows:number;independentlyMatched:true};
  trace:{masterCount:number;detailCount:number;physicalParts:{ordinal:number;period:string|null;rows:number;sha256:string}[];matchedPositions:number};
  fixtureDigest:string;receiptHash:string;
}
export interface A08Task {
  id:string;taskId:string;group:number;metric:A08Metric;status:A08TaskState;
  receipt:A08MetricReceipt|null;reason:string|null;finishedAt:string|null;
}
export interface A08Group {
  group:number;status:A08GroupStatus;fixtureDigest:string|null;
  dimension:A08Source|null;fact:A08Source|null;
  relationshipId:string|null;diagnostic:A08Diagnostic|null;reason:string|null;
}
export interface A08Run {
  version:1;template:typeof A08_TEMPLATE;id:string;projectId:string;requestId:string;
  mode:A08Mode;fault:A08Fault|null;state:A08State;authority:A08Authority;revision:number;synthetic:true;
  scopeHash:string;createdAt:string;updatedAt:string;
  next:A08Next|null;interrupted:boolean;
  passed:number;failed:number;pending:number;scans:number;groups:A08Group[];tasks:A08Task[];
}
export type A08RunList={items:A08Run[];limited:boolean;synthetic:true};
export type A08Mutation={run:A08Run;replayed:boolean};
export type A08CreateRequest={mode:A08Mode;fault?:A08Fault;confirm:true;requestId:string};
export type A08Command={expectedRevision:number;requestId:string;confirm?:true};
export interface A08Evidence {
  format:'datapilot.a08-evidence.v1';run:A08Run;
  totals:{expectedRows:number;expectedAmountFen:string;passedRows:number;passedAmountFen:string;independentPass:boolean};
  requests:{revision:number;command:string;requestId:string;at:string;eventCursor:number;auditId:string;status:'completed'|'interrupted'}[];
  readOnly:true;
}
