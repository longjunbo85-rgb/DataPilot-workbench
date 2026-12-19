import { randomUUID } from 'node:crypto';
import { mkdtempSync,readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach,beforeEach,describe,expect,it,vi } from 'vitest';
import { AssetService } from '../src/modules/assets/service.js';
import { repoRoot } from '../src/paths.js';
import { createTestRuntime,type TestRuntime } from './helpers.js';

type Table={id:string;version:string;origin:string};
const csv=(key:string)=>readFileSync(path.join(repoRoot,'fixtures','synthetic','a03-workbench',key+'.csv'),'utf8');
describe('项目知识检索：由真实签认和核验回执构建来源',()=>{
  let rt:TestRuntime,root:string,p:string;
  const base=(id=p)=>'/api/v1/projects/'+id;
  async function call(url:string,body?:object,code=200) {
    const res=await rt.app.inject({method:body===undefined?'GET':'POST',url,payload:body,headers:{'idempotency-key':randomUUID()}});
    expect(res.statusCode,url+' '+res.body.slice(0,450)).toBe(code);
    if(url.includes('/knowledge/search') || url.includes('/knowledge/references')) expect(res.headers['cache-control']).toBe('no-store');
    return code<300?res.json().data:res.json().error;
  }
  const find=(query='',extra:object={},id=p,code=200)=>call(base(id)+'/knowledge/search',{query,...extra},code);
  const exact=(kind:string,id:string,project=p,code=200)=>call(base(project)+'/knowledge/references/'+kind+'/'+id,undefined,code);
  async function table(name:string,contents:string,target?:Table):Promise<Table> {
    const origin=target?.origin??(await call(base()+'/data-sources',{name},201)).id;
    const b=base()+'/ingest/batches/'+(await call(base()+'/ingest/batches',{sourceId:origin},201)).id;
    const stage=await rt.app.inject({method:'POST',url:b+'/files?name='+name+'.csv',payload:Buffer.from(contents),
      headers:{'content-type':'text/csv'}});
    expect(stage.statusCode).toBe(201);
    const body=target?{groups:[{groupId:stage.json().data.groups[0].id,targetAssetId:target.id}]}:{};
    const asset=(await call(b+'/commit',body,201)).assets[0];
    return {id:asset.assetId,version:asset.versionId,origin};
  }
  async function sign(a:Table,fieldKey:string,label:string,unit='元',rev=0,confirm=true) {
    const scope={assetId:a.id,assetVersionId:a.version,fieldKey};
    const draft=await call(base()+'/knowledge/candidates',{...scope,definition:label,sourceRef:'本地业务字典 · 合同第 3 页',
      expectedRevision:rev,unit},201);
    return confirm?call(base()+'/knowledge/decisions',{...scope,candidateId:draft.candidates.at(-1).id,
      expectedRevision:rev+1,reason:'人工对照原始依据'},201):draft;
  }
  async function relation(left:Table,right:Table,key:string,knowledgeIds:string[]=[],confirm=true) {
    const r=await call(base()+'/relationships',{
      leftAssetId:left.id,leftVersionId:left.version,leftKeys:[key],rightAssetId:right.id,rightVersionId:right.version,
      rightKeys:[key],cardinality:'1:N',knowledgeIds
    },201);
    return confirm?call(base()+'/relationships/'+r.id+'/confirm',{reason:'人工核对编号与版本'}):r;
  }
  async function setup() {
    const subjects=await table('hosts',csv('hosts')), contracts=await table('contracts',csv('contracts')),
      receipts=await table('receipts',csv('receipts'));
    const c=await sign(contracts,'col_amount','合同原始金额（含税）'),r=await sign(receipts,'col_amount','本期实际回款');
    const a=await relation(subjects,contracts,'col_subject_id',[c.confirmed.id]);
    const b=await relation(contracts,receipts,'col_contract_id',[r.confirmed.id]);
    const query={relationshipIds:[a.id,b.id],from:'2026-06-01',asOf:'2026-06-30',
      contractAmount:'col_amount',contractDate:'col_start_day',receiptId:'col_receipt_id',
      receiptAmount:'col_amount',receiptDate:'col_paid_day',status:'all-effective',mode:'contract-grain'};
    const check=await call(base()+'/metrics/verify',query);
    const saved=await call(base()+'/metrics/definitions',{name:'合同回款率实算',query:check.query,expectedRevision:0,
      requestId:randomUUID(),expectedFingerprint:check.fingerprint},201);
    const def=saved.definition;
    const run=async()=>(await call(base()+'/metrics/definitions/'+def.id+'/execute',{
      requestId:randomUUID(),revision:def.revision,definitionHash:def.definitionHash},201)).receipt;
    return {subjects,contracts,receipts,c,r,a,b,def,check,run};
  }
  beforeEach(async()=>{
    root=mkdtempSync(path.join(repoRoot,'evidence','codex','checks','knowledge-provenance-'));
    rt=await createTestRuntime({},{dataRoot:root,cleanup:false});
    p=(await call('/api/v1/projects',{name:'知识来源隔离验收'},201)).id;
  });
  afterEach(async()=>{vi.restoreAllMocks();if(rt) await rt.close();});

  it('仅列人工签认与已独立复算记录，精确引用，重启后保留，不读实际业务行、不写库',async()=>{
    const {a,b,c,contracts,run,def}=await setup();
    const no=await find('',{kind:'metric'});
    expect(no.items).toEqual([]); // merely saving a definition is not verification
    const proved=await run();
    await relation(contracts,{id:b.rightAssetId,version:b.rightVersionId,origin:''},'col_contract_id',[],false);
    const before=rt.db.db.prepare('SELECT total_changes() AS n').get();
    const row=vi.spyOn(AssetService.prototype,'iterateVersionRows').mockImplementation(()=>{throw Error('must not rerun business reads');});
    const all=await find();
    expect(all).toMatchObject({projectId:p,source:'local-metadata',usedForExecution:false,resultLimited:false});
    expect(all.items.map((x:{kind:string;state:string})=>[x.kind,x.state])).toEqual([
      ['field','current'],['field','current'],['relationship','current'],['relationship','current'],['metric','current']]);
    const strong=await find('合同 含税',{kind:'field',state:'current'});
    const fieldId=c.decisions[0].id;
    expect(strong.items).toMatchObject([{id:fieldId,versionLabel:'资产 v1 · 字段 r2'}]);
    const field=await exact('field',fieldId);
    expect(field).toMatchObject({inspectedRows:false,usedForExecution:false,resolved:{state:'current',fingerprint:strong.items[0].fingerprint},
      facts:expect.arrayContaining([{label:'原始来源引用',value:'本地业务字典 · 合同第 3 页'}]),inputs:[{assetId:contracts.id,versionId:contracts.version}]});
    expect((await exact('relationship',a.id)).inputs).toHaveLength(2);
    const metric=await exact('metric',proved.id);
    expect(metric.resolved).toMatchObject({kind:'metric',state:'current',title:def.name});
    expect(metric.inputs).toHaveLength(3);
    expect(JSON.stringify(metric)).not.toMatch(/企业 A|receiptAmount|subjectId|SELECT/);
    expect(row).not.toHaveBeenCalled();
    expect(rt.db.db.prepare('SELECT total_changes() AS n').get()).toEqual(before);
    await rt.close();rt=await createTestRuntime({},{dataRoot:root,cleanup:false});
    expect((await exact('field',fieldId)).resolved).toEqual(field.resolved);
    expect((await exact('metric',proved.id)).resolved).toEqual(metric.resolved);
  });

  it('未签好、冲突、换版或字段版本漂移不会显示为当前，旧引用保留原指纹',async()=>{
    const {contracts,receipts,c,a,run}=await setup();
    const proof=await run();
    const id=c.decisions[0].id, old=await exact('field',id);
    await sign(contracts,'col_amount','另拟合同口径','万元',2,false);
    expect((await find('合同',{kind:'field',state:'conflict'})).items).toMatchObject([{id,state:'conflict'}]);
    expect((await exact('field',id)).resolved).toMatchObject({state:'conflict',fingerprint:old.resolved.fingerprint});
    expect((await exact('relationship',a.id)).resolved).toMatchObject({state:'stale'});
    expect((await exact('metric',proof.id)).resolved).toMatchObject({state:'stale'});
    await table('newreceipts',csv('receipts').replace('30.00','31.00'),receipts);
    expect((await find('实际回款',{kind:'field'})).items).toMatchObject([{state:'stale',versionLabel:'资产 v1 · 字段 r2'}]);
    const other=(await call('/api/v1/projects',{name:'不同项目'},201)).id;
    expect((await find('回款',{},other)).items).toEqual([]);
    for(const [kind,key] of [['field',id],['relationship',a.id],['metric',proof.id]] as const) await exact(kind,key,other,404);
  });

  it('关联保持当前时，指标未绑定为关系依赖的字段发生口径变化也会独立过期',async()=>{
    const {contracts,a,run}=await setup();
    const past=await run();
    expect((await exact('metric',past.id)).resolved.state).toBe('current');
    await sign(contracts,'col_start_day','合同生效日','日');
    expect((await exact('relationship',a.id)).resolved.state).toBe('current');
    expect((await exact('metric',past.id)).resolved).toMatchObject({
      state:'stale',stateReason:'字段口径或映射已变化，需重新核验。'
    });
  });

  it('检索输入严格、只返回实际命中的有限结果，明确显示短名单量及不可解析引用',async()=>{
    const header=Array.from({length:43},(_,i)=>'testcol'+i);
    const a=await table('somedefs',header.join(',')+'\n'+header.map(()=>1).join(',')+'\n');
    for(const h of header) await sign(a,'col_'+h,'同一类演示字段', '');
    expect((await find('同一类')).items).toHaveLength(18);
    const limits=await find('同一类');
    expect(limits).toMatchObject({resultLimited:true,coverage:expect.arrayContaining([{kind:'field',examined:43,checked:40,limited:true}])});
    expect((await find('字典 3',{kind:'field'})).items[0]).toMatchObject({state:'current'});
    for(const bad of [{query:'x'.repeat(121)},{query:'first\nsecond'},{query:'a b c d e f g'},
      {query:'amount',kind:'model'},{query:'金额',scope:'global'},{query:'金额',state:'confirmed'}]) {
      await call(base()+'/knowledge/search',bad,400);
    }
    await exact('prompt',randomUUID(),p,400);
    await exact('field',randomUUID(),p,404);
    const arch=await rt.app.inject({method:'PATCH',url:base()+'/status',payload:{status:'archived',expectedRevision:1}});
    expect(arch.statusCode).toBe(200);
    expect((await find('',{kind:'field',state:'current'})).items).toEqual([]);
  });
});
