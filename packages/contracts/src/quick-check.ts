/** P02: explicit rules, version-bound results. Stable field keys are not display labels. */
export interface QuickCheckSettings {
  versionId: string; keyField: string; requiredField: string; rowMeaning: 'person' | 'event';
}
export interface QuickCheckDetail {
  rule: 'exact' | 'conflict' | 'missing' | 'missing-key';
  file: string; sheet: string; sourceRow: number; recordNumber: number; fieldKey: string;
  rawValue: string; raw: Record<string,string>; message: string; status: 'keep' | 'candidate' | 'review';
}
export interface QuickCheckReport {
  projectId: string; assetId: string; versionId: string; assetName: string; sourceName: string;
  settings: QuickCheckSettings; files: {file:string;sheet:string}[]; stamp:string;
  scope:'complete'|'partial'; scopeNote:string; rows:number; issueHits:number; affectedRows:number;
  exactGroups:number; conflictGroups:number; missingValues:number; missingKeys:number;
  removableRows:number; detailTotal:number; detailsTruncated:boolean; detailLimit:number;
  rowsBefore:number; rowsAfter:number; canClean:boolean; canExportCopy:boolean; blockedReason:string|null;
  details:QuickCheckDetail[];
}
export interface QuickCheckPreview {planId:string;versionId:string;removeRows:number;rowsBefore:number;rowsAfter:number;stamp:string}
export interface QuickCheckApply {planId:string;baseVersionId:string;resultVersionId:string}
