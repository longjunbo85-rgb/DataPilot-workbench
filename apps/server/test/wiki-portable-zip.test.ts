import { createHash,randomUUID } from 'node:crypto';
import { mkdtempSync,readdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import AdmZip from 'adm-zip';
import { afterEach,beforeEach,describe,expect,it } from 'vitest';
import type { DocumentRangePointer,LocalKnowledgeDocument,WikiPortableSelection } from '@datapilot/contracts';
import { repoRoot } from '../src/paths.js';
import { withTransaction } from '../src/db/transaction.js';
import { AuditRepository } from '../src/modules/audit/repository.js';
import { TaskEventRepository } from '../src/modules/tasks/events.js';
import { ProjectRepository } from '../src/modules/projects/repository.js';
import { WIKI_PORTABLE_PATH,decodeWikiPortable } from '../src/modules/projects/wiki-portable.js';
import { WikiPortablePort } from '../src/modules/projects/wiki-portable-journal.js';
import { DocumentLibrary } from '../src/modules/knowledge/documents-store.js';
import { createTestRuntime,type TestRuntime } from './helpers.js';
const ratios=await import(pathToFileURL(path.join(repoRoot,'scripts','ratio-seed.mjs')).href);
const P='/api/v1/projects';
const wiki=(p:string)=>P+'/'+p+'/knowledge/wiki';
const moved=(p:string)=>P+'/'+p+'/knowledge/wiki-portable/history';
const indicatorCitation=(p:string)=>P+'/'+p+'/knowledge/metric-doc-links';
const ptr=(d:LocalKnowledgeDocument):DocumentRangePointer=>({
  id:d.id,revision:d.latest.revision,sha256:d.latest.sha256,fromLine:2,toLine:3
});
const choose=(d:LocalKnowledgeDocument)=>({id:d.id,revision:d.latest.revision,sha256:d.latest.sha256});
const full='合成演示规则 v2\n按合同核对。\n保留原行。\n',base='合成演示规则 v1\n旧期间规则。\n保留旧原行。\n';
const digest=(b:Buffer)=>createHash('sha256').update(b).digest('hex');
const fetchRange=(p:string,r:DocumentRangePointer)=>P+'/'+p+'/knowledge/documents/'+r.id+'/revisions/'+r.revision+
  '/range?from='+r.fromLine+'&to='+r.toLine+'&sha256='+r.sha256;
function change(zipBytes:Buffer,fn:(manifest:any,zip:AdmZip)=>void){
  const zip=new AdmZip(zipBytes),manifest=JSON.parse(zip.readAsText('manifest.json'));
  fn(manifest,zip);
  zip.updateFile('manifest.json',Buffer.from(JSON.stringify(manifest)));
  return zip.toBuffer();
}
describe('preview.10 项目 Wiki 的精确选集 ZIP 与跨库协议',()=>{
  let root:string,rt:TestRuntime,library:DocumentLibrary;
  async function open(){
    rt=await createTestRuntime({},{dataRoot:root,cleanup:false});
    library=new DocumentLibrary(rt.db.db,root);
  }
  async function close(){library.close();await rt.close();}
  beforeEach(async()=>{
    root=mkdtempSync(path.join(repoRoot,'evidence','codex','checks','wiki-portable-zip-'));await open();
  });
  afterEach(close);
  async function req(url:string,body?:object,status?:number,key?:string){
    const r=await rt.app.inject({url,method:body===undefined?'GET':'POST',payload:body,
      headers:{'idempotency-key':key??randomUUID(),...(Buffer.isBuffer(body)?{'content-type':'application/zip'}:{})}});
    const info=url+' '+r.body.slice(0,640);
    if(status!==undefined)expect(r.statusCode,info).toBe(status);
    else expect(r.statusCode,info).toBeLessThan(300);
    return r;
  }
  const api=async(u:string,d?:object,s?:number,k?:string)=>{
    const r=await req(u,d,s,k);return r.statusCode<400?r.json().data:r.json().error;
  };
  const project=async()=>String((await api(P,{name:'合成 Wiki '+randomUUID().slice(0,6)},201)).id);
  const zip=async(p:string,scope:string,selection?:WikiPortableSelection)=>{
    const res=await api(P+'/'+p+'/backups?scope='+scope,selection?{wiki:selection}:{},201);
    return (await req(P+'/'+p+'/backups/'+res.id+'/download',undefined,200)).rawPayload;
  };
  const restored=async(bytes:Buffer,key?:string)=>api(P+'/restores',bytes,201,key);
  const notes=(p:string,refs:DocumentRangePointer[]=[])=>api(wiki(p)+'/notes',{
    section:'overview',text:'手写备注必须保留。',expectedRevision:0,requestId:randomUUID(),
    references:refs.map(r=>({type:'document',...r}))
  },200);
  const count=(table:string,p?:string)=>Number(rt.db.db.prepare(
    'SELECT count(*) AS n FROM '+table+(p?' WHERE project_id=?':'')).get(...(p?[p]:[]))?.n);
  const markerRoot=()=>path.join(root,'tmp','wiki-portable-staging');
  const annexCounts=(p:string)=>{
    const a=new DatabaseSync(path.join(root,'knowledge-documents','library.sqlite'),{readOnly:true});
    try{return ['documents','revisions'].map(t=>Number(a.prepare('SELECT count(*) AS n FROM '+t+' WHERE project=?').get(p)?.n));}
    finally{a.close();}
  };

  it('资料专用包只携带选中版本与备注；跨项目和未选原文保持缺失，重启后原文 SHA 相同',async()=>{
    const p=await project(),old=library.import(p,'口径.md',Buffer.from(base)).document,
      newDoc=library.import(p,'口径.md',Buffer.from(full),old).document,
      other=library.import(p,'不打包的原件.md',Buffer.from('别的说明\n甲\n乙\n')).document;
    await notes(p,[ptr(old),ptr(newDoc),ptr(other)]);
    const packageFile=await zip(p,'wiki-portable',{documents:[choose(newDoc)],notePages:['overview'],includeMetricLinks:false}),
      archive=new AdmZip(packageFile),manifest=JSON.parse(archive.readAsText('manifest.json'));
    expect(archive.getEntries().map(e=>e.entryName).sort()).toEqual([WIKI_PORTABLE_PATH,'manifest.json'].sort());
    expect(manifest).toMatchObject({scope:'wiki-portable',files:[],project:{description:null,layers:[],config:{}},
      wikiPortable:{counts:{documents:1,docVersions:1,notePages:1,metricLinks:0,missingDocumentLinks:0}}});
    expect(JSON.parse(archive.readAsText(WIKI_PORTABLE_PATH)).documents.map((d:any)=>[d.id,d.revision,d.sha256]))
      .toEqual([[newDoc.id,2,newDoc.latest.sha256]]);
    expect(await api(P+'/restores/preview',packageFile,200)).toMatchObject({assetCount:0,wikiPortable:manifest.wikiPortable.counts});
    const key=randomUUID(),receipt=await restored(packageFile,key),q=String(receipt.project.id);
    expect(await restored(packageFile,key)).toEqual(receipt);
    expect(q).not.toBe(p);
    const imported=await api(moved(q),undefined,200), mapping=imported.documents[0],target=mapping.target;
    expect(mapping.source).toEqual(choose(newDoc));
    expect(target).toMatchObject({revision:1,sha256:newDoc.latest.sha256});
    expect(target.id).not.toBe(newDoc.id);
    await api(fetchRange(q,ptr(old)),undefined,404);
    await api(fetchRange(p,{...ptr(newDoc),...target}),undefined,404);
    expect((await req(P+'/'+q+'/knowledge/documents/'+target.id+'/revisions/1/original',undefined,200)).rawPayload)
      .toEqual(Buffer.from(full));
    const page=(await api(wiki(q),undefined,200)).pages.find((x:any)=>x.section==='overview');
    expect(page.note.text).toBe('手写备注必须保留。');
    expect(page.note.references.map((r:any)=>r.status)).toEqual(['missing','historical','missing']);
    expect(annexCounts(p)).toEqual([2,3]);expect(annexCounts(q)).toEqual([1,1]);
    expect(readdirSync(markerRoot())).toEqual([]);
    await close();await open();
    expect(await api(moved(q),undefined,200)).toEqual(imported);
    expect((await api(fetchRange(q,{...target,fromLine:2,toLine:3}),undefined,200)).lines[0].text).toBe('按合同核对。');
  });

  it('默认不含资料；选择并入完整 ZIP 后迁入只读指标引用，不恢复执行资格且遗漏的原始版本明示',async()=>{
    const s=await ratios.seedRatio(api,repoRoot),p=String(s.p);
    const {definition}=await ratios.archiveRatio(api,s);
    const x=library.import(p,'合同案例.md',Buffer.from(base)).document;
    await api(indicatorCitation(p),{metric:{kind:'ratio',definitionId:definition.id,definitionHash:definition.definitionHash,revision:null},
      document:ptr(x),reason:'这里只提供业务核对依据。',confirm:true,requestId:randomUUID()},201);
    const y=library.import(p,'合同案例.md',Buffer.from(full),x).document;
    const normal=await zip(p,'project');
    expect(new AdmZip(normal).getEntry(WIKI_PORTABLE_PATH)).toBeNull();
    expect((await api(P+'/restores/preview',normal,200)).wikiPortable).toBeUndefined();
    const adjusted=await zip(p,'project',{documents:[choose(y)],notePages:[],includeMetricLinks:true});
    const preview=await api(P+'/restores/preview',adjusted,200);
    expect(preview).toMatchObject({assetCount:2,wikiPortable:{documents:1,docVersions:1,notePages:0,metricLinks:1,missingDocumentLinks:1}});
    const q=String((await restored(adjusted)).project.id),h=await api(moved(q),undefined,200);
    expect(h.links).toMatchObject([{status:'missing',document:ptr(x),metric:{definitionId:definition.id}}]);
    expect(h.links[0].target).toBeUndefined();
    expect(count('metric_document_links',q)).toBe(0);
    expect(count('pair_ratio_definitions',q)).toBe(0);
    const history=await api(P+'/'+q+'/knowledge/project-search',{query:definition.name,includeHistory:true},200);
    expect(history.items.some((r:any)=>r.kind==='history')).toBe(true);
    expect(history.items.some((r:any)=>r.kind==='metric'&&r.state==='current')).toBe(false);
  });

  it('SHA/缺正文/同文件伪造包、旧 schema 声明和跨站请求被拦在创建新工作区之前',async()=>{
    const p=await project(),d=library.import(p,'核对.md',Buffer.from(base)).document;
    const selected={documents:[choose(d)],notePages:[],includeMetricLinks:false};
    const bytes=await zip(p,'wiki-portable',selected);
    const start=count('projects');
    const wrongHash=change(bytes,(_m,z)=>z.updateFile(WIKI_PORTABLE_PATH,Buffer.from('{"bad":true}')));
    const missing=change(bytes,(_m,z)=>z.deleteFile(WIKI_PORTABLE_PATH));
    const substituted=change(bytes,(m,z)=>{
      const doc=JSON.parse(z.readAsText(WIKI_PORTABLE_PATH));
      doc.documents[0].bodyBase64=Buffer.from(full).toString('base64');
      const body=Buffer.from(JSON.stringify(doc));z.updateFile(WIKI_PORTABLE_PATH,body);
      m.wikiPortable.sizeBytes=body.length;m.wikiPortable.sha256=digest(body);
    });
    const wrongScope=change(bytes,m=>{m.schemaVersion=17;});
    const cross=change(bytes,(m,z)=>{
      const item=JSON.parse(z.readAsText(WIKI_PORTABLE_PATH));item.originProjectId=randomUUID();
      const block=Buffer.from(JSON.stringify(item));z.updateFile(WIKI_PORTABLE_PATH,block);
      m.wikiPortable.sizeBytes=block.length;m.wikiPortable.sha256=digest(block);
    });
    for(const tampered of [wrongHash,missing,substituted,wrongScope,cross]){
      await api(P+'/restores/preview',tampered,400);
      await api(P+'/restores',tampered,400);
    }
    const forbidden=await rt.app.inject({url:P+'/'+p+'/backups?scope=wiki-portable',method:'POST',
      headers:{'sec-fetch-site':'cross-site'},payload:{wiki:selected}});
    expect(forbidden.statusCode).toBe(403);
    expect(count('projects')).toBe(start);
  });

  it('独立附库写入后主库失败由真实 API 补偿；模拟未清理的中断在下一次启动回收精确新 ID',async()=>{
    const p=await project(),d=library.import(p,'合成.md',Buffer.from(base)).document;
    const data=await zip(p,'wiki-portable',{documents:[choose(d)],notePages:[],includeMetricLinks:false});
    const db=rt.db.db;
    db.exec("CREATE TRIGGER fail_after_annex BEFORE INSERT ON project_wiki_portable_history BEGIN SELECT RAISE(ABORT,'probe only'); END");
    const mainBefore=count('projects');await api(P+'/restores',data,500);
    expect(count('projects')).toBe(mainBefore);
    expect(readdirSync(markerRoot())).toEqual([]);
    expect(annexCounts(p)).toEqual([1,1]);
    db.exec('DROP TRIGGER fail_after_annex');
    const portable=new AdmZip(data),man=JSON.parse(portable.readAsText('manifest.json'));
    const payload=decodeWikiPortable(portable.readFile(WIKI_PORTABLE_PATH)!,man.wikiPortable,p);
    const audit=new AuditRepository(db),events=new TaskEventRepository(db),repo=new ProjectRepository(db,events,audit);
    const port=new WikiPortablePort(db,library,path.join(root,'tmp')), target=randomUUID();
    expect(()=>withTransaction(db,()=>{
      repo.create({id:target,name:'未提交的合成恢复',description:null,templateId:'blank',templateVersion:1,projectType:'general',
        layers:[],config:{},directoryName:'project-'+target,idempotencyKey:randomUUID(),workspaceId:'local-workspace',actorId:'local-user'});
      port.restore(target,payload);
      throw Error('simulated context lost before cleanup');
    })).toThrow('simulated context lost');
    expect(count('projects')).toBe(mainBefore);
    expect(annexCounts(target)).toEqual([1,1]);
    expect(readdirSync(markerRoot())).toEqual([target+'.json']);
    await close();await open();
    expect(readdirSync(markerRoot())).toEqual([]);
    expect(annexCounts(target)).toEqual([0,0]);expect(annexCounts(p)).toEqual([1,1]);
    expect(count('projects')).toBe(mainBefore);
    expect((await restored(data)).wikiPortable.docVersions).toBe(1);
  });
});
