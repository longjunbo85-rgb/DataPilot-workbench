import {inspectA08Links,upstreamA08,type A08Graph,type A08WorkflowGroup,type A08WorkflowSelection} from '@datapilot/contracts';
import {invalid} from '../etl/engine.js';
import {bad,digest} from './receipt-view.js';
import type {StoredWorkflow} from './workflow-state.js';

export function checkLinks(selection:A08WorkflowSelection,raw:unknown):A08Graph {
  const check=inspectA08Links(selection.map(g=>g.group),raw);
  if(!check.graph)return invalid(check.error);
  return check.graph;
}
export function graphRequestHash(request:string,mode:string,selection:A08WorkflowSelection,fixture:string,graph:A08Graph){
  return digest(['a08.linked-workflow.create',request,mode,selection,fixture,graph]);
}
// The prior v21 program rejects the new event kind. It cannot silently run a linked plan as an ordinary batch.
// The immutable scope hashes requestHash and the event chain binds the canonical edges and derived layers.
export function graphFrom(stored:StoredWorkflow):A08Graph|undefined {
  const e=stored.events[0],s=stored.scope;
  if(e?.kind==='created') {
    if(e.payload.graph!==undefined||s.requestHash!==digest(['a08.fixed-workflow.create',s.requestId,s.mode,s.selection,s.fixtureHash]))return bad();
    return;
  }
  if(e?.kind!=='linked'||!e.payload.graph)return bad();
  const graph=inspectA08Links(s.selection.map(g=>g.group),(e.payload.graph as A08Graph).links).graph;
  if(!graph||JSON.stringify(graph)!==JSON.stringify(e.payload.graph)||
    graphRequestHash(s.requestId,s.mode,s.selection,s.fixtureHash,graph)!==s.requestHash)return bad();
  return graph;
}
export function affectedBy(graph:A08Graph,changed:number[]):Set<number>{
  const affected=new Set(changed);
  for(const k of graph.order)if(upstreamA08(graph,k).some(n=>affected.has(n)))affected.add(k);
  return affected;
}
// A control gate never rewrites source status. Previously sealed downstream receipts are held out of
// current totals when a predecessor drifts. They can be released unchanged after the gate is satisfied.
export function evaluateGates(graph:A08Graph,groups:A08WorkflowGroup[]){
  const done=new Set<number>();
  for(const k of graph.order){
    const g=groups.find(x=>x.group===k)??bad(),waiting=upstreamA08(graph,k).filter(n=>!done.has(n));
    if(waiting.length)g.heldBy=waiting;
    else if(g.state==='current'&&g.attempts.at(-1)?.metrics.every(m=>m.status==='passed'))done.add(k);
  }
}
