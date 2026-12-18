import type {FastifyInstance,FastifyReply,FastifyRequest} from 'fastify';
import {projectScopedParamSchema} from '@datapilot/contracts';
import {success} from '../../http/envelope.js';
import {AppError} from '../../errors.js';
import type {EtlDeps} from '../etl/service.js';
import {identifier,invalid,object} from '../etl/engine.js';
import type {DocumentLibrary} from './documents-store.js';
import {createMetricDocumentLink,listMetricDocumentLinks} from './metric-document-links.js';
import {readMetricEvidenceRows,resolveMetricEvidence} from './metric-evidence.js';
import {resolveProjectSearchReference,searchProjectKnowledge} from './project-search.js';

const base='/api/v1/projects/:projectId/knowledge';
type Params={projectId:string};
function protect(request:FastifyRequest,reply:FastifyReply){
  reply.header('Cache-Control','no-store').header('Cross-Origin-Resource-Policy','same-origin');
  const site=request.headers['sec-fetch-site'];
  if(site==='cross-site'||site==='same-site')throw new AppError(403,'FORBIDDEN','依据接口仅供本地工作台使用。');
}
export function registerProjectResearchRoutes(app:FastifyInstance,d:EtlDeps,documents:DocumentLibrary){
  const options={schema:{params:projectScopedParamSchema},bodyLimit:16*1024};
  app.post<{Params:Params}>(base+'/project-search',options,async(req,reply)=>{
    protect(req,reply);object(req.query,[]);
    return success(searchProjectKnowledge(d,documents,req.params.projectId,req.body),req.id);
  });
  app.post<{Params:Params}>(base+'/project-search/reference',options,async(req,reply)=>{
    protect(req,reply);object(req.query,[]);
    const {reference}=object(req.body,['reference']);
    return success(resolveProjectSearchReference(d,documents,req.params.projectId,reference),req.id);
  });
  app.post<{Params:Params}>(base+'/evidence/resolve',options,async(req,reply)=>{
    protect(req,reply);object(req.query,[]);
    return success(resolveMetricEvidence(d,documents,req.params.projectId,req.body),req.id);
  });
  app.post<{Params:Params}>(base+'/evidence/rows',options,async(req,reply)=>{
    protect(req,reply);object(req.query,[]);
    return success(readMetricEvidenceRows(d,documents,req.params.projectId,req.body),req.id);
  });
  app.get<{Params:Params}>(base+'/metric-doc-links',options,async(req,reply)=>{
    protect(req,reply);
    const q=object(req.query,['kind','definitionId','definitionHash','revision']);
    if(q.kind!=='group'&&q.kind!=='pair'&&q.kind!=='ratio'&&q.kind!=='triple')invalid('请选择已有指标类型。');
    if(typeof q.revision!=='string'||(q.revision!=='fixed'&&!/^[1-9][0-9]{0,6}$/.test(q.revision)))invalid('原定义版本无效。');
    if(typeof q.definitionHash!=='string'||!/^[a-f0-9]{64}$/.test(q.definitionHash))invalid('需要原指标定义完整指纹。');
    const metric={kind:q.kind,definitionId:identifier(q.definitionId),definitionHash:q.definitionHash,
      revision:q.revision==='fixed'?null:Number(q.revision)};
    return success({projectId:req.params.projectId,items:listMetricDocumentLinks(d,documents,req.params.projectId,metric),usedForExecution:false},req.id);
  });
  app.post<{Params:Params}>(base+'/metric-doc-links',options,async(req,reply)=>{
    protect(req,reply);object(req.query,[]);
    const r=createMetricDocumentLink(d,documents,req.params.projectId,req.body);
    return reply.code(r.created?201:200).send(success(r,req.id));
  });
}
