import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type {
  ProjectImpactTarget, TrustedToolResult, TrustedToolTarget
} from '@datapilot/contracts';
import { withTransaction } from '../src/db/transaction.js';
import { AssetRepository } from '../src/modules/assets/repository.js';
import { AssetService } from '../src/modules/assets/service.js';
import { AssetStorage } from '../src/modules/assets/storage.js';
import { AuditRepository } from '../src/modules/audit/repository.js';
import type { EtlDeps } from '../src/modules/etl/service.js';
import { DocumentLibrary } from '../src/modules/knowledge/documents-store.js';
import {
  bindTrustedTool, invokeTrustedTool, TRUSTED_TOOL_REGISTRY_VERSION, validateTrustedTarget
} from '../src/modules/local-agent-control/trusted-tool-adapters.js';
import { ProjectRepository } from '../src/modules/projects/repository.js';
import { TaskEventRepository } from '../src/modules/tasks/events.js';
import { repoRoot } from '../src/paths.js';
import { createTestRuntime, type TestRuntime } from './helpers.js';

const script=(name:string)=>import(pathToFileURL(path.join(repoRoot,'scripts',name)).href);
const catalog=await script('catalog-seed.mjs'),ratios=await script('ratio-seed.mjs');
const projects='/api/v1/projects';
function target<K extends 'group'|'pair'|'ratio'>(kind:K,d:{id:string;definitionHash:string;revision?:number}) {
  return {tool:('metric.'+kind+'.verify') as 'metric.group.verify'|'metric.pair.verify'|'metric.ratio.verify',
    definition:{kind,definitionId:d.id,definitionHash:d.definitionHash,revision:d.revision??null}};
}
const receiptOf=(x:TrustedToolResult):Extract<ProjectImpactTarget,{origin:'receipt'}>=>{
  if(x.reference?.origin!=='receipt')throw Error('expected exact native receipt reference');
  return x.reference;
};

describe('preview.11 受控工具 v2 适配器：只读历史与精确独立复算',()=>{
  let rt:TestRuntime,d:EtlDeps,docs:DocumentLibrary;
  beforeEach(async()=>{
    const root=mkdtempSync(path.join(repoRoot,'evidence','codex','checks','trusted-tool-adapters-'));
    rt=await createTestRuntime({},{dataRoot:root,cleanup:false});
    const db=rt.db.db,audit=new AuditRepository(db),events=new TaskEventRepository(db);
    const projects=new ProjectRepository(db,events,audit),storage=new AssetStorage(path.join(root,'projects'));
    const assets=new AssetService({db,projects,storage,events,audit,repo:new AssetRepository(db)});
    d={db,audit,events,projects,assets,storage};
    docs=new DocumentLibrary(db,root);
  });
  afterEach(async()=>{docs.close();await rt.close();});
  async function api(url:string,payload?:object,status?:number) {
    const r=await rt.app.inject({url,method:payload===undefined?'GET':'POST',payload,
      headers:{'idempotency-key':randomUUID(),...(Buffer.isBuffer(payload)?{'content-type':'application/octet-stream'}:{})}});
    const why=url+' '+r.body.slice(0,500);
    if(status!==undefined)expect(r.statusCode,why).toBe(status);
    else expect(r.statusCode,why).toBeLessThan(300);
    return r.json().data??r.json().error;
  }
  const create=async()=>(await api(projects,{name:'合成隔离 '+randomUUID().slice(0,7)},201)).id as string;
  const count=(t:string,p:string)=>Number(d.db.prepare('SELECT count(*) n FROM '+t+' WHERE project_id=?').get(p)?.n);
  const counts=(p:string)=>Object.fromEntries([
    'audit_events','project_events','tasks','permission_grants','group_metric_receipts',
    'group_metric_requests','pair_metric_receipts','pair_ratio_receipts','metric_registry_receipts',
    'metric_local_publications'
  ].map(t=>[t,count(t,p)])) as Record<string,number>;
  const bind=(p:string,t:unknown)=>bindTrustedTool(d,docs,p,t).fingerprint;
  const invoke=(p:string,t:unknown,binding:string,id=randomUUID())=>
    withTransaction(d.db,()=>invokeTrustedTool(d,docs,p,t,id,binding));

  it('只有受控枚举及引用可进入计划，禁止试算、SQL、脚本、额外列和授权遗留',()=>{
    const id=randomUUID(),h='b'.repeat(64),base={kind:'group',definitionId:id,definitionHash:h,revision:1};
    expect(TRUSTED_TOOL_REGISTRY_VERSION).toBe(2);
    for(const raw of [
      {tool:'metric.verify',definition:base},{tool:'metric.group.verify',definition:{...base,kind:'triple'}},
      {tool:'metric.pair.verify',definition:{...base,kind:'pair'}},
      {tool:'metric.group.verify',definition:{...base,revision:0}},
      {tool:'metric.group.verify',definition:{...base,field:'col_secret'}},
      {tool:'metric.group.verify',definition:{...base,query:{sql:'SELECT 1'}}},
      {tool:'evidence.read',target:{kind:'pair',origin:'trial',query:{sql:'SELECT 1'},fingerprint:h}},
      {tool:'evidence.read',target:{...base,origin:'definition',sourceRows:[1]}},
      {tool:'evidence.read',target:{kind:'history',origin:'history',historyId:id,definitionHash:h,receiptId:id}},
      {tool:'impact.read',source:{kind:'field',assetId:id,versionId:id,fieldKey:'col_test\n'},definition:base},
      {tool:'impact.read',source:{kind:'relationship',id},target:{...base,origin:'definition'}}
    ])expect(()=>validateTrustedTarget(raw)).toThrow();
    expect(validateTrustedTarget({tool:'metric.group.verify',definition:base}))
      .toEqual({tool:'metric.group.verify',definition:base});
  });

  it('历史、签认追溯走精确只读，不调用写审计的双表预览；错字段、异项目和错指纹拒绝',async()=>{
    const s=await catalog.seedCatalog(api,repoRoot),q=await create(),p=s.p;
    const r=s.result.items.find((i:{kind:string})=>i.kind==='pair').latest;
    const t:TrustedToolTarget={tool:'evidence.read',target:{kind:'pair',origin:'receipt',definitionId:s.pair.id,
      receiptId:r.id,fingerprint:r.fingerprint}};
    const source={tool:'impact.read',source:{kind:'field',assetId:s.c.assetId,versionId:s.c.versionId,fieldKey:'col_amount',revision:2}};
    const upstream={tool:'impact.read',target:t.target};
    const before=counts(p),other=counts(q),pin=bind(p,t);
    expect(invoke(p,t,pin)).toMatchObject({kind:'evidence',fingerprint:r.fingerprint,
      summary:expect.stringContaining('原证据'),reference:t.target});
    expect(invoke(p,source,bind(p,source))).toMatchObject({kind:'impact',reference:null});
    expect(invoke(p,upstream,bind(p,upstream))).toMatchObject({kind:'impact',reference:t.target});
    expect(()=>bind(q,t)).toThrow();
    expect(()=>bind(q,source)).toThrow();
    expect(()=>bind(p,{...source,source:{...source.source,fieldKey:'col_not_a_source'}})).toThrow();
    expect(()=>bind(p,{...t,target:{...t.target,fingerprint:'0'.repeat(64)}})).toThrow();
    expect(counts(p)).toEqual(before);expect(counts(q)).toEqual(other);
    await s.change();
    const changed=counts(p);
    expect(invoke(p,t,pin).reference).toEqual(t.target);
    expect(counts(p)).toEqual(changed);
  });

  it('单表只在正确绑定及主事务下执行；新修订原生归档，重复请求回到同一精确回执',async()=>{
    const s=await catalog.seedCatalog(api,repoRoot),p=s.p,orig=s.group;
    const original=target('group',orig),before=counts(p),originalPin=bind(p,original);
    expect(()=>invokeTrustedTool(d,docs,p,original,randomUUID(),originalPin)).toThrow(/事务/);
    expect(()=>invoke(p,original,'f'.repeat(64))).toThrow(/授权/);
    expect(counts(p)).toEqual(before);
    const url=s.project+'/metrics/group-definitions';
    const {definition:latest}=await api(url,{name:'主体覆盖复核新版',meaning:'测试精确修订',
      query:orig.query,expectedFingerprint:orig.expectedFingerprint,definitionId:orig.id,
      expectedRevision:orig.revision,expectedDefinitionHash:orig.definitionHash,requestId:randomUUID()},201);
    expect(()=>invoke(p,original,originalPin)).toThrow(/当前修订/);
    const t=target('group',latest),pin=bind(p,t),id=randomUUID();
    const mid=counts(p),out=invoke(p,t,pin,id),receipt=receiptOf(out);
    expect(out).toMatchObject({kind:'verification',createdReceipt:true,reference:{kind:'group',definitionId:latest.id}});
    expect(count('group_metric_receipts',p)).toBe(mid.group_metric_receipts!+1);
    const source=await api(url+'/'+latest.id+'/receipts/'+receipt.receiptId);
    expect(source.receipt).toMatchObject({fingerprint:out.fingerprint,revision:latest.revision,report:{verified:true}});
    const after=counts(p),replayed=invoke(p,t,pin,id);
    expect(replayed).toMatchObject({createdReceipt:false,reference:receipt});
    expect(counts(p)).toEqual(after);
  });

  it('双表核验因外层提交失败全回滚；重试用原操作键；改签认后旧批准拦截',async()=>{
    const s=await catalog.seedCatalog(api,repoRoot),p=s.p;
    const t=target('pair',s.pair),pin=bind(p,t),id=randomUUID(),before=counts(p);
    expect(()=>withTransaction(d.db,()=>{
      expect(invokeTrustedTool(d,docs,p,t,id,pin).createdReceipt).toBe(true);
      throw Error('synthetic-cas-failure');
    })).toThrow('synthetic-cas-failure');
    expect(counts(p)).toEqual(before);
    const out=invoke(p,t,pin,id),r=receiptOf(out),url=s.project+'/metrics/pair-definitions/'+s.pair.id;
    expect(out.createdReceipt).toBe(true);
    expect(count('pair_metric_receipts',p)).toBe(before.pair_metric_receipts!+1);
    const saved=await api(url+'/receipts/'+r.receiptId);
    expect(saved.receipt).toMatchObject({summary:{fingerprint:r.fingerprint},report:{verified:true}});
    const after=counts(p);
    expect(invoke(p,t,pin,id)).toMatchObject({createdReceipt:false,reference:r});
    expect(counts(p)).toEqual(after);
    await s.change();
    const changed=counts(p);
    expect(()=>invoke(p,t,pin)).toThrow(/签/);
    expect(counts(p)).toEqual(changed);
  });

  it('完整双表比率按原回执点开仍为 28.89%；覆盖不全只诊断，助手的失败结果和业务审计不落库',async()=>{
    const s=await ratios.seedRatio(api,repoRoot),p=s.p;
    const {definition}=await ratios.archiveRatio(api,s),t=target('ratio',definition),pin=bind(p,t);
    const complete=invoke(p,t,pin),c=receiptOf(complete);
    expect(complete).toMatchObject({kind:'verification',createdReceipt:true,summary:expect.stringContaining('覆盖完整')});
    const a=await api(s.archive+'/'+definition.id+'/receipts/'+c.receiptId);
    expect(a.receipt).toMatchObject({summary:{fingerprint:complete.fingerprint},report:{total:{percent:'28.89'}}});
    const diagnose={...s.query,noReceipts:'missing'};
    const trial=await api(s.check,diagnose);
    const incomplete=(await api(s.archive,{name:'不完整诊断',query:diagnose,expectedFingerprint:trial.fingerprint,requestId:randomUUID()},201)).definition;
    const bad=target('ratio',incomplete),auth=bind(p,bad),before=counts(p);
    withTransaction(d.db,()=>{
      expect(()=>invokeTrustedTool(d,docs,p,bad,randomUUID(),auth)).toThrow(/覆盖不完整/);
    });
    expect(counts(p)).toEqual(before);
    const direct=await api(s.archive+'/'+incomplete.id+'/execute',{requestId:randomUUID(),definitionHash:incomplete.definitionHash},201);
    expect(direct.receipt.report.total.percent).toBeNull();
    expect(()=>bind(p,bad)).toThrow(/覆盖不完整/);
  });
});
