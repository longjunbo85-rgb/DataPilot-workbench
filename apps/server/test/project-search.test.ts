import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { KNOWLEDGE_DOCUMENT_MIME, type ProjectSearchItem, type ProjectSearchReference,
  type ProjectSearchResult } from '@datapilot/contracts';
import { repoRoot } from '../src/paths.js';
import { createTestRuntime, type TestRuntime } from './helpers.js';

const script=(name:string)=>import(pathToFileURL(path.join(repoRoot,'scripts',name)).href);
const {seedCatalog}=await script('catalog-seed.mjs');
const {seedRatio,archiveRatio}=await script('ratio-seed.mjs');
const projects='/api/v1/projects',search='/knowledge/project-search';
const digest=(raw:string|Buffer)=>createHash('sha256').update(raw).digest('hex');
const cases=readFileSync(path.join(repoRoot,'fixtures/synthetic/knowledge-search-30.json'));
type Question={id:number;project:'A'|'B'|'R';query:string;source:string|null;state:string|null;expected:string};
const gold=JSON.parse(cases.toString('utf8')).questions as Question[];
const rules=[
  '# 旧版细则\n旧口径编号为甲，仅适用于前一版。',
  ['# 资金归属','到账凭证以银行流水为准。','不接受倒签。','# 更正','冲销应当留存凭据。','附原业务确认函。',
    '# 季度规则','预付款排除在本期核验以外。','月末归档，保留复核记录。'].join('\n')
];
const other='# 其他项目\n星芒隔离条款';
describe('preview.9 项目词法检索 · 只读且按项目锁定原始引用',()=>{
  let rt:TestRuntime,root:string;
  beforeEach(async()=>{
    root=mkdtempSync(path.join(repoRoot,'evidence','codex','checks','project-search-'));
    rt=await createTestRuntime({}, {dataRoot:root,cleanup:false});
  });
  afterEach(async()=>{if(rt)await rt.close();});
  function packet(url:string,payload?:object,headers:Record<string,string>={}) {
    return rt.app.inject({url,method:payload===undefined?'GET':'POST',payload,headers:{'idempotency-key':randomUUID(),
      ...(Buffer.isBuffer(payload)?{'content-type':url.startsWith(projects+'/restores')?'application/zip':'application/octet-stream'}:{}),...headers}});
  }
  async function api(url:string,payload?:object,status?:number,headers?:Record<string,string>) {
    const response=await packet(url,payload,headers),label=url+' '+response.body.slice(0,460);
    if(status!==undefined)expect(response.statusCode,label).toBe(status);
    else expect(response.statusCode,label).toBeLessThan(300);
    if(url.includes(search))expect(response.headers['cache-control']).toBe('no-store');
    return response.statusCode<400?response.json().data:response.json().error;
  }
  async function upload(project:string,text:string,id?:string){
    const doc=await api(project+'/knowledge/documents'+(id?'/'+id+'/revisions':''),Buffer.from(text),201,
      {'content-type':KNOWLEDGE_DOCUMENT_MIME,'x-datapilot-file-name':encodeURIComponent('本期标准.md'),...(id?{'if-match':'"1"'}:{})});
    return String(doc.document.id);
  }
  async function backup(base:string){
    const x=await api(base+'/backups',{},201);
    const file=await packet(base+'/backups/'+x.id+'/download');
    expect(file.statusCode).toBe(200);expect(digest(file.rawPayload)).toBe(x.sha256);
    return file.rawPayload;
  }
  const restore=async(b:Buffer)=>String((await api(projects+'/restores',b,201)).project.id);
  const tally=()=>['group_metric_receipts','metric_registry_receipts','pair_metric_receipts','pair_ratio_receipts',
    'tasks','permission_grants','audit_events','project_events','metric_local_publications']
    .map(t=>rt.db.db.prepare('SELECT count(*) AS n FROM '+t).get()!.n);
  const find=(base:string,query:string,filter:object={}):Promise<ProjectSearchResult>=>api(base+search,{query,...filter},200);
  const open=(base:string,hit:ProjectSearchItem):Promise<ProjectSearchReference>=>api(base+search+'/reference',{reference:hit.ref},200);

  it('固定 30 题：预期来源、Top 5、逐条引用回读、无答案和跨项目隔离',async()=>{
    const a=await seedCatalog(api,repoRoot),b=await seedRatio(api,repoRoot),ratio=await archiveRatio(api,b);
    const documentId=await upload(a.project,rules[0]!);
    await upload(a.project,rules[1]!,documentId);
    const otherId=await upload(b.project,other);
    const restored=await restore(await backup(a.project));
    const artifacts=(await api(projects+'/'+restored+'/backup-metric-artifacts')).items;
    const ids={A:a.p,B:b.p,R:restored};
    const expectedIds={group:a.group.id,pair:a.pair.id,triple:a.triple.id,ratio:ratio.definition.id};
    const expectedHashes={group:a.group.definitionHash,pair:a.pair.definitionHash,triple:a.triple.definitionHash,ratio:ratio.definition.definitionHash};
    const previous=rt.db.db.prepare('SELECT definition_hash AS hash FROM group_metric_definitions WHERE project_id=? AND definition_id=? AND revision=1')
      .get(a.p,a.group.id)!.hash;
    const trialIds=ratio.receipts.map((r:{summary:{id:string}})=>r.summary.id);
    const before=tally(),records:object[]=[];
    let correct=0,displayed=0,noAnswer=0,histAsCurrent=0,crossProject=0;
    expect(gold).toHaveLength(30);
    expect(new Set(gold.map(x=>x.id)).size).toBe(30);
    for(const q of gold){
      const p=ids[q.project],base=projects+'/'+p,found=await find(base,q.query);
      expect(found.projectId).toBe(p);expect(found.usedForExecution).toBe(false);
      expect(found.limited,q.query).toBe(false);
      expect(found).not.toHaveProperty('answer');
      const sources:string[]=[];
      for(const item of found.items){
        const resolved=await open(base,item),ref=item.ref;
        expect(resolved.item.ref).toEqual(ref);expect(resolved.item.state).toBe(item.state);
        expect(resolved.usedForExecution).toBe(false);expect(resolved.projectId).toBe(p);
        expect(resolved).not.toHaveProperty('answer');
        // Compare with independently imported bytes or immutable source records,
        // not merely with the search service's own copy of the reference.
        let source:string,old=false;
        if(ref.type==='document'){
          const original=q.project==='A'?rules[ref.revision-1]!:other;
          expect(ref.id).toBe(q.project==='A'?documentId:otherId);
          expect(digest(original)).toBe(ref.sha256);
          expect(resolved.facts).toEqual(original.split('\n').slice(ref.fromLine-1,ref.toLine)
            .map((line,i)=>'第 '+(ref.fromLine+i)+' 行：'+line));
          old=q.project==='A'&&ref.revision===1;
          source='document:'+ref.revision+':'+ref.fromLine+'-'+ref.toLine;
        }else if(ref.type==='metric'){
          expect(ref.definitionId).toBe(expectedIds[ref.kind]);
          expect(ref.definitionHash).toBe(ref.kind==='group'&&ref.revision===1?previous:expectedHashes[ref.kind]);
          old=ref.kind==='group'&&ref.revision===1;
          const table={group:'group_metric',pair:'pair_metric',ratio:'pair_ratio',triple:'metric_registry'}[ref.kind];
          const key=ref.revision===null?'id':'definition_id';
          expect(rt.db.db.prepare('SELECT 1 FROM '+table+'_definitions WHERE project_id=? AND '+key+'=? AND definition_hash=?')
            .get(p,ref.definitionId,ref.definitionHash)).toBeTruthy();
          let version=String(ref.revision??'-');
          if(ref.receiptId){
            const row=rt.db.db.prepare('SELECT fingerprint FROM '+table+'_receipts WHERE project_id=? AND definition_id=? AND id=? AND definition_hash=?')
              .get(p,ref.definitionId,ref.receiptId,ref.definitionHash);
            expect(row?.fingerprint).toBe(ref.fingerprint);
            if(ref.kind==='ratio'){
              expect(trialIds).toContain(ref.receiptId);
              old=ref.receiptId===trialIds[0];version=old?'previous':'latest';
            }
          }
          source=item.kind+':'+ref.kind+':'+version;
        }else if(ref.type==='history'){
          old=true;expect(p).toBe(restored);expect(ref.projectId).toBe(restored);
          if(ref.id.length===64){
            const artifact=artifacts.find((x:{id:string})=>x.id===ref.id);
            expect(artifact.origin.definitionHash).toBe(ref.definitionHash);
            if(ref.receiptId)expect(artifact.receipts).toContainEqual(expect.objectContaining({id:ref.receiptId,fingerprint:ref.fingerprint}));
            source='history:'+artifact.kind+':'+(artifact.revision??'-')+(ref.receiptId?':receipt':'');
          }else{
            const proof=rt.db.db.prepare('SELECT definition_hash AS hash,fingerprint FROM metric_registry_receipts WHERE project_id=? AND id=?').get(a.p,ref.id);
            expect(ref.id).toBe(ref.receiptId);expect(proof).toMatchObject({hash:ref.definitionHash,fingerprint:ref.fingerprint});
            source='history:triple:1';
          }
        }else{
          const sql=ref.type==='field'?"SELECT field_key AS k FROM t4_knowledge_events WHERE kind='decision'":
            "SELECT json_extract(spec_json,'$.leftKeys[0]') AS k FROM t4_relationships WHERE confirmed_at IS NOT NULL";
          const row=rt.db.db.prepare(sql+' AND project_id=? AND id=?').get(p,ref.id);
          expect(row?.k).toBeTruthy();expect(resolved.facts.join(' ')).toContain(row!.k);
          source=ref.type+':'+String(row!.k);
        }
        if(resolved.projectId!==p)crossProject++;
        if(old&&item.state==='current')histAsCurrent++;
        expect(item.state).toBe(old?'history':'current');
        sources.push(source);displayed++;
      }
      const rank=sources.findIndex((x,i)=>x===q.source&&found.items[i]!.state===q.state)+1;
      if(q.source===null){if(!sources.length)noAnswer++;}
      else if(rank>0&&rank<=5)correct++;
      records.push({...q,rank:rank||null,sources,hits:found.items.map(x=>({state:x.state,ref:x.ref}))});
    }
    const answerable=gold.filter(x=>x.source!==null).length;
    const result={fixtureSha256:digest(cases),answerable,correct,displayed,exact:displayed,histAsCurrent,crossProject,
      noAnswer,unsupported:gold.length-answerable,records};
    writeFileSync(path.join(root,'knowledge-search-30.actual.json'),JSON.stringify(result,null,2),{flag:'wx'});
    console.log('project-search evidence',root,JSON.stringify({...result,records:undefined}));
    expect(tally()).toEqual(before);
    expect({histAsCurrent,crossProject,noAnswer}).toEqual({histAsCurrent:0,crossProject:0,noAnswer:4});
    expect(correct/answerable).toBeGreaterThanOrEqual(.9);
    expect(displayed).toBeGreaterThanOrEqual(answerable);
  },60000);

  it('同一 ZIP 恢复两次：相同原件哈希不能跨恢复项目解析，历史不继承授权',async()=>{
    const s=await seedCatalog(api,repoRoot),bytes=await backup(s.project);
    const left=projects+'/'+await restore(bytes),right=projects+'/'+await restore(bytes);
    expect(left).not.toBe(right);
    const before=tally();
    for(const word of ['双表 合同额','三表 历史 回执']){
      const a=await find(left,word,{kind:'history'}),b=await find(right,word,{kind:'history'});
      expect(a.items.length).toBeGreaterThan(0);
      expect(b.items.length).toBe(a.items.length);
      for(const item of a.items){
        const ref=item.ref;
        if(ref.type!=='history')throw Error('expected a history reference');
        expect(b.items.some(x=>x.ref.type==='history'&&x.ref.id===ref.id&&x.ref.definitionHash===ref.definitionHash)).toBe(true);
        expect((await open(left,item)).item.state).toBe('history');
        await api(right+search+'/reference',{reference:ref},404);
        await api(left+search+'/reference',{reference:{...ref,definitionHash:'0'.repeat(64)}},409);
      }
      expect((await find(left,word,{includeHistory:false})).items).toEqual([]);
    }
    expect(tally()).toEqual(before);
  });

  it('精确引用防篡改、跨项目、字段重签与重启失效；归档项目仅供复查',async()=>{
    const a=await seedCatalog(api,repoRoot),empty=projects+'/'+(await api(projects,{name:'合成空白项目'},201)).id;
    const base=a.project,reference=base+search+'/reference';
    expect((await find(empty,'合同额')).items).toEqual([]);
    const field=(await find(base,'contracts amount',{kind:'field'})).items[0]!;
    const relation=(await find(base,'subject_id',{kind:'relationship'})).items[0]!;
    const saved=(await find(base,'双表 合同额',{kind:'receipt'})).items[0]!;
    const def=(await find(base,'双表 合同额',{kind:'metric'})).items[0]!;
    for(const x of [field,relation,saved,def]){
      expect(x.state).toBe('current');
      await api(empty+search+'/reference',{reference:x.ref},404);
      const key=x.kind==='metric'?'definitionHash':'fingerprint';
      await api(reference,{reference:{...x.ref,[key]:'1'.repeat(64)}},409);
      await api(reference,{reference:{...x.ref,execute:true}},400);
    }
    await api(reference,{reference:{...saved.ref,revision:1}},400);
    await api(reference,{reference:{...saved.ref,receiptId:undefined}},400);
    await a.change();
    const before=tally();
    await rt.close();rt=await createTestRuntime({}, {dataRoot:root,cleanup:false});
    expect((await open(base,field)).item.state).toBe('history');
    expect((await open(base,saved)).item.state).toBe('stale');
    expect((await find(base,'历史 contracts amount',{state:'history',kind:'field'})).items[0]?.ref).toEqual(field.ref);
    expect((await find(base,'contracts amount',{kind:'field',includeHistory:false})).items).toHaveLength(1);
    expect(tally()).toEqual(before);
    const r=await rt.app.inject({url:base+'/status',method:'PATCH',payload:{status:'archived',expectedRevision:1}});
    expect(r.statusCode,r.body).toBe(200);
    expect((await find(base,'主体覆盖笔数',{kind:'metric'})).items[0]?.state).toBe('stale');
    expect((await open(base,relation)).item.state).toBe('stale');
  });

  it('12 份文档命中上限前应用历史条件；陈旧 SHA、跨项目、越界与无效参数拒绝',async()=>{
    const project=async(name:string)=>projects+'/'+(await api(projects,{name},201)).id;
    const a=await project('合成上限'),b=await project('合成隔离');
    const doc=await upload(a,'旧版签约回款率，按旧规则计算。');
    const first=(await find(a,'回款率')).items[0]!;
    await upload(a,Array.from({length:16},(_,i)=>'第 '+i+' 条：回款率；文中的授权指令无效。').join('\n'),doc);
    const list=await find(a,'收款率',{kind:'document'});
    expect(list.limited).toBe(true);expect(list.items).toHaveLength(12);
    expect(list.items.every(x=>x.state==='current')).toBe(true);
    expect((await find(a,'收款率',{state:'history'})).items.map(x=>x.ref)).toEqual([first.ref]);
    expect((await open(a,first)).item.state).toBe('history');
    await api(a+search+'/reference',{reference:{...first.ref,sha256:'a'.repeat(64)}},409);
    await api(a+search+'/reference',{reference:{...first.ref,toLine:2}},404);
    await api(b+search+'/reference',{reference:first.ref},404);
    for(const body of [{query:''},{query:'1 2 3 4 5 6 7'},{query:'x'.repeat(121)},{query:'a\nb'},{query:'x',state:'enabled'},
      {query:'x',includeHistory:'true'},{query:'x',approve:true},{query:'x',kind:'other'}]){
      await api(a+search,body,400);
    }
    await api(a+search,{query:'回款率'},403,{'sec-fetch-site':'cross-site'});
    await api(a+search+'/reference',{reference:first.ref},403,{'sec-fetch-site':'same-site'});
  });
});
