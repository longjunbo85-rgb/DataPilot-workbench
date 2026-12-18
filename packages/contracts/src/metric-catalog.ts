/** The catalog is a projection. Metric references are not credentials or execution requests. */
export type CatalogKind = 'group' | 'pair' | 'ratio' | 'triple' | 'history';
export type CatalogSource = 'unchecked' | 'valid' | 'drift' | 'conflict' | 'unavailable';
export type CatalogVerification = 'unrun' | 'matched' | 'different' | 'blocked';
export type CatalogArchive = 'unsigned' | 'signed' | 'published' | 'foreign' | 'unsupported';
export interface CatalogCounts {
  definitions:number; versions:number; receipts:number; history:number;
  group:number; pair:number; triple:number; assistant:number;
  ratio?:number;
}
export interface ProjectCountsV2 {
  countsVersion:2; assetCount:number; metricCount:number; catalog:CatalogCounts;
}
export interface CatalogRef {
  projectId:string; kind:CatalogKind; id:string; definitionHash:string;
  /** No synthetic revision for immutable pair bindings. */
  revision:number|null;
}
export interface CatalogReceipt {
  id:string; revision:number|null; createdAt:string; fingerprint:string;
  verification:Exclude<CatalogVerification,'unrun'>;
}
export interface CatalogItem extends CatalogRef {
  name:string; createdAt:string; versionCount:number; receiptCount:number;
  latest:CatalogReceipt|null; source:CatalogSource; verification:CatalogVerification;
  archive:CatalogArchive; reason:string|null; assistant:boolean;
  period?:{mode:'contract-grain'|'detail-join';from:string;asOf:string};
}
export interface CatalogList {
  version:1; projectId:string; counts:CatalogCounts; items:CatalogItem[];
  total:number; nextCursor:string|null; scope:'metadata';
}
export interface CatalogInput {
  assetId:string; versionId:string; fields:string[]; contentHash:string; role:string;
}
export interface CatalogDetail {
  item:CatalogItem; inputs:CatalogInput[]; rule:string; relations:string[];
  definition:object; historyOnly:boolean; checkedAt:string;
  historyArtifactId?:string;
}
