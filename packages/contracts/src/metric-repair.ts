export const CONTRACT_REPAIR_RULE='contract-receipt-fanout-v1' as const;
export const CONTRACT_REPAIR_EXAMPLES=8;
export type MetricRepairTotals={
  subjects:number;contractCount:number;contractAmount:string;receiptCount:number;receiptAmount:string;differences:number
};
export type MetricRepairPin={
  table:'subjects'|'contracts'|'receipts';assetId:string;versionId:string;
  contentHash:string;coordinateHash:string;schemaHash:string
};
export type MetricRepairExample={
  contractId:string;subjectId:string;recordNumber:number;part:number;row:number;
  receipts:number;extraCopies:number;contractAmount:string;extraAmount:string
};
export type MetricRepairPlan={
  rule:typeof CONTRACT_REPAIR_RULE;projectId:string;beforeFingerprint:string;from:string;asOf:string;
  source:MetricRepairPin[];relationshipHashes:string[];
  scopeHash:string;oldMode:'detail-join';nextMode:'contract-grain';
  cause:'fanout'|'no-fanout';contractsAffected:number;subjectsAffected:number;extraCopies:number;extraAmount:string;
  before:MetricRepairTotals;reference:MetricRepairTotals;examples:MetricRepairExample[];examplesTruncated:boolean;
};
export type MetricRepairProposal={plan:MetricRepairPlan;planHash:string};
export type MetricRepairProof={
  format:'datapilot.metric-repair-proof.v1';planHash:string;scopeHash:string;
  beforeFingerprint:string;afterFingerprint:string;
  arithmetic:'exact-integer-cents';evidence:'local-deterministic';sameSources:true;
  verifiedIndependently:true;confirmedRead:true;appliedWrites:0;
  after:MetricRepairTotals
};
export type MetricRepairReceipt=MetricRepairProposal & {proof:MetricRepairProof;proofHash:string};
