import type { FastifyInstance,FastifyReply,FastifyRequest } from 'fastify';
import { projectScopedParamSchema } from '@datapilot/contracts';
import { AppError } from '../../errors.js';
import { success } from '../../http/envelope.js';
import { object } from '../etl/engine.js';
import type { EtlDeps } from '../etl/service.js';
import type { DocumentLibrary } from './documents-store.js';
import { changeProjectWiki,readProjectWiki,readWikiHistory } from './project-wiki.js';

const base='/api/v1/projects/:projectId/knowledge/wiki';
type Params={projectId:string};
function protect(req:FastifyRequest,rep:FastifyReply){
  rep.header('Cache-Control','no-store').header('Cross-Origin-Resource-Policy','same-origin');
  if(req.headers['sec-fetch-site']==='cross-site'||req.headers['sec-fetch-site']==='same-site')
    throw new AppError(403,'FORBIDDEN','Wiki 只供当前本地工作台使用。');
}
export function registerProjectWikiRoutes(app:FastifyInstance,d:EtlDeps,lib:DocumentLibrary) {
  const opts={schema:{params:projectScopedParamSchema},bodyLimit:24*1024};
  app.get<{Params:Params}>(base,opts,async(req,rep)=>{
    protect(req,rep);object(req.query,[]);
    return success(readProjectWiki(d,lib,req.params.projectId),req.id);
  });
  app.get<{Params:Params}>(base+'/history',opts,async(req,rep)=>{
    protect(req,rep);
    return success(readWikiHistory(d,lib,req.params.projectId,req.query),req.id);
  });
  for(const [url,reason] of [['notes','note'],['refresh','refresh']] as const)
    app.post<{Params:Params}>(base+'/'+url,opts,async(req,rep)=>{
      protect(req,rep);object(req.query,[]);
      return success(changeProjectWiki(d,lib,req.params.projectId,reason,req.body),req.id);
    });
}
