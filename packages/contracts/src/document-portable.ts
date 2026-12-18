/** Explicit selected document versions, not the entire local knowledge annex. */
export const PORTABLE_DOCUMENT_LIMITS={documents:30,revisions:32,bytes:2*1024*1024} as const;
export type PortableDocumentIdentity={id:string;revision:number;sha256:string};
export type PortableDocumentMetadata=PortableDocumentIdentity & {
  filename:string;bytes:number;lineCount:number;importedAt:string;
};
export type PortableDocumentMapping={source:PortableDocumentIdentity;target:PortableDocumentIdentity};
