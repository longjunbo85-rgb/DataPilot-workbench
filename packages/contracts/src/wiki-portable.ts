import type { DocumentRangePointer } from './knowledge-documents.js';
import type { MetricDocumentTarget } from './metric-document-links.js';
import type { PortableDocumentIdentity, PortableDocumentMapping } from './document-portable.js';
import type { WikiSection } from './project-wiki.js';

export type ProjectBackupScope='project'|'configuration'|'project-light'|'wiki-portable';
export type WikiPortableSelection={
  documents:PortableDocumentIdentity[];
  notePages:WikiSection[];
  includeMetricLinks:boolean;
};
export type WikiPortableCounts={
  documents:number;docVersions:number;notePages:number;metricLinks:number;missingDocumentLinks:number;
};
export type WikiPortableHistoricalLink={
  id:string;metric:MetricDocumentTarget;document:DocumentRangePointer;reason:string;
  status:'restored'|'missing';target?:DocumentRangePointer;
};
export type WikiPortableHistory={
  originProjectId:string;importedAt:string;documents:PortableDocumentMapping[];links:WikiPortableHistoricalLink[];
};
