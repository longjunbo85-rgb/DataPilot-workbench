import {lstatSync,readFileSync,realpathSync} from 'node:fs';
import path from 'node:path';
import type {FastifyInstance,FastifyReply,FastifyRequest} from 'fastify';
import {AppError} from '../../errors.js';
import {success} from '../../http/envelope.js';
import {identifier,object,sha} from '../etl/engine.js';
import type {EtlDeps} from '../etl/service.js';
import type {ProjectService} from '../projects/service.js';
import {changeRun,createRun} from './coordinator.js';
import {A08_FIXTURE_SHA} from './pipeline.js';
import {evidence,getRun,listRuns} from './receipt-view.js';

const base='/api/v1/engineering/a08',runs=base+'/runs';
const materials={
  manifest:'manifest.json',expected:'expected.json',ddl:'docs/schema.sql',rules:'docs/rules.json',
  mapping:'docs/mapping.json',rowIndex:'docs/source-row-index.csv'
} as const;
type Material=keyof typeof materials;
function rawFile(root:string,which:Material){
  try{
    const directory=lstatSync(root),target=path.resolve(root,materials[which]);
    const stat=lstatSync(target),realRoot=realpathSync(root),realFile=realpathSync(target);
    if(!directory.isDirectory()||directory.isSymbolicLink()||!stat.isFile()||stat.isSymbolicLink()||stat.nlink!==1||
      stat.size<1||stat.size>2*1024*1024||realFile!==path.resolve(realRoot,materials[which]))
      throw Error('source not canonical');
    const bytes=readFileSync(target);
    if(bytes.length!==stat.size)throw Error('source moved');
    return {bytes,name:path.basename(target),sizeBytes:bytes.length,sha256:sha(bytes)};
  }catch{throw new AppError(409,'CONFLICT','固定合成案例文件不可用，未读取任何其他目录。');}
}
export function readA08Material(root:string,which:Material) {
  const manifest=rawFile(root,'manifest');
  if(manifest.sha256!==A08_FIXTURE_SHA)throw new AppError(409,'CONFLICT','固定 A08 清单与已核验版本摘要不同。');
  if(which==='manifest')return manifest;
  const data=JSON.parse(manifest.bytes.toString('utf8')) as {
    documentation:Record<string,{path:string;sha256:string;bytes:number}>;
    oracle:{path:string;sha256:string;bytes:number};
  };
  const expected=which==='expected'?data.oracle:data.documentation[which];
  const item=rawFile(root,which);
  if(!expected||expected.path!==materials[which]||expected.sha256!==item.sha256||expected.bytes!==item.sizeBytes)
    throw new AppError(409,'CONFLICT','固定 A08 材料长度或 SHA-256 与清单不同。');
  return item;
}
type Params={id:string};
export function protect(r:FastifyRequest,reply:FastifyReply){
  reply.header('Cache-Control','no-store').header('Cross-Origin-Resource-Policy','same-origin');
  if(r.headers['sec-fetch-site']==='cross-site'||r.headers['sec-fetch-site']==='same-site')
    throw new AppError(403,'FORBIDDEN','合成工程入口仅供本地工作台使用。');
}
export function download(rep:FastifyReply,raw:Buffer,name:string,type='application/json; charset=UTF-8'){
  return rep.type(type).header('Content-Disposition','attachment; filename="'+name+'"')
    .header('X-Content-Type-Options','nosniff').header('X-Content-SHA256',sha(raw)).send(raw);
}
export function registerEngineeringA08Routes(app:FastifyInstance,d:EtlDeps,projects:ProjectService,fixtureRoot:string){
  const options={bodyLimit:4096};
  app.get(runs,async(r,reply)=>{
    protect(r,reply);const {projectId}=object(r.query,['projectId']);
    return success(listRuns(d,projectId===undefined?undefined:identifier(projectId)),r.id);
  });
  app.post(runs,options,async(r,reply)=>{
    protect(r,reply);object(r.query,[]);
    const out=createRun(d,projects,readA08Material(fixtureRoot,'manifest').sha256,r.body);
    return reply.code(out.replayed?200:201).send(success(out,r.id));
  });
  app.get<{Params:Params}>(runs+'/:id',async(r,reply)=>{
    protect(r,reply);object(r.query,[]);
    return success(getRun(d,r.params.id),r.id);
  });
  for(const action of ['advance','cancel','resume','revoke'] as const)
    app.post<{Params:Params}>(runs+'/:id/'+action,options,async(r,reply)=>{
      protect(r,reply);object(r.query,[]);
      // Stopping must continue to work even if a fixture has been moved.
      const manifest=action==='advance'||action==='resume'?readA08Material(fixtureRoot,'manifest').sha256:'';
      return success(changeRun(d,fixtureRoot,manifest,r.params.id,action,r.body),r.id);
    });
  app.get<{Params:Params}>(runs+'/:id/evidence',async(r,reply)=>{
    protect(r,reply);object(r.query,[]);
    return success(evidence(d,r.params.id),r.id);
  });
  app.get<{Params:Params}>(runs+'/:id/evidence/download',async(r,reply)=>{
    protect(r,reply);object(r.query,[]);
    const v=evidence(d,r.params.id);
    return download(reply,Buffer.from(JSON.stringify(v),'utf8'),'A08-'+v.run.id+'.json');
  });
  app.get(base+'/materials',async(r,reply)=>{
    protect(r,reply);object(r.query,[]);
    const items=(Object.keys(materials) as Material[]).map(key=>{
      const {name,sizeBytes,sha256}=readA08Material(fixtureRoot,key);
      return {key,name,sizeBytes,sha256};
    });
    return success({synthetic:true,items},r.id);
  });
  app.get<{Params:{name:string}}>(base+'/materials/:name',async(r,reply)=>{
    protect(r,reply);object(r.query,[]);
    const key=(Object.keys(materials) as Material[]).find(k=>k===r.params.name);
    if(!key)throw new AppError(404,'ROUTE_NOT_FOUND','没有这份固定合成案例材料。');
    const {bytes,name}=readA08Material(fixtureRoot,key);
    return download(reply,bytes,name,name.endsWith('.json')?'application/json; charset=UTF-8':'text/plain; charset=UTF-8');
  });
}
