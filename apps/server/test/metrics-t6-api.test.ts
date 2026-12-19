import { randomUUID } from 'node:crypto';
import AdmZip from 'adm-zip';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { repoRoot } from '../src/paths.js';
import { sha } from '../src/modules/etl/engine.js';
import { createTestRuntime, type TestRuntime } from './helpers.js';

type Asset={id:string;version:string;sourceId:string};
const fixture=(name:string)=>readFileSync(path.join(repoRoot,'fixtures','synthetic','a03-workbench',name+'.csv'),'utf8');

describe('T6 项目 API · 正式入口和三表合成导入，指标复算只读',()=>{
  let rt:TestRuntime,root:string,project:string;
  let subjects:Asset,contracts:Asset,receipts:Asset;
  let first:string,second:string;
  const api=(p=project)=>'/api/v1/projects/'+p;
  const query=()=>({relationshipIds:[first,second],from:'2026-01-01',asOf:'2026-06-30',
    contractAmount:'col_amount',contractDate:'col_start_day',receiptId:'col_receipt_id',
    receiptAmount:'col_amount',receiptDate:'col_paid_day',status:'all-effective',mode:'contract-grain'});
  async function request(url:string,body:object,code?:number) {
    const response=await rt.app.inject({method:'POST',url,payload:body,headers:{'idempotency-key':randomUUID()}});
    const message=url+' '+response.body.slice(0,400);
    if (code) expect(response.statusCode,message).toBe(code);
    else expect(response.statusCode,message).toBeLessThan(300);
    if (url.endsWith('/metrics/verify') || url.includes('/metrics/repair/')) expect(response.headers['cache-control']).toBe('no-store');
    if (code && code>=400) return response.json().error;
    return response.json().data;
  }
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
  async function allFields() {
    await sign(subjects,'col_subject_id','');
    for (const key of ['col_contract_id','col_subject_id','col_start_day']) await sign(contracts,key,'');
    for (const key of ['col_receipt_id','col_contract_id','col_paid_day']) await sign(receipts,key,'');
  }
  async function start() {rt=await createTestRuntime({},{dataRoot:root,cleanup:false});}
  beforeEach(async()=>{
    root=mkdtempSync(path.join(repoRoot,'evidence','codex','checks','metrics-t6-fixture-'));
    await start();
    project=(await request('/api/v1/projects',{name:'合成三表指标'})).id;
    subjects=await upload('hosts'); contracts=await upload('contracts'); receipts=await upload('receipts');
    first=await pair(subjects,contracts,'col_subject_id');
    second=await pair(contracts,receipts,'col_contract_id');
    await sign(contracts); await sign(receipts);
  });
  afterEach(async()=>{if (rt) await rt.close();});

  async function pairQuery(a=subjects,b=contracts,id=first,ka='col_subject_id',kb='col_subject_id',amount='col_amount'){
    const dict=(await rt.app.inject({method:'GET',url:api()+'/knowledge'})).json().data.items;
    function pin(asset:Asset,key:string){
      const f=dict.find((entry:{assetId:string;fieldKey:string})=>entry.assetId===asset.id&&entry.fieldKey===key);
      return {key,revision:f.revision,knowledgeId:f.confirmed.id};
    }
    return {relationId:id,leftVersionId:a.version,rightVersionId:b.version,master:pin(a,ka),detail:pin(b,kb),amount:pin(b,amount)};
  }
  const paired=(q:object,code=200,p=project)=>request(api(p)+'/metrics/pair-check',q,code);

  const archive=(p=project)=>api(p)+'/metrics/pair-definitions';
  async function open(url:string,code=200) {
    const r=await rt.app.inject({method:'GET',url});
    expect(r.statusCode,r.body.slice(0,300)).toBe(code);
    expect(r.headers['cache-control']).toBe('no-store');
    return r.json().data;
  }
  async function pairSetup(){
    await allFields();
    const query=await pairQuery(),report=await paired(query);
    const body={name:'合成合同台账',query,requestId:randomUUID(),expectedFingerprint:report.fingerprint,originAuditId:report.auditId};
    return {report,body};
  }
  async function pairSave(){
    const {report,body}=await pairSetup();
    const {definition}=await request(archive(),body,201);
    const prefix=archive()+'/'+definition.id,run=prefix+'/execute';
    return {report,body,definition,prefix,run,exec:{requestId:randomUUID(),definitionHash:definition.definitionHash}};
  }
  const countPairs=()=>['pair_metric_definitions','pair_metric_receipts','metric_local_publications','tasks'].map(t=>
    rt.db.db.prepare('SELECT count(*) AS n FROM '+t+' WHERE project_id=?').get(project)?.n);
  it('双表口径：保存、打开不创建回执；重启后两次显式复算独立留档，同请求重试不重复，未发布',async()=>{
    const {report,body,definition,run,exec,prefix}=await pairSave();
    const {definitionHash,...raw}=definition;
    expect(sha(JSON.stringify(raw))).toBe(definitionHash);
    expect(definition).toMatchObject({name:body.name,query:report.query,originAuditId:report.auditId,
      expectedFingerprint:report.fingerprint,source:report.source,relationshipHash:report.relationshipHash,confirmedAt:report.confirmedAt});
    expect(await request(archive(),body,200)).toEqual({definition,created:false,replayed:true});
    expect(await open(archive())).toEqual({items:[{definition,receipts:[]}]});
    expect(countPairs()).toEqual([1,0,0,0]);
    await rt.close();await start();
    const {receipt}=await request(run,exec,201);
    const {receiptHash,...summary}=receipt.summary;
    expect(sha(JSON.stringify(summary))).toBe(receiptHash);
    expect(receipt.report.auditId).not.toBe(report.auditId);
    expect(receipt.report).toEqual({...report,auditId:summary.auditId});
    expect(receipt.report.rows).toEqual(receipt.report.reference);
    expect(await request(run,exec,200)).toEqual({created:false,replayed:true,receipt});
    const r2=(await request(run,{...exec,requestId:randomUUID()},201)).receipt;
    expect(r2.summary.id).not.toBe(summary.id);
    expect(r2.summary.receiptHash).not.toBe(receiptHash);
    expect(r2.summary.fingerprint).toBe(summary.fingerprint);
    await rt.close();await start();
    expect(await open(archive())).toEqual({items:[{definition,receipts:[r2.summary,receipt.summary]}]});
    expect(await open(prefix+'/receipts/'+summary.id)).toEqual({receipt,snapshotOnly:true});
    expect(countPairs()).toEqual([1,2,0,0]);
    const events=rt.db.db.prepare("SELECT safe_metadata FROM audit_events WHERE project_id=? AND action LIKE 'metric.pair.%'").all(project);
    expect(events).toHaveLength(3);expect(JSON.stringify(events)).not.toMatch(/合成合同台账|col_amount|180\.00/);
  });
  it('双表口径：拒绝伪造预览、额外参数、重复口径、重用请求和跨项目 ID，不泄露归档',async()=>{
    const {report,body,definition,run,exec}=await pairSave();
    const other=(await request('/api/v1/projects',{name:'另一个空间'})).id;
    await request(archive(other),body,409);
    await request(archive(),{...body,requestId:randomUUID(),originAuditId:randomUUID()},409);
    await request(archive(),{...body,requestId:randomUUID(),expectedFingerprint:'f'.repeat(64)},409);
    await request(archive(),{...body,name:'其他口径'},409);
    await request(archive(),{...body,requestId:randomUUID()},409);
    await request(archive(),{...body,query:{...report.query,sql:'SELECT 1'}},400);
    await request(archive(),{...body,name:' \n'},400);
    await request(run,{...exec,definitionHash:'0'.repeat(64)},409);
    await request(run,{...exec,query:report.query},400);
    await request(run+'?rerun=1',exec,400);
    await request(archive(other)+'/'+definition.id+'/execute',exec,404);
    expect(await open(archive(other))).toEqual({items:[]});
    const {receipt}=await request(run,exec,201);
    await open(archive(other)+'/'+definition.id+'/receipts/'+receipt.summary.id,404);
    await open(archive()+'/'+randomUUID()+'/receipts/'+receipt.summary.id,404);
    expect(countPairs()).toEqual([1,1,0,0]);
  });
  it('双表口径：同单位重新签认也阻止旧定义复算和重试，历史仍可读，新版本另存',async()=>{
    const {body,run,exec,prefix,definition}=await pairSave();
    const {receipt}=await request(run,exec,201);
    await sign(contracts,'col_amount','元',2);
    await request(run,exec,409);
    await request(run,{...exec,requestId:randomUUID()},409);
    expect(await open(prefix+'/receipts/'+receipt.summary.id)).toEqual({receipt,snapshotOnly:true});
    const current=await paired(await pairQuery());
    const next=(await request(archive(),{...body,query:current.query,requestId:randomUUID(),
      expectedFingerprint:current.fingerprint,originAuditId:current.auditId},201)).definition;
    expect(next.id).not.toBe(definition.id);
    expect(next.query.amount.revision).toBe(4);
    await request(archive()+'/'+next.id+'/execute',{...exec,definitionHash:next.definitionHash},409);
    expect(countPairs()).toEqual([2,1,0,0]);
  });
  it('双表口径：不信任旧试算或重试，输入行坐标、内容、活动版本漂移均拒绝且不追加成功记录',async()=>{
    const {report,body}=await pairSetup();
    const file=path.join(root,'projects','project-'+project,'derived',contracts.version,'rows.ndjson');
    const original=readFileSync(file,'utf8');
    try{
      writeFileSync(file,original.replace('001','009'));
      await request(archive(),body,409);
      expect(countPairs()).toEqual([0,0,0,0]);
      writeFileSync(file,original);
      const {definition:d}=await request(archive(),body,201);
      const run=archive()+'/'+d.id+'/execute',exec={requestId:randomUUID(),definitionHash:d.definitionHash};
      const lines=original.split('\n'),row=JSON.parse(lines[0]!);row.s+=1;lines[0]=JSON.stringify(row);
      writeFileSync(file,lines.join('\n'));await request(run,exec,409);
      writeFileSync(file,original.replace('001','009'));await request(run,exec,409);
      writeFileSync(file,original);
      await upload('newhosts',fixture('hosts'),subjects);
      await request(run,exec,409);
      expect((await open(archive())).items[0].definition.expectedFingerprint).toBe(report.fingerprint);
    }finally{writeFileSync(file,original);}
    expect(countPairs()).toEqual([1,0,0,0]);
    expect(rt.db.db.prepare("SELECT count(*) AS n FROM audit_events WHERE action='metric.pair.execute'").get()?.n).toBe(0);
  });
  it('双表口径：只追加约束、回执完整性校验，损坏时拒绝读取或作为成功重试返回',async()=>{
    const {run,exec,prefix}=await pairSave();
    const {receipt}=await request(run,exec,201);
    const db=rt.db.db;
    for(const t of ['pair_metric_definitions','pair_metric_receipts']){
      expect(()=>db.exec('UPDATE '+t+' SET id=id')).toThrow(/immutable pair/);
      expect(()=>db.exec('DELETE FROM '+t)).toThrow(/immutable pair/);
    }
    // Deliberately damage just this disposable synthetic store while preserving JSON size.
    db.exec("DROP TRIGGER pair_metric_receipts_no_update; UPDATE pair_metric_receipts SET report_json=replace(report_json,'150.00','151.00')");
    await open(prefix+'/receipts/'+receipt.summary.id,409);
    await request(run,exec,409);
    db.exec("DROP TRIGGER pair_metric_definitions_no_update; UPDATE pair_metric_definitions SET definition_json=replace(definition_json,'合成合同台账','合成合同变动')");
    await open(archive(),409);
    await request(run,{...exec,requestId:randomUUID()},409);
    expect(countPairs()).toEqual([1,1,0,0]);
  });
  it('双表口径：写入失败时复算、审计和项目事件同事务回滚',async()=>{
    const {run,exec}=await pairSave();
    const db=rt.db.db;
    const counts=()=>['audit_events','project_events'].map(t=>db.prepare('SELECT count(*) AS n FROM '+t+' WHERE project_id=?').get(project)?.n);
    const before=counts();
    db.exec("CREATE TRIGGER pair_receipt_test_fail BEFORE INSERT ON pair_metric_receipts BEGIN SELECT RAISE(ABORT,'synthetic'); END;");
    await request(run,exec,500);
    expect(counts()).toEqual(before);
    expect(countPairs()).toEqual([1,0,0,0]);
    db.exec('DROP TRIGGER pair_receipt_test_fail');
    await request(run,exec,201);
    expect(countPairs()).toEqual([1,1,0,0]);
  });
  it('双表口径：新版保留原始证据，旧 ZIP 预览列缺项，均不复活旧口径或回执',async()=>{
    const {run,exec,body}=await pairSave();
    await request(run,exec,201);
    await request(run,{...exec,requestId:randomUUID()},201);
    const b=await request(api()+'/backups',{},201);
    const full=(await rt.app.inject({method:'GET',url:api()+'/backups/'+b.id+'/download'})).rawPayload;
    const archived=new AdmZip(full),m=JSON.parse(archived.readAsText('manifest.json'));
    expect(m.metricArtifacts.counts).toEqual({groupDefinitions:0,groupReceipts:0,pairDefinitions:1,pairReceipts:2});
    expect(m.omittedPairMetrics).toBeUndefined();
    const current=(await restore(full,'',201)).project.id;
    expect((await open(api(current)+'/backup-metric-artifacts')).items[0].receipts).toHaveLength(2);
    expect(await open(archive(current))).toEqual({items:[]});
    for(const e of archived.getEntries())if(e.entryName.startsWith('history/metric-artifacts/'))archived.deleteFile(e.entryName);
    delete m.metricArtifacts;
    m.appVersion='0.9.4-preview.6';
    m.omittedPairMetrics={definitions:1,receipts:2};
    archived.updateFile('manifest.json',Buffer.from(JSON.stringify(m)));
    const zip=archived.toBuffer();
    expect(m.omittedPairMetrics).toEqual({definitions:1,receipts:2});
    expect(JSON.stringify(m)).not.toContain(body.name);
    expect(archived.getEntries().map(e=>e.entryName).filter(name=>/pair-metric|receipt|registry/.test(name))).toEqual([]);
    async function restore(payload:Buffer,path:string,code:number){
      const r=await rt.app.inject({method:'POST',url:'/api/v1/projects/restores'+path,payload,
        headers:{'content-type':'application/zip','idempotency-key':randomUUID()}});
      expect(r.statusCode,r.body.slice(0,300)).toBe(code);return r.json().data;
    }
    expect((await restore(zip,'/preview',200)).warnings).toContain('此包不包含已存的 1 个双表口径和 2 份双表复算回执。请在原工作区单独下载留档。');
    const restored=await restore(zip,'',201);
    expect(await open(archive(restored.project.id))).toEqual({items:[]});
    expect(countPairs()).toEqual([1,2,0,0]);
    m.omittedPairMetrics.receipts=251;archived.updateFile('manifest.json',Buffer.from(JSON.stringify(m)));
    await restore(archived.toBuffer(),'/preview',400);
  });
  it('双表主从：返回完整结果与原始坐标，审计无主键或金额；再次核对指纹稳定',async()=>{
    await allFields();
    const q=await pairQuery();
    const {fingerprint,auditId,...proof}=await paired(q);
    expect(proof).toMatchObject({query:q,projectId:project,verified:true,published:false,differences:0,unit:'元',
      totals:{masters:3,details:4,unmatched:1,measured:4,sumYuan:'180.00'}});
    expect(proof.rows).toEqual([{key:'001',count:2,measured:2,sumYuan:'150.00'},
      {key:'002',count:0,measured:0,sumYuan:null},{key:'003',count:2,measured:2,sumYuan:'30.00'}]);
    expect(proof.reference).toEqual(proof.rows);expect(proof.trace[1].details).toEqual([]);
    expect(proof.trace[0].details).toHaveLength(2);
    expect(fingerprint).toBe(sha(JSON.stringify(proof)));
    const item=rt.db.db.prepare("SELECT safe_metadata FROM audit_events WHERE id=? AND project_id=? AND action='metric.pair-checked'").get(auditId,project)!;
    expect(JSON.parse(String(item.safe_metadata))).toEqual({rule:'left-1n-yuan-v1',relationId:first,
      leftVersionId:subjects.version,rightVersionId:contracts.version,fingerprint,masters:3,details:4,unmatched:1});
    const again=await paired(q);
    expect(again.fingerprint).toBe(fingerprint);expect(again.auditId).not.toBe(auditId);
  });
  it('双表主从：非教学表、左右键异名且金额含缺失、负值和零',async()=>{
    const a=await upload('stores','store,name\nA,甲\nB,乙\nC,丙\nD,丁\n');
    const b=await upload('entries','shop,fee\nA,-0.01\nA,0.01\nB,\nD,-10.10\n');
    const rel=await request(api()+'/relationships',{leftAssetId:a.id,leftVersionId:a.version,leftKeys:['col_store'],
      rightAssetId:b.id,rightVersionId:b.version,rightKeys:['col_shop'],cardinality:'1:N'});
    await request(api()+'/relationships/'+rel.id+'/confirm',{reason:'合成门店收支'});
    await sign(a,'col_store','');await sign(b,'col_shop','');await sign(b,'col_fee','元');
    const q=await pairQuery(a,b,rel.id,'col_store','col_shop','col_fee');
    const {rows,totals}=await paired(q);
    expect(rows).toEqual([{key:'A',count:2,measured:2,sumYuan:'0.00'},{key:'B',count:1,measured:0,sumYuan:null},
      {key:'C',count:0,measured:0,sumYuan:null},{key:'D',count:1,measured:1,sumYuan:'-10.10'}]);
    expect(totals.sumYuan).toBe('-10.10');
  });
  it('双表主从：拒绝未确认关系、串项目、错误字段、额外 SQL 和签认版本错配，失败不写成功审计',async()=>{
    await allFields();
    const q=await pairQuery();
    const other=(await request('/api/v1/projects',{name:'隔离项目'})).id;
    await paired(q,409,other);
    await paired({...q,relationId:await pair(subjects,contracts,'col_subject_id',false)},409);
    await paired({...q,leftVersionId:contracts.version},409);
    await paired({...q,master:{...q.master,knowledgeId:q.detail.knowledgeId}},409);
    await paired({...q,amount:q.detail},400);
    await paired({...q,detail:{...q.detail,key:'col_contract_id'}},409);
    await paired({...q,sql:'SELECT 1'},400);
    await sign(contracts,'col_amount','元',2);
    await paired(q,409);
    await sign(contracts,'col_amount','万元',4);
    await paired(await pairQuery(),409);
    expect(rt.db.db.prepare("SELECT count(*) AS n FROM audit_events WHERE action='metric.pair-checked'").get()?.n).toBe(0);
  });
  it('双表主从：冻结位置和内容核对、旧版本失效与口径冲突',async()=>{
    await allFields();const q=await pairQuery();
    for(const a of [subjects,contracts]){
      const file=path.join(root,'projects','project-'+project,'derived',a.version,'rows.ndjson');
      const old=readFileSync(file,'utf8');
      try{
        const lines=old.split('\n'),r=JSON.parse(lines[0]!);r.s+=1;lines[0]=JSON.stringify(r);
        writeFileSync(file,lines.join('\n'));await paired(q,409);
        writeFileSync(file,old.replace('001','009'));await paired(q,409);
      }finally{writeFileSync(file,old);}
    }
    await sign(contracts,'col_amount','元',2,false);await paired(q,409);
    await upload('newhosts',fixture('hosts'),subjects);await paired(q,409);
  });
  it('导入三表实际读取，保留 001 与同额异合同；两份结果完整且指纹绑定窗口、证据和口径',async()=>{
    const before=rt.db.db.prepare('SELECT total_changes() AS n').get();
    const june=await check();
    expect(june).toMatchObject({verified:true,status:'matched',eligibleForReview:false,issueCount:0,differenceCount:0,
      source:{subjects:{versionId:subjects.version,scannedRows:3},contracts:{versionId:contracts.version,scannedRows:4},
        receipts:{versionId:receipts.version,scannedRows:4}}});
    expect(june.missingSignatures).toHaveLength(7);
    expect(june.rows).toEqual([
      {subjectId:'001',contractCount:2,contractAmount:'150.00',receiptCount:2,receiptAmount:'50.00',ratePct:'33.33'},
      {subjectId:'002',contractCount:0,contractAmount:'0.00',receiptCount:0,receiptAmount:'0.00',ratePct:null},
      {subjectId:'003',contractCount:2,contractAmount:'30.00',receiptCount:1,receiptAmount:'2.00',ratePct:'6.67'}]);
    expect(june.rows).toEqual(june.reference);
    const july=await check({asOf:'2026-07-31'});
    expect(july.rows[0]).toMatchObject({receiptAmount:'60.00',ratePct:'40.00'});
    expect(july.fingerprint).not.toBe(june.fingerprint);
    expect((await check()).fingerprint).toBe(june.fingerprint);
    const fault=await check({mode:'detail-join'});
    expect(fault).toMatchObject({verified:false,status:'mismatch',differenceCount:3,eligibleForReview:false});
    expect(fault.rows[0]).toMatchObject({contractAmount:'250.00',ratePct:'20.00'});
    expect(fault.trace[0].records[0]).toMatchObject({table:'subjects',part:1,row:2,recordNumber:1,id:'001'});
    expect(rt.db.db.prepare('SELECT total_changes() AS n').get()).toEqual(before);
    await allFields();
    const ready=await check();
    expect(ready).toMatchObject({missingSignatures:[],verified:true,eligibleForReview:true,rows:june.rows});
    expect(ready.fingerprint).not.toBe(june.fingerprint);
    await rt.close(); await start();
    expect((await check()).fingerprint).toBe(ready.fingerprint);
  });

  const repair=(step:'diagnose'|'verify',body:object,code=200,p=project)=>
    request(api(p)+'/metrics/repair/'+step,body,code);
  const reasonBody=(before:{query:object;fingerprint:string})=>({query:before.query,beforeFingerprint:before.fingerprint});
  it('合同重计修复：同一三表，确诊重复合同，前后与独立复算逐主体一致，数据库零变更',async()=>{
    const before=await check({mode:'detail-join'});
    const writes=rt.db.db.prepare('SELECT total_changes() AS n').get();
    const args=reasonBody(before);
    const d=await repair('diagnose',args);
    expect(d.plan).toMatchObject({projectId:project,rule:'contract-receipt-fanout-v1',beforeFingerprint:before.fingerprint,
      cause:'fanout',contractsAffected:1,subjectsAffected:1,extraCopies:1,extraAmount:'100.00',
      before:{subjects:3,contractCount:5,contractAmount:'280.00',receiptCount:3,receiptAmount:'52.00',differences:3},
      reference:{subjects:3,contractCount:4,contractAmount:'180.00',receiptCount:3,receiptAmount:'52.00',differences:0},
      examples:[{contractId:'C001',subjectId:'001',recordNumber:1,part:1,row:2,receipts:2,extraCopies:1,
        contractAmount:'100.00',extraAmount:'100.00'}],examplesTruncated:false
    });
    expect(d.plan.source.map((s:{versionId:string})=>s.versionId)).toEqual([subjects.version,contracts.version,receipts.version]);
    expect(d.planHash).toBe(sha(JSON.stringify(d.plan)));
    await repair('verify',{...args,planHash:d.planHash},400);
    const payload={...args,planHash:d.planHash,confirmRead:true};
    const after=await repair('verify',payload);
    expect(after.report).toEqual(await check());
    expect(after.report.rows).toEqual(before.reference);
    expect(after.report.rows[0]).toMatchObject({contractCount:2,contractAmount:'150.00',ratePct:'33.33'});
    expect(after.report.rows[2]).toMatchObject({contractCount:2,contractAmount:'30.00'});
    expect(after.proof).toMatchObject({beforeFingerprint:before.fingerprint,afterFingerprint:after.report.fingerprint,
      appliedWrites:0,verifiedIndependently:true,sameSources:true,confirmedRead:true,after:d.plan.reference});
    expect(after.proofHash).toBe(sha(JSON.stringify(after.proof)));
    expect(await repair('verify',payload)).toEqual(after);
    expect(rt.db.db.prepare('SELECT total_changes() AS n').get()).toEqual(writes);
  });

  it('合同重计修复：拒绝修改口径、伪造指纹和跨项目；确认后复查三表签认',async()=>{
    const before=await check({mode:'detail-join'});
    const args=reasonBody(before);
    const d=await repair('diagnose',args);
    const body={...args,planHash:d.planHash,confirmRead:true};
    await repair('verify',{...body,sql:'SELECT 1'},400);
    await repair('verify',{...body,query:{...body.query,mode:'contract-grain'}},400);
    await repair('verify',{...body,query:{...body.query,from:'2026-02-01'}},409);
    await repair('verify',{...body,planHash:'f'.repeat(64)},409);
    await repair('verify',{...body,beforeFingerprint:'f'.repeat(64)},409);
    const other=(await request('/api/v1/projects',{name:'独立修复空间'})).id;
    await repair('verify',body,409,other);
    await sign(receipts,'col_amount','元',2);
    expect((await check({mode:'detail-join'})).rows).toEqual(before.rows);
    expect((await repair('verify',body,409)).message).toContain('请先重跑明细错例');
    expect(rt.db.db.prepare('SELECT count(*) AS n FROM metric_registry_definitions').get()?.n).toBe(0);
  });

  it('合同重计修复：当前期间不重计时不给虚构影响；可确认正常合同粒度复算',async()=>{
    const before=await check({mode:'detail-join',asOf:'2026-06-15'});
    expect(before.status).toBe('teaching-only');
    const args=reasonBody(before);
    const {plan,planHash}=await repair('diagnose',args);
    expect(plan).toMatchObject({cause:'no-fanout',contractsAffected:0,subjectsAffected:0,extraCopies:0,extraAmount:'0.00',
      before:{contractAmount:'180.00',differences:0},reference:{contractAmount:'180.00'},examples:[]});
    expect((await repair('verify',{...args,planHash,confirmRead:true})).report).toMatchObject({status:'matched',verified:true});
  });

  it('合同重计修复：零元合同仍识别次数放大，样本可截断、汇总不截断，原数据异常拒绝',async()=>{
    const cp=await upload('zero-contracts','contract_id,subject_id,amount,start_day\n'+
      Array.from({length:10},(_,i)=>'C'+i+',001,0,2026-06-01\n').join(''));
    const csv='receipt_id,contract_id,amount,paid_day\n'+Array.from({length:10},(_,i)=>
      'A'+i+',C'+i+',0,2026-06-15\nB'+i+',C'+i+',0,2026-06-15\n').join('');
    const rp=await upload('zero-receipts',csv);
    await sign(cp);await sign(rp);
    first=await pair(subjects,cp,'col_subject_id');second=await pair(cp,rp,'col_contract_id');
    const before=await check({mode:'detail-join'});
    const args=reasonBody(before);
    const {plan,planHash}=await repair('diagnose',args);
    expect(plan).toMatchObject({contractsAffected:10,subjectsAffected:1,extraCopies:10,examplesTruncated:true,
      extraAmount:'0.00',before:{contractCount:20,differences:1},reference:{contractCount:10}});
    expect(plan.examples).toHaveLength(8);
    expect((await repair('verify',{...args,planHash,confirmRead:true})).report.rows[0]).toMatchObject({ratePct:null});
    const invalid=await upload('repeat-receipts',csv+'A0,C0,0,2026-06-25\n');
    await sign(invalid);
    second=await pair(cp,invalid,'col_contract_id');
    const broken=await check({mode:'detail-join'});
    expect(broken.status).toBe('blocked');
    await repair('diagnose',reasonBody(broken),422);
  });


  const groupQuery=(a:Asset,amount=true)=>({
    assetId:a.id,versionId:a.version,group:{key:'col_subject_id',revision:0},
    amount:amount?{key:'col_amount',revision:2}:null
  });
  const grouped=(body:object,code=200,p=project)=>request(api(p)+'/metrics/group-check',body,code);
  it('单表分组：不要求建关联；同键同额不去重，独立复算和回执指纹稳定，零写入',async()=>{
    const a=await upload('single','subject_id,amount\n001,0.10\n1,+1.20\n001,0.10\n,0.00\n1,-0.02\nZ,NULL\nZ,\n,0.50\n');
    await sign(a);
    const before=rt.db.db.prepare('SELECT total_changes() AS n').get();
    const {fingerprint,...r}=await grouped(groupQuery(a));
    expect(r).toMatchObject({verified:true,published:false,differences:0,projectId:project,source:{inputRows:8}});
    expect(r.rows).toEqual([
      {key:'001',count:2,measured:2,sumYuan:'0.20'}, {key:'1',count:2,measured:2,sumYuan:'1.18'},
      {key:'',count:2,measured:2,sumYuan:'0.50'}, {key:'Z',count:2,measured:0,sumYuan:null}
    ]);
    expect(r.reference).toEqual(r.rows);
    expect(fingerprint).toBe(sha(JSON.stringify(r)));
    const c=await grouped(groupQuery(a,false));
    expect(c.rows[0]).toEqual({key:'001',count:2,measured:null,sumYuan:null});
    expect(c.fingerprint).not.toBe(fingerprint);
    expect(rt.db.db.prepare('SELECT total_changes() AS n').get()).toEqual(before);
    await rt.close(); await start();
    expect((await grouped(groupQuery(a))).fingerprint).toBe(fingerprint);
  });
  it('单表分组：超长整数、负分数、字面键、空金额与零严格区分',async()=>{
    const a=await upload('precise','subject_id,amount\nA,922337203685477580812345678901234567.99\nA,0.01\nB,-0.02\nB,+0.02\nNULL,1.00\n,1.00\n');
    await sign(a);
    const r=await grouped(groupQuery(a));
    expect(r.rows).toEqual([
      {key:'A',count:2,measured:2,sumYuan:'922337203685477580812345678901234568.00'},
      {key:'B',count:2,measured:2,sumYuan:'0.00'},
      {key:'NULL',count:1,measured:1,sumYuan:'1.00'},
      {key:'',count:1,measured:1,sumYuan:'1.00'}
    ]);
    expect(r.reference).toEqual(r.rows);
  });
  it('单表分组：跨项目、超范围字段、SQL、错误版本与口径漂移均阻断',async()=>{
    const q=groupQuery(contracts);
    const other=(await request('/api/v1/projects',{name:'隔离分组空间'})).id;
    await grouped(q,404,other);
    await grouped({...q,sql:'SELECT 1'},400);
    await grouped({...q,group:{key:'col_bad',revision:0}},400);
    await grouped({...q,group:q.amount},400);
    await grouped({...q,versionId:subjects.version},409);
    await sign(contracts,'col_amount','元',2);
    await grouped(q,409);
    const next={...q,amount:{key:'col_amount',revision:4}};
    expect((await grouped(next)).verified).toBe(true);
    await sign(contracts,'col_amount','万元',4);
    await grouped({...q,amount:{key:'col_amount',revision:6}},409);
    await sign(contracts,'col_subject_id','',0,false);
    await grouped(groupQuery(contracts,false),409);
  });
  it('全量核验：5000 行不丢尾行，5001 拒绝；末尾金额有误不按零计',async()=>{
    const rows=Array.from({length:4999},()=> 'A,0.01\n').join('');
    const csv='subject_id,amount\n'+rows;
    const a=await upload('exactRows',csv+'B,19.20\n');
    await sign(a);
    const result=await grouped(groupQuery(a));
    expect(result.rows).toEqual([{key:'A',count:4999,measured:4999,sumYuan:'49.99'},
      {key:'B',count:1,measured:1,sumYuan:'19.20'}]);
    expect(result.reference).toEqual(result.rows);
    const big=await upload('manyRows',csv+'B,1\nC,2\n');
    await grouped(groupQuery(big,false),422);
    const bad=await upload('badMoney',csv+'B,12.345\n');
    await sign(bad);
    expect((await grouped(groupQuery(bad),422)).message).toContain('5000');
    const c=await grouped(groupQuery(bad,false));
    expect(c.source.inputRows).toBe(5000);
  });
  it('单表分组：封存内容篡改、换版和停用均拒绝',async()=>{
    const q=groupQuery(contracts);
    const file=path.join(root,'projects','project-'+project,'derived',contracts.version,'rows.ndjson');
    const original=readFileSync(file,'utf8');
    try {
      writeFileSync(file,original.replace('C001','X001'));
      await grouped(q,409);
    } finally {writeFileSync(file,original);}
    await upload('nextcontracts',fixture('contracts').replace('C001','C010'),contracts);
    await grouped(q,409);
    rt.db.db.prepare("UPDATE data_sources SET status='disabled' WHERE id=?").run(subjects.sourceId);
    await grouped(groupQuery(subjects,false),409);
  });
  it('核验比较：拒绝总数相同但组内金额不一致、重复组或缺组',async()=>{
    const {compareGroups}=await import('../src/modules/metrics/group.js');
    const a={key:'001',count:1,measured:1,sumYuan:'1.00'},b={...a,key:'1',sumYuan:'2.00'};
    expect(compareGroups([a,b],[b,a],2)).toBe(0);
    expect(compareGroups([{...a,sumYuan:b.sumYuan},{...b,sumYuan:a.sumYuan}],[a,b],2)).toBe(2);
    expect(compareGroups([a,a],[a,b],2)).toBeGreaterThan(0);
    expect(compareGroups([a],[a,b],2)).toBeGreaterThan(0);
    expect(compareGroups([a,b],[a,b],3)).toBeGreaterThan(0);
  });

  it('禁止未签认或过期关系、跨项目、角色混用、自带 SQL 和隐式合同资格',async()=>{
    const other=(await request('/api/v1/projects',{name:'独立空间'})).id;
    const unsigned=await pair(contracts,receipts,'col_contract_id',false);
    await check({relationshipIds:[first,unsigned]},409);
    await check({relationshipIds:[second,first]},400);
    await check({relationshipIds:[first,first]},400);
    await check({},409,other);
    await check({contractDate:'col_contract_id'},400);
    await check({receiptId:'col_does_not_exist'},400);
    await check({status:null},400);
    await check({sql:'SELECT * FROM projects'},400);
    await check({asOf:'2026-02-30'},422);
    await upload('newhost',fixture('hosts').replace('企业 B','企业 B2'),subjects);
    await check({},409);
  });

  it('金额字段未签认、候选冲突、错误单位、非金额口径新候选均阻止核验',async()=>{
    const extra=await upload('payments',fixture('receipts'));
    second=await pair(contracts,extra,'col_contract_id');
    expect((await check({},409)).message).toMatch(/回款金额/);
    await sign(extra,'col_amount','万元');
    expect((await check({},409)).message).toMatch(/回款金额/);
    await sign(extra,'col_amount','元',2);
    expect((await check()).verified).toBe(true);
    await sign(contracts,'col_start_day','日',0,false);
    await check({},409);
    await sign(contracts,'col_start_day','月',1,false);
    await check({},409);
  });

  it('三张表任一行坐标或内容改变即阻断；停用数据源亦阻断',async()=>{
    for (const a of [subjects,contracts,receipts]) {
      const file=path.join(root,'projects','project-'+project,'derived',a.version,'rows.ndjson');
      const original=readFileSync(file,'utf8');
      try {
        const lines=original.split('\n');
        const firstRow=JSON.parse(lines[0]!);
        firstRow.s+=4;
        lines[0]=JSON.stringify(firstRow);
        writeFileSync(file,lines.join('\n'));
        await check({},409);
        firstRow.s-=4;
        firstRow.r[Object.keys(firstRow.r)[0]!]='altered';
        lines[0]=JSON.stringify(firstRow);
        writeFileSync(file,lines.join('\n'));
        await check({},409);
      } finally {writeFileSync(file,original);}
    }
    expect((await check()).verified).toBe(true);
    rt.db.db.prepare("UPDATE data_sources SET status='disabled' WHERE id=?").run(receipts.sourceId);
    await check({},409);
  });

  it('用户映射改名的状态字段真实生效，未入选的失效合同不计入；重复流水号阻断',async()=>{
    const cp=await upload('othercontracts','contract_id,subject_id,amount,start_day,active\n'+
      'C001,001,10.32,2026-06-01,有效\nC002,001,15.12,2026-06-12,撤销\n');
    const rp=await upload('otherreceipts','receipt_id,contract_id,amount,paid_day\n'+
      'P1,C001,1.03,2026-06-01\nP2,C002,15.12,2026-06-12\n');
    await sign(cp);await sign(rp);
    first=await pair(subjects,cp,'col_subject_id');second=await pair(cp,rp,'col_contract_id');
    const status={field:'col_active',activeValue:'有效'};
    const x=await check({status});
    expect(x.rows[0]).toMatchObject({contractCount:1,contractAmount:'10.32',receiptCount:1,receiptAmount:'1.03',ratePct:'9.98'});
    expect(x.reference).toEqual(x.rows);
    const dupe=await upload('repeatpayments','receipt_id,contract_id,amount,paid_day\n'+
      'P1,C001,1.03,2026-06-01\nP1,C002,15.12,2026-06-12\n');
    await sign(dupe);
    second=await pair(cp,dupe,'col_contract_id');
    const y=await check({status});
    expect(y).toMatchObject({verified:false,status:'blocked',rows:[],reference:[],eligibleForReview:false,issueCount:1});
    expect(y.issues[0]).toMatchObject({table:'receipts',row:2,code:'duplicate_id',id:'P1'});
  });
});
