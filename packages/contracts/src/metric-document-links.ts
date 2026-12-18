import type { DocumentRangePointer } from './knowledge-documents.js';

/** Human reference only: this must never become a formula dependency or an execution grant. */
export type MetricDocumentTarget={
  kind:'group'|'pair'|'ratio'|'triple';definitionId:string;definitionHash:string;revision:number|null;
};
export type MetricDocumentLink={
  id:string;projectId:string;metric:MetricDocumentTarget;document:DocumentRangePointer;
  reason:string;createdAt:string;status:'current'|'review-needed'|'missing';
  statusReason:string;usedForExecution:false;
};
export type MetricDocumentLinkRequest={
  metric:MetricDocumentTarget;document:DocumentRangePointer;reason:string;confirm:true;requestId:string;
};
export type MetricDocumentLinkResult={link:MetricDocumentLink;created:boolean;replayed:boolean};
