import {createHash,randomUUID} from 'node:crypto';
import {existsSync,mkdirSync,readFileSync,statSync,writeFileSync} from 'node:fs';
import path from 'node:path';
import type {ConnectorCatalogue,ConnectorProbe,ConnectorSnapshot,ConnectorSnapshotResult} from '@datapilot/contracts';
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {repoRoot} from '../src/paths.js';
import {createTestRuntime,type TestRuntime} from './helpers.js';
import {localProbe,relativeFixture} from '../src/modules/connector-lab/fixture.js';

const url='/api/v1/connector-lab',sourceId='mysql-orders-demo';
const fixture=path.join(repoRoot,relativeFixture);
const sum=(input:string|Buffer)=>createHash('sha256').update(input).digest('hex');
const beforeFixture=()=>({sha:sum(readFileSync(fixture)),size:statSync(fixture).size,mtime:statSync(fixture).mtimeMs});
let rt:TestRuntime;
const counts=()=>Object.fromEntries(['projects','data_sources','ingest_batches','assets','asset_versions','permission_grants','tasks',
  'metric_local_publications','agent_provider_calls'].map(k=>[k,rt.db.db.prepare('SELECT count(*) AS n FROM '+k).get()!.n]));
async function req<T>(path:string,body?:object,expected=200){
  const r=await rt.app.inject({method:body?'POST':'GET',url:path,...(body?{payload:body}:{})});
  expect(r.statusCode,path+' '+r.body.slice(0,650)).toBe(expected);
  return r.json().data as T;
}
const probe=(scenario='ready')=>req<ConnectorProbe>(url+'/probe',{sourceId,case:scenario});
async function confirm() {
  const p=await probe();expect(p.status).toBe('ready');
  if(!p.confirmation)throw Error('no preview');
  return {id:p.confirmation.id,fingerprint:p.confirmation.fingerprint,confirm:true};
}
const save=(body:object,expected=201)=>req<ConnectorSnapshotResult>(url+'/snapshots',body,expected);
const get=(id:string)=>req<ConnectorSnapshot>(url+'/snapshots/'+id);

describe('connector rehearsal is a closed offline read and a separate T2 snapshot',()=>{
  beforeEach(async()=>{rt=await createTestRuntime();});
  afterEach(async()=>{vi.restoreAllMocks();vi.unstubAllGlobals();await rt.close();});

  it('scopes one local catalogue, whole-file permit, and all observed faults without project writes or network',async()=>{
    const outside=vi.fn(()=>{throw Error('no adapter socket');});vi.stubGlobal('fetch',outside);
    const original=beforeFixture(),start=counts();
    const cat=await req<ConnectorCatalogue>(url);
    expect(cat).toMatchObject({mode:'offline',realConnection:'authorization-required',externalWrites:false,
      fixture:{family:'mysql',orderKey:'order_code',mode:'synthetic-read-only',expectedRows:3,bytesSha256:original.sha}});
    expect(cat.fixture.schemaSha256).toBe(sum(JSON.stringify(cat.fixture.columns)));
    for(const [c,n] of [['denied',0],['timeout',0],['schema-drift',0],['short-read',1]] as const){
      const read=await probe(c);
      expect(read).toMatchObject({status:c,readRows:n,confirmation:null});
      if(c==='timeout')expect(read.elapsedMs).toBeGreaterThanOrEqual(cat.limits.probeMs-15);
      expect(read).not.toHaveProperty('rows');
    }
    const p=await probe();
    expect(p).toMatchObject({status:'ready',readRows:3,totalFen:'14500',
      rows:[{line:2,cells:['C0007','120.20','2026-05-12','校园,现场']},
        {line:3,cells:['C0011','24.35','2026-05-31','助农']},
        {line:4,cells:['C0012','0.45','2026-06-01','公益"联动']}]});
    expect(counts()).toEqual(start);
    expect(beforeFixture()).toEqual(original);
    expect(outside).not.toHaveBeenCalled();
  });

  it('rejects unknown targets/options, wrong confirmation and expiry; does not borrow from a different preview',async()=>{
    const before=counts();
    for(const extra of [{host:'not-used'},{command:'not-used'},{sql:'not-used'},{projectId:randomUUID()},{credentialRef:'not-used'}])
      await req(url+'/probe',{sourceId,case:'ready',...extra},400);
    await req(url+'/probe',{sourceId:'other',case:'ready'},400);
    await req(url+'/probe',{sourceId,case:'write'},400);
    const first=await confirm(),second=await confirm();
    await save({...first,confirm:false},400);
    await save({...first,projectId:randomUUID()},400);
    await save({...first,fingerprint:second.fingerprint},409);
    const future=Date.now()+310_000;
    const t=vi.spyOn(Date,'now').mockReturnValue(future);
    try{await save(first,409);}finally{t.mockRestore();}
    expect(counts()).toEqual(before);
  });

  it('seals original bytes and exact local rows once; same id reconciles after restart, even if batch says committing',async()=>{
    const initial=beforeFixture(),initialCounts=counts(),proof=await confirm();
    const a=await save(proof);
    expect(a).toMatchObject({replayed:false,snapshot:{status:'saved',id:proof.id,
      receipt:{fixture:{bytesSha256:initial.sha},mode:'synthetic-read-only',rows:3,totalFen:'14500',batchId:proof.id}}});
    if(!a.snapshot.receipt)throw Error(JSON.stringify(a));
    const {assetId,projectId,versionId,receiptSha256,...body}=a.snapshot.receipt;
    const {receiptSha256:_,...fields}=a.snapshot.receipt;
    expect(sum(JSON.stringify(fields))).toBe(receiptSha256);
    const asset=await req<{activeVersion:{version:{id:string;sourceBatchId:string};parts:{acceptedRows:number;sha256:string}[]}}>(
      '/api/v1/projects/'+projectId+'/assets/'+assetId);
    expect(asset.activeVersion).toMatchObject({version:{id:versionId,sourceBatchId:proof.id},
      parts:[{acceptedRows:3,sha256:initial.sha}]});
    expect(body.fixture.bytesSha256).toBe(initial.sha);
    const once=Object.fromEntries(Object.entries(initialCounts).map(([k,v])=>[k,Number(v)+
      (['projects','data_sources','ingest_batches','assets','asset_versions'].includes(k)?1:0)]));
    expect(counts()).toEqual(once);
    const dl=await rt.app.inject({method:'GET',url:url+'/snapshots/'+proof.id+'/receipt'});
    expect(dl.statusCode).toBe(200);expect(dl.headers['cache-control']).toBe('no-store');
    expect(dl.headers['x-content-sha256']).toBe(sum(dl.body));expect(JSON.parse(dl.body)).toEqual(a.snapshot.receipt);
    expect((await req<{items:ConnectorSnapshot[]}>(url+'/snapshots')).items).toEqual([a.snapshot]);
    const restarted=await (await import('../src/app.js')).buildApp(rt.ctx,{serveWeb:false});
    await restarted.ready();
    try{
      rt.db.db.prepare("UPDATE ingest_batches SET status='committing' WHERE id=?").run(proof.id);
      const retry=await restarted.inject({method:'POST',url:url+'/snapshots',payload:proof});
      expect(retry.statusCode).toBe(200);expect(retry.json().data).toEqual({replayed:true,snapshot:a.snapshot});
      const copy=await restarted.inject({method:'GET',url:url+'/snapshots/'+proof.id+'/receipt'});
      expect(copy.body).toBe(dl.body);
    }finally{await restarted.close();}
    await save({...proof,fingerprint:'e'.repeat(64)},409);
    expect(counts()).toEqual(once);expect(beforeFixture()).toEqual(initial);
  });

  it('rolls back partial T2 version commit without repeating a read on replay',async()=>{
    const p=await confirm(),initial=counts();
    rt.db.db.exec("CREATE TEMP TRIGGER stop_rehearsal BEFORE INSERT ON main.asset_versions BEGIN SELECT RAISE(ABORT,'synthetic local failure'); END;");
    let first:ConnectorSnapshotResult;
    try{first=await save(p);}finally{rt.db.db.exec('DROP TRIGGER temp.stop_rehearsal');}
    expect(first.snapshot).toMatchObject({status:'failed',receipt:null});
    expect(counts().assets).toBe(initial.assets);expect(counts().asset_versions).toBe(initial.asset_versions);
    expect(counts().projects).toBe(Number(initial.projects)+1);
    expect((await save(p,200)).snapshot).toEqual(first.snapshot);
    await req(url+'/snapshots/'+p.id+'/receipt',undefined,409);
    expect(counts().asset_versions).toBe(initial.asset_versions);
    expect(counts().projects).toBe(Number(initial.projects)+1);
  });

  it('checks copied bytes and existing row-store, fails closed if sealed evidence is lost, and preserves source',async()=>{
    const before=beforeFixture(),body=await confirm(),saved=(await save(body)).snapshot;
    if(!saved.receipt)throw Error('no receipt');
    const original=path.join(rt.dataRoot,'projects','project-'+saved.projectId,'original',before.sha+'.csv');
    // Mutate only the independently created local synthetic test copy.
    expect(existsSync(original)).toBe(true);
    writeFileSync(original,'changed synthetic copy');
    expect(await get(body.id)).toMatchObject({status:'inconsistent',receipt:null});
    expect(await save(body,200)).toMatchObject({replayed:true,snapshot:{status:'inconsistent'}});
    expect(counts().asset_versions).toBe(1);
    expect(beforeFixture()).toEqual(before);
  });

  it('detects local fixture drift before preview and does not modify the synthetic bytes it reads',async()=>{
    const copy=path.join(rt.dataRoot,'bundle-copy');
    const sample=path.join(copy,relativeFixture);
    mkdirSync(path.dirname(sample),{recursive:true});
    const changed=Buffer.from('order_code,paid_yuan,settled_day,channel\nC0007,3.00,2026-05-12,变更\n');
    writeFileSync(sample,changed,{flag:'wx'});
    const before=sum(readFileSync(sample));
    const got=await localProbe(copy,'ready');
    expect(got).toMatchObject({probe:{status:'fixture-unavailable',confirmation:null},bytes:null});
    expect(sum(readFileSync(sample))).toBe(before);
  });
});
