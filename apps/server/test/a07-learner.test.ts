import {randomUUID} from 'node:crypto';
import {appendFileSync} from 'node:fs';
import path from 'node:path';
import AdmZip from 'adm-zip';
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import type {A07Comparison,A07LearnerSubmit,A07LearnerView,A07Prediction,A07State} from '@datapilot/contracts';
import {buildApp} from '../src/app.js';
import {AppError} from '../src/errors.js';
import * as pilots from '../src/modules/pilots/routes.js';
import {manifestHash} from '../src/modules/a07-training/fixture.js';
import {createTestRuntime,type TestRuntime} from './helpers.js';

const base='/api/v1/training/a07',projects='/api/v1/projects';
const sql='SELECT col_receipt_id, col_amount FROM input WHERE col_contract_id = ? ORDER BY col_receipt_id DESC ';
const B={subjectId:'U002',contractCount:1,contractAmount:'0',receiptCount:0,receiptAmount:'0.00',ratePct:null};
const A={subjectId:'U001',contractCount:2,contractAmount:'150.0',receiptCount:2,receiptAmount:'50',ratePct:'33.33'};
const forecast=():A07Prediction=>({june:[{...A},{...B}],july:[{...A,receiptCount:3,receiptAmount:'60.00',ratePct:'40'},{...B}]});
let rt:TestRuntime;
const bind=(r:A07State)=>base+'/sessions/'+r.projectId;
const size=(name:string)=>Number(rt.db.db.prepare('SELECT count(*) n FROM '+name).get()!.n);
const privateCount=()=>Number(rt.db.db.prepare("SELECT count(*) n FROM evidence_records WHERE kind='training.a07.learner-attempt.private.v1'").get()!.n);
async function request(url:string,body?:object,method=body?'POST':'GET'){
 return rt.app.inject({url,method,...(body?{payload:body}:{}),headers:body?{'idempotency-key':randomUUID()}:{}});
}
async function got<T>(url:string,body?:object,status=200){
 const r=await request(url,body);
 expect(r.statusCode,url+' '+r.body.slice(0,460)).toBe(status);return r.json().data as T;
}
async function signed(learner=true){
 const body={requestId:randomUUID(),confirm:true,...(learner?{mode:'learner'}:{})};
 let {state}=await got<{state:A07State}>(base+'/sessions',body,201);
 const at=bind(state);
 if(learner)await got(base+'/sessions',{requestId:body.requestId,confirm:true},409);
 for(const action of ['import','preview','clean','sign']){
  state=(await got<{state:A07State}>(at+'/steps',{requestId:randomUUID(),action,revision:state.revision,
    confirm:true,...(action==='sign'?{unit:'元'}:{})})).state;
 }
 expect(state.phase).toBe('signed');return state;
}
function cmd(s:A07State,attemptCount=0,predicted=forecast()){
 return {revision:s.revision,attemptCount,confirm:true,requestId:randomUUID(),sql,predicted};
}
function seal(s:A07State,comparisonHash:string){
 return {action:'seal',revision:s.revision,confirm:true,requestId:randomUUID(),comparisonHash};
}
async function setUnit(s:A07State){
 const ref={assetId:s.clean!.asset.assetId,assetVersionId:s.clean!.asset.versionId,fieldKey:'col_amount'};
 const k=projects+'/'+s.projectId+'/knowledge';
 const c=await got<{candidates:{id:string}[]}>(k+'/candidates',{...ref,expectedRevision:2,
   definition:'A07 合成重签反例',unit:'万元',sourceRef:'A07 测试材料'},201);
 await got(k+'/decisions',{...ref,expectedRevision:3,candidateId:c.candidates.at(-1)!.id,reason:'合成换版'},201);
}
describe('A07 optional learner submission: real restricted evidence, commit before clues, private replay',()=>{
 beforeEach(async()=>{rt=await createTestRuntime();});
 afterEach(async()=>{vi.restoreAllMocks();await rt.close();});

 it('withholds reference until a real commit, grades fanout and seals only after a passing prediction',async()=>{
   const s=await signed(),at=bind(s);
   expect((await got<A07LearnerView>(at+'/attempts')).attempts).toEqual([]);
   await got(at+'/comparison',undefined,409);await got(at+'/learner-summary',undefined,409);
   await got(at+'/steps',seal(s,'1'.repeat(64)),409);
   expect(rt.db.db.prepare("SELECT count(*) n FROM project_events WHERE project_id=? AND type='training.a07.checkpoint.v1'").get(s.projectId)?.n).toBe(0);
   expect(rt.db.db.prepare('SELECT idempotency_key AS k FROM projects WHERE id=?').get(s.projectId)?.k).toMatch(/^a07-learner-v1:/);
   const wrong=forecast();wrong.june[0]={...wrong.june[0],contractCount:3,contractAmount:'250.00',ratePct:'20.00'};
   const first=cmd(s,0,wrong);
   const result=await got<A07LearnerSubmit>(at+'/attempts',first,201);
   expect(result.attempt).toMatchObject({requestId:first.requestId,code:'contract-grain',passed:false,predicted:wrong,sql});
   expect(result.attempt.queryRows).toEqual([{receiptId:'P02',amount:'30.00',part:1,row:3},{receiptId:'P01',amount:'20.00',part:1,row:2}]);
   expect(result.progress).toMatchObject({attemptCount:1,canReveal:true,canSeal:false});
   expect(result.attempt).not.toHaveProperty('reference');expect(size('metric_registry_receipts')).toBe(0);
   expect(await got<A07LearnerSubmit>(at+'/attempts',first)).toEqual({...result,replayed:true});
   await got(at+'/attempts',{...first,sql:sql+' '},409);
   const ref=await got<A07Comparison>(at+'/comparison');
   expect(ref.june.ledgerRows[0]?.ratePct).toBe('33.33');expect(ref.july.ledgerRows[0]?.ratePct).toBe('40.00');
   await got(at+'/steps',seal(s,ref.comparisonHash),409);
   expect(privateCount()).toBe(1);
   const correct=await got<A07LearnerSubmit>(at+'/attempts',cmd(s,1),201);
   expect(correct.attempt.passed).toBe(true);expect(correct.attempt.predicted.june[0]?.receiptAmount).toBe('50');
   const done=await got<{state:A07State}>(at+'/steps',seal(s,ref.comparisonHash));
   expect(done.state.phase).toBe('completed');expect(done.state.evidence?.nativeReceiptHashes).toHaveLength(2);
   await got(at+'/attempts',cmd(s,2),409);
   expect(size('metric_registry_receipts')).toBe(2);expect(size('metric_local_publications')).toBe(0);
   const report=await request(at+'/learner-summary');
   expect(report.statusCode).toBe(200);
   expect(report.json()).toMatchObject({format:'datapilot.a07.learner-summary.v1',fixtureHash:manifestHash,synthetic:true});
   for(const key of ['predicted','queryRows','requestId','col_amount',s.projectId,'a07-learner-private'])expect(report.body).not.toContain(key);
 });

 it('keeps syntax down to the fixed sealed table, rejects partial results and never leaks a reference',async()=>{
   const s=await signed(),at=bind(s),first=cmd(s),other=await signed(false);
   for(const bad of [
     {...first,params:['C02']},{...first,assetVersionId:s.raw?.receipts.versionId},{...first,sql:'SELECT col_amount FROM input WHERE col_contract_id = ?'},
     {...first,sql:'SELECT col_receipt_id, col_amount FROM another_table WHERE col_contract_id = ?'},
     {...first,sql:sql.trim()+' LIMIT 1'},{...first,sql:sql+'; SELECT col_amount FROM input'},
     {...first,sql:'x'.repeat(1025)},{...first,predicted:{...forecast(),june:[{...A,contractAmount:150},B]}}
   ]) await got(at+'/attempts',bad,400);
   await got(bind(other)+'/attempts',first,409);
   await got(at+'/comparison',undefined,409);await got(at+'/learner-summary',undefined,409);
   expect(privateCount()).toBe(0);
   await got(bind(other)+'/comparison');expect((await got<A07State>(bind(other))).learner).toBeUndefined();
 });

 it('differentiates no denominator from zero and refuses to confuse July with June',async()=>{
   const s=await signed(),at=bind(s);
   const zero=forecast();zero.june[1]={...B,ratePct:'0'};
   expect((await got<A07LearnerSubmit>(at+'/attempts',cmd(s,0,zero),201)).attempt.code).toBe('zero-denominator');
   const swapped=forecast();swapped.july[0]={...A};
   expect((await got<A07LearnerSubmit>(at+'/attempts',cmd(s,1,swapped),201)).attempt.code).toBe('receipt-window');
   const flags=(await got<A07LearnerView>(at+'/attempts')).progress;
   expect(flags.canReveal).toBe(true);expect(flags.canSeal).toBe(false);
 });

 it('reopens private history without running SQL and never includes drafts in backup or activity',async()=>{
   const s=await signed(),at=bind(s),receipt=await got<A07LearnerSubmit>(at+'/attempts',cmd(s),201);
   const b=await buildApp(rt.ctx,{serveWeb:false});await b.ready();
   const runner=vi.spyOn(pilots,'runPilot').mockRejectedValue(new Error('read path may not execute'));
   try{
     const restart=await b.inject({method:'GET',url:at+'/attempts'});
     expect(restart.statusCode).toBe(200);expect(restart.json().data.attempts).toEqual([receipt.attempt]);expect(runner).not.toHaveBeenCalled();
   }finally{await b.close();runner.mockRestore();}
   const timeline=await request(projects+'/'+s.projectId+'/activity?limit=12');
   expect(timeline.statusCode).toBe(200);expect(timeline.body).not.toContain('col_receipt_id');
   const backup=await got<{id:string}>(projects+'/'+s.projectId+'/backups',{},201);
   const r=await request(projects+'/'+s.projectId+'/backups/'+backup.id+'/download');
   expect(r.statusCode).toBe(200);
   for(const e of new AdmZip(r.rawPayload).getEntries()){
     expect(e.entryName).not.toContain('a07-learner-private');
     expect(e.getData().toString()).not.toContain(sql);
   }
   const restored=await rt.app.inject({method:'POST',url:projects+'/restores',payload:r.rawPayload,
     headers:{'content-type':'application/octet-stream','idempotency-key':randomUUID()}});
   expect(restored.statusCode).toBe(201);
   await got(base+'/sessions/'+restored.json().data.project.id+'/attempts',undefined,404);
   const privateFile=path.join(rt.dataRoot,'projects','project-'+s.projectId,'a07-learner-private-v1',receipt.attempt.attemptSha256+'.json');
   appendFileSync(privateFile,'changed synthetic receipt');
   await got(at+'/learner-summary',undefined,409);
   await got(at+'/comparison',undefined,409);
   expect(privateCount()).toBe(1);
 });

 it('leaves no attempt on timeout and blocks a changed signing while the SQL worker is in flight',async()=>{
   const s=await signed(),at=bind(s),body=cmd(s);
   const actual=pilots.runPilot;
   const timer=vi.spyOn(pilots,'runPilot').mockRejectedValueOnce(new AppError(504,'VALIDATION_FAILED','固定合成测试超时'));
   await got(at+'/attempts',body,504);expect(privateCount()).toBe(0);timer.mockRestore();
   let accepted!:()=>void,release!:()=>void;
   const start=new Promise<void>(r=>{accepted=r;}),pause=new Promise<void>(r=>{release=r;});
   vi.spyOn(pilots,'runPilot').mockImplementationOnce(async(...args)=>{
     const result=await actual(...args);accepted();await pause;return result;
   });
   const running=request(at+'/attempts',body);
   try{await start;await setUnit(s);}finally{release();}
   const denied=await running;expect(denied.statusCode,denied.body).toBe(409);
   expect(privateCount()).toBe(0);await got(at+'/comparison',undefined,409);
 });

 it('commits one request under concurrency and keeps archive lookup read-only',async()=>{
   const s=await signed(),at=bind(s),submit=cmd(s);
   const pair=await Promise.all([request(at+'/attempts',submit),request(at+'/attempts',submit)]);
   expect(pair.map(r=>r.statusCode).sort()).toEqual([200,201]);
   expect(pair[0]?.json().data.attempt).toEqual(pair[1]?.json().data.attempt);
   expect(privateCount()).toBe(1);
   const project=await got<{revision:number}>(projects+'/'+s.projectId);
   const archived=await request(projects+'/'+s.projectId+'/status',{expectedRevision:project.revision,status:'archived'},'PATCH');
   expect(archived.statusCode,archived.body).toBe(200);
   const looked=await got<A07LearnerView>(at+'/attempts');expect(looked.attempts).toHaveLength(1);
   await got(at+'/attempts',submit,409);expect(privateCount()).toBe(1);
 });
});

