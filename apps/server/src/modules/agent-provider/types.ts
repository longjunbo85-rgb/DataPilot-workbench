export const TOOL_NAMES=['project.counts','metric.verify'] as const;
export type ToolName=typeof TOOL_NAMES[number];
export type ProviderInput={
  projectId:string; runId:string; requestId:string; allowedTools:readonly ToolName[];
  summary:{assetCount:number;metricCount:number;completedSteps?:number};
};
export type Reason='budget'|'locked'|'pending'|'aborted'|'timeout'|'transport'|'http'|
  'invalid-response'|'illegal-tool'|'usage'|'overrun'|'interrupted';
export type Evidence='local'|'simulated';
export type ProviderKind='local'|'openai-compatible'|'deepseek'|'ollama';
export type SimulationKind=Exclude<ProviderKind,'local'|'ollama'>;
export type SimulationRequest={
  model:string; messages:readonly [{role:'system';content:string},{role:'user';content:string}];
  temperature:0; max_tokens:96; stream:false; response_format:{type:'json_object'};
  thinking?:{type:'disabled'};
};
export type SimulationTransport=(request:SimulationRequest,signal:AbortSignal)=>Promise<{status:number;body:unknown}>;
export type SimulationOptions={kind:SimulationKind;model:string;transport:SimulationTransport;timeoutMs?:number};
export type Provider=Readonly<{kind:'local'}>|Readonly<Required<Omit<SimulationOptions,'kind'>> & {kind:SimulationKind|'ollama'}>;

export type Budget={
  projectId:string;runId:string;tokenLimit:number;callLimit:number;
  spentTokens:number;reservedTokens:number;remainingTokens:number;
  calls:number;remainingCalls:number;failures:number;locked:boolean;
};
export type BudgetInput=Pick<Budget,'projectId'|'runId'|'tokenLimit'|'callLimit'>;
export type Accounting='none'|'reserved'|'measured'|'conservative'|'overrun';
export type Call={
  requestId:string;runId:string;provider:ProviderKind;evidence:Evidence;
  state:'blocked'|'reserved'|'succeeded'|'failed';attempted:boolean;
  tool:ToolName|null;reason:Reason|null;reservedTokens:number;chargedTokens:number;
  reportedTokens:number|null;accounting:Accounting;startedAt:number;finishedAt:number|null;
};
export type Decision=Omit<Call,'tool'|'reason'> & {replayed:boolean;budget:Budget} &
  ({ok:true;tool:ToolName;reason:null}|{ok:false;tool:null;reason:Reason});
export type Outcome=Pick<Call,'tool'|'reason'|'chargedTokens'|'reportedTokens'|'accounting'>;
