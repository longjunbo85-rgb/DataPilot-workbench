import type { ProjectSearchRef, ProjectSearchState } from './project-search.js';

export const WIKI_SECTIONS=['overview','assets','relationships','metrics','history'] as const;
export type WikiSection=typeof WIKI_SECTIONS[number];
export const WIKI_NOTE_LIMITS={characters:2000,bytes:8192,references:8,revisions:64,portableBytes:96*1024} as const;

export type WikiReference={projectId:string;reference:ProjectSearchRef};
export type WikiCitation=WikiReference&{status:'available'|'historical'|'missing';reason:string|null};
export type WikiNoteOrigin={projectId:string;revision:number;at:string};
export interface WikiNote {text:string;references:WikiCitation[];importedFrom?:WikiNoteOrigin}
export interface WikiFact {
  id:string;label:string;value:string|null;detail:string;state:ProjectSearchState;
  reference:ProjectSearchRef|null;
  /** Scope-checked workbench target, never a free-form URL from a document. */
  location?:{
    type:'asset';assetId:string;versionId:string|null;
  }|{type:'relation-candidate';id:string};
}
export interface WikiPage {
  section:WikiSection;title:string;revision:number;fingerprint:string;savedFingerprint:string|null;
  needsRefresh:boolean;updatedAt:string|null;note:WikiNote;facts:WikiFact[];limited:boolean;
}
export interface ProjectWiki {projectId:string;checkedAt:string;readOnly:boolean;pages:WikiPage[];usedForExecution:false}
export type WikiRefreshRequest={section:WikiSection;expectedRevision:number;requestId:string};
export type WikiNoteRequest=WikiRefreshRequest&{text:string;references?:ProjectSearchRef[]};
export type WikiMutation={page:WikiPage;replayed:boolean;usedForExecution:false};
export type WikiHistoryEntry={
  section:WikiSection;revision:number;at:string;fingerprint:string|null;note:WikiNote;references:WikiCitation[];state:'history';
  reason:'note'|'refresh'|'import';
};
export type WikiHistory={projectId:string;items:WikiHistoryEntry[];limited:boolean;nextBeforeRevision:number|null;usedForExecution:false};
export type PortableWikiNote={section:WikiSection;text:string;references:WikiReference[];origin:WikiNoteOrigin};
export type PortableWikiNotes={version:1;projectId:string;notes:PortableWikiNote[]};
