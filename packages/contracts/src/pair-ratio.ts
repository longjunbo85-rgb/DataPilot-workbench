import type { PairField, PairLocation, PairReceiptSummary, PairSource } from './pair-metric.js';

/** Only this contract cohort and its receipts in the same inclusive Shanghai period. */
export const PAIR_RATIO_RULE='pair-ratio-v1' as const;
export type PairRatioPin=PairField;
export interface PairRatioQuery {
  rule:typeof PAIR_RATIO_RULE;
  relationId:string; leftVersionId:string; rightVersionId:string;
  contractKey:PairRatioPin; contractAmount:PairRatioPin; contractDate:PairRatioPin; group:PairRatioPin|null;
  receiptKey:PairRatioPin; receiptId:PairRatioPin; receiptAmount:PairRatioPin; receiptDate:PairRatioPin;
  from:string; asOf:string; noReceipts:'missing'|'confirmed-zero';
}
export type PairRatioPeriod=Pick<PairRatioQuery,'from'|'asOf'|'noReceipts'>;
/** Nonnegative contract amounts; negative receipts are refunds. Prepayments before the start day are blocked. */
export interface PairRatioInput {
  contracts:readonly {key:string;amount:string;day:string;group:string|null;coordinate:PairLocation}[];
  receipts:readonly {key:string;contractKey:string;amount:string;day:string;coordinate:PairLocation}[];
}
export type PairRatioDenominatorStatus='empty'|'all-missing'|'partial'|'zero'|'positive';
export type PairRatioNumeratorStatus=PairRatioDenominatorStatus|'negative'|'offset'|'no-receipts'|'confirmed-zero';
export interface PairRatioRow {
  key:string;
  /** Known subtotals only. null if no amount is known; no imputation of missing cells. */
  contractYuan:string|null; receiptYuan:string|null;
  /** Without the % suffix. After summing cents, round to 2 decimals, ties away from zero. */
  percent:string|null;
  contracts:number; receipts:number; refunds:number;
  /** Missing amount cells, and separately the number of contracts without period receipts. */
  missingContracts:number; missingReceipts:number; withoutReceipts:number;
  coverageComplete:boolean;
  numeratorStatus:PairRatioNumeratorStatus; denominatorStatus:PairRatioDenominatorStatus;
}
export interface PairRatioTrace {
  key:string; group:string|null; contract:PairLocation;
  receipts:{id:string;coordinate:PairLocation}[];
}
export interface PairRatioView {
  rows:PairRatioRow[]; groups:PairRatioRow[]; total:PairRatioRow;
}
export interface PairRatioPath extends PairRatioView {
  trace:PairRatioTrace[];
  /** Disjoint: an out-of-period receipt never counts as outside-cohort a second time. */
  excluded:{contracts:number;receiptsOutOfPeriod:number;receiptsOutsideCohort:number};
}
export interface PairRatioCalculation extends PairRatioPath {
  reference:PairRatioView;
  /** Agreement of the two calculations, not a statement that all inputs are present. */
  verified:true; coverageComplete:boolean;
}
export interface PairRatioReport extends PairRatioCalculation {
  rule:typeof PAIR_RATIO_RULE; zone:'Asia/Shanghai'; projectId:string; query:PairRatioQuery;
  source:{left:PairSource;right:PairSource}; relationshipHash:string; confirmedAt:string;
  published:false; fingerprint:string;
}
export interface PairRatioDefinition {
  id:string; projectId:string; name:string; rule:typeof PAIR_RATIO_RULE; query:PairRatioQuery;
  source:PairRatioReport['source']; relationshipHash:string; confirmedAt:string;
  originAuditId:string; expectedFingerprint:string; createdAt:string; definitionHash:string;
}
export interface PairRatioReceiptSummary extends PairReceiptSummary {coverageComplete:boolean}
export interface PairRatioArchive {
  items:{definition:PairRatioDefinition;receipts:PairRatioReceiptSummary[]}[];
}
export interface PairRatioReceipt {
  summary:PairRatioReceiptSummary; definition:PairRatioDefinition; report:PairRatioReport;
}
