// The server is authoritative. A control never carries across projects,
// sessions, generations or revisions, even when a stale tab still has a plan.
export type Lease={
  projectId:string;runId:string;revision:number;generation:number;granted:boolean;
  paused:boolean;canDispatch:boolean;stopped:boolean;
};
export type Control='pause'|'resume'|'revoke'|'grant'|'stop';
export type Change='paused'|'resumed'|'revoked'|'granted';
type Snapshot={
  id:string;projectId:string;revision:number;state:string;lease?:Lease;
  nextTool:string|null;suggestionId:string|null;pending:{generation?:number}|null;
  timeline:{kind:string;generation?:number}[];
};

export function validSession(run:Snapshot,controlled:boolean) {
  const l=run.lease;
  if(!controlled) return !l && run.state!=='paused';
  if(!l || l.projectId!==run.projectId || l.runId!==run.id || l.revision!==run.revision ||
      run.timeline.length!==run.revision || !Number.isSafeInteger(l.generation)) return false;
  let epoch=1;
  for(const event of run.timeline) {
    if(['paused','resumed','revoked','granted','stopped'].includes(event.kind)) epoch++;
    if(event.generation!==epoch) return false;
  }
  if(epoch!==l.generation || l.stopped!==(run.state==='stopped') ||
      l.canDispatch!==['planned','selecting','suggested'].includes(run.state)) return false;
  if(!l.canDispatch) return !run.nextTool && !run.suggestionId && !run.pending &&
    (run.state!=='paused' || (l.paused && !l.stopped));
  return !!run.nextTool && l.granted && !l.paused &&
    (run.state==='suggested'?!!run.suggestionId:!run.suggestionId) &&
    (run.state==='selecting'?run.pending?.generation===epoch:!run.pending);
}

export function allowed(l:Lease,state:string,kind:Control) {
  if(l.stopped || ['completed','stopped','blocked'].includes(state)) return false;
  if(kind==='stop') return true;
  if(kind==='grant') return state==='paused' && l.paused && !l.granted;
  if(kind==='resume') return state==='paused' && l.paused && l.granted;
  if(kind==='revoke') return l.granted;
  return l.canDispatch && l.granted && !l.paused;
}
