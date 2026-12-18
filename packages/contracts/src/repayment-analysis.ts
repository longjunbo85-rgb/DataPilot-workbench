import type { EvidenceCoordinate } from './metric-evidence.js';
import type { PairRatioQuery, PairRatioReport, PairRatioRow } from './pair-ratio.js';

export interface RepaymentReceiptRef {
  kind:'ratio'; revision:null; definitionId:string; definitionHash:string;
  receiptId:string; receiptHash:string; fingerprint:string;
}
export type RepaymentScope={group:string|null};
export interface RepaymentSeriesRequest extends RepaymentScope {receipts:RepaymentReceiptRef[];}
export interface RepaymentOffers {
  version:1;projectId:string;readOnly:true;
  items:Array<{definitionId:string;definitionHash:string;name:string;from:string;asOf:string;cohortHash:string;
    groupField:string|null;noReceipts:PairRatioQuery['noReceipts'];
    receipts:Array<{ref:RepaymentReceiptRef;recordedAt:string;coverageComplete:boolean}>}>;
}
export type RepaymentBasisState='aligned'|'drift'|'unavailable'|'archived';
export type RepaymentValueState='verified'|'incomplete'|'undefined-ratio'|'missing-group';
export interface RepaymentPoint {
  ref:RepaymentReceiptRef;name:string;recordedAt:string;asOf:string;
  basis:RepaymentBasisState;basisReason:string|null;auditId:string;
  valueState:RepaymentValueState;value:PairRatioRow|null;reference:PairRatioRow|null;
  excluded:PairRatioReport['excluded'];
}
export interface RepaymentSeries {
  version:1;kind:'pair-ratio-trend';projectId:string;readOnly:true;snapshotOnly:true;
  comparison:'cumulative-as-of';group:string|null;groups:string[];groupCount:number;
  cohort:{sha256:string;from:string;zone:'Asia/Shanghai';moneyUnit:'元';ratioUnit:'%';
    rule:PairRatioReport['rule'];noReceipts:PairRatioQuery['noReceipts'];groupField:string|null;
    relationId:string;relationshipHash:string;confirmedAt:string;
    query:Omit<PairRatioQuery,'asOf'>;source:PairRatioReport['source']};
  points:RepaymentPoint[];
  viewHash:string;
}
export interface RepaymentDrill {
  version:1;projectId:string;readOnly:true;receipt:RepaymentReceiptRef;group:string|null;
  total:number;nextOffset:number|null;
  rows:Array<{value:PairRatioRow;reference:PairRatioRow;coordinates:EvidenceCoordinate[];coordinateCount:number}>;
}
export interface RepaymentReportFile {
  version:1;projectId:string;viewHash:string;
  format:'json'|'html';contentType:'application/json'|'text/html';fileName:string;body:string;
}
