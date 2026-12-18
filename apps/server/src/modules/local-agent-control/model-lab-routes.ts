import type { FastifyInstance } from 'fastify';
import { projectScopedParamSchema } from '@datapilot/contracts';
import { success } from '../../http/envelope.js';
import { object } from '../etl/engine.js';
import { modelLabTest,mutateModelLab,readModelLab } from './model-lab.js';
import type { AgentDeps } from '../local-agent/model.js';

const base='/api/v1/projects/:projectId/agent/model-lab';
type Project={Params:{projectId:string}};
const params={schema:{params:projectScopedParamSchema},bodyLimit:2048};
export function registerModelLabRoutes(app:FastifyInstance,d:AgentDeps) {
  const test=modelLabTest(d);
  app.get<Project>(base,params,async(r,reply)=>{
    reply.header('Cache-Control','no-store');
    object(r.query,[]);
    return success(readModelLab(d,r.params.projectId),r.id);
  });
  app.post<Project>(base,params,async(r,reply)=>{
    reply.header('Cache-Control','no-store');
    object(r.query,[]);
    return success(mutateModelLab(d,r.params.projectId,r.body),r.id);
  });
  app.post<Project>(base+'/test',params,async(r,reply)=>{
    reply.header('Cache-Control','no-store');
    object(r.query,[]);
    return success(await test(r.params.projectId,r.body),r.id);
  });
}
