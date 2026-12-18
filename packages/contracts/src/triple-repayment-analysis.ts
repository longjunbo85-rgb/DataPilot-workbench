import type { RepaymentBasisState } from './repayment-analysis.js';

export interface TripleRepaymentRef {
  kind:'triple';definitionId:string;definitionHash:string;revision:number;
  receiptId:string;fingerprint:string;evidenceHash:string;
}
export type TripleRepaymentOfferState='eligible'|'unrun'|'unverified'|'not-contract-grain'|'missing-audit';
export interface TripleRepaymentOffer {
  definitionId:string;definitionHash:string;revision:number;name:string;from:string;asOf:string;
  candidatePolicyHash:string;state:TripleRepaymentOfferState;
  // Null until the exact original archived result is provably eligible.
  receipt:{ref:TripleRepaymentRef;recordedAt:string}|null;
}
export interface TripleRepaymentOffers {
  version:1;projectId:string;readOnly:true;items:TripleRepaymentOffer[];limited:boolean;
}
export interface TripleRepaymentValue {
  subjectId:string;
  contracts:number;contractYuan:string;receipts:number;receiptYuan:string;percent:string|null;
}
export type TripleRepaymentValueState='verified'|'undefined-ratio'|'choose-subject'|'missing-subject';
export interface TripleAnalysisQuery {
  relationshipIds:[string,string];contractAmount:string;contractDate:string;receiptId:string;
  receiptAmount:string;receiptDate:string;status:'all-effective'|{field:string;activeValue:string};from:string;mode:'contract-grain';
}
export interface TripleAnalysisSource {
  role:'subjects'|'contracts'|'receipts';assetId:string;versionId:string;sourceId:string;contentHash:string;
  schemaHash:string;coordinateHash:string;scannedRows:number;declaredParts:number|null;acceptedParts:number;
  fields:Array<{fieldKey:string;knowledgeId:string;revision:number}>;
}
export interface TripleRepaymentPoint {
  ref:TripleRepaymentRef;name:string;asOf:string;recordedAt:string;auditId:string;
  basis:RepaymentBasisState;basisReason:string|null;supersededRevision:boolean;
  valueState:TripleRepaymentValueState;value:TripleRepaymentValue|null;reference:TripleRepaymentValue|null;
}
export interface TripleRepaymentSeriesInput {
  receipts:TripleRepaymentRef[];subjectId:string|null;
}
export interface TripleRepaymentSeries {
  version:1;kind:'triple-repayment-trend';projectId:string;readOnly:true;snapshotOnly:true;
  comparison:'cumulative-as-of';subjectId:string|null;subjects:string[];subjectCount:number;
  cohort:{sha256:string;from:string;zone:'Asia/Shanghai';moneyUnit:'元';ratioUnit:'%';
    mainAlgorithm:'sqlite-cents-v1';referenceAlgorithm:'typescript-ledger-v1';rounding:'HALF_AWAY_FROM_ZERO';zeroDenominator:'NULL';
    query:TripleAnalysisQuery;relationshipHashes:[string,string];sources:TripleAnalysisSource[]};
  points:TripleRepaymentPoint[];viewHash:string;
}
export type TripleRepaymentReport=Omit<TripleRepaymentSeries,'subjects'|'subjectCount'>;
export interface TripleRepaymentDetail {
  version:1;projectId:string;readOnly:true;subjectId:string;
  point:TripleRepaymentPoint;sources:TripleAnalysisSource[];
  rowProvenance:{status:'no-certified-coordinates';reason:string};
}
