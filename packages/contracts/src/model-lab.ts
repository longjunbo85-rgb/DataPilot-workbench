export const MODEL_LAB_PROVIDERS=['ollama','deepseek','openai-compatible'] as const;
export const MODEL_LAB_CASES=['normal','timeout','illegal-tool'] as const;
export type ModelLabProvider=typeof MODEL_LAB_PROVIDERS[number];
export type ModelLabCase=typeof MODEL_LAB_CASES[number];
export const MODEL_LAB_LIMITS=Object.freeze({
  profiles:6, timeoutMin:350, timeoutMax:3000, callMax:4, tokenMax:4480, reservation:1120
});
export const MODEL_LAB_MODELS={
  ollama:'dp-synthetic:1',deepseek:'dp-synthetic-deepseek','openai-compatible':'dp-synthetic-compatible'
} as const;
export type ModelLabSpec={kind:ModelLabProvider;timeoutMs:number;callLimit:number;tokenLimit:number};
export type ModelLabStep={
  attempt:number;result:'accepted'|'blocked'|'rejected';
  reason:null|'budget'|'timeout'|'illegal-tool'|'protocol';accounting:'none'|'measured'|'reserved';
  tokens:number;attempted:boolean
};
export type ModelLabReceipt={
  case:ModelLabCase;at:string;profileVersion:number;kind:ModelLabProvider;evidence:'simulated';
  status:'passed'|'budget'|'timeout'|'illegal-tool'|'protocol';
  transport:'loopback-fixture'|'in-process-fixture'; executedTools:0; realCalls:0;
  usedTokens:number;usedCalls:number;transportCalls:number;steps:ModelLabStep[];
};
export type ModelLabProfile=ModelLabSpec & {id:string;number:number;version:number;lastTest:ModelLabReceipt|null};
export type ModelLabView={projectId:string;revision:number;selectedId:string|null;profiles:ModelLabProfile[];
  execution:'local-rules';liveModel:false};
export const isModelLabProvider=(v:unknown):v is ModelLabProvider=>MODEL_LAB_PROVIDERS.some(k=>k===v);
export const isModelLabCase=(v:unknown):v is ModelLabCase=>MODEL_LAB_CASES.some(k=>k===v);
