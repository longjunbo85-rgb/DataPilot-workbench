/** Exact project-local pointers, not names, authorization or executable input. */
export type ProjectSearchKind = 'field'|'relationship'|'metric'|'receipt'|'document'|'history';
export type ProjectSearchState = 'current'|'conflict'|'stale'|'unchecked'|'unavailable'|'history';
export type ProjectSearchRef =
  | {type:'field'|'relationship';id:string;fingerprint:string}
  | {type:'metric';kind:'group'|'pair'|'ratio'|'triple';definitionId:string;definitionHash:string;
      revision:number|null;receiptId?:string;fingerprint?:string}
  | {type:'document';id:string;revision:number;sha256:string;fromLine:number;toLine:number}
  | {type:'history';projectId:string;id:string;definitionHash:string;receiptId?:string;fingerprint?:string};
export interface ProjectSearchItem {
  ref:ProjectSearchRef; kind:ProjectSearchKind; title:string; snippet:string; state:ProjectSearchState;
  recordedAt:string; versionLabel:string; stateReason:string; actions:string[];
}
export interface ProjectSearchRequest {
  query:string; kind?:ProjectSearchKind; state?:ProjectSearchState; includeHistory?:boolean;
}
export interface ProjectSearchCoverage {
  kind:ProjectSearchKind; checked:number; matched:number; limited:boolean;
}
export interface ProjectSearchResult {
  projectId:string; query:string; items:ProjectSearchItem[]; coverage:ProjectSearchCoverage[];
  checkedAt:string; limited:boolean; usedForExecution:false;
}
export interface ProjectSearchReference {
  projectId:string; item:ProjectSearchItem; facts:string[]; usedForExecution:false;
}
