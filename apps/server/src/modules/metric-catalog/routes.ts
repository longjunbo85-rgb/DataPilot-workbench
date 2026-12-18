import type { FastifyInstance } from 'fastify';
import { projectScopedParamSchema } from '@datapilot/contracts';
import { success } from '../../http/envelope.js';
import type { EtlDeps } from '../etl/service.js';
import { catalog, catalogDetail } from './service.js';

export function registerCatalog(app:FastifyInstance,d:EtlDeps){
  const path='/api/v1/projects/:projectId/metrics/catalog';
  type Params={projectId:string};
  app.get<{Params:Params}>(path,{schema:{params:projectScopedParamSchema}},async(r,reply)=>{
    reply.header('Cache-Control','no-store');
    return success(catalog(d,r.params.projectId,r.query),r.id);
  });
  app.get<{Params:Params&{kind:string;id:string}}>(path+'/:kind/:id',async(r,reply)=>{
    reply.header('Cache-Control','no-store');
    const {projectId,kind,id}=r.params;
    return success(catalogDetail(d,projectId,kind,id,r.query),r.id);
  });
}
