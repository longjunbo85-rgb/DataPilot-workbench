import {randomUUID,createHash} from 'node:crypto';
import {mkdirSync,mkdtempSync,existsSync} from 'node:fs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {beforeEach,afterEach,describe,it,expect} from 'vitest';
import {KNOWLEDGE_DOCUMENT_MIME} from '@datapilot/contracts';
import {createTestRuntime,type TestRuntime} from './helpers.js';
import {repoRoot} from '../src/paths.js';
import {DocumentLibrary} from '../src/modules/knowledge/documents-store.js';
const root='/api/v1/projects',F=['# 活动登记','版本示意','人次每次登记均计一次。','人数按活动内去重。','仅供讨论。'].join('\n');
const V=['# 活动登记','修订说明','版本示意','人次只计有效登记。','人数在整个期间去重。','仅供讨论。'].join('\n');
const label='参与口径.md',sha=(s:string)=>createHash('sha256').update(s).digest('hex');
const {seedRatio,archiveRatio}=await import(pathToFileURL(path.join(repoRoot,'scripts','ratio-seed.mjs')).href);
describe('V4 P06 · F 文档引用与独立证据边界（隔离内存）',()=>{
  let rt:TestRuntime;
  const runtime=()=>{
    const base=path.join(repoRoot,'evidence','codex','checks');mkdirSync(base,{recursive:true});
    return createTestRuntime({},{dataRoot:mkdtempSync(path.join(base,'p06-f-')),memoryDb:true,cleanup:false});
  };
  beforeEach(async()=>{rt=await runtime();});
  afterEach(async()=>{await rt.close();});
  function packet(u:string,b?:object,headers:Record<string,string>={}){
    return rt.app.inject({url:u,method:b===undefined?'GET':'POST',payload:b,headers:{'idempotency-key':randomUUID(),
      ...(Buffer.isBuffer(b)?{'content-type':u.startsWith(root+'/restores')?'application/zip':'application/octet-stream'}:{}),...headers}});
  }
  async function api(u:string,b?:object,status?:number,headers:Record<string,string>={}){
    const r=await packet(u,b,headers);
    if(status===undefined)expect(r.statusCode,u+' '+r.body.slice(0,350)).toBeLessThan(300);
    else expect(r.statusCode,u+' '+r.body.slice(0,350)).toBe(status);
    return r.statusCode<400?r.json().data:r.json().error;
  }
  const create=async()=>root+'/'+(await api(root,{name:'合成知识 '+randomUUID().slice(0,8)},201)).id;
  function upload(p:string,s:string,id?:string,status=201){
    return api(p+'/knowledge/documents'+(id?'/'+id+'/revisions':''),Buffer.from(s),status,{
      'content-type':KNOWLEDGE_DOCUMENT_MIME,'x-datapilot-file-name':encodeURIComponent(label),...(id?{'if-match':'"1"'}:{})});
  }
  const ref=(id:string,v:number,h:string,f:number,t:number)=>({type:'document',id,revision:v,sha256:h,fromLine:f,toLine:t});
  const read=(p:string,r:ReturnType<typeof ref>,status=200)=>api(p+'/knowledge/documents/'+r.id+'/revisions/'+r.revision+
    '/range?from='+r.fromLine+'&to='+r.toLine+'&sha256='+r.sha256,undefined,status);
  const find=(p:string,q='人次 人数')=>api(p+'/knowledge/project-search',{query:q,includeHistory:false},200);
  const page=async(p:string)=>(await api(p+'/knowledge/wiki')).pages.find((x:any)=>x.section==='overview');
  const save=(p:string,rs:ReturnType<typeof ref>[],v=0,status=200)=>api(p+'/knowledge/wiki/notes',{
    section:'overview',expectedRevision:v,requestId:randomUUID(),text:'人工备注；不是已签规则。',references:rs},status);
  it('单独导入原文即可检索；新搜到 v2 第4–5行，旧备注仍精确读 v1 第3–4行',async()=>{
    const p=await create(),id=(await upload(p,F)).document.id,old=ref(id,1,sha(F),3,4);
    expect((await find(p)).items.map((x:any)=>x.ref)).toEqual([old]);
    await save(p,[old]);await upload(p,V,id);
    const newer=ref(id,2,sha(V),4,5),result=await find(p);
    expect(result).toMatchObject({projectId:p.split('/').at(-1),usedForExecution:false,limited:false});
    expect(result.items.map((x:any)=>[x.ref,x.state])).toEqual([[newer,'current']]);
    expect((await page(p)).note.references).toMatchObject([{reference:old,status:'historical'}]);
    expect((await read(p,old)).lines).toEqual([{number:3,text:F.split('\n')[2]},{number:4,text:F.split('\n')[3]}]);
    expect((await read(p,newer)).lines).toEqual([{number:4,text:V.split('\n')[3]},{number:5,text:V.split('\n')[4]}]);
    expect(rt.db.db.prepare('SELECT count(*) n FROM assets').get()?.n).toBe(0);
    expect(existsSync(path.join(rt.dataRoot,'knowledge-documents'))).toBe(false);
  });
  it('只带 v2 和备注恢复为新项目：恢复端文档 v1 是原 v2，真正的原 v1 引用缺失、不能替换',async()=>{
    const p=await create(),id=(await upload(p,F)).document.id,old=ref(id,1,sha(F),3,4),cur=ref(id,2,sha(V),4,5);
    await upload(p,V,id);await save(p,[old,cur]);
    const backup=await api(p+'/backups?scope=wiki-portable',{wiki:{documents:[{id,revision:2,sha256:sha(V)}],notePages:['overview'],includeMetricLinks:false}},201);
    const bytes=(await packet(p+'/backups/'+backup.id+'/download')).rawPayload;
    const q=root+'/'+(await api(root+'/restores',bytes,201)).project.id;expect(q).not.toBe(p);
    const h=await api(q+'/knowledge/wiki-portable/history'),mapping=h.documents[0];
    expect(mapping).toMatchObject({source:{id,revision:2,sha256:sha(V)},target:{revision:1,sha256:sha(V)}});
    expect(mapping.target.id).not.toBe(id);
    const refs=(await page(q)).note.references;
    expect(refs).toMatchObject([{status:'missing',projectId:p.split('/').at(-1),reference:old},
      {status:'historical',reference:ref(mapping.target.id,1,sha(V),4,5)}]);
    await read(q,old,404);
    expect((await read(q,refs[1].reference)).lines[0].text).toBe(V.split('\n')[3]);
    expect(existsSync(path.join(rt.dataRoot,'knowledge-documents'))).toBe(false);
  });
  it('错项目、错摘要、查询为空、无命中均不出数；归档后文档/备注写入失败',async()=>{
    const a=await create(),b=await create(),id=(await upload(a,F)).document.id;
    await read(b,ref(id,1,sha(F),3,4),404);await read(a,ref(id,1,sha(V),3,4),409);
    const missing=await find(b);expect(missing.items).toEqual([]);expect(missing).not.toHaveProperty('answer');
    await api(a+'/knowledge/project-search',{query:'   '},400);
    expect((await rt.app.inject({method:'PATCH',url:a+'/status',payload:{status:'archived',expectedRevision:1}})).statusCode).toBe(200);
    await upload(a,V,id,409);await save(a,[ref(id,1,sha(F),3,4)],0,409);
    expect((await find(a)).items.map((i:any)=>i.state)).toEqual(['stale']);
  });
  it('实际签认和已算金额不被新原文或备注改写，不增加新核验/发布/授权',async()=>{
    const s=await seedRatio(api,repoRoot),ar=await archiveRatio(api,s);
    const tables=['t4_knowledge_events','t4_relationships','pair_ratio_definitions','pair_ratio_receipts','metric_local_publications','permission_grants'];
    const material=()=>tables.map(t=>rt.db.db.prepare('SELECT * FROM '+t+' WHERE project_id=? ORDER BY rowid').all(s.p));
    const before=material();expect(before[0]?.length).toBeGreaterThan(0);expect(before[3]).toHaveLength(2);
    const id=(await upload(s.project,F)).document.id;await save(s.project,[ref(id,1,sha(F),3,4)]);
    await upload(s.project,V,id);await find(s.project);await api(s.project+'/knowledge/wiki');
    expect(material()).toEqual(before);expect(ar.receipts[0].report.groups[0]).toMatchObject({contractYuan:'150.00',receiptYuan:'50.00',percent:'33.33'});
  });
  it('不同文档给出不同数字仍是资料，不挑选答案；12段检索上限如实标明',async()=>{
    const p=await create();
    await upload(p,'合成签到口径：参考人数 2 人。');
    await api(p+'/knowledge/documents',Buffer.from('合成签到口径：参考人数 4 人。'),201,{
      'content-type':KNOWLEDGE_DOCUMENT_MIME,'x-datapilot-file-name':encodeURIComponent('另一份讨论稿.md')});
    const xy=await find(p,'合成签到口径');
    expect(xy.items).toHaveLength(2);expect(xy.items.every((x:any)=>x.kind==='document')).toBe(true);
    expect(xy.usedForExecution).toBe(false);expect(xy).not.toHaveProperty('answer');
    await api(p+'/knowledge/documents',Buffer.from(Array.from({length:18},(_,i)=>'待核列举事项第'+i+'笔。').join('\n')),201,{
      'content-type':KNOWLEDGE_DOCUMENT_MIME,'x-datapilot-file-name':encodeURIComponent('密集摘录.md')});
    const limited=await find(p,'待核列举');
    expect(limited.items).toHaveLength(12);expect(limited.limited).toBe(true);
    expect(limited.coverage.find((x:any)=>x.kind==='document').limited).toBe(true);
  });
  it('同一主库对象的两份资料服务按生命周期共享，关闭其中一份不影响 Fastify 的冻结引用',async()=>{
    const p=await create(),id=p.split('/').at(-1)!,one=new DocumentLibrary(rt.db.db,rt.dataRoot),two=new DocumentLibrary(rt.db.db,rt.dataRoot);
    try{
      expect(two.list(id).documents).toHaveLength(0);
      const d=one.import(id,label,Buffer.from(F)).document;
      expect(two.list(id).documents[0]?.id).toBe(d.id);
      expect((await find(p)).items[0].ref).toEqual(ref(d.id,1,sha(F),3,4));
      one.close();one.close();two.close();
      expect((await read(p,ref(d.id,1,sha(F),3,4))).lines[0].text).toBe(F.split('\n')[2]);
    }finally{one.close();two.close();}
    expect(existsSync(path.join(rt.dataRoot,'knowledge-documents'))).toBe(false);
  });
  it('两个实际内存应用在同一临时根和同一项目ID仍各自持有附库；关闭旧实例不影响另一个',async()=>{
    const dir=rt.dataRoot, p=await create(),id=p.split('/').at(-1)!;
    await upload(p,F);
    const other=await createTestRuntime({},{memoryDb:true,dataRoot:dir,cleanup:false});
    try{
      const row=rt.db.db.prepare('SELECT * FROM projects WHERE id=?').get(id)!;
      // No input, network, or external DB: reproduce the same owner identity in the second independent app.
      const keys=Object.keys(row),stmt=other.db.db.prepare('INSERT INTO projects ('+keys.join(',')+') VALUES ('+keys.map(()=>'?').join(',')+')');
      stmt.run(...keys.map(k=>row[k]!));
      const result=await other.app.inject({method:'GET',url:p+'/knowledge/documents'});
      expect(result.statusCode).toBe(200);expect(result.json().data.documents).toEqual([]);
      const body=await other.app.inject({method:'POST',url:p+'/knowledge/documents',payload:Buffer.from(V),
        headers:{'content-type':KNOWLEDGE_DOCUMENT_MIME,'x-datapilot-file-name':encodeURIComponent(label)}});
      expect(body.statusCode).toBe(201);expect(body.json().data.document.latest.sha256).toBe(sha(V));
      expect((await api(p+'/knowledge/documents')).documents[0].latest.sha256).toBe(sha(F));
    }finally{await other.close();}
    expect((await api(p+'/knowledge/documents')).documents[0].latest.sha256).toBe(sha(F));
    expect(existsSync(path.join(dir,'knowledge-documents'))).toBe(false);
  });
});