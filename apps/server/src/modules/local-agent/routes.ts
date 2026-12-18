import type { FastifyInstance, FastifyReply } from 'fastify';
import { projectScopedParamSchema } from '@datapilot/contracts';
import { success } from '../../http/envelope.js';
import { object } from '../etl/engine.js';
import type { AgentDeps } from './model.js';
import { createRun, executeStep, readRun, readRuns, stopRun, suggestNext } from './service.js';

const base='/api/v1/projects/:projectId/agent/runs';
type Project={Params:{projectId:string}};
type Run={Params:{projectId:string;runId:string}};
const project={schema:{params:projectScopedParamSchema},bodyLimit:4096};
const run={schema:{params:{
  type:'object',additionalProperties:false,required:['projectId','runId'],
  properties:{...projectScopedParamSchema.properties,runId:projectScopedParamSchema.properties.projectId}
}},bodyLimit:4096};
function protect(reply:FastifyReply,query:unknown) {
  reply.header('Cache-Control','no-store');
  object(query,[]);
}
function sent<T extends {replayed:boolean}>(reply:FastifyReply,trace:string,result:T) {
  return reply.code(result.replayed?200:201).send(success(result,trace));
}

/** No provider selection or external credentials in this local API. */
export function registerLocalAgentRoutes(app:FastifyInstance,d:AgentDeps) {
  app.get<Project>(base,project,async(r,reply)=>{
    reply.header('Cache-Control','no-store');
    return success(readRuns(d,r.params.projectId,r.query),r.id);
  });
  app.post<Project>(base,project,async(r,reply)=>{
    protect(reply,r.query);
    return sent(reply,r.id,createRun(d,r.params.projectId,r.body));
  });
  app.get<Run>(base+'/:runId',run,async(r,reply)=>{
    protect(reply,r.query);
    return success(readRun(d,r.params.projectId,r.params.runId),r.id);
  });
  app.post<Run>(base+'/:runId/suggest',run,async(r,reply)=>{
    protect(reply,r.query);
    return sent(reply,r.id,await suggestNext(d,r.params.projectId,r.params.runId,r.body));
  });
  app.post<Run>(base+'/:runId/execute',run,async(r,reply)=>{
    protect(reply,r.query);
    return sent(reply,r.id,executeStep(d,r.params.projectId,r.params.runId,r.body));
  });
  app.post<Run>(base+'/:runId/stop',run,async(r,reply)=>{
    protect(reply,r.query);
    return sent(reply,r.id,stopRun(d,r.params.projectId,r.params.runId,r.body));
  });
}
