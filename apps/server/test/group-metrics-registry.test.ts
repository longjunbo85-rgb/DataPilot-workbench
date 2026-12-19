import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import AdmZip from 'adm-zip';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { sha } from '../src/modules/etl/engine.js';
import { repoRoot } from '../src/paths.js';
import { createTestRuntime, type TestRuntime } from './helpers.js';

const seed='agency,amount\n001,100.00\n001,50.00\n003,15.00\n003,15.00\n';
const projects='/api/v1/projects';
type Source={assetId:string;versionId:string;sourceId:string};

describe('v14 单表分组指标定义及独立复算',()=>{
  let rt:TestRuntime,dir:string,p:string,asset:Source;
  const base=()=>projects+'/'+p;
  const defs=()=>base()+'/metrics/group-definitions';
  async function packet(method:'GET'|'POST'|'PATCH',url:string,payload?:string|Buffer|object,expected?:number,type?:string) {
    const r=await rt.app.inject({method,url,...(payload===undefined?{}:{payload}),
      headers:{'idempotency-key':randomUUID(),...(type?{'content-type':type}:{})}});
    if(expected)expect(r.statusCode,r.body.slice(0,500)).toBe(expected);
    else expect(r.statusCode,r.body.slice(0,500)).toBeLessThan(300);
    if(url.includes('/metrics/group-definitions')) expect(r.headers['cache-control']).toBe('no-store');
    return r;
  }
  const post=async(url:string,b:object,code?:number)=>{
    const r=await packet('POST',url,b,code);
    return code&&code>=400?r.json().error:r.json().data;
  };
  const get=async(url:string,code?:number)=>{
    const r=await packet('GET',url,undefined,code);
    return code&&code>=400?r.json().error:r.json().data;
  };
  async function importAsset(old?:Source,csv=seed,file='contracts') {
    const sourceId=old?.sourceId??(await post(base()+'/data-sources',{name:'合成业务表 '+file})).id;
    const b=base()+'/ingest/batches/'+(await post(base()+'/ingest/batches',{sourceId})).id;
    const staged=(await packet('POST',b+'/files?name='+file+'.csv',Buffer.from(csv),201,'text/csv')).json().data;
    const v=(await post(b+'/commit',old?{groups:[{groupId:staged.groups[0].id,targetAssetId:old.assetId}]}:{})).assets[0];
    return {assetId:v.assetId,versionId:v.versionId,sourceId};
  }
  async function sign(a:Source,key='col_agency',unit='',prior=0) {
    const body={assetId:a.assetId,assetVersionId:a.versionId,fieldKey:key};
    const c=await post(base()+'/knowledge/candidates',{...body,expectedRevision:prior,
      definition:'本项目合成业务字段 '+key,unit,sourceRef:'合成词典版本 '+prior});
    await post(base()+'/knowledge/decisions',{...body,expectedRevision:prior+1,candidateId:c.candidates.at(-1).id,reason:'核对无误'});
  }
  const preview=(group=2,amount:number|null=2,a:Source=asset)=>post(base()+'/metrics/group-check',{
    assetId:a.assetId,versionId:a.versionId,group:{key:'col_agency',revision:group},
    amount:amount===null?null:{key:'col_amount',revision:amount}
  },200);
  const definitionBody=(report:{query:unknown;fingerprint:string},prev:{id:string;definitionHash:string;revision:number}|null=null)=>({
    name:'各单位合同',meaning:'按业务编号统计合同记录及金额',query:report.query,expectedFingerprint:report.fingerprint,
    definitionId:prev?.id??null,expectedDefinitionHash:prev?.definitionHash??null,expectedRevision:prev?.revision??0,requestId:randomUUID()
  });
  const executeBody=(d:{definitionHash:string;revision:number})=>({requestId:randomUUID(),definitionHash:d.definitionHash,revision:d.revision});
  const tally=()=>{
    const db=rt.db.db;
    return ['group_metric_definitions','group_metric_receipts','group_metric_requests'].map(t=>Number(db.prepare('SELECT count(*) AS n FROM '+t).get()?.n));
  };
  const point=(d:{id:string})=>defs()+'/'+d.id;
  async function signed() {await sign(asset);await sign(asset,'col_amount','元');return await preview();}
  beforeEach(async()=>{
    dir=mkdtempSync(path.join(repoRoot,'evidence','codex','checks','group-registry-fixture-'));
    rt=await createTestRuntime({}, {dataRoot:dir,cleanup:false});
    p=(await post(projects,{name:'独立指标合成空间'})).id;
    asset=await importAsset();
  });
  afterEach(async()=>{if(rt)await rt.close();});

  it('签认后保存完整定义，读取、重启不执行；显式计算产生独立且未发布回执',async()=>{
    const run=await signed();
    const {definition:d}=await post(defs(),definitionBody(run),201);
    const {definitionHash,...canonical}=d;
    expect(definitionHash).toBe(sha(JSON.stringify(canonical)));
    expect(d.source).toEqual(run.source);
    expect(d.source.bindings.map((f:{revision:number;unit:string})=>[f.revision,f.unit])).toEqual([[2,''],[2,'元']]);
    expect(tally()).toEqual([1,0,1]);
    expect(await get(defs())).toMatchObject({items:[d],nextOffset:null,snapshotOnly:true});
    await rt.close();rt=await createTestRuntime({}, {dataRoot:dir,cleanup:false});
    expect(await get(point(d))).toEqual({definition:d,versions:[d],receipts:[],snapshotOnly:true});
    const {receipt:r}=await post(point(d)+'/execute',executeBody(d),201);
    expect(r).toMatchObject({definition:d,revision:1,published:false,fingerprint:run.fingerprint,report:run});
    expect(r.report.rows).toEqual([{key:'001',count:2,measured:2,sumYuan:'150.00'},{key:'003',count:2,measured:2,sumYuan:'30.00'}]);
    expect(r.report.reference).toEqual(r.report.rows);
    expect(await get(point(d)+'/receipts/'+r.id)).toEqual({receipt:r,snapshotOnly:true});
    expect((await get(base()+'/metrics/definitions')).items).toEqual([]);
    expect(rt.db.db.prepare('SELECT count(*) AS n FROM metric_local_publications').get()?.n).toBe(0);
    expect(rt.db.db.prepare('SELECT count(*) AS n FROM tasks').get()?.n).toBe(0);
  });
  it('未签认分组字段、错误指纹、同单位重签后沿用旧试算均拒绝保存，无副作用',async()=>{
    await sign(asset,'col_amount','元');
    const unsigned=await preview(0);
    expect((await post(defs(),definitionBody(unsigned),409)).message).toContain('必须签认分组列');
    await sign(asset);
    const t=await preview();
    await post(defs(),{...definitionBody(t),expectedFingerprint:'1'.repeat(64)},409);
    await post(defs(),{...definitionBody(t),publish:true},400);
    await sign(asset,'col_amount','元',2);
    await post(defs(),definitionBody(t),409);
    expect(tally()).toEqual([0,0,0]);
  });
  it('保存与复算请求重放不生成重复记录；项目活动不含口径文本或业务值',async()=>{
    const trial=await signed(), b=definitionBody(trial);
    const {definition:d}=await post(defs(),b,201);
    expect(await post(defs(),b,200)).toMatchObject({definition:d,replayed:true});
    await post(defs(),{...b,name:'另一指标'},409);
    const action=executeBody(d);
    await post(point(d)+'/execute',{...action,requestId:b.requestId},409);
    const {receipt:r}=await post(point(d)+'/execute',action,201);
    expect(await post(point(d)+'/execute',action,200)).toMatchObject({receipt:r,replayed:true});
    expect(await post(point(d)+'/execute',executeBody(d),200)).toMatchObject({receipt:r,replayed:false});
    expect(tally()).toEqual([1,1,3]);
    const audit=rt.db.db.prepare("SELECT action,safe_metadata AS m FROM audit_events WHERE action LIKE 'metric.group.%' ORDER BY seq").all();
    expect(audit.map(x=>[x.action,JSON.parse(String(x.m))])).toEqual([
      ['metric.group.save',{definitionId:d.id,receiptId:null,revision:1}],
      ...Array.from({length:2},()=>['metric.group.execute',{definitionId:d.id,receiptId:r.id,revision:1}])
    ]);
  });
  it('同单位重签阻断已失效版本；修订后复算新版、保留旧回执、拒绝并发覆盖',async()=>{
    const v1=await preview(0,null);
    await post(defs(),definitionBody(v1),409);
    await sign(asset);await sign(asset,'col_amount','元');
    const count=await preview(2,null);
    const {definition:d}=await post(defs(),definitionBody(count),201);
    const {receipt:r1}=await post(point(d)+'/execute',executeBody(d),201);
    await sign(asset,'col_agency','',2);
    await post(point(d)+'/execute',executeBody(d),409);
    const next=await preview(4);
    const b=definitionBody(next,d);
    const {definition:d2}=await post(defs(),b,201);
    expect(d2).toMatchObject({id:d.id,revision:2,expectedFingerprint:next.fingerprint});
    await post(defs(),{...b,requestId:randomUUID(),name:'过时操作员尝试覆盖'},409);
    await post(point(d)+'/execute',executeBody(d),409);
    const {receipt:r2}=await post(point(d)+'/execute',executeBody(d2),201);
    expect(r2.report.rows).toEqual(next.rows);
    expect(await get(point(d)+'/receipts/'+r1.id)).toEqual({receipt:r1,snapshotOnly:true});
    expect((await get(point(d))).versions).toEqual([d2,d]);
    expect(()=>rt.db.db.exec("UPDATE group_metric_definitions SET name='改写历史'")).toThrow(/immutable/);
    expect(()=>rt.db.db.exec("DELETE FROM group_metric_receipts")).toThrow(/immutable/);
    expect(tally()).toEqual([2,2,4]);
  });
  it('隔离其他项目、重查封存行内容，换版与停用后不能复用旧回执作为当前结果',async()=>{
    const trial=await signed();
    const {definition:d}=await post(defs(),definitionBody(trial),201);
    const action=executeBody(d),{receipt:r}=await post(point(d)+'/execute',action,201);
    const other=(await post(projects,{name:'另一个合成空间'})).id;
    const outside=projects+'/'+other+'/metrics/group-definitions/'+d.id;
    expect((await get(projects+'/'+other+'/metrics/group-definitions')).items).toEqual([]);
    await get(outside,404);
    await get(outside+'/receipts/'+r.id,404);
    await post(outside+'/execute',action,404);
    await post(projects+'/'+other+'/metrics/group-definitions',definitionBody(trial),404);
    const f=path.join(dir,'projects','project-'+p,'derived',asset.versionId,'rows.ndjson'),original=readFileSync(f,'utf8');
    try {
      writeFileSync(f,original.replace('100.00','99.00').replace('50.00','51.00'));
      await post(point(d)+'/execute',action,409);
      expect(await get(point(d)+'/receipts/'+r.id)).toEqual({receipt:r,snapshotOnly:true});
    } finally {writeFileSync(f,original);}
    rt.db.db.prepare("UPDATE data_sources SET status='disabled' WHERE id=?").run(asset.sourceId);
    await post(point(d)+'/execute',executeBody(d),409);
    rt.db.db.prepare("UPDATE data_sources SET status='enabled' WHERE id=?").run(asset.sourceId);
    await importAsset(asset,seed.replace('100.00','99.00').replace('50.00','51.00'));
    await post(point(d)+'/execute',executeBody(d),409);
    expect(tally()).toEqual([1,1,2]);
  });
  it('审计写入失败时，不留下半份回执、重放键或成功事件',async()=>{
    const t=await signed(),{definition:d}=await post(defs(),definitionBody(t),201);
    rt.db.db.exec("CREATE TRIGGER synthetic_group_failure BEFORE INSERT ON audit_events WHEN NEW.action='metric.group.execute' BEGIN SELECT RAISE(ABORT,'synthetic audit failure'); END;");
    const action=executeBody(d);
    await post(point(d)+'/execute',action,500);
    expect(tally()).toEqual([1,0,1]);
    expect(rt.db.db.prepare("SELECT count(*) AS n FROM project_events WHERE type='metric.group.execute'").get()?.n).toBe(0);
    rt.db.db.exec('DROP TRIGGER synthetic_group_failure');
    await post(point(d)+'/execute',action,201);
    expect(tally()).toEqual([1,1,2]);
  });
  it('现版 ZIP 带单表只读历史，旧 ZIP 预览明确缺项；恢复不激活定义、回执、请求或任务',async()=>{
    const t=await signed();
    const {definition:d}=await post(defs(),definitionBody(t),201);
    await post(point(d)+'/execute',executeBody(d),201);
    const b=await post(base()+'/backups',{},201);
    const full=(await packet('GET',base()+'/backups/'+b.id+'/download')).rawPayload;
    const archive=new AdmZip(full);
    const m=JSON.parse(archive.readAsText('manifest.json'));
    expect(m.metricArtifacts.counts).toEqual({groupDefinitions:1,groupReceipts:1,pairDefinitions:0,pairReceipts:0});
    expect(m.omittedGroupMetrics).toBeUndefined();
    const copy=(await packet('POST',projects+'/restores',full,201,'application/zip')).json().data.project.id;
    expect((await get(projects+'/'+copy+'/backup-metric-artifacts')).items[0].origin.definitionHash).toBe(d.definitionHash);
    expect((await get(projects+'/'+copy+'/metrics/group-definitions')).items).toEqual([]);
    // Reconstruct a legacy-format synthetic ZIP. Do not change the original release or replay a user workspace.
    for(const e of archive.getEntries())if(e.entryName.startsWith('history/metric-artifacts/'))archive.deleteFile(e.entryName);
    delete m.metricArtifacts;
    m.appVersion='0.9.4-preview.6';
    m.omittedGroupMetrics={revisions:1,receipts:1};
    archive.updateFile('manifest.json',Buffer.from(JSON.stringify(m)));
    const zip=archive.toBuffer();
    expect(m.omittedGroupMetrics).toEqual({revisions:1,receipts:1});
    expect(archive.getEntries().map(x=>x.entryName).filter(n=>/group-metric|receipt|registry/.test(n))).toEqual([]);
    expect(JSON.stringify(m)).not.toContain(d.meaning);
    expect((await packet('POST',projects+'/restores/preview',zip,200,'application/zip')).json().data.warnings)
      .toContain('此包不包含单表分组指标的 1 个定义版本和 1 份复算回执。需要留档时请在原工作区单独下载。');
    const restored=(await packet('POST',projects+'/restores',zip,201,'application/zip')).json().data;
    expect(restored.project.id).not.toBe(p);
    expect(restored.restoredAssets).toBe(1);
    expect((await get(projects+'/'+restored.project.id+'/metrics/group-definitions')).items).toEqual([]);
    expect(tally()).toEqual([1,1,2]);
    m.omittedGroupMetrics.receipts=2;
    archive.updateFile('manifest.json',Buffer.from(JSON.stringify(m)));
    await packet('POST',projects+'/restores/preview',archive.toBuffer(),400,'application/zip');
  });
  async function ratioQuery(rows:string,denUnit='元',confirmGroup=true) {
    const a=await importAsset(undefined,'agency,amount,billed\n'+rows,'ratios');
    if(confirmGroup)await sign(a);
    await sign(a,'col_amount','元');
    await sign(a,'col_billed',denUnit);
    return {assetId:a.assetId,versionId:a.versionId,group:{key:'col_agency',revision:confirmGroup?2:0},
      amount:{key:'col_amount',revision:2},ratio:{denominator:{key:'col_billed',revision:2},rule:'paired-sums-percent-2dp-half-away-v1'}};
  }
  const trial=()=>base()+'/metrics/group-check';
  it('比率采用同一批成对行的总和，不取行均值；零、抵消及整组缺值互不混淆',async()=>{
    const q=await ratioQuery('001,25,100\n001,50,50\n001,,999\n001,999,NULL\n1,0,10\n2,1,10\n2,1,-10\n3,,10\n3,None,\n4,10,0\n4,5,5\n');
    const r=await post(trial(),q,200);
    expect(r.source.bindings.map((b:{unit:string})=>b.unit)).toEqual(['','元','元']);
    expect(r.rows).toEqual([
      {key:'001',count:4,measured:2,sumYuan:'75.00',ratio:{denominatorYuan:'150.00',percent:'50.00',status:'ok'}},
      {key:'1',count:1,measured:1,sumYuan:'0.00',ratio:{denominatorYuan:'10.00',percent:'0.00',status:'ok'}},
      {key:'2',count:2,measured:2,sumYuan:'2.00',ratio:{denominatorYuan:'0.00',percent:null,status:'zero-denominator'}},
      {key:'3',count:2,measured:0,sumYuan:null,ratio:{denominatorYuan:null,percent:null,status:'no-pairs'}},
      {key:'4',count:2,measured:2,sumYuan:'15.00',ratio:{denominatorYuan:'5.00',percent:'300.00',status:'ok'}}
    ]);
    expect(r.reference).toEqual(r.rows);
    expect(r).toMatchObject({verified:true,differences:0,published:false,source:{inputRows:11}});
    const {definition:d}=await post(defs(),definitionBody(r),201);
    expect((await post(point(d)+'/execute',executeBody(d),201)).receipt.report).toEqual(r);
  });
  it('比率正负半分位远离零，不截断超大金额或产生负零',async()=>{
    const big='999999999999999999999999999999999999';
    const q=await ratioQuery('a,1,32\nb,-1,32\nc,+1,-32\nd,-1,-32\ne,-0.01,99999\nf,'+big+'.99,0.01\nf,0.01,0\n');
    const r=await post(trial(),q,200);
    expect(r.rows.map((x:{ratio:{percent:string}})=>x.ratio.percent)).toEqual(['3.13','-3.13','-3.13','3.13','0.00','1'+'0'.repeat(40)+'.00']);
    expect(r.reference).toEqual(r.rows);
    expect((await post(defs(),definitionBody(r),201)).definition.query).toEqual(q);
  });
  it('比率拒绝同列、缺分子、未知计算规则或改变精度',async()=>{
    const q=await ratioQuery('a,1,10\n');
    for(const ratio of [{...q.ratio,denominator:q.amount},{...q.ratio,denominator:q.group},
      {...q.ratio,rule:'average'},{...q.ratio,precision:8},null])await post(trial(),{...q,ratio},400);
    await post(trial(),{...q,amount:null},400);
    expect(tally()).toEqual([0,0,0]);
  });
  it('比率禁止未签认的分组列或分母单位不一致',async()=>{
    const q=await ratioQuery('a,1,10\n','万元',false);
    await post(trial(),q,409);
    await sign({...q,sourceId:''});
    expect((await post(trial(),{...q,group:{...q.group,revision:2}},409)).message).toContain('元');
  });
  it.each(['a,,1.001\n','a,12元,\n'])('比率不因另一列为空而吞掉脏金额 %s',async(row)=>{
    const q=await ratioQuery(row);
    expect((await post(trial(),q,422)).message).toContain('金额无效');
    expect(tally()).toEqual([0,0,0]);
  });
  it('比率与原求和回执跨重启并存，重签分母后拒绝新执行，历史仍可取证',async()=>{
    const sum=await signed(),q=await ratioQuery('a,1,32\n');
    const {definition:s}=await post(defs(),definitionBody(sum),201);
    const {receipt:sr}=await post(point(s)+'/execute',executeBody(s),201);
    const t=await post(trial(),q,200);
    const {definition:d}=await post(defs(),definitionBody(t),201);
    const {receipt:r}=await post(point(d)+'/execute',executeBody(d),201);
    await rt.close();rt=await createTestRuntime({}, {dataRoot:dir,cleanup:false});
    expect((await get(defs())).items).toHaveLength(2);
    expect((await get(point(s)+'/receipts/'+sr.id)).receipt.report).toEqual(sum);
    await sign({...q,sourceId:''},'col_billed','元',2);
    await post(point(d)+'/execute',executeBody(d),409);
    await post(defs(),definitionBody(t),409);
    expect((await get(point(d)+'/receipts/'+r.id)).receipt).toEqual(r);
    expect(tally()).toEqual([2,2,4]);
  });
  it('归档项目允许查阅历史，拒绝新的保存或执行',async()=>{
    const t=await signed(), b=definitionBody(t),{definition:d}=await post(defs(),b,201);
    const {receipt:r}=await post(point(d)+'/execute',executeBody(d),201);
    const detail=await get(base());
    await packet('PATCH',base()+'/status',{status:'archived',expectedRevision:detail.revision},200);
    expect(await get(point(d)+'/receipts/'+r.id)).toEqual({receipt:r,snapshotOnly:true});
    await post(point(d)+'/execute',executeBody(d),409);
    await post(defs(),{...b,requestId:randomUUID()},409);
    expect(tally()).toEqual([1,1,2]);
  });
});
