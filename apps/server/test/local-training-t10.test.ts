import { createHash, randomUUID } from 'node:crypto';
import AdmZip from 'adm-zip';
import { mkdtempSync, readFileSync } from 'node:fs';
import path from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerErrorHandling } from '../src/http/error-handler.js';
import { AuditRepository } from '../src/modules/audit/repository.js';
import { ProjectRepository } from '../src/modules/projects/repository.js';
import { TaskEventRepository } from '../src/modules/tasks/events.js';
import { registerLocalTrainingRoutes } from '../src/modules/local-training/routes.js';
import type { Session } from '../src/modules/local-training/store.js';
import * as course from '../src/modules/local-training/lesson.js';
import * as judge from '../src/modules/training-judge/index.js';
import * as engine from '../src/modules/metrics/engine.js';
import { repoRoot } from '../src/paths.js';
import { createTestRuntime, type TestRuntime } from './helpers.js';

const correct={
  grain:{detailAmount:'0250.0',preAggregateBy:'contract'},
  june:{contractAmount:'150',receiptAmount:'50',ratePct:'33.33'},
  july:{contractAmount:'150.00',receiptAmount:'60.0',ratePct:'40'},
  edges:{emptyRatePct:null,equalContractsAmount:'030.00'}
};
const wrong={detailAmount:'00150.0',preAggregateBy:'subject'};

describe('T10 本地合成三表实训：按步提交、独立判定、续作和可核对回执',()=>{
  let root:string,rt:TestRuntime,app:FastifyInstance,p:string,lesson:course.Lesson;
  const project=(id=p)=>'/api/v1/projects/'+id;
  const base=(id=p)=>project(id)+'/training/a03';
  const sessions=(id=p)=>base(id)+'/sessions';
  const at=(s:Session,id=p)=>sessions(id)+'/'+s.id;
  const first=()=>({requestId:randomUUID(),lessonHash:lesson.lessonHash});
  const answer=(s:Session,value?:object)=>({requestId:randomUUID(),lessonHash:s.lessonHash,revision:s.revision,
    step:s.nextStep,answer:value??correct[s.nextStep!]});
  function call(url:string,body?:object) {
    const server=url.includes('/training/a03')?app:rt.app;
    return server.inject({method:body===undefined?'GET':'POST',url,payload:body,headers:{'idempotency-key':randomUUID()}});
  }
  async function request(url:string,body?:object,status=body?201:200) {
    const response=await call(url,body);
    expect(response.statusCode,url+' '+response.body.slice(0,400)).toBe(status);
    if (url.includes('/training/a03') && status<300) expect(response.headers['cache-control']).toBe('no-store');
    return status>=400?response.json().error:response.json().data;
  }
  const start=async():Promise<Session>=>(await request(sessions(),first())).session;
  const get=async(s:Session):Promise<Session>=>(await request(at(s))).session;
  const submit=async(s:Session,value?:object):Promise<Session>=>(await request(at(s)+'/submit',answer(s,value))).session;
  const three=async()=>submit(await submit(await submit(await start())));
  async function init() {
    rt=await createTestRuntime({},{dataRoot:root,cleanup:false});
    const db=rt.db.db,version=Number(db.prepare('PRAGMA user_version').get()?.user_version);
    // On v13+ require the real HTTP entrypoint. The v12 overlay exists only
    // for this isolated fixture before integration; it never touches live data.
    if (version>12) {
      expect(rt.app.hasRoute({method:'GET',url:'/api/v1/projects/:projectId/training/a03'})).toBe(true);
      expect(db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type='table' "+
        "AND name IN ('local_training_sessions','local_training_entries','local_training_completions')").get()).toMatchObject({n:3});
      app=rt.app;
      return;
    }
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='local_training_sessions'").get()) {
      db.exec(readFileSync(path.join(repoRoot,'apps/server/src/modules/local-training/schema.sql'),'utf8'));
    }
    const audit=new AuditRepository(db),events=new TaskEventRepository(db),projects=new ProjectRepository(db,events,audit);
    app=Fastify() as unknown as FastifyInstance;
    registerErrorHandling(app);
    registerLocalTrainingRoutes(app,{db,projects,audit,events});
    await app.ready();
  }
  async function close() {
    if (app && app!==rt.app) await app.close();
    await rt.close();
  }
  beforeEach(async()=>{
    root=mkdtempSync(path.join(repoRoot,'evidence','codex','checks','local-training-t10-fixture-'));
    await init();
    p=(await request('/api/v1/projects',{name:'独立实训项目'})).id;
    lesson=(await request(base())).lesson;
  });
  afterEach(async()=>{vi.restoreAllMocks();if (rt) await close();});
  function business() {
    return rt.db.db.prepare('SELECT (SELECT count(*) FROM assets) AS assets,(SELECT count(*) FROM data_sources) AS sources,'+
      '(SELECT count(*) FROM metric_registry_definitions) AS definitions,(SELECT count(*) FROM metric_registry_receipts) AS metrics,'+
      '(SELECT count(*) FROM agent_provider_calls) AS calls,(SELECT count(*) FROM metric_local_publications) AS publications,'+
      '(SELECT count(*) FROM etl_artifacts) AS artifacts').get();
  }

  it('备份仅保留已核对的完成回执，不恢复答卷和任务，拒绝修改原来源',async()=>{
    await submit(await start(),wrong);
    const done=await submit(await three());
    const {receipt}=await request(at(done)+'/receipt');
    async function pack(id:string,scope='project'){
      const b=await request(project(id)+'/backups?scope='+scope,{});
      const r=await rt.app.inject({url:project(id)+'/backups/'+b.id+'/download'});
      expect(r.statusCode).toBe(200);
      return r.rawPayload;
    }
    const name='history/training-completions.json', payload=await pack(p);
    expect(new AdmZip(await pack(p,'configuration')).getEntry(name)).toBeNull();
    const zip=new AdmZip(payload);
    const raw=zip.readAsText(name), saved=JSON.parse(raw).items;
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({projectId:p,sessionId:done.id,receiptHash:receipt.receiptHash,
      lessonHash:receipt.lessonHash,evidenceHash:receipt.evidenceHash,attemptCount:4});
    expect(Object.keys(saved[0]).sort()).toEqual(['at','attemptCount','evidenceHash','finalHash','id','lessonHash','projectId','receiptHash','sessionId']);
    expect(JSON.stringify(saved[0])).not.toContain('detailAmount');
    const headers={'content-type':'application/zip','idempotency-key':randomUUID()};
    const restore=await rt.app.inject({method:'POST',url:'/api/v1/projects/restores',payload,headers});
    expect(restore.statusCode,restore.body).toBe(201);
    const clone=restore.json().data.project.id;
    expect(clone).not.toBe(p);
    expect(await request(project(clone)+'/backup-training-history')).toEqual({items:saved});
    expect((await request(sessions(clone))).items).toHaveLength(0);
    expect(await request(project(p)+'/backup-training-history')).toEqual({items:[]});
    expect(new AdmZip(await pack(clone)).readAsText(name)).toBe(raw);
    for(const kind of ['missing','changed source','extra fields']){
      const bad=new AdmZip(payload);
      if(kind==='missing')bad.deleteFile(name);
      else {
        const altered=JSON.parse(raw);
        if(kind==='changed source')altered.items[0].projectId=randomUUID();
        else altered.items[0].answer='not allowed';
        const bytes=Buffer.from(JSON.stringify(altered));
        const manifest=JSON.parse(bad.readAsText('manifest.json'));
        manifest.trainingHistory.sha256=createHash('sha256').update(bytes).digest('hex');
        manifest.trainingHistory.sizeBytes=bytes.length;
        bad.updateFile('manifest.json',Buffer.from(JSON.stringify(manifest)));
        bad.updateFile(name,bytes);
      }
      const response=await rt.app.inject({method:'POST',url:'/api/v1/projects/restores/preview',payload:bad.toBuffer(),headers});
      expect(response.statusCode,kind).toBe(400);
      expect(response.json().error.code).toBe('BACKUP_INVALID');
    }
  });

  it('独立学习：教材 CSV 字节可复核；错题保留原值，逐题通过，重启后复核三方一致的提交收据',async()=>{
    expect(lesson).toMatchObject({id:'a03',version:1,synthetic:true,judgeVersion:judge.GOLD_VERSION,
      source:'fixtures/synthetic/a03-workbench'});
    expect(lesson.steps.map(item=>item.step)).toEqual(['grain','june','july','edges']);
    expect(lesson.files.map(f=>f.rows.length)).toEqual([3,4,4]);
    for (const file of lesson.files) {
      const raw=readFileSync(path.join(repoRoot,'fixtures/synthetic/a03-workbench',file.name));
      expect(file.sha256).toBe(createHash('sha256').update(raw).digest('hex'));
      expect(Buffer.from(file.text)).toEqual(raw);
    }
    const grade=vi.spyOn(judge,'grade'),verify=vi.spyOn(engine,'verifyMetrics');
    const initial=business(),create=first();
    const fresh:Session=(await request(sessions(),create)).session;
    expect((await request(sessions(),create,200)).session).toEqual(fresh);
    expect(fresh).toMatchObject({state:'active',nextStep:'grain',attemptCount:0,completedSteps:0,revision:1,
      requestId:create.requestId,attempts:[],completion:null});
    expect((await request(at(fresh)+'/lesson')).lesson).toEqual(lesson);
    expect(JSON.stringify({fresh,lesson})).not.toMatch(/250\.00|150\.00|33\.33|40\.00|reference|feedback|answer|verified/i);
    const url=at(fresh)+'/submit',receipt=at(fresh)+'/receipt';
    await request(receipt,undefined,409);
    expect(grade).not.toHaveBeenCalled();expect(verify).not.toHaveBeenCalled();
    const firstTry=answer(fresh,wrong);
    const failed:Session=(await request(url,firstTry)).session;
    expect(failed.nextStep).toBe('grain');
    expect(failed.attempts[0]).toMatchObject({passed:false,code:'detail-expansion',answer:wrong,reference:null});
    expect(JSON.stringify(failed)).not.toMatch(/250\.00|150\.00|33\.33|40\.00/);
    const a=await submit(failed);
    expect(a.attempts[1]).toMatchObject({passed:true,answer:correct.grain,
      reference:{detailAmount:'250.00',preAggregateBy:'contract'}});
    expect(a.nextStep).toBe('june');
    expect(JSON.stringify(a)).not.toMatch(/150\.00|33\.33|40\.00/);
    const b=await submit(a);
    expect(b.attempts.at(-1)).toMatchObject({reference:{contractAmount:'150.00',receiptAmount:'50.00',ratePct:'33.33'}});
    await close();await init();
    expect(await get(b)).toEqual(b);
    await request(receipt,undefined,409);
    const c=await submit(b);
    expect(c.attempts.at(-1)).toMatchObject({reference:{contractAmount:'150.00',receiptAmount:'60.00',ratePct:'40.00'}});
    expect(verify).not.toHaveBeenCalled();
    const d=await submit(c,{emptyRatePct:'0',equalContractsAmount:'15'});
    expect(d.attempts.at(-1)).toMatchObject({code:'denominator',reference:null});
    const e=await submit(d,{emptyRatePct:null,equalContractsAmount:'15'});
    expect(e.attempts.at(-1)).toMatchObject({code:'equal-values',reference:null});
    const finish=answer(e);
    const done:Session=(await request(url,finish)).session;
    expect(done).toMatchObject({state:'completed',nextStep:null,attemptCount:7,completedSteps:4,revision:8,
      completion:{localOnly:true,attemptCount:7,lessonHash:lesson.lessonHash}});
    expect(done.attempts.at(-1)).toMatchObject({reference:{emptyRatePct:null,equalContractsAmount:'30.00'}});
    expect(done.attempts[0]).toEqual(failed.attempts[0]);
    expect(verify).toHaveBeenCalledTimes(3);expect(grade).toHaveBeenCalledTimes(7);
    await close();await init();
    expect((await request(url,finish,200)).session).toEqual(done);
    expect((await request(url,firstTry,200)).session).toEqual(done);
    expect((await request(sessions(),create,200)).session).toEqual(done);
    expect(verify).toHaveBeenCalledTimes(3);expect(grade).toHaveBeenCalledTimes(7);
    const proof=(await request(receipt)).receipt;
    expect(proof).toMatchObject({...done.completion,synthetic:true,sessionId:done.id,projectId:p,rechecked:true});
    expect(proof.steps.map((entry:{step:string})=>entry.step)).toEqual(course.ORDER);
    expect(verify).toHaveBeenCalledTimes(6);
    const list=await request(sessions());
    expect(list.items).toHaveLength(1);expect(list.items[0].attempts).toBeUndefined();
    expect(JSON.stringify({proof,list})).not.toMatch(/250\.00|33\.33|answer|reference|col_|feedback|subjectId|企业 A/i);
    expect(business()).toEqual(initial);
    const db=rt.db.db;
    const events=db.prepare('SELECT safe_payload FROM project_events WHERE task_id=? ORDER BY cursor').all(done.id);
    const audits=db.prepare('SELECT safe_metadata FROM audit_events WHERE subject=? ORDER BY seq').all('training:'+done.id);
    expect(events).toHaveLength(done.revision);
    expect(events.map(row=>row.safe_payload)).toEqual(audits.map(row=>row.safe_metadata));
    expect(JSON.stringify(events)).not.toMatch(/00150\.0|answer|reference|feedback|ratePct|passed|col_|企业 A/i);
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    expect(()=>db.exec("UPDATE local_training_entries SET code='correct' WHERE passed=0")).toThrow(/immutable/);
    expect(()=>db.exec("DELETE FROM local_training_completions")).toThrow(/immutable/);
  });

  it('抢答、越级、篡改题版、无效文本和额外指令在判题之前拦截且不占次数',async()=>{
    const spy=vi.spyOn(judge,'grade');
    const r=await start(),url=at(r)+'/submit',cmd=answer(r);
    await request(url,{...cmd,step:'june',answer:correct.june},409);
    await request(url,{...cmd,lessonHash:'a'.repeat(64)},409);
    await request(url,{...cmd,revision:2},409);
    await request(url,{...cmd,requestId:r.requestId},409);
    await request(url,{...cmd,reference:true},400);
    await request(url,{...cmd,step:'publish'},400);
    await request(url,{...cmd,answer:{...correct.grain,sql:'anything'}},400);
    for (const detailAmount of [250,null,undefined,'250.001',' 250','250%','1e2','00000000000000000000']) {
      await request(url,{...cmd,answer:{...correct.grain,detailAmount}},400);
    }
    for (const extra of [{mode:'teacher'},{lessonHash:'bad'},{path:'external.csv'},{answers:correct}]) {
      await request(sessions(),{...first(),...extra},400);
    }
    await request(sessions(),{...first(),lessonHash:'a'.repeat(64)},409);
    await request(base()+'?answers=1',undefined,400);
    await request(sessions()+'?offset=-1',undefined,400);
    expect(await get(r)).toEqual(r);
    expect(spy).not.toHaveBeenCalled();
  });

  it('跨项目同一请求键互不污染，归档后不可读写，完成后也不能追加或查到答题键',async()=>{
    const s=await three(),done=await submit(s),cmd=answer(s);
    const other=(await request('/api/v1/projects',{name:'第二个实训区'})).id;
    for (const via of ['','/lesson','/receipt']) await request(at(done,other)+via,undefined,404);
    await request(at(done,other)+'/submit',cmd,404);
    const r:Session=(await request(sessions(other),{requestId:done.requestId,lessonHash:done.lessonHash})).session;
    expect(r.id).not.toBe(done.id);expect(r.projectId).toBe(other);
    await request(at(r),undefined,404);
    await request(at(done)+'/submit',{...cmd,revision:done.revision},409);
    expect((await request(sessions(other))).items[0]).toMatchObject({completedSteps:0});
    const status=await rt.app.inject({method:'PATCH',url:project()+'/status',payload:{status:'archived',expectedRevision:1}});
    expect(status.statusCode).toBe(200);
    for (const target of [base(),sessions(),at(done),at(done)+'/lesson',at(done)+'/receipt']) {
      await request(target,undefined,409);
    }
    await request(sessions(),first(),409);
    await request(at(done)+'/submit',cmd,409);
    expect((await request(at(r,other))).session).toEqual(r);
  });

  it('并发同键只判一次；同一版本的两份提交只接收一份，历史不允许改写',async()=>{
    const spy=vi.spyOn(judge,'grade');
    const create=first();
    const opens=await Promise.all([call(sessions(),create),call(sessions(),create)]);
    expect(opens.map(r=>r.statusCode).sort()).toEqual([200,201]);
    const r:Session=opens[0]!.json().data.session,url=at(r)+'/submit',cmd=answer(r,wrong);
    const pair=await Promise.all([call(url,cmd),call(url,cmd)]);
    expect(pair.map(v=>v.statusCode).sort()).toEqual([200,201]);
    expect(spy).toHaveBeenCalledTimes(1);
    await request(url,{...cmd,answer:correct.grain},409);
    const fresh=await get(r);
    const race=await Promise.all([call(url,answer(fresh)),call(url,answer(fresh))]);
    expect(race.map(v=>v.statusCode).sort()).toEqual([201,409]);
    expect(spy).toHaveBeenCalledTimes(2);
    const current=(await request(url,cmd,200)).session;
    expect(current).toMatchObject({nextStep:'june',attemptCount:2,completedSteps:1});
    expect(current.attempts[0]).toMatchObject({answer:wrong,passed:false,reference:null});
    expect(current.attempts[1]).toMatchObject({answer:correct.grain,passed:true});
  });

  it('素材换版拒绝新提交；原会话、历史材料及完成回执可按旧版读取',async()=>{
    const done=await submit(await three());
    const fresh=await start(),spy=vi.spyOn(judge,'grade');
    const old=course.material();
    vi.spyOn(course,'material').mockReturnValue({...old,lesson:{...old.lesson,lessonHash:'b'.repeat(64)}});
    await request(at(fresh)+'/submit',answer(fresh),409);
    await request(sessions(),first(),409);
    expect((await request(at(done)+'/lesson')).lesson).toEqual(lesson);
    expect((await request(at(done)+'/receipt')).receipt.receiptHash).toBe(done.completion!.receiptHash);
    expect(await get(fresh)).toEqual(fresh);
    expect(spy).not.toHaveBeenCalled();
    expect(()=>course.fromSnapshot(old.snapshot.replaceAll('企业 A','非合成数据'),lesson.lessonHash)).toThrow();
  });

  it('末步对账不一致或回执落库失败时整笔回滚，重启后可用原请求恢复',async()=>{
    const s=await three(),body=answer(s),url=at(s)+'/submit',db=rt.db.db;
    const real=engine.verifyMetrics;
    vi.spyOn(engine,'verifyMetrics').mockImplementationOnce((...args)=>{
      const report=real(...args);
      report.reference[0]!.contractAmount='9999.00';
      return report;
    });
    await request(url,body,409);
    expect(await get(s)).toEqual(s);
    db.exec("CREATE TEMP TRIGGER stop_completion BEFORE INSERT ON local_training_completions "+
      "BEGIN SELECT RAISE(ABORT,'synthetic fault'); END");
    try {await request(url,body,500);} finally {db.exec('DROP TRIGGER stop_completion');}
    expect(await get(s)).toEqual(s);
    expect(db.prepare("SELECT count(*) AS n FROM local_training_completions").get()).toMatchObject({n:0});
    expect(db.prepare("SELECT count(*) AS n FROM local_training_entries").get()).toMatchObject({n:4});
    expect(db.prepare("SELECT count(*) AS n FROM project_events WHERE task_id=?").get(s.id)).toMatchObject({n:4});
    expect(db.prepare("SELECT count(*) AS n FROM audit_events WHERE action='training.a03.completed'").get()).toMatchObject({n:0});
    await close();await init();
    const done:Session=(await request(url,body)).session;
    expect(done.completion).not.toBeNull();
    expect((await request(url,body,200)).session).toEqual(done);
    expect((await request(at(done)+'/receipt')).receipt.rechecked).toBe(true);
  });

  it('练习次数与列表均有上限；未完成不能取得回执，新会话不沿用旧尝试',async()=>{
    let r=await start();
    for (let i=0;i<64;i++) r=await submit(r,wrong);
    expect(r).toMatchObject({state:'exhausted',nextStep:null,attemptCount:64,revision:65,completedSteps:0,completion:null});
    await request(at(r)+'/submit',{...answer(r,correct.grain),step:'grain'},409);
    await request(at(r)+'/receipt',undefined,409);
    for (let i=0;i<10;i++) {
      const fresh=await start();
      expect(fresh.attempts).toEqual([]);
    }
    const page=await request(sessions());
    expect(page.items).toHaveLength(10);expect(page.nextOffset).toBe(10);
    const end=await request(sessions()+'?offset=10');
    expect(end.nextOffset).toBeNull();
    expect(end.items).toHaveLength(1);
    expect(JSON.stringify([page,end])).not.toContain('00150.0');
  });
});
