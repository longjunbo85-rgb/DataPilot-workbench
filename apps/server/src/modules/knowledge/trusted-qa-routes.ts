import type {FastifyInstance,FastifyReply,FastifyRequest} from 'fastify';
import {projectScopedParamSchema} from '@datapilot/contracts';
import { AppError } from '../../errors.js';
import { success } from '../../http/envelope.js';
import { object } from '../etl/engine.js';
import type { EtlDeps } from '../etl/service.js';
import type { DocumentLibrary } from './documents-store.js';
import { trustedAnswer } from './trusted-qa.js';
import { downloadTrustedRepair,listTrustedRepairs,parseRepairRef,readTrustedRepair,trustedRepairRows } from './trusted-qa-repairs.js';

const base='/api/v1/projects/:projectId/knowledge/trusted-qa';
type Project={projectId:string};
type Exact=Project&{id:string};
function protect(r:FastifyRequest,rep:FastifyReply){
  rep.header('Cache-Control','no-store').header('Cross-Origin-Resource-Policy','same-origin');
  if(r.headers['sec-fetch-site']==='cross-site'||r.headers['sec-fetch-site']==='same-site')
    throw new AppError(403,'FORBIDDEN','可信问答仅供本地工作台查阅。');
}
export function registerTrustedQaRoutes(app:FastifyInstance,d:EtlDeps,lib:DocumentLibrary){
  const opts={schema:{params:projectScopedParamSchema},bodyLimit:16*1024};
  app.post<{Params:Project}>(base,opts,async(r,rep)=>{
    protect(r,rep);object(r.query,[]);
    return success(trustedAnswer(d,lib,r.params.projectId,r.body),r.id);
  });
  app.get<{Params:Project}>(base+'/repairs',opts,async(r,rep)=>{
    protect(r,rep);object(r.query,[]);
    return success(listTrustedRepairs(d,r.params.projectId),r.id);
  });
  app.get<{Params:Exact}>(base+'/repairs/:id',async(r,rep)=>{
    protect(r,rep);
    const {sha256}=object(r.query,['sha256']),ref=parseRepairRef({id:r.params.id,sha256});
    return success(readTrustedRepair(d,r.params.projectId,ref),r.id);
  });
  app.get<{Params:Exact}>(base+'/repairs/:id/download',async(r,rep)=>{
    protect(r,rep);
    const {sha256}=object(r.query,['sha256']),ref=parseRepairRef({id:r.params.id,sha256});
    const raw=downloadTrustedRepair(d,r.params.projectId,ref);
    return rep.type('application/json; charset=UTF-8').header('X-Content-Type-Options','nosniff')
      .header('Content-Disposition','attachment; filename="repair-'+ref.id+'.json"').send(raw);
  });
  app.post<{Params:Project}>(base+'/repair-rows',opts,async(r,rep)=>{
    protect(r,rep);object(r.query,[]);
    return success(trustedRepairRows(d,r.params.projectId,r.body),r.id);
  });
}
