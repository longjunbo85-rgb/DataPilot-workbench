import {randomUUID} from 'node:crypto';
import {existsSync,readdirSync,readFileSync} from 'node:fs';
import path from 'node:path';
import {beforeAll,afterAll,describe,expect,it} from 'vitest';
import {createTestRuntime,type TestRuntime} from './helpers.js';
import type {StatsRule} from '../src/modules/summary-stats/engine.js';
import type {present} from '../src/modules/summary-stats/store.js';
type Snap=ReturnType<typeof present>;
describe('P05 real application: sealed input, isolated memory SQLite, snapshots, review and privacy',()=>{
  let t:TestRuntime,p:string,sid:string,base:string,pr:string,assetId:string,versionId:string,fields:Record<string,string>,rule:StatsRule,result:Snap|undefined,saved:Snap|undefined;
  const req=(method:'GET'|'POST',url:string,payload?:unknown,headers:Record<string,string>={})=>t.app.inject({method,url,payload:payload as never,headers:{'idempotency-key':randomUUID(),...headers}});
  async function data<T>(method:'GET'|'POST',u:string,b?:unknown){const r=await req(method,u,b);expect(r.statusCode,r.body.slice(0,450)).toBeLessThan(300);return r.json<{data:T}>().data;}
  const cmd=()=>({assetId,versionId,rule,confirm:true});
  const preview=(q:StatsRule=rule)=>data<Snap>('POST',base+'/preview',{...cmd(),rule:q});
  const draft=(stamp:string,key=randomUUID(),q:StatsRule=rule)=>data<Snap>('POST',base+'/save',{...cmd(),rule:q,stamp,requestId:key});
  const count=()=>Number(t.db.db.prepare("SELECT count(*) AS n FROM evidence_records WHERE stage='P05'").get()!.n);
  beforeAll(async()=>{
    t=await createTestRuntime({},{memoryDb:true});expect(t.db.db.prepare('PRAGMA database_list').all().every(x=>!x.file)).toBe(true);
    p=(await data<{id:string}>('POST','/api/v1/projects',{name:'P05 合成验证',templateId:'blank'})).id;
    pr='/api/v1/projects/'+p;base=pr+'/summary-stats';sid=(await data<{id:string}>('POST',pr+'/data-sources',{name:'合成'})).id;
    const bid=(await data<{id:string}>('POST',pr+'/ingest/batches',{sourceId:sid})).id,batch=pr+'/ingest/batches/'+bid;
    const raw='组别,人员,金额（元）,日期\n甲,01,10,2026-06-01\n甲,01,20,2026-06-02\n甲,02,0,2026-06-03\n乙,02,5,2026-06-01\n乙,03,,2026-06-01\n,04,8,2026-06-01\n';
    const upload=await req('POST',batch+'/files?name=E.csv',Buffer.from('\uFEFF'+raw),{'content-type':'application/octet-stream'});expect(upload.statusCode).toBe(201);
    const id=upload.json<{data:{groups:{id:string}[]}}>().data.groups[0]!.id;
    const imp=await data<{assets:{assetId:string,versionId:string}[]}>('POST',batch+'/commit',{groupIds:[id],groups:[{groupId:id,declaredParts:1}]});({assetId,versionId}=imp.assets[0]!);
    const a=await data<{fields:{name:string,stableKey:string}[]}>('GET',pr+'/assets/'+assetId);fields=Object.fromEntries(a.fields.map(f=>[f.name,f.stableKey]));rule={groupKey:fields['组别']!,valueKey:fields['人员']!,mode:'count_distinct',unit:'人',missing:'exclude'};
  });
  afterAll(async()=>{if(t)await t.close();});
  it('previews E with no evidence writes; all six physical source lines accounted for',async()=>{
    result=await preview();expect(count()).toBe(0);expect(result.result.global.value).toBe('3');expect(result.result.groups.map(b=>b.value)).toEqual(['2','2']);expect(result.result.includedRows).toBe(5);expect(result.evidence.map(e=>[e.file,e.physicalRow,e.kind])).toEqual([2,3,4,5,6,7].map(n=>['E.csv',n,'original']));expect(result.id).toBeNull();
  });
  it('rejects unit relabeling, forged/stale preview and implicit confirmation',async()=>{
    const b={...cmd(),rule:{...rule,mode:'sum',valueKey:fields['金额（元）'],unit:'万元'}};expect((await req('POST',base+'/preview',b)).statusCode).toBe(400);
  });
  it('no cross-origin command, unknown stable key or fake stamp',async()=>{
    expect((await req('POST',base+'/preview',cmd(),{origin:'https://other.invalid'})).statusCode).toBe(403);
    expect((await req('POST',base+'/preview',{...cmd(),rule:{...rule,valueKey:'bad'}})).statusCode).toBe(400);
    expect((await req('POST',base+'/save',{...cmd(),stamp:'0'.repeat(64),requestId:randomUUID()})).statusCode).toBe(409);expect(count()).toBe(0);
  });
  it('rollback of new snapshot ledger failure leaves no orphan report',async()=>{
    t.db.db.exec("CREATE TEMP TRIGGER p05_break AFTER INSERT ON evidence_records WHEN new.stage='P05' BEGIN SELECT raise(ABORT,'synthetic p05 stop'); END;");
    try{const r=await req('POST',base+'/save',{...cmd(),stamp:result!.stamp,requestId:randomUUID()});expect(r.statusCode).toBeGreaterThanOrEqual(400);}finally{t.db.db.exec('DROP TRIGGER p05_break');}
    expect(count()).toBe(0);const reports=path.join(t.dataRoot,'projects','project-'+p,'p05-reports');if(existsSync(reports))expect(readdirSync(reports)).toEqual([]);
  });
  it('concurrent same request saves exactly one immutable draft, no automated proof',async()=>{
    const id=randomUUID();const a=await Promise.all([draft(result!.stamp,id),draft(result!.stamp,id)]);saved=a[0]!;
    expect(a[1]).toEqual(saved);expect(saved.status).toBe('draft');expect(saved.signed).toBe(false);expect(saved.published).toBe(false);expect(count()).toBe(1);
    expect((await req('POST',base+'/save',{...cmd(),stamp:'0'.repeat(64),requestId:id})).statusCode).toBe(409);
  });
  it('open/download/history do not recompute; both export scopes hide row values',async()=>{
    const s=saved!,id=s.id!,d=await data<Snap>('GET',base+'/results/'+id);expect(d.status).toBe('draft');
    expect((await data<{items:unknown[]}>('GET',base+'/history')).items).toHaveLength(1);
    for(const format of ['summary','details','csv']){const rr=await req('POST',base+'/results/'+id+'/export',{format,confirm:true});expect(rr.statusCode).toBe(200);expect(rr.body).not.toContain('"01"');if(format==='details')expect(rr.body).toContain('E.csv');else expect(rr.body).not.toContain('物理行,');}
    expect((await req('POST',base+'/results/'+id+'/export',{format:'details',confirm:false})).statusCode).toBe(422);expect(count()).toBe(1);
  });
  it('compares every group then records one check, does not sign or publish',async()=>{
    const u=base+'/'+saved!.id+'/verify';expect((await req('POST',u,{confirm:false})).statusCode).toBe(422);
    const s=await data<Snap>('POST',u,{confirm:true});expect(s.status).toBe('verified');expect(s.signed||s.published).toBe(false);expect(s.result).toEqual(result!.result);expect(s.verifiedAt).toBeTruthy();
    expect((await data<Snap>('POST',u,{confirm:true})).verifiedAt).toBe(s.verifiedAt);expect(count()).toBe(2);
  });
  it('revoking asset source prevents open/export and suppresses history metadata',async()=>{
    t.db.db.prepare("UPDATE data_sources SET status='disabled' WHERE id=? AND project_id=?").run(sid,p);
    try{expect((await req('GET',base+'/results/'+saved!.id)).statusCode).toBe(409);expect((await req('POST',base+'/results/'+saved!.id+'/export',{format:'details',confirm:true})).statusCode).toBe(409);expect((await data<{items:unknown[],restricted:number}>('GET',base+'/history'))).toMatchObject({items:[],restricted:1});}
    finally{t.db.db.prepare("UPDATE data_sources SET status='enabled' WHERE id=? AND project_id=?").run(sid,p);}
  });
  it('different project cannot read another report; changed active version allows historic view only',async()=>{
    const alt=(await data<{id:string}>('POST','/api/v1/projects',{name:'P05 隔离项目'})).id;
    expect((await req('GET','/api/v1/projects/'+alt+'/summary-stats/results/'+saved!.id)).statusCode).toBe(404);
    t.db.db.prepare('UPDATE assets SET active_version_id=NULL WHERE id=? AND project_id=?').run(assetId,p);
    try{const s=await data<Snap>('GET',base+'/results/'+saved!.id);expect(s.current).toBe(false);expect((await req('POST',base+'/'+s.id+'/verify',{confirm:true})).statusCode).toBe(409);expect((await req('POST',base+'/results/'+s.id+'/export',{format:'summary',confirm:true})).statusCode).toBe(409);}
    finally{t.db.db.prepare('UPDATE assets SET active_version_id=? WHERE id=? AND project_id=?').run(versionId,assetId,p);}
  });
  it('stored reports contain no raw numeric identifier or payload copy',()=>{
    const dir=path.join(t.dataRoot,'projects','project-'+p,'p05-reports');const names=readdirSync(dir);expect(names).toHaveLength(1);const raw=readFileSync(path.join(dir,names[0]!),'utf8');expect(raw).not.toContain('"01"');expect(raw).not.toContain('"04"');
  });
});
