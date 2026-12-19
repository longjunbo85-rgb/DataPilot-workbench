import { createHash,randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach,beforeEach,describe,expect,it } from 'vitest';
import {
  KNOWLEDGE_DOCUMENT_MIME,WIKI_SECTIONS,type LocalDocumentMutation,type PortableWikiNotes,type ProjectSearchRef,
  type ProjectWiki,type WikiHistory,type WikiMutation,type WikiSection
} from '@datapilot/contracts';
import { withTransaction } from '../src/db/transaction.js';
import { exportWikiNotes,parsePortableWikiNotes,restoreWikiNotes } from '../src/modules/knowledge/project-wiki.js';
import { repoRoot } from '../src/paths.js';
import { createTestRuntime,type TestRuntime } from './helpers.js';

const script=(name:string)=>import(pathToFileURL(path.join(repoRoot,'scripts',name)).href);
const {seedCatalog}=await script('catalog-seed.mjs');
const {seedRatio,archiveRatio}=await script('ratio-seed.mjs');
const projects='/api/v1/projects',wiki='/knowledge/wiki',sourceRef='/knowledge/project-search/reference';
const documentText='# 合成账本\n六月对账应核对以来自本地封存的数据。\n不自动发布。';
const sha=(txt:string)=>createHash('sha256').update(txt).digest('hex');
const page=(result:ProjectWiki,section:WikiSection)=>result.pages.find(p=>p.section===section)!;
describe('preview.10 项目 Wiki · 当前事实、人工修订和范围锁定',()=>{
  let rt:TestRuntime,root:string;
  beforeEach(async()=>{
    root=mkdtempSync(path.join(repoRoot,'evidence','codex','checks','project-wiki-'));
    rt=await createTestRuntime({}, {dataRoot:root,cleanup:false});
  });
  afterEach(async()=>{if(rt)await rt.close();});
  async function api(url:string,payload?:object,status?:number,headers:Record<string,string>={}){
    const r=await rt.app.inject({url,method:payload===undefined?'GET':'POST',payload,headers:{'idempotency-key':randomUUID(),
      ...(Buffer.isBuffer(payload)?{'content-type':'application/octet-stream'}:{}),...headers}});
    if(status===undefined)expect(r.statusCode,url+' '+r.body.slice(0,450)).toBeLessThan(300);
    else expect(r.statusCode,url+' '+r.body.slice(0,450)).toBe(status);
    if(url.includes(wiki))expect(r.headers['cache-control']).toBe('no-store');
    return r.statusCode<400?r.json().data:r.json().error;
  }
  async function upload(base:string,text:string,name:string,id?:string):Promise<LocalDocumentMutation>{
    return api(base+'/knowledge/documents'+(id?'/'+id+'/revisions':''),Buffer.from(text),201,
      {'content-type':KNOWLEDGE_DOCUMENT_MIME,'x-datapilot-file-name':encodeURIComponent(name),...(id?{'if-match':'"1"'}:{})});
  }
  const get=(base:string):Promise<ProjectWiki>=>api(base+wiki,undefined,200);
  const history=(base:string,section?:WikiSection):Promise<WikiHistory>=>api(base+wiki+'/history'+(section?'?section='+section:''),undefined,200);
  const fresh=(section:WikiSection,expectedRevision=0)=>({section,expectedRevision,requestId:randomUUID()});
  const save=(base:string,text:string,section:WikiSection,expectedRevision=0,references?:ProjectSearchRef[]):Promise<WikiMutation>=>
    api(base+wiki+'/notes',{...fresh(section,expectedRevision),text,...(references?{references}:{})},200);
  const tallies=()=>['tasks','permission_grants','audit_events','metric_registry_receipts','group_metric_receipts',
    'pair_metric_receipts','pair_ratio_receipts','metric_local_publications']
    .map(t=>rt.db.db.prepare('SELECT count(*) AS n FROM '+t).get()!.n);
  const empty=async(name:string)=>{const p=(await api(projects,{name},201)).id as string;return {p,base:projects+'/'+p};};
  const docRef=(doc:LocalDocumentMutation):ProjectSearchRef=>({type:'document',id:doc.document.id,revision:doc.document.latest.revision,
    sha256:doc.document.latest.sha256,fromLine:2,toLine:2});

  it('五类按需页面，原回执数值进出一致；刷新、重启与文档改名不会覆盖人工备注或弄错指纹',async()=>{
    const s=await seedCatalog(api,repoRoot),r=await seedRatio(api,repoRoot),ratio=await archiveRatio(api,r);
    const original=await upload(s.project,documentText,'六月 A03 合成看账说明.md'),doc=docRef(original);
    const before=tallies(),w=await get(s.project);
    expect(w).toMatchObject({projectId:s.p,readOnly:false,usedForExecution:false});
    expect(w.pages.map(x=>x.section)).toEqual(WIKI_SECTIONS);
    expect(w.pages.every(x=>x.revision===0&&x.note.text===''&&x.savedFingerprint===null)).toBe(true);
    expect(page(w,'overview').facts.find(x=>x.id==='assets')?.value).toBe('3 份');
    expect(page(w,'assets').facts.some(x=>x.reference?.type==='field')).toBe(true);
    expect(page(w,'relationships').facts.filter(x=>x.reference?.type==='relationship')).toHaveLength(2);
    const facts=page(w,'metrics').facts;
    expect(facts.map(x=>x.value).sort()).toEqual(['180.00 元','3 个分组','33.33%']);
    const ref=await Promise.all(facts.map(async f=>{
      expect(f.state).toBe('current');
      if(f.reference?.type!=='metric'||!f.reference.receiptId)throw Error('metric number needs an exact receipt');
      const resolved=await api(s.project+sourceRef,{reference:f.reference},200);
      expect(resolved.item.ref).toEqual(f.reference);
      const {kind,definitionId,receiptId,fingerprint}=f.reference;
      const ev=await api(s.project+'/knowledge/evidence/resolve',{target:{kind,origin:'receipt',definitionId,receiptId,fingerprint}},200);
      expect(ev.target).toMatchObject({receiptId,fingerprint});
      expect(ev.title).toBe(f.label);
      return f.reference;
    }));
    const rw=await get(r.project);
    expect(page(rw,'metrics').facts).toMatchObject([{value:'28.89%',reference:{
      type:'metric',kind:'ratio',receiptId:ratio.receipts.at(-1).summary.id}}]);
    const previous=page(rw,'history').facts[0]!;
    expect(previous).toMatchObject({state:'history',value:null,reference:{receiptId:ratio.receipts[0].summary.id}});
    expect((await api(r.project+sourceRef,{reference:previous.reference},200)).item.state).toBe('history');
    const ask={...fresh('metrics'),text:'先用上海自然日核对，再参照业务备注。',references:[doc,ref[0]!]};
    const stored:WikiMutation=await api(s.project+wiki+'/notes',ask,200);
    expect(stored.page).toMatchObject({revision:1,needsRefresh:false,note:{text:ask.text}});
    const again=await api(s.project+wiki+'/notes',ask,200);
    expect(again).toMatchObject({replayed:true,page:{revision:1}});
    await api(s.project+wiki+'/notes',{...ask,text:'同请求不允许改写'},409);
    await api(s.project+wiki+'/refresh',fresh('metrics'),409);
    const changed=await upload(s.project,documentText+'\n只修订标题和说明，不改签认。','新的标题.md',original.document.id);
    expect(changed.document.latest.filename).toBe('新的标题.md');
    const after=page(await get(s.project),'metrics');
    expect(after.fingerprint).toBe(stored.page.fingerprint);
    expect(after.note.references[0]).toMatchObject({reference:doc,status:'historical'});
    expect(after.needsRefresh).toBe(false);
    const k=fresh('metrics',1);
    const refreshed:WikiMutation=await api(s.project+wiki+'/refresh',k,200);
    expect(refreshed.page).toMatchObject({revision:2,note:after.note,savedFingerprint:after.fingerprint});
    expect((await api(s.project+wiki+'/refresh',k,200)).replayed).toBe(true);
    const historical=(await history(s.project,'metrics')).items;
    expect(historical.map(x=>[x.revision,x.note.text,x.reason,x.state])).toEqual([[2,ask.text,'refresh','history'],[1,ask.text,'note','history']]);
    expect(historical.every(x=>!Object.hasOwn(x,'facts'))).toBe(true);
    const underlying=rt.db.db.prepare('SELECT note_json,refs_json FROM project_wiki_revisions WHERE project_id=?').all(s.p);
    expect(JSON.stringify(underlying)).not.toMatch(/180\.00|33\.33|3 个分组|以.{0,12}来自本地封存/);
    await rt.close();rt=await createTestRuntime({}, {dataRoot:root,cleanup:false});
    expect(page(await get(s.project),'metrics')).toEqual(refreshed.page);
    expect(tallies()).toEqual(before);
  });

  it('单位从元重签为万元只影响绑定合同额的双表与三表，不换算，归档不可写',async()=>{
    const s=await seedCatalog(api,repoRoot),w=await get(s.project);
    await save(s.project,'风险口径待两路复核；不要自动换算。','metrics');
    const fields={assetId:s.c.assetId,assetVersionId:s.c.versionId,fieldKey:'col_amount'};
    const candidate=await api(s.project+'/knowledge/candidates',{...fields,expectedRevision:2,
      definition:'合成演示修订合同额业务单位',unit:'万元',sourceRef:'合成说明仅用于状态验证'});
    await api(s.project+'/knowledge/decisions',{...fields,expectedRevision:3,candidateId:candidate.candidates.at(-1).id,
      reason:'手工切换实验口径，旧回执不能直接转换'});
    const frozen=tallies(),m=await get(s.project),live=page(m,'metrics'),previous=page(w,'metrics');
    const value=(section:typeof live,kind:string)=>section.facts.find(x=>x.reference?.type==='metric'&&x.reference.kind===kind);
    expect(live.needsRefresh).toBe(true);
    expect(live.fingerprint).not.toBe(live.savedFingerprint);
    expect(value(live,'group')).toEqual(value(previous,'group'));
    expect(value(live,'pair')).toMatchObject({state:'stale',value:null});
    expect(value(live,'triple')).toMatchObject({state:'stale',value:null});
    expect(page(m,'history').facts.filter(x=>x.state==='stale').map(x=>x.id.split(':')[0]).sort()).toEqual(['pair','triple']);
    const newer=await api(s.project+wiki+'/refresh',fresh('metrics',1),200);
    expect(newer.page).toMatchObject({revision:2,needsRefresh:false,note:live.note});
    expect(tallies()).toEqual(frozen);
    const ar=await rt.app.inject({url:s.project+'/status',method:'PATCH',payload:{status:'archived',expectedRevision:1}});
    expect(ar.statusCode,ar.body).toBe(200);
    const p=await get(s.project);
    expect(p.readOnly).toBe(true);
    expect(page(p,'metrics').facts.every(x=>x.state!=='current'&&x.value===null)).toBe(true);
    await api(s.project+wiki+'/notes',{...fresh('metrics',2),text:'不可写'},409);
    await api(s.project+wiki+'/refresh',fresh('metrics',2),409);
  });

  it('明确选择的备注可迁入；精确原文、缺失保留、无跨项目重绑或重复导入',async()=>{
    const s=await empty('合成 Wiki 迁出'),mapped=await empty('合成精确映射目标'),unmapped=await empty('合成保留缺失目标');
    const doc=await upload(s.base,documentText,'规则.md'),foreign=await upload(mapped.base,documentText,'规则.md');
    const source=docRef(doc),target=docRef(foreign);
    if(source.type!=='document'||target.type!=='document')throw Error('expected plain text reference');
    expect(source.id).not.toBe(target.id);expect(source.sha256).toBe(sha(documentText));
    const edit={...fresh('assets'),text:'请保留用于验收的原始段落。',references:[source]};
    await api(mapped.base+wiki+'/notes',edit,409);
    await api(s.base+wiki+'/notes',{...edit,references:[{...source,sha256:'0'.repeat(64)}]},409);
    await api(s.base+wiki+'/notes',edit,200);
    await save(s.base,'不要导出这一份人工备注','overview');
    const notes=exportWikiNotes(rt.db.db,s.p,['assets']);
    expect(notes.notes).toMatchObject([{section:'assets',text:edit.text,references:[{projectId:s.p,reference:source}]}]);
    expect(JSON.stringify(notes)).not.toContain('不要导出这一份人工备注');
    expect(parsePortableWikiNotes(Buffer.from(JSON.stringify(notes)),s.p)).toEqual(notes);
    expect(()=>parsePortableWikiNotes(notes,mapped.p)).toThrow(/不正确/);
    const invalidNotes=structuredClone(notes);
    invalidNotes.notes[0]!.text='password=synthetic_forbidden_credential';
    expect(()=>parsePortableWikiNotes(invalidNotes)).toThrow(/疑似凭据/);
    const backup=JSON.stringify(notes);
    const perform=(p:string,src:PortableWikiNotes,targetRefs?:Map<string,Pick<typeof target,'id'|'revision'|'sha256'>>)=>
      withTransaction(rt.db.db,()=>restoreWikiNotes(rt.db.db,p,src,targetRefs));
    const key=source.id+'/'+source.revision+'/'+source.sha256;
    expect(()=>perform(s.p,notes)).toThrow();
    expect(()=>perform(mapped.p,notes,new Map([[key,{id:target.id,revision:1,sha256:'1'.repeat(64)}]]))).toThrow();
    expect(page(await get(mapped.base),'assets').revision).toBe(0);
    perform(mapped.p,notes,new Map([[key,{id:target.id,revision:target.revision,sha256:target.sha256}]]));
    perform(unmapped.p,notes);
    expect(JSON.stringify(notes)).toBe(backup);
    expect(page(await get(mapped.base),'assets').note).toMatchObject({text:edit.text,references:[{reference:target,status:'available'}],
      importedFrom:{projectId:s.p,revision:1}});
    // Importing a same-name document later doesn't heal a missing reference.
    await upload(unmapped.base,documentText,'规则.md');
    const incomplete=page(await get(unmapped.base),'assets');
    expect(incomplete.note).toMatchObject({text:edit.text,references:[{projectId:s.p,reference:source,status:'missing'}]});
    expect(incomplete.savedFingerprint).toBeNull();
    expect(incomplete.needsRefresh).toBe(true);
    expect(()=>perform(unmapped.p,notes)).toThrow();
    expect((await history(unmapped.base)).items[0]).toMatchObject({reason:'import',state:'history',revision:1});
    const ref=(await api(unmapped.base+wiki+'/refresh',fresh('assets',1),200)).page;
    expect(ref.note).toEqual(incomplete.note);
    await rt.close();rt=await createTestRuntime({}, {dataRoot:root,cleanup:false});
    expect(page(await get(unmapped.base),'assets')).toEqual(ref);
    await api(unmapped.base+wiki+'/notes',{...fresh('assets',2),text:''},403,{'sec-fetch-site':'cross-site'});
  });
  it('可分页读回最初历史；容量满时保留所有旧版而不是自动删除',async()=>{
    const s=await empty('Wiki 历史窗口合成项目'),section='overview';
    for(let i=0;i<64;i++)await save(s.base,'手工修订合成内容 '+(i+1),section,i);
    const pre=await history(s.base,section);
    expect(pre).toMatchObject({limited:true,nextBeforeRevision:47});
    expect(pre.items.map(x=>x.revision)).toEqual(Array.from({length:18},(_,i)=>64-i));
    let next=pre.nextBeforeRevision,revisions=pre.items.map(x=>x.revision),oldest=pre.items.at(-1);
    while(next!==null){
      const response:WikiHistory=await api(s.base+wiki+'/history?section='+section+'&beforeRevision='+next,undefined,200);
      revisions.push(...response.items.map(x=>x.revision));next=response.nextBeforeRevision;
      oldest=response.items.at(-1);
    }
    expect(revisions).toEqual(Array.from({length:64},(_,i)=>64-i));
    expect(oldest?.note.text).toBe('手工修订合成内容 1');
    await api(s.base+wiki+'/notes',{...fresh(section,64),text:'超出修订容量'},422);
    await api(s.base+wiki+'/history?beforeRevision=4',undefined,400);
    expect(page(await get(s.base),section).note.text).toBe('手工修订合成内容 64');
  });
});
