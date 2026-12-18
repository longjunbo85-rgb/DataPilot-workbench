import type {FastifyInstance,FastifyReply,FastifyRequest} from 'fastify';
import {projectScopedParamSchema} from '@datapilot/contracts';
import {AppError} from '../../errors.js';
import {success} from '../../http/envelope.js';
import {object} from '../etl/engine.js';
import type {EtlDeps} from '../etl/service.js';
import type {DocumentLibrary} from '../knowledge/documents-store.js';
import {advanceTrustedRun,createTrustedRun,listTrustedRuns,openTrustedRun,policyView} from './trusted-tool-service.js';
import {checkProject} from './trusted-tool-store.js';

type Project={Params:{projectId:string}};
type Run={Params:{projectId:string;runId:string}};
const project={schema:{params:projectScopedParamSchema},bodyLimit:12*1024};
const run={schema:{params:{
  type:'object',additionalProperties:false,required:['projectId','runId'],
  properties:{...projectScopedParamSchema.properties,runId:projectScopedParamSchema.properties.projectId}
}},bodyLimit:4096};
const root='/api/v1/projects/:projectId/agent/trusted-tool-runs';
function protect(req:FastifyRequest,reply:FastifyReply,emptyQuery=true) {
  reply.header('Cache-Control','no-store').header('Cross-Origin-Resource-Policy','same-origin');
  const site=req.headers['sec-fetch-site'];
  if(site==='cross-site'||site==='same-site')throw new AppError(403,'FORBIDDEN','受控工具只接受当前同源工作台的明确请求。');
  if(emptyQuery)object(req.query,[]);
}
export function registerTrustedToolRoutes(app:FastifyInstance,d:EtlDeps,docs:DocumentLibrary){
  app.get<Project>('/api/v1/projects/:projectId/agent/trusted-tools',project,async(req,reply)=>{
    protect(req,reply);checkProject(d,req.params.projectId);
    return success(policyView(),req.id);
  });
  app.get<Project>(root,project,async(req,reply)=>{
    protect(req,reply,false);
    return success(listTrustedRuns(d,req.params.projectId,req.query),req.id);
  });
  app.post<Project>(root,project,async(req,reply)=>{
    protect(req,reply);
    const out=createTrustedRun(d,docs,req.params.projectId,req.body);
    return reply.code(out.replayed?200:201).send(success(out,req.id));
  });
  app.get<Run>(root+'/:runId',run,async(req,reply)=>{
    protect(req,reply);
    return success(openTrustedRun(d,req.params.projectId,req.params.runId),req.id);
  });
  for(const action of ['grant','prepare','execute','pause','resume','revoke','stop'] as const) {
    app.post<Run>(root+'/:runId/'+action,run,async(req,reply)=>{
      protect(req,reply);
      const out=advanceTrustedRun(d,docs,req.params.projectId,req.params.runId,action,req.body);
      return reply.code(out.replayed?200:201).send(success(out,req.id));
    });
  }
}
