import {randomUUID} from 'node:crypto';
import {mkdtempSync} from 'node:fs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import AdmZip from 'adm-zip';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import type {ProjectImpactNode,ProjectImpactResult,ProjectUpstreamResult} from '@datapilot/contracts';
import {repoRoot} from '../src/paths.js';
import {createTestRuntime,type TestRuntime} from './helpers.js';

const helpers=await import(pathToFileURL(path.join(repoRoot,'scripts','check-project-wiki-isolated.mjs')).href);
const pfx='/api/v1/projects',fp='a'.repeat(64);
const all=(node:ProjectImpactNode):ProjectImpactNode[]=>[node,...node.children.flatMap(all)];

describe('preview.10 明确依赖与历史：不执行、不按名重绑、不扩大失效范围',()=>{
  let rt:TestRuntime;
  beforeEach(async()=>{
    const root=mkdtempSync(path.join(repoRoot,'evidence','codex','checks','project-impact-v10-'));
    rt=await createTestRuntime({}, {dataRoot:root,cleanup:false});
  });
  afterEach(async()=>{if(rt)await rt.close();});
  const req=(url:string,payload?:object,headers:Record<string,string>={})=>rt.app.inject({url,method:payload===undefined?'GET':'POST',payload,
    headers:{'idempotency-key':randomUUID(),...(Buffer.isBuffer(payload)?{
      'content-type':url.startsWith(pfx+'/restores')?'application/zip':'application/octet-stream'
    }:{}),...headers}});
  async function api(url:string,payload?:object,expectStatus?:number,headers:Record<string,string>={}){
    const r=await req(url,payload,headers);
    if(expectStatus!==undefined)expect(r.statusCode,url+': '+r.body.slice(0,650)).toBe(expectStatus);
    else expect(r.statusCode,url+': '+r.body.slice(0,650)).toBeLessThan(300);
    return r.statusCode<400?r.json().data:r.json().error;
  }
  async function upload(url:string,filename:string,bytes:Buffer,extra:Record<string,string>={},status=201){
    return api(url,bytes,status,{'content-type':'application/x-datapilot-knowledge-text','x-datapilot-file-name':encodeURIComponent(filename),...extra});
  }
  const state=()=>rt.db.db.prepare('SELECT total_changes() AS n').get()!.n;
  const seed=()=>helpers.seedWiki(api,repoRoot);
  const impact=(s:{knowledge:string})=>s.knowledge+'impact/';

  it('合成合同金额元→万元精确影响 pair/ratio/triple 三项，合同额未读取的主体分组不变',async()=>{
    const s=await seed(),base=impact(s),before=state();
    const initial=await api(base+'used-by',{source:s.source},200) as ProjectImpactResult;
    expect(initial.items.map(x=>[x.metric.kind,x.action]).sort()).toEqual([['pair','none'],['ratio','none'],['triple','none']]);
    expect(initial.source).toMatchObject({kind:'field',unit:'元',currentUnit:'元',relation:'signed'});
    const a=await api(base+'upstream',{target:s.target},200) as ProjectUpstreamResult;
    expect(a.tree).toMatchObject({kind:'receipt',relation:'execution',fingerprint:s.target.fingerprint});
    expect(all(a.tree).map(x=>x.relation)).toContain('design');
    expect(all(a.tree).map(x=>x.relation)).toContain('signed');
    expect(state()).toBe(before);
    expect(await s.reSign()).toEqual({from:'元',to:'万元',before:2,after:4});
    const count=state(),changed=await api(base+'used-by',{source:s.source},200) as ProjectImpactResult;
    expect(changed).toMatchObject({usedForExecution:false,source:{currentUnit:'万元'},coverage:{matched:3,limited:false}});
    expect(changed.fingerprint).not.toBe(initial.fingerprint);
    expect(changed.items.map(x=>[x.metric.kind,x.action]).sort()).toEqual([['pair','recompute'],['ratio','recompute'],['triple','recompute']]);
    for(const hit of changed.items){
      expect(hit.reason).toMatch(/单位由「元」变为「万元」.*不自动换算/);
      expect(hit.uses.some(x=>x.kind==='field'&&x.unit==='元'&&x.currentUnit==='万元')).toBe(true);
      expect(hit.state).not.toBe('valid');
    }
    expect((await api(s.base.catalog)).items.find((x:{id:string})=>x.id===s.group.id).source).toBe('valid');
    const old=await api(base+'used-by',{source:{...s.source,revision:2}},200) as ProjectImpactResult;
    expect(old.source).toMatchObject({unit:'元',currentUnit:'万元',state:'changed'});
    expect(old.items.map(x=>x.metric.id)).toEqual(changed.items.map(x=>x.metric.id));
    const next=await api(base+'used-by',{source:{...s.source,revision:4}},200) as ProjectImpactResult;
    expect(next.items).toEqual([]);
    expect((await api(base+'upstream',{target:s.target},200) as ProjectUpstreamResult).tree).toMatchObject({
      kind:'receipt',relation:'history',fingerprint:s.target.fingerprint
    });
    expect(await api(base+'used-by',{source:s.source})).toEqual(changed);
    expect(state()).toBe(count);
  });

  it('关系 ID 精确定位，文档只有标题变化仅提示复核，跨项目/伪指纹/试算或伪造执行参数不能查询',async()=>{
    const s=await seed(),d=await helpers.seedWikiDocuments(api,upload,s),base=impact(s);
    const count=state(),relationId=s.triple.query.relationshipIds[1];
    const relationships=await api(base+'used-by',{source:{kind:'relationship',id:relationId}},200) as ProjectImpactResult;
    expect(relationships.items.map(x=>x.metric.kind).sort()).toEqual(['ratio','triple']);
    expect(relationships.source).toMatchObject({relation:'signed',state:'current'});
    expect(relationships.items.every(x=>x.action==='none')).toBe(true);
    const source={kind:'document',id:d.previous.id,revision:d.previous.revision,sha256:d.previous.sha256};
    const citations=await api(base+'used-by',{source},200) as ProjectImpactResult;
    expect(citations).toMatchObject({source:{kind:'document',state:'historical'},items:[{metric:{id:s.definition.id},state:'valid',action:'review-only'}]});
    const graph=await api(base+'upstream',{target:s.target},200) as ProjectUpstreamResult;
    const nodes=all(graph.tree);
    expect(nodes).toContainEqual(expect.objectContaining({relation:'history',kind:'document',document:d.previous}));
    expect(nodes).toContainEqual(expect.objectContaining({relation:'signed',kind:'document',document:d.current}));
    expect(graph.tree.fingerprint).toBe(s.trial.fingerprint);
    expect((await api(s.run,{definitionHash:s.definition.definitionHash,requestId:randomUUID()},201)).receipt.report).toEqual(s.trial);
    const elsewhere=pfx+'/'+(await api(pfx,{name:'合成隔离项目'},201)).id+'/knowledge/impact/',frozen=state();
    await api(elsewhere+'used-by',{source},404);
    await api(elsewhere+'used-by',{source:s.source},404);
    await api(elsewhere+'used-by',{source:{kind:'relationship',id:relationId}},404);
    await api(elsewhere+'upstream',{target:s.target},404);
    await api(base+'upstream',{target:{...s.target,fingerprint:fp}},409);
    await api(base+'used-by',{source:{...source,sha256:fp}},409);
    await api(base+'upstream',{target:{...s.target,execute:true}},400);
    await api(base+'upstream',{target:{kind:'ratio',origin:'trial',query:s.trial.query,fingerprint:s.trial.fingerprint}},400);
    await api(base+'upstream',{target:s.target},403,{'sec-fetch-site':'cross-site'});
    expect((await req(base+'upstream',{target:s.target})).headers['cache-control']).toBe('no-store');
    expect(JSON.stringify(graph)).not.toContain('原条例的真实内容');
    expect(state()).toBe(frozen);
    expect(count).not.toBe(frozen);
  });

  it('标准项目 ZIP 恢复的比率只映射封存输入，原指纹可读；归档后重启不产生新的授权或回执',async()=>{
    const s=await seed(),b=await api(s.project+'/backups',{},201);
    const response=await req(s.project+'/backups/'+b.id+'/download');
    const bytes=response.rawPayload;
    const zip=new AdmZip(bytes),archive=JSON.parse(zip.readAsText('history/metric-artifacts/index.json'));
    const original=archive.items.find((x:{kind:string})=>x.kind==='ratio');
    const restored=await api(pfx+'/restores',bytes,201),p=restored.project.id,base=pfx+'/'+p+'/knowledge/impact/';
    const view=(await api(pfx+'/'+p+'/backup-metric-artifacts')).items.find((x:{kind:string})=>x.kind==='ratio');
    expect(view.id).toBe(original.id);
    expect(view.mapped[0].versionId).not.toBe(original.origin.inputs[0].versionId);
    const t={kind:'history',origin:'history',historyId:view.id,definitionHash:view.origin.definitionHash,
      receiptId:s.target.receiptId,fingerprint:s.target.fingerprint};
    const count=state(),read=await api(base+'upstream',{target:t},200) as ProjectUpstreamResult;
    expect(read.tree).toMatchObject({relation:'history',state:'historical',fingerprint:s.target.fingerprint});
    const fields=all(read.tree).filter(x=>x.kind==='field');
    expect(fields.some(x=>x.source?.kind==='field'&&x.source.versionId===view.mapped[0].versionId)).toBe(true);
    expect(fields.every(x=>x.relation==='history')).toBe(true);
    expect(all(read.tree).some(x=>x.kind==='relationship'&&x.source?.kind==='relationship')).toBe(false);
    const reverse=await api(base+'used-by',{source:{...s.source,assetId:view.mapped[0].assetId,versionId:view.mapped[0].versionId}},200) as ProjectImpactResult;
    expect(reverse.items.some(x=>x.metric.id===view.id&&x.action==='history-only')).toBe(true);
    await api(base+'upstream',{target:s.target},404);
    await api(base+'upstream',{target:{...t,receiptId:randomUUID()}},404);
    expect(state()).toBe(count);
    const root=rt.dataRoot;await rt.close();
    rt=await createTestRuntime({}, {dataRoot:root,cleanup:false});
    expect(await api(base+'upstream',{target:t})).toEqual(read);
    for(const relation of ['pair_ratio_definitions','pair_ratio_receipts','permission_grants','tasks']){
      expect(rt.db.db.prepare('SELECT count(*) AS n FROM '+relation+' WHERE project_id=?').get(p)?.n).toBe(0);
    }
  });
  it('沿加工真实成功回执回查版本，历史迁入只保存映射和原摘要，不把上游字段猜作下游公式',async()=>{
    const s=await seed(),base=impact(s);
    const task=await api(s.project+'/etl/tasks',{assetId:s.base.c.assetId,assetVersionId:s.base.c.versionId,
      name:'合成合同明细流转至 DWD',layer:'DWD',columns:[{source:'col_subject_id',as:'subject_id'},{source:'col_amount',as:'amount'}]},201);
    const preview=await api(s.project+'/etl/tasks/'+task.id+'/preview',{},200);
    const transfer=await api(s.project+'/etl/tasks/'+task.id+'/execute',
      {confirm:true,requestId:randomUUID(),previewHash:preview.previewHash},201);
    const a=transfer.artifact,field={assetId:a.assetId,assetVersionId:a.versionId,fieldKey:'col_subject_id'};
    const data=await api(s.knowledge+'candidates',{...field,expectedRevision:0,definition:'合成加工主体',unit:'',sourceRef:'已知 DWD 列'},201);
    await api(s.knowledge+'decisions',{...field,expectedRevision:1,candidateId:data.candidates.at(-1).id,reason:'确认实际加工输出'});
    const query={assetId:a.assetId,versionId:a.versionId,group:{key:field.fieldKey,revision:2},amount:null};
    const g=await api(s.metrics+'group-check',query,200);
    const {definition:m}=await api(s.metrics+'group-definitions',{name:'仅加工产物计数',query,meaning:'同一主体字段输出计数',
      expectedFingerprint:g.fingerprint,requestId:randomUUID(),definitionId:null,expectedRevision:0,expectedDefinitionHash:null},201);
    const target={kind:'group',origin:'definition',definitionId:m.id,definitionHash:m.definitionHash,revision:1};
    const before=state(),tree=await api(base+'upstream',{target},200) as ProjectUpstreamResult;
    const nodes=all(tree.tree);
    expect(nodes).toContainEqual(expect.objectContaining({relation:'execution',state:'current',title:'DWD · 已执行单表加工',version:{
      assetId:a.assetId,versionId:a.versionId
    }}));
    expect(nodes).toContainEqual(expect.objectContaining({relation:'execution',version:{
      assetId:s.base.c.assetId,versionId:s.base.c.versionId
    }}));
    const impacts=await api(base+'used-by',{source:s.source},200) as ProjectImpactResult;
    expect(impacts.items.some(x=>x.metric.id===m.id)).toBe(false);
    expect(impacts.source.source).toEqual(s.source); // Exact UI root lookup, with no synthetic revision.
    expect(state()).toBe(before);
    const b=await api(s.project+'/backups',{},201);
    const zip=(await req(s.project+'/backups/'+b.id+'/download')).rawPayload;
    const p=(await api(pfx+'/restores',zip,201)).project.id,workspace=pfx+'/'+p;
    const history=(await api(workspace+'/backup-metric-artifacts')).items.find((x:{origin:{definitionId:string}})=>x.origin.definitionId===m.id);
    const next=await api(workspace+'/knowledge/impact/upstream',{target:{
      kind:'history',origin:'history',historyId:history.id,definitionHash:history.origin.definitionHash
    }},200) as ProjectUpstreamResult;
    const archived=all(next.tree);
    expect(archived).toContainEqual(expect.objectContaining({relation:'history',state:'historical',title:'DWD · 迁入加工证据'}));
    expect(archived.some(x=>x.relation==='execution')).toBe(false);
  });
});
