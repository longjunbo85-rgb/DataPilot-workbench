/** Bounded master/detail reconciliation. Never an arbitrary SQL definition or a publication. */
export interface PairField {key:string; revision:number; knowledgeId:string}
export interface PairQuery {
  relationId:string; leftVersionId:string; rightVersionId:string;
  master:PairField; detail:PairField; amount:PairField;
}
export interface PairSource {
  assetId:string; versionId:string; versionNumber:number; scannedRows:number;
  contentHash:string; schemaHash:string; coordinateHash:string;
  declaredParts:number|null; acceptedParts:number;
}
export interface PairRow {key:string; count:number; measured:number; sumYuan:string|null}
export interface PairLocation {part:number;row:number}
export type PairTrace={master:PairLocation; details:PairLocation[]};
export interface PairCertificate {
  rule:'left-1n-yuan-v1'; projectId:string; query:PairQuery; unit:'元';
  relationshipHash:string; confirmedAt:string; source:{left:PairSource;right:PairSource};
  rows:PairRow[]; reference:PairRow[]; trace:PairTrace[];
  totals:{masters:number;details:number;unmatched:number;measured:number;sumYuan:string|null};
  differences:0; verified:true; published:false;
}
export interface PairReport extends PairCertificate {fingerprint:string; auditId:string}

/** One immutable scope; changing a signature or source requires a new check and definition. */
export interface PairDefinition {
  id:string; projectId:string; name:string; rule:PairCertificate['rule']; query:PairQuery;
  source:PairCertificate['source']; relationshipHash:string; confirmedAt:string;
  originAuditId:string; expectedFingerprint:string; createdAt:string; definitionHash:string;
}
export interface PairReceiptSummary {
  id:string; projectId:string; definitionId:string; definitionHash:string;
  fingerprint:string; auditId:string; createdAt:string; receiptHash:string;
}
export interface PairArchive {
  items:{definition:PairDefinition;receipts:PairReceiptSummary[]}[];
}
export interface PairReceipt {
  summary:PairReceiptSummary; definition:PairDefinition; report:PairReport;
}
