import { LOCAL_ACTOR_ID } from '../../constants.js';
import { withReadTransaction } from '../../db/transaction.js';
import { identifier, requireProject, sha } from '../etl/engine.js';
import { inconsistent, type AgentDeps } from '../local-agent/model.js';
import { view, type Kind } from './store.js';
import { checkedProof, policies, type Proof } from './tool-policy.js';

const actionOf:Record<Kind,string>={planned:'create',selecting:'suggest',suggested:'suggest',executed:'execute',
  blocked:'',paused:'pause',resumed:'resume',granted:'grant',revoked:'revoke',stopped:'stop'};
const manual=new Set(['create','pause','resume','grant','revoke','stop','execute']);
// "actor" below describes the action source, not a separately authenticated person.
type Joined={revision:number;actor:string;subject:string;action:string;outcome:string;metadata:string;
  payload:string;event:string;occurredAt:string;command:string;requestHash:string;audit:string};

// Read the committed evidence, not today's versions. Match project, task,
// sequence, lease epoch, idempotent command, event, audit and the selected tool
// before allowing a user to download a record. No model or source rows involved.
export function readEvidence(d:AgentDeps,p:string,id:string) {
  return withReadTransaction(d.db,()=>{
    requireProject(d,p);
    const run=view(d,p,id);
    const rows=d.db.prepare(`SELECT s.revision,a.actor_id AS actor,a.id AS audit,a.subject,a.action,a.outcome,
      a.safe_metadata AS metadata,e.safe_payload AS payload,e.type AS event,e.occurred_at AS occurredAt,
      c.action AS command,c.request_hash AS requestHash
      FROM agent_control_steps s
      JOIN agent_control_commands c ON c.project_id=s.project_id AND c.run_id=s.run_id AND c.request_id=s.request_id
      JOIN project_events e ON e.project_id=s.project_id AND e.task_id=s.run_id AND e.cursor=s.event_cursor
      JOIN audit_events a ON a.id=s.audit_id AND a.project_id=s.project_id
      WHERE s.project_id=? AND s.run_id=? ORDER BY s.revision`).all(p,id) as unknown as Joined[];
    if(rows.length!==run.timeline.length) inconsistent();
    const entries=run.timeline.map((step,i)=>{
      const row=rows[i]!,prev=run.timeline[i-1];
      const action='agent.control.'+step.kind;
      const outcome=step.kind!=='blocked'?'success':step.reason==='unavailable'?'failure':'denied';
      const command=step.kind==='blocked'?(prev?.kind==='suggested'?'execute':'suggest'):actionOf[step.kind];
      if(row.actor!==LOCAL_ACTOR_ID || row.subject!=='agent-control:'+id || row.event!==action ||
        row.action!==action || row.command!==command || row.revision!==step.revision || row.occurredAt!==step.at ||
        row.outcome!==outcome || row.metadata!==row.payload) inconsistent();
      let proof:Proof|null=null;
      if(command==='execute') {
        if(!step.tool || !prev || prev.kind!=='suggested' || prev.tool!==step.tool ||
          prev.generation!==step.generation ||
          !run.calls.some(c=>c.requestId===prev.requestId && c.tool===step.tool && c.attempted &&
            c.state==='succeeded' && c.chargedTokens===0 && c.provider==='local' && c.evidence==='local')) inconsistent();
        try {
          const raw=JSON.parse(row.metadata) as {proof?:Proof};
          if(raw.proof!==undefined) proof=checkedProof(raw.proof,step.tool,step.result,step.reason);
          const body={id,revision:prev.revision,generation:prev.generation,suggestionId:prev.requestId,tool:step.tool,
            ...(proof?{proofVersion:1}:{})};
          if(row.requestHash!==sha(JSON.stringify({action:'execute',body}))) inconsistent();
        } catch {inconsistent();}
      }
      // Canonical key order is how the immutable T8 writer serialized v1/v2.
      const safe={runId:id,revision:step.revision,generation:step.generation,step:step.step,tool:step.tool,
        reason:step.reason,requestId:step.requestId,...(i===0 && run.draftScope?{draftScope:run.draftScope}:{}),
        ...(proof?{proof}:{})};
      if(JSON.stringify(safe)!==row.metadata) inconsistent();
      return {revision:step.revision,generation:step.generation,at:step.at,step:step.step,kind:step.kind,
        cursor:step.cursor,auditId:identifier(row.audit),actorId:row.actor,actor:manual.has(command) || step.kind==='selecting'?'local-user':'local-rules',
        command,requestId:identifier(step.requestId),tool:step.tool,reason:step.reason,outcome,
        proof,legacy:command==='execute' && !proof,result:step.result};
    });
    const record={format:'datapilot.control-evidence.v1',projectId:p,runId:id,revision:run.revision,
      source:'local-rules',state:run.state,draftScope:run.draftScope,metric:run.metric,
      budget:{limit:run.budget.callLimit,used:run.budget.calls,tokens:run.budget.spentTokens},
      tools:run.plan.map(tool=>({tool,...policies[tool]})),entries};
    return {record,digest:sha(JSON.stringify(record))};
  });
}
