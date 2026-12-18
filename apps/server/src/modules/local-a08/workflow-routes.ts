import type {FastifyInstance} from 'fastify';
import type {A08WorkflowAction} from '@datapilot/contracts';
import {success} from '../../http/envelope.js';
import {identifier,object} from '../etl/engine.js';
import type {EtlDeps} from '../etl/service.js';
import type {ProjectService} from '../projects/service.js';
import {download,protect,readA08Material} from './routes.js';
import {changeFixedWorkflow,createFixedWorkflow,getFixedWorkflow,getFixedWorkflowEvidence,getRebindPreview,listFixedWorkflows,needsFixture} from './workflow-engine.js';

const path='/api/v1/engineering/a08/workflows';
const actions=['authorize','advance','approve','pause','continue','revoke','recover','rebind'] as const satisfies readonly A08WorkflowAction[];
type Params={id:string};
const mutation={bodyLimit:8192};
export function registerA08WorkflowRoutes(app:FastifyInstance,d:EtlDeps,projects:ProjectService,root:string){
  const fixture=()=>readA08Material(root,'manifest').sha256;
  app.get(path,async(r,reply)=>{
    protect(r,reply);
    const {projectId}=object(r.query,['projectId']);
    return success(listFixedWorkflows(d,projectId===undefined?undefined:identifier(projectId)),r.id);
  });
  app.post(path,mutation,async(r,reply)=>{
    protect(r,reply);object(r.query,[]);
    const out=createFixedWorkflow(d,projects,fixture(),r.body);
    return reply.code(out.replayed?200:201).send(success(out,r.id));
  });
  app.post(path+'/linked',mutation,async(r,reply)=>{
    protect(r,reply);object(r.query,[]);
    const out=createFixedWorkflow(d,projects,fixture(),r.body,true);
    return reply.code(out.replayed?200:201).send(success(out,r.id));
  });
  app.get<{Params:Params}>(path+'/:id',async(r,reply)=>{
    protect(r,reply);object(r.query,[]);
    return success(getFixedWorkflow(d,r.params.id),r.id);
  });
  app.get<{Params:Params}>(path+'/:id/rebind-preview',async(r,reply)=>{
    protect(r,reply);
    const {groups}=object(r.query,['groups']);
    return success(getRebindPreview(d,r.params.id,groups),r.id);
  });
  app.get<{Params:Params}>(path+'/:id/evidence',async(r,reply)=>{
    protect(r,reply);object(r.query,[]);
    return success(getFixedWorkflowEvidence(d,r.params.id),r.id);
  });
  app.get<{Params:Params}>(path+'/:id/evidence/download',async(r,reply)=>{
    protect(r,reply);object(r.query,[]);
    const out=getFixedWorkflowEvidence(d,r.params.id);
    return download(reply,Buffer.from(JSON.stringify(out),'utf8'),'A08-workflow-'+out.workflow.id+'.json');
  });
  for(const action of actions)app.post<{Params:Params}>(path+'/:id/'+action,mutation,async(r,reply)=>{
    protect(r,reply);object(r.query,[]);
    return success(changeFixedWorkflow(d,root,needsFixture(action)?fixture():'',r.params.id,action,r.body),r.id);
  });
}
