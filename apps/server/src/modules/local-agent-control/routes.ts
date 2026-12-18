import type { FastifyInstance, FastifyReply } from 'fastify';
import { projectScopedParamSchema } from '@datapilot/contracts';
import { success } from '../../http/envelope.js';
import { invalid, object, requireProject } from '../etl/engine.js';
import { AppError } from '../../errors.js';
import { runProviderProbe } from '../agent-provider/offline-probe.js';
import { localPlanDrafts } from './drafts.js';
import { registerModelLabRoutes } from './model-lab-routes.js';
import { readEvidence } from './evidence.js';
import type { AgentDeps } from '../local-agent/model.js';
import { createRun, executeStep, readRun, readRuns, readSignedContext, control, suggestNext } from './service.js';

const base='/api/v1/projects/:projectId/agent/control-runs';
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
export function registerLocalAgentControlRoutes(app:FastifyInstance,d:AgentDeps) {
  registerModelLabRoutes(app,d);
  // Deliberately independent of T7/T8 task state. No endpoint, credentials,
  // business summary, tool arguments or arbitrary model names are accepted.
  const drafts=localPlanDrafts(d);
  const draftBase='/api/v1/projects/:projectId/agent/plan-drafts';
  app.post<Project>(draftBase,project,async(r,reply)=>{
    protect(reply,r.query);
    return success(drafts.preview(r.params.projectId,r.body),r.id);
  });
  app.post<Project>(draftBase+'/cancel',project,async(r,reply)=>{
    protect(reply,r.query);
    return success(drafts.cancel(r.params.projectId,r.body),r.id);
  });
  app.post<Project>(draftBase+'/confirm',project,async(r,reply)=>{
    protect(reply,r.query);
    return sent(reply,r.id,drafts.confirm(r.params.projectId,r.body));
  });
  let running=false;
  app.post<Project>('/api/v1/projects/:projectId/agent/offline-probe',project,async(r,reply)=>{
    protect(reply,r.query);
    requireProject(d,r.params.projectId);
    const body=object(r.body,['mode','confirmSimulation']);
    if (body.confirmSimulation!==true || (body.mode!=='ollama' && body.mode!=='local')) {
      invalid('请明确选择离线协议自检或本地规则演练');
    }
    if (running) throw new AppError(429,'VALIDATION_FAILED','已有离线自检正在进行');
    running=true;
    try { return success(await runProviderProbe(body.mode),r.id); }
    catch { throw new AppError(503,'CONFLICT','离线自检未能完成，未启动真实模型或项目任务'); }
    finally { running=false; }
  });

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
  app.get<Run>(base+'/:runId/signed-context',run,async(r,reply)=>{
    protect(reply,r.query);
    return success(readSignedContext(d,r.params.projectId,r.params.runId),r.id);
  });
  app.get<Run>(base+'/:runId/evidence',run,async(r,reply)=>{
    protect(reply,r.query);
    return success(readEvidence(d,r.params.projectId,r.params.runId),r.id);
  });
  app.post<Run>(base+'/:runId/suggest',run,async(r,reply)=>{
    protect(reply,r.query);
    return sent(reply,r.id,await suggestNext(d,r.params.projectId,r.params.runId,r.body));
  });
  app.post<Run>(base+'/:runId/execute',run,async(r,reply)=>{
    protect(reply,r.query);
    return sent(reply,r.id,executeStep(d,r.params.projectId,r.params.runId,r.body));
  });
  for (const action of ['pause','resume','revoke','grant','stop'] as const) {
    app.post<Run>(base+'/:runId/'+action,run,async(r,reply)=>{
      protect(reply,r.query);
      return sent(reply,r.id,control(d,r.params.projectId,r.params.runId,action,r.body));
    });
  }
}
