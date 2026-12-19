import { randomUUID } from 'node:crypto';
import { mkdtempSync,readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { repoRoot } from '../src/paths.js';
import * as provider from '../src/modules/agent-provider/index.js';
import { createTestRuntime, type TestRuntime } from './helpers.js';

type Asset={id:string;version:string;sourceId:string};
const fixture=(name:string)=>readFileSync(path.join(repoRoot,'fixtures','synthetic','a03-workbench',name+'.csv'),'utf8');
describe('T11 兼容性 · T7/T8、T9、T10 幂等命名空间',()=>{
  let subjects:Asset,contracts:Asset,receipts:Asset;
  let first:string,second:string;
  const query=()=>({relationshipIds:[first,second],from:'2026-01-01',asOf:'2026-06-30',
    contractAmount:'col_amount',contractDate:'col_start_day',receiptId:'col_receipt_id',
    receiptAmount:'col_amount',receiptDate:'col_paid_day',status:'all-effective',mode:'contract-grain'});

  let project:string,rt:TestRuntime,root:string;
  const api=(p=project)=>'/api/v1/projects/'+p;
  const ordinary=(p=project)=>api(p)+'/agent/runs';
  const controlled=(p=project)=>api(p)+'/agent/control-runs';
  function call(url:string,body?:object) {
    return rt.app.inject({url,method:body===undefined?'GET':'POST',payload:body,headers:{'idempotency-key':randomUUID()}});
  }
  async function request(url:string,body?:object,status?:number) {
    const response=await call(url,body);
    if (status!==undefined) expect(response.statusCode,url+' '+response.body.slice(0,200)).toBe(status);
    else expect(response.statusCode,url+' '+response.body.slice(0,200)).toBeLessThan(300);
    return response.json().data;
  }
  const plain=async(requestId=randomUUID(),p=project)=>(await request(ordinary(p),{requestId})).run;
  const control=async(requestId=randomUUID(),p=project)=>(await request(controlled(p),{requestId,confirmRead:true})).run;
  beforeEach(async()=>{
    root=mkdtempSync(path.join(repoRoot,'evidence','codex','checks','t11-compat-fixture-'));
    rt=await createTestRuntime({},{dataRoot:root,cleanup:false});
    project=(await request('/api/v1/projects',{name:'隔离验证项目'})).id;
  });
  afterEach(async()=>{vi.restoreAllMocks();if(rt) await rt.close();});
  function check(extra:Record<string,unknown>={},code=200,p=project) {
    return request(api(p)+'/metrics/verify',{...query(),...extra},code);
  }
  async function upload(name:string,csv=fixture(name),target?:Asset):Promise<Asset> {
    const sourceId=target?.sourceId??(await request(api()+'/data-sources',{name})).id;
    const b=api()+'/ingest/batches/'+(await request(api()+'/ingest/batches',{sourceId})).id;
    const up=await rt.app.inject({method:'POST',url:b+'/files?name='+name+'.csv',
      payload:Buffer.from(csv),headers:{'content-type':'application/octet-stream'}});
    expect(up.statusCode).toBe(201);
    const body=target?{groups:[{groupId:up.json().data.groups[0].id,targetAssetId:target.id}]}:{};
    const row=(await request(b+'/commit',body)).assets[0];
    return {id:row.assetId,version:row.versionId,sourceId};
  }
  async function pair(a:Asset,b:Asset,key:string,sign=true) {
    const rel=await request(api()+'/relationships',{
      leftAssetId:a.id,leftVersionId:a.version,leftKeys:[key],
      rightAssetId:b.id,rightVersionId:b.version,rightKeys:[key],cardinality:'1:N'
    });
    if (sign) await request(api()+'/relationships/'+rel.id+'/confirm',{reason:'使用合成业务编号核验'});
    return rel.id as string;
  }
  async function sign(asset:Asset,fieldKey='col_amount',unit='元',expectedRevision=0,confirm=true) {
    const identity={assetId:asset.id,assetVersionId:asset.version,fieldKey};
    const c=await request(api()+'/knowledge/candidates',{...identity,expectedRevision,definition:'测试口径 '+fieldKey,
      unit,sourceRef:'合成说明 '+expectedRevision});
    if (confirm) await request(api()+'/knowledge/decisions',{...identity,candidateId:c.candidates.at(-1).id,
      expectedRevision:expectedRevision+1,reason:'合成核对'});
  }
  async function ready(mode='contract-grain',input?:{contracts:string;receipts:string}) {
    subjects=await upload('hosts'); contracts=await upload('contracts',input?.contracts); receipts=await upload('receipts',input?.receipts);
    first=await pair(subjects,contracts,'col_subject_id');
    second=await pair(contracts,receipts,'col_contract_id');
    await sign(contracts); await sign(receipts);
    const report=await check({mode});
    const save={name:'合成合同回款率',query:report.query,expectedFingerprint:report.fingerprint,expectedRevision:0,requestId:randomUUID()};
    const {definition:def}=await request(api()+'/metrics/definitions',save,201);
    const metric={definitionId:def.id as string,revision:def.revision as number,definitionHash:def.definitionHash as string};
    return {report,save,metric};
  }

  it('同项目同一 UUID 可分别作为 T7 选步、T9 保存模板、T10 开启实训；T8 与 T7 仍冲突',async()=>{
    const {metric}=await ready();
    const requestId=randomUUID(),t7=await plain(),t8=await control();
    const work=api()+'/workflows',learn=api()+'/training/a03';
    const plan={requestId,template:'metric-check-v1',metric};
    const w=(await request(work,plan)).workflow;
    const course={requestId,lessonHash:(await request(learn)).lesson.lessonHash};
    const s=(await request(learn+'/sessions',course)).session;
    const spy=vi.spyOn(provider,'suggest'),intent={requestId,revision:1};
    const selected=(await request(ordinary()+'/'+t7.id+'/suggest',intent)).run;
    expect(selected).toMatchObject({state:'suggested',budget:{calls:1}});
    await request(controlled()+'/'+t8.id+'/suggest',{...intent,generation:1},409);
    expect((await request(work,plan,200)).workflow).toEqual(w);
    expect((await request(learn+'/sessions',course,200)).session).toEqual(s);
    expect((await request(ordinary()+'/'+t7.id+'/suggest',intent,200)).run).toEqual(selected);
    expect(spy).toHaveBeenCalledTimes(1);
    const db=rt.db.db;
    const row=db.prepare('SELECT (SELECT count(*) FROM agent_provider_calls WHERE project_id=? AND request_id=?) AS chosen,'+
      '(SELECT count(*) FROM local_workflow_receipts WHERE project_id=? AND request_id=?) AS plans,'+
      '(SELECT count(*) FROM local_training_entries WHERE project_id=? AND request_id=?) AS attempts')
      .get(project,requestId,project,requestId,project,requestId);
    expect(row).toEqual({chosen:1,plans:1,attempts:1});
  });
});
