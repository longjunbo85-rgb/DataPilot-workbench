export const KNOWLEDGE_REF_KINDS=['field','relationship','metric'] as const;
export const KNOWLEDGE_REF_STATES=['current','conflict','stale'] as const;
export type KnowledgeRefKind=typeof KNOWLEDGE_REF_KINDS[number];
export type KnowledgeRefState=typeof KNOWLEDGE_REF_STATES[number];
export const isKnowledgeRefKind=(v:unknown):v is KnowledgeRefKind=>KNOWLEDGE_REF_KINDS.some(k=>k===v);
export const isKnowledgeRefState=(v:unknown):v is KnowledgeRefState=>KNOWLEDGE_REF_STATES.some(k=>k===v);
export const KNOWLEDGE_QUERY_LIMIT=120;
export const KNOWLEDGE_RESULT_LIMIT=18;
export type KnowledgeHit={
  kind:KnowledgeRefKind;id:string;title:string;snippet:string;recordedAt:string;
  state:KnowledgeRefState;stateReason:string;versionLabel:string;fingerprint:string
};
export type KnowledgeScope={kind:KnowledgeRefKind;examined:number;checked:number;limited:boolean};
export type KnowledgeSearch={projectId:string;checkedAt:string;source:'local-metadata';items:KnowledgeHit[];
  coverage:KnowledgeScope[];resultLimited:boolean;usedForExecution:false};
export type KnowledgeReference={projectId:string;checkedAt:string;source:'local-metadata';resolved:KnowledgeHit;
  facts:{label:string;value:string}[];
  inputs:{role:string;assetId:string;versionId:string}[];
  inspectedRows:false;usedForExecution:false};
