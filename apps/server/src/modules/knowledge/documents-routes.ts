import type { FastifyInstance,FastifyReply,FastifyRequest } from 'fastify';
import type { DatabaseSync } from 'node:sqlite';
import { isLocalDocumentId,KNOWLEDGE_DOCUMENT_LIMITS as limit,KNOWLEDGE_DOCUMENT_MIME } from '@datapilot/contracts';
import { AppError } from '../../errors.js';
import { success } from '../../http/envelope.js';
import { object } from '../etl/engine.js';
import { DocumentLibrary } from './documents-store.js';
import { decodeName,documentInvalid } from './documents-text.js';

type Project={projectId:string};
type Document=Project & {id:string};
type Exact=Document & {revision:string};
type Item=Exact & {line:string};
const root='/api/v1/projects/:projectId/knowledge/documents';

function protect(req:FastifyRequest,rep:FastifyReply,fields:string[]=[]) {
  rep.header('Cache-Control','no-store').header('Cross-Origin-Resource-Policy','same-origin');
  if(req.headers['sec-fetch-site']==='cross-site' || req.headers['sec-fetch-site']==='same-site') {
    throw new AppError(403,'FORBIDDEN','文档接口仅供当前本地工作台使用。');
  }
  return object(req.query,fields);
}
function scoped(x:Project|Document) {
  if(!isLocalDocumentId(x.projectId) || ('id' in x && !isLocalDocumentId(x.id))) throw documentInvalid('文档或项目标识无效。');
  return x.projectId;
}
function positive(value:unknown,max:number) {
  if(typeof value!=='string' || !/^[1-9][0-9]{0,9}$/.test(value) || Number(value)>max) {
    throw documentInvalid('版本或行号无效。');
  }
  return Number(value);
}
function file(req:FastifyRequest) {
  if(req.headers['content-type']!==KNOWLEDGE_DOCUMENT_MIME || !Buffer.isBuffer(req.body)) {
    throw documentInvalid('必须使用当前工作台的文件选择器传送原始文本。');
  }
  return {name:decodeName(req.headers['x-datapilot-file-name']),raw:req.body};
}
function attachment(name:string) {
  return "attachment; filename*=UTF-8''"+encodeURIComponent(name)
    .replace(/['()*]/g,c=>'%'+c.charCodeAt(0).toString(16).toUpperCase());
}
export function registerDocumentRoutes(app:FastifyInstance,db:DatabaseSync,dataRoot:string) {
  const library=new DocumentLibrary(db,dataRoot);
  app.addContentTypeParser(KNOWLEDGE_DOCUMENT_MIME,{parseAs:'buffer',bodyLimit:limit.bytes},(_r,body,done)=>done(null,body));
  app.addHook('onClose',async()=>library.close());
  const small={bodyLimit:4096}, upload={bodyLimit:limit.bytes};
  app.get<{Params:Project}>(root,async(req,rep)=>{
    protect(req,rep);
    return success(library.list(scoped(req.params)),req.id);
  });
  app.post<{Params:Project}>(root+'/search',small,async(req,rep)=>{
    protect(req,rep);
    return success(library.search(scoped(req.params),object(req.body,['query']).query),req.id);
  });
  app.post<{Params:Project}>(root,upload,async(req,rep)=>{
    protect(req,rep);
    const p=scoped(req.params), f=file(req);
    return rep.code(201).send(success(library.import(p,f.name,f.raw),req.id));
  });
  app.post<{Params:Document}>(root+'/:id/revisions',upload,async(req,rep)=>{
    protect(req,rep);
    const p=scoped(req.params), f=file(req), tag=req.headers['if-match'];
    if(typeof tag!=='string' || !/^"[1-9][0-9]{0,9}"$/.test(tag)) throw documentInvalid('请提供当前文档状态版本。');
    const next=library.import(p,f.name,f.raw,{id:req.params.id,generation:positive(tag.slice(1,-1),1e9)});
    return rep.code(201).send(success(next,req.id));
  });
  app.post<{Params:Document}>(root+'/:id/archive',small,async(req,rep)=>{
    protect(req,rep);
    const p=scoped(req.params), b=object(req.body,['archived','expectedGeneration']);
    if(typeof b.archived!=='boolean' || typeof b.expectedGeneration!=='number' || !Number.isSafeInteger(b.expectedGeneration)) {
      throw documentInvalid('需要明确的归档决定和当前文档状态版本。');
    }
    return success(library.archive(p,req.params.id,positive(String(b.expectedGeneration),1e9),b.archived),req.id);
  });
  app.get<{Params:Exact}>(root+'/:id/revisions/:revision/range',async(req,rep)=>{
    const {sha256,from,to}=protect(req,rep,['sha256','from','to']);
    const p=scoped(req.params),{id,revision}=req.params;
    if(typeof sha256!=='string')throw documentInvalid('请提供原文 SHA-256。');
    return success(library.range(p,{id,revision:positive(revision,limit.revisionsPerDocument),sha256,
      fromLine:positive(from,limit.lines),toLine:positive(to,limit.lines)}),req.id);
  });
  app.get<{Params:Item}>(root+'/:id/revisions/:revision/lines/:line',async(req,rep)=>{
    protect(req,rep);
    const p=scoped(req.params),{id,revision,line}=req.params;
    return success(library.reference(p,id,positive(revision,limit.revisionsPerDocument),positive(line,limit.lines)),req.id);
  });
  app.get<{Params:Exact}>(root+'/:id/revisions/:revision/original',async(req,rep)=>{
    protect(req,rep);
    const p=scoped(req.params),{id,revision}=req.params;
    const body=library.download(p,id,positive(revision,limit.revisionsPerDocument));
    return rep.header('Content-Disposition',attachment(body.filename)).type('application/octet-stream').send(body.content);
  });
  return library;
}
