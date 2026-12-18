import type { FastifyInstance, FastifyReply } from 'fastify';
import { projectScopedParamSchema } from '@datapilot/contracts';
import { success } from '../../http/envelope.js';
import { object } from '../etl/engine.js';
import type { AgentDeps } from '../local-agent/model.js';
import { advance, expand, readGate, readList, readRun, readWorkflow, saveWorkflow } from './service.js';

const base='/api/v1/projects/:projectId/workflows';
type Project={Params:{projectId:string}};
type Workflow={Params:{projectId:string;workflowId:string}};
type Run={Params:{projectId:string;runId:string}};
const project={schema:{params:projectScopedParamSchema},bodyLimit:4096};
function param(key:'workflowId'|'runId') {
  const properties=projectScopedParamSchema.properties;
  return {schema:{params:{type:'object',additionalProperties:false,required:['projectId',key],
    properties:{...properties,[key]:properties.projectId}}},bodyLimit:4096};
}
function protect(reply:FastifyReply,query:unknown) {
  reply.header('Cache-Control','no-store');
  object(query,[]);
}
function sent<T extends {replayed:boolean}>(reply:FastifyReply,trace:string,result:T) {
  return reply.code(result.replayed?200:201).send(success(result,trace));
}
export function registerLocalWorkflowRoutes(app:FastifyInstance,d:AgentDeps) {
  for (const path of ['', '/runs'] as const) {
    app.get<Project>(base+path,project,async(r,reply)=>{
      reply.header('Cache-Control','no-store');
      return success(readList(d,r.params.projectId,r.query,path==='/runs'),r.id);
    });
  }
  app.get<Project>(base+'/gate',project,async(r,reply)=>{
    protect(reply,r.query);
    return success(readGate(d,r.params.projectId),r.id);
  });
  app.post<Project>(base,project,async(r,reply)=>{
    protect(reply,r.query);
    return sent(reply,r.id,saveWorkflow(d,r.params.projectId,r.body));
  });
  app.get<Workflow>(base+'/:workflowId',param('workflowId'),async(r,reply)=>{
    protect(reply,r.query);
    return success(readWorkflow(d,r.params.projectId,r.params.workflowId),r.id);
  });
  app.post<Workflow>(base+'/:workflowId/expand',param('workflowId'),async(r,reply)=>{
    protect(reply,r.query);
    return sent(reply,r.id,expand(d,r.params.projectId,r.params.workflowId,r.body));
  });
  app.get<Run>(base+'/runs/:runId',param('runId'),async(r,reply)=>{
    protect(reply,r.query);
    return success(readRun(d,r.params.projectId,r.params.runId),r.id);
  });
  for (const op of ['execute','stop'] as const) {
    app.post<Run>(base+'/runs/:runId/'+op,param('runId'),async(r,reply)=>{
      protect(reply,r.query);
      return sent(reply,r.id,advance(d,r.params.projectId,r.params.runId,op,r.body));
    });
  }
}
