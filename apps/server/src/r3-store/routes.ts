import type { FastifyInstance,FastifyReply,FastifyRequest } from 'fastify';
import type { DatabaseSync } from 'node:sqlite';
import type { ProjectRepository } from '../modules/projects/repository.js';
import type { AssetService } from '../modules/assets/service.js';
import { success } from '../http/envelope.js';
import {importLegacy,legacyPreview} from './legacy.js';
import { StudioRepo, StoreFault,bindRows,isObj,fail } from './repository.js';
type Params={pid:string;id:string};type Query={revision?:string;offset?:string;limit?:string;q?:string;kind?:string};
export const served=(req:FastifyRequest,res:FastifyReply,doit:()=>unknown)=>{
 try{return res.send(success(doit(),req.id));}catch(e){if(e instanceof StoreFault)return res.code(e.status).send({error:{code:e.code,message:e.message,details:e.details,retryable:e.code==='REVISION_CONFLICT'},meta:{requestId:req.id}});throw e;}
};
export function registerR3Store(app:FastifyInstance,db:DatabaseSync,_projects:ProjectRepository,_assets:AssetService) {
 bindRows(db,_assets);
 const repo=new StudioRepo(db),base='/api/v1/projects/:pid/r3/objects';
 app.get<{Params:{pid:string;aid:string;vid:string};Querystring:Query}>('/api/v1/projects/:pid/r3/asset-references/:aid/:vid',(r,s)=>served(r,s,()=>repo.assetEdges(r.params.pid,r.params.aid,r.params.vid,r.query)));
 app.post<{Params:Params}>('/api/v1/projects/:pid/r3/legacy/preview',{bodyLimit:4*1024*1024},(r,s)=>served(r,s,()=>{repo.check(r.params.pid);const {counts,sha256,warning}=legacyPreview(r.body);return {counts,sha256,warning}}));
 app.post<{Params:Params}>('/api/v1/projects/:pid/r3/legacy/import',{bodyLimit:4*1024*1024},(r,s)=>served(r,s,()=>importLegacy(db,r.params.pid,r.body)));
 app.get<{Params:Params;Querystring:Query}>(base,(r,s)=>served(r,s,()=>repo.list(r.params.pid,r.query)));
 app.get<{Params:Params;Querystring:Query}>(base+'/:id',(r,s)=>served(r,s,()=>repo.get(r.params.pid,r.params.id,r.query.revision===undefined?undefined:Number(r.query.revision))));
 app.get<{Params:Params;Querystring:Query}>(base+'/:id/history',(r,s)=>served(r,s,()=>repo.history(r.params.pid,r.params.id,r.query)));
 app.get<{Params:Params;Querystring:Query}>(base+'/:id/references',(r,s)=>served(r,s,()=>repo.edges(r.params.pid,r.params.id,r.query.revision===undefined?undefined:Number(r.query.revision),r.query)));
 app.put<{Params:Params}>(base+'/:id',{bodyLimit:3*1024*1024},(r,s)=>served(r,s,()=>{if(isObj(r.body)&&r.body.kind==='run')fail('COMPUTED_RUN_ONLY','运行快照必须由本机计算生成，不能由通用编辑器写入。',422);return repo.save(r.params.pid,r.params.id,r.body)}));
}
