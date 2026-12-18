/** Local, user-supplied reference material, never authority for task execution. */
export const KNOWLEDGE_DOCUMENT_MIME='application/x-datapilot-knowledge-text';
export const KNOWLEDGE_DOCUMENT_LIMITS={
  bytes:64*1024,lines:1200,lineLength:2048,filename:120,
  documents:30,revisionsPerDocument:8,totalRevisions:96,hits:12,query:120,terms:6
} as const;
export const isLocalDocumentId=(value:unknown):value is string=>typeof value==='string' &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);
export type LocalDocumentRevision={
  revision:number;filename:string;sha256:string;bytes:number;lineCount:number;importedAt:string;
};
export type LocalKnowledgeDocument={
  id:string;generation:number;state:'active'|'archived';updatedAt:string;latest:LocalDocumentRevision;
  revisions:LocalDocumentRevision[];
};
export type LocalDocumentScope={
  projectId:string;source:'local-document-library';usedForExecution:false;includedInProjectBackup:false;
  includedInColdBackup:false;
};
export type LocalDocumentList=LocalDocumentScope & {
  readOnly:boolean;documents:LocalKnowledgeDocument[];retainedRevisions:number;
};
export type LocalDocumentMutation=LocalDocumentScope & {document:LocalKnowledgeDocument};
export type LocalDocumentHit={
  id:string;revision:LocalDocumentRevision;line:number;section:string|null;excerpt:string;
};
export type LocalDocumentSearch=LocalDocumentScope & {
  items:LocalDocumentHit[];inspected:number;unavailable:number;limited:boolean;checkedAt:string;
};
export type LocalDocumentReference=LocalDocumentScope & {
  document:LocalKnowledgeDocument;revision:LocalDocumentRevision;line:number;section:string|null;
  lines:{number:number;text:string}[];
};

/** A reference always resolves original bytes, never the current file with a similar name. */
export type DocumentRangePointer={
  id:string;revision:number;sha256:string;fromLine:number;toLine:number;
};
export type LocalDocumentRange=LocalDocumentScope & {
  document:LocalKnowledgeDocument;revision:LocalDocumentRevision;section:string|null;
  fromLine:number;toLine:number;lines:{number:number;text:string}[];
};
export type LocalDocumentRangeHit=LocalDocumentHit & {fromLine:number;toLine:number;state:'current'|'history'};
export type LocalDocumentRangeSearch=Omit<LocalDocumentSearch,'items'> & {items:LocalDocumentRangeHit[]};
