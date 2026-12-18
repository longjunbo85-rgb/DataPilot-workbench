import type {A08Metric,A08MetricReceipt,A08Mode,A08Source} from './engineering-a08.js';
import type {A08Graph,A08Link} from './engineering-a08-graph.js';
import type {PairQuery} from './pair-metric.js';

/** Fixed local synthetic workflow. Version 1 does not accept arbitrary nodes, SQL, or links. */
export const A08_WORKFLOW_TEMPLATE='datapilot.engineering-a08.fixed-workflow.v1' as const;
export type A08WorkflowSelection={group:number;metrics:A08Metric[]}[];
export type A08WorkflowState='waiting-authorization'|'ready'|'paused'|'completed'|'completed-with-issues'|'interrupted';
export type A08DependencyState='not-prepared'|'current'|'stale'|'blocked';
export type A08WorkflowAction='authorize'|'advance'|'approve'|'pause'|'continue'|'revoke'|'recover'|'rebind';
export type A08WorkflowNext={
  action:'prepare'|'approve'|'verify';group:number;metrics:A08Metric[];checkpoint:string|null;
};
export interface A08WorkflowPrepared {
  projectId:string;group:number;fault:null;dimension:A08Source;fact:A08Source;query:PairQuery;fixtureDigest:string;
}
export type A08WorkflowMetric={
  kind:A08Metric;taskId:string;status:'pending'|'passed'|'failed';receipt:A08MetricReceipt|null;reason:string|null;
};
export type A08WorkflowAttempt={
  number:number;fingerprint:string|null;approved:boolean;prepared:A08WorkflowPrepared|null;metrics:A08WorkflowMetric[];
};
export type A08WorkflowGroup={
  /** Empty or absent when every prior gate is satisfied. Does not change the group's own source state. */
  heldBy?:number[];
  group:number;metrics:A08Metric[];state:A08DependencyState;reason:string|null;attempts:A08WorkflowAttempt[];
};
export interface A08Workflow {
  version:1;id:string;requestId:string;projectId:string;template:typeof A08_WORKFLOW_TEMPLATE;
  mode:A08Mode;selection:A08WorkflowSelection;synthetic:true;scopeHash:string;headHash:string;
  state:A08WorkflowState;authority:'granted'|'revoked';revision:number;next:A08WorkflowNext|null;
  groups:A08WorkflowGroup[];
  graph?:A08Graph;
  /** passed contains only current evidence, scans contains all archived and current scan IDs. */
  passed:number;failed:number;pending:number;stale:number;scans:number;
  createdAt:string;updatedAt:string;
}
export type A08WorkflowCreate={requestId:string;mode:A08Mode;selection:A08WorkflowSelection;confirm:true};
export type A08GraphCreate=A08WorkflowCreate&{links:A08Link[]};
export type A08WorkflowCommand={requestId:string;expectedRevision:number;confirm:true;checkpoint?:string;groups?:number[];token?:string};
export type A08WorkflowMutation={workflow:A08Workflow;replayed:boolean};
export type A08WorkflowList={items:A08Workflow[];limited:boolean;synthetic:true};
export type A08RebindPreview={workflowId:string;revision:number;groups:{
  group:number;state:A08DependencyState;reason:string|null;priorFingerprint:string|null;candidateFingerprint:string|null;
}[];token:string|null};
export type A08WorkflowEvidence={
  format:'datapilot.a08-fixed-workflow.evidence.v1'|'datapilot.a08-linked-workflow.evidence.v1';readOnly:true;workflow:A08Workflow;
  totals:{expectedCount:number;expectedAmountFen:string;currentCount:number;currentAmountFen:string;independentPass:boolean};
  timeline:{revision:number;kind:string;node:string|null;group:number|null;requestId:string;previousHash:string|null;
    eventHash:string;eventCursor:number;auditId:string;at:string}[];
};
