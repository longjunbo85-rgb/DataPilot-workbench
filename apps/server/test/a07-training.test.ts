import {createHash,randomUUID} from 'node:crypto';
import {readFileSync} from 'node:fs';
import path from 'node:path';
import type {A07State,A07Comparison,A07Evidence,CleaningPlan} from '@datapilot/contracts';
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {repoRoot} from '../src/paths.js';
import {buildApp} from '../src/app.js';
import {createTestRuntime,type TestRuntime} from './helpers.js';
import {verifyMetrics} from '../src/modules/metrics/engine.js';
import {inspectPlan} from '../src/modules/a07-training/pipeline.js';

const api='/api/v1/training/a07',projects='/api/v1/projects';
const prefix='fixtures/synthetic/a07';
const physical=['units.csv','funding.csv','receipts_part_001of002.csv','receipts_part_002of002.csv'];
const sum=(x:Buffer|string)=>createHash('sha256').update(x).digest('hex');
const src=(f:string)=>readFileSync(path.join(repoRoot,prefix,f));
let rt:TestRuntime;
const rows=(table:string)=>Number(rt.db.db.prepare('SELECT count(*) n FROM '+table).get()!.n);
async function req<T>(url:string,payload?:object|Buffer,expectStatus=200,opts:Record<string,string>={}){
  const r=await rt.app.inject({url,method:payload===undefined?'GET':'POST',...(payload===undefined?{}:{payload}),
    headers:{...(Buffer.isBuffer(payload)?{'content-type':'application/octet-stream'}:{}),...opts}});
  expect(r.statusCode,url+' '+r.body.slice(0,700)).toBe(expectStatus);
  return r.json().data as T;
}
async function make(){
  const requestId=randomUUID(),body={requestId,confirm:true};
  const a=await req<{state:A07State}>(api+'/sessions',body,201);
  return {...a,body,view:api+'/sessions/'+a.state.projectId};
}
const at=(r:A07State)=>api+'/sessions/'+r.projectId;
async function doStep(r:A07State,action:string,more={},requestId=randomUUID()){
 const body={requestId,action,revision:r.revision,confirm:true,...more};
 return {...(await req<{state:A07State;replayed:boolean}>(at(r)+'/steps',body)),body};
}
async function through(to:'import'|'preview'|'clean'|'sign'){
  let {state}=await make();
  for(const action of ['import','preview','clean','sign']){
    state=(await doStep(state,action,action==='sign'?{unit:'元'}:{})).state;
    if(action===to)return state;
  }
  throw Error('unknown stage');
}
const vector=(r:{subjectId:string;contractCount:number;contractAmount:string;receiptCount:number;receiptAmount:string;ratePct:string|null})=>
  [r.subjectId,r.contractCount,r.contractAmount,r.receiptCount,r.receiptAmount,r.ratePct];

describe('A07 follows native import, versioned cleaning, signed relationship and independent metric receipts',()=>{
 beforeEach(async()=>{rt=await createTestRuntime();});
 afterEach(async()=>{vi.unstubAllGlobals();await rt.close();});

 it('downloads only fixed originals, denies wrong scope/actions and does not overwrite ordinary projects',async()=>{
   const fixture=await req<{material:{files:{name:string;sha256:string}[]};recent:unknown[]}>(api);
   expect(fixture.recent).toEqual([]);
   for(const f of fixture.material.files){
     const got=await rt.app.inject({method:'GET',url:api+'/files/'+f.name});
     expect(got.statusCode).toBe(200);expect(got.headers['cache-control']).toBe('no-store');
     expect(sum(got.rawPayload)).toBe(f.sha256);expect(got.rawPayload.equals(src(f.name))).toBe(true);
   }
   await req(api+'/files/not-in-case.csv',undefined,404);
   await req(api+'/sessions',{requestId:randomUUID(),confirm:true,path:'external'},400);
   const normal=await req<{id:string}>(projects,{name:'普通隔离测试项目'},201,{'idempotency-key':randomUUID()});
   await req(api+'/sessions/'+normal.id,undefined,404);
   const {state,body}=await make();
   expect((await req<{state:A07State;replayed:boolean}>(api+'/sessions',body)).state).toEqual(state);
   await req(at(state)+'/comparison',undefined,409);
   await req(at(state)+'/receipt',undefined,409);
   for(const x of [{action:'clean'},{action:'import',revision:77},{action:'import',url:'other'},{action:'import',confirm:false}]){
     const expected=Object.hasOwn(x,'url')||Object.hasOwn(x,'confirm')||x.revision===77?400:409;
     await req(at(state)+'/steps',{requestId:randomUUID(),action:'import',revision:state.revision,confirm:true,...(x as Record<string,unknown>)},expected);
   }
   expect(rows('projects')).toBe(2);expect(rows('assets')).toBe(0);
 });

 it('imports real two-receipt shards in mixed column order and replays exactly once',async()=>{
   const before=physical.map(f=>sum(src(f))),{state}=await make(),op=await doStep(state,'import');
   expect(op.state).toMatchObject({phase:'imported',raw:{units:{rows:2},funding:{rows:3},receipts:{rows:4}}});
   const {projectId:p,raw}=op.state;
   const paths=physical.map(f=>path.join(rt.dataRoot,'projects','project-'+p,'original',sum(src(f))+'.csv'));
   expect(paths.map(f=>sum(readFileSync(f)))).toEqual(before);
   const r=raw?.receipts;expect(r?.originalParts.map(x=>x.sha256)).toEqual(before.slice(2));
   const assets=await req<{total:number}>(projects+'/'+p+'/assets');expect(assets.total).toBe(3);
   const points=await req<{items:Array<{partOrdinal:number;sourceRow:number;values:Record<string,string>}>}>(projects+'/'+p+'/assets/'+r?.assetId+'/preview?versionId='+r?.versionId);
   expect(points.items.map(x=>[x.partOrdinal,x.sourceRow,x.values.col_receipt_id,x.values.col_amount])).toEqual([
     [0,2,'P01','20.00'],[0,3,'P02','30.00'],[1,2,'P02','30.00'],[1,3,'P03','10.00']
   ]);
   const same=await req<{state:A07State;replayed:boolean}>(at(state)+'/steps',op.body);
   expect(same).toEqual({state:op.state,replayed:true});
   await req(at(state)+'/steps',{...op.body,action:'preview'},409);
   expect(rows('asset_versions')).toBe(3);expect(rows('ingest_batches')).toBe(1);
   expect(physical.map(f=>sum(src(f)))).toEqual(before);
 });

 it('uses native cleaning evidence, checks counted deletion and keeps original coordinates',async()=>{
   const a=await through('preview');
   expect(a.phase).toBe('previewed');expect(a.preview).toMatchObject({inputRows:4,outputRows:3,removed:1,conflicts:0,drop:{part:2,row:2}});
   expect(rows('cleaning_plans')).toBe(1);expect(rows('asset_versions')).toBe(3);
   const c=(await doStep(a,'clean')).state;
   expect(c).toMatchObject({phase:'cleaned',clean:{parentVersionId:a.raw?.receipts.versionId,removed:1,
     keptSource:[{part:1,row:2},{part:1,row:3},{part:2,row:3}],asset:{rows:3}}});
   expect(rows('quality_data_changes')).toBe(1);expect(rows('asset_versions')).toBe(4);
   await req(at(c)+'/steps',{requestId:randomUUID(),revision:c.revision,action:'sign',confirm:true,unit:'万元'},400);
   expect(rows('t4_knowledge_events')).toBe(0);expect(rows('t4_relationships')).toBe(0);
   expect((await req<A07State>(at(c))).phase).toBe('cleaned');
 });

 it('verifies actual June fanout and two contract-grain dates, then reopens anonymous proof without recomputation',async()=>{
   const a=await through('sign');
   expect(a).toMatchObject({phase:'signed',signed:{unit:'元',fields:9}});
   expect(rows('t4_knowledge_events')).toBe(18);expect(rows('t4_relationships')).toBe(2);
   const saved=await req<A07Comparison>(at(a)+'/comparison'),B=['U002',1,'0.00',0,'0.00',null];
   expect(saved.wrong.sqlRows.map(vector)).toEqual([['U001',3,'250.00',2,'50.00','20.00'],B]);
   expect(saved.wrong.ledgerRows.map(vector)).toEqual([['U001',2,'150.00',2,'50.00','33.33'],B]);
   expect(saved.july.sqlRows.map(vector)).toEqual([['U001',2,'150.00',3,'60.00','40.00'],B]);
   expect(saved.june.sqlRows).toEqual(saved.june.ledgerRows);expect(saved.july.sqlRows).toEqual(saved.july.ledgerRows);
   expect(rows('metric_registry_receipts')).toBe(0);
   await req(at(a)+'/steps',{requestId:randomUUID(),action:'seal',revision:a.revision,confirm:true,comparisonHash:'f'.repeat(64)},409);
   const out=await doStep(a,'seal',{comparisonHash:saved.comparisonHash});
   expect(out.state.phase).toBe('completed');expect(out.state.evidence?.comparison).toEqual(saved);
   expect(rows('metric_registry_receipts')).toBe(2);
   const before=await rt.app.inject({method:'GET',url:at(a)+'/receipt'});
   expect(before.statusCode).toBe(200);
   const evidence=JSON.parse(before.body) as A07Evidence,{evidenceSha256,...body}=evidence;
   expect(sum(JSON.stringify(body))).toBe(evidenceSha256);
   expect(before.headers['x-content-sha256']).toBe(sum(before.body));
   for(const word of [a.projectId,'assetId','versionId','receiptId','requestId','actorId','sql":','\\Users\\','original/'])expect(before.body).not.toContain(word);
   const restarted=await buildApp(rt.ctx,{serveWeb:false});await restarted.ready();
   try{
     const r=await restarted.inject({method:'GET',url:at(a)+'/receipt'});expect(r.body).toBe(before.body);
     const replay=await restarted.inject({method:'POST',url:at(a)+'/steps',payload:out.body});
     expect(replay.json().data).toEqual({state:out.state,replayed:true});
   }finally{await restarted.close();}
   expect(rows('metric_registry_receipts')).toBe(2);expect(rows('metric_local_publications')).toBe(0);
 });

 it('checks a restarted project at a persisted intermediate point and refuses new binding after unit drift',async()=>{
   const a=await through('preview');
   const b=await buildApp(rt.ctx,{serveWeb:false});await b.ready();
   try{expect((await b.inject({method:'GET',url:at(a)})).json().data).toEqual(a);}
   finally{await b.close();}
   const clean=(await doStep(a,'clean')).state;
   const s=(await doStep(clean,'sign',{unit:'元'})).state,ref={assetId:s.clean!.asset.assetId,assetVersionId:s.clean!.asset.versionId,fieldKey:'col_amount'};
   const root=projects+'/'+s.projectId+'/knowledge';
   const o=await req<{candidates:{id:string}[]}>(root+'/candidates',{...ref,expectedRevision:2,definition:'新签认单位反例',unit:'万元',sourceRef:'固定合成错误'},201);
   await req(root+'/decisions',{...ref,expectedRevision:3,candidateId:o.candidates.at(-1)!.id,reason:'隔离反例'},201);
   await req(at(s)+'/comparison',undefined,409);
   expect(rows('metric_registry_receipts')).toBe(0);
 });

 it('blocks native T2 missing part and native T3 same-key different-value using test-only copies',async()=>{
   const p=(await req<{id:string}>(projects,{name:'隔离故障注入'},201,{'idempotency-key':randomUUID()})).id;
   const base=projects+'/'+p,s=(await req<{id:string}>(base+'/data-sources',{name:'合成故障资料'},201)).id;
   const start=async()=>base+'/ingest/batches/'+(await req<{id:string}>(base+'/ingest/batches',{sourceId:s},201)).id;
   const b=await start();
   await req(b+'/files?name='+physical[2],src(physical[2]!),201);
   await req(b+'/commit',{},409);
   expect(rows('asset_versions')).toBe(0);
   const second=await start(),changed=Buffer.from(src(physical[3]!).toString().replace('2026-06-20,30.00','2026-06-20,31.00'));
   await req(second+'/files?name='+physical[2],src(physical[2]!),201);
   await req(second+'/files?name='+physical[3],changed,201);
   const out=await req<{assets:Array<{versionId:string}>}>(second+'/commit',{},201);
   const plan=await req<CleaningPlan>(base+'/quality/cleaning-plans',{assetVersionId:out.assets[0]!.versionId,keyFields:['col_receipt_id'],
     options:{actions:[],removeExactDuplicates:true}},201);
   expect(plan.preview.conflicts).toHaveLength(1);expect(plan.preview.duplicateRows).toBe(0);
   expect(()=>inspectPlan(plan)).toThrow('只能保留待复核');
   expect(rows('asset_versions')).toBe(1);expect(rows('quality_data_changes')).toBe(0);
 });
 it('reads a claimed import after interruption and never promotes the same raw objects twice',async()=>{
   const {state}=await make(),cmd={requestId:randomUUID(),action:'import',revision:state.revision,confirm:true};
   rt.db.db.exec("CREATE TEMP TRIGGER refuse_saved_checkpoint BEFORE INSERT ON main.project_events WHEN NEW.type='training.a07.checkpoint.v1' AND json_extract(NEW.safe_payload,'$.phase')='imported' BEGIN SELECT RAISE(ABORT,'synthetic loss of final checkpoint'); END;");
   try{await req(at(state)+'/steps',cmd,500);}finally{rt.db.db.exec('DROP TRIGGER temp.refuse_saved_checkpoint');}
   const paused=await req<A07State>(at(state));expect(paused.phase).toBe('importing');
   expect(rows('asset_versions')).toBe(3);
   const next=await buildApp(rt.ctx,{serveWeb:false});await next.ready();
   try{
     const restored=await next.inject({method:'POST',url:at(state)+'/steps',
       payload:{requestId:randomUUID(),revision:paused.revision,action:'recover',confirm:true}});
     expect(restored.statusCode,restored.body).toBe(200);
     expect(restored.json().data.state).toMatchObject({phase:'imported',raw:{receipts:{rows:4}}});
   }finally{await next.close();}
   expect(rows('asset_versions')).toBe(3);expect(rows('ingest_batches')).toBe(1);
 });

 it('blocks an orphan even when it is after the chosen window, instead of treating it as zero',()=>{
   const math=verifyMetrics({subjects:[{subjectId:'U001'},{subjectId:'U002'}],
     contracts:[{contractId:'C01',subjectId:'U001',startDay:'2026-06-01',amount:'100.00'},
       {contractId:'C02',subjectId:'U001',startDay:'2026-06-10',amount:'50.00'},
       {contractId:'C03',subjectId:'U002',startDay:'2026-06-12',amount:'0.00'}],
     receipts:[{receiptId:'P01',contractId:'C01',amount:'20.00',paidDay:'2026-06-05'},
       {receiptId:'P04',contractId:'UNKNOWN',amount:'1.00',paidDay:'2026-08-01'}]},
     {from:'2026-01-01',asOf:'2026-06-30',mode:'contract-grain',activeValue:null});
   expect(math).toMatchObject({status:'blocked',verified:false,rows:[],reference:[],sql:null,
     issues:[{table:'receipts',code:'orphan_contract',row:2}]});
 });
});
