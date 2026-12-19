import {createHash,randomUUID} from 'node:crypto';
import {copyFileSync,mkdtempSync,mkdirSync,appendFileSync} from 'node:fs';
import path from 'node:path';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import type {A08Evidence,A08Fault,A08Mutation,A08Run,A08RunList} from '@datapilot/contracts';
import { readA08Material } from '../src/modules/local-a08/routes.js';
import {repoRoot} from '../src/paths.js';
import {createTestRuntime,type TestRuntime} from './helpers.js';

const runs='/api/v1/engineering/a08/runs',apiRoute='/api/v1/engineering/a08';
const digest=(x:Buffer|string)=>createHash('sha256').update(x).digest('hex');
const key=()=>randomUUID();
describe('0.9.4 A08 fixed engineering controller',()=>{
  let rt:TestRuntime,root:string;
  beforeEach(async()=>{
    root=mkdtempSync(path.join(repoRoot,'evidence','codex','checks','a08-coordinator-'));
    rt=await createTestRuntime({}, {dataRoot:root,cleanup:false});
  });
  afterEach(async()=>{if(rt)await rt.close();});
  async function api(url:string,body?:object,status=200){
    const result=await rt.app.inject({url,method:body?'POST':'GET',payload:body,headers:{'idempotency-key':key()}});
    expect(result.statusCode,url+' '+result.body.slice(0,580)).toBe(status);
    if(url.startsWith(apiRoute))expect(result.headers['cache-control']).toBe('no-store');
    return result.statusCode<300?result.json().data:result.json().error;
  }
  const make=(mode:'batch'|'individual',fault?:A08Fault):Promise<A08Mutation>=>
    api(runs,{mode,confirm:true,requestId:key(),...(fault?{fault}:{})},201);
  const read=(id:string):Promise<A08Run>=>api(runs+'/'+id);
  const out=(id:string):Promise<A08Evidence>=>api(runs+'/'+id+'/evidence');
  const next=async(run:A08Run,action='advance',confirm=false)=>{
    const data:A08Mutation=await api(runs+'/'+run.id+'/'+action,{expectedRevision:run.revision,requestId:key(),...(confirm?{confirm:true}:{})});
    return data.run;
  };
  async function finish(initial:A08Run){
    let r=initial;
    for(let i=0;r.state==='active'&&r.next&&i<24;i++)r=await next(r);
    return r;
  }
  const footprints=(p:string)=>['projects','assets','asset_versions','tasks','project_events','audit_events','permission_grants']
    .map(table=>rt.db.db.prepare('SELECT count(*) AS n FROM '+table+' WHERE '+(table==='projects'?'id':'project_id')+'=?').get(p)!.n);

  it('真实 批量6/逐指标12 扫描、12个独立任务、合计与类别公式一致，并保留原工程',async()=>{
    const old=await api('/api/v1/projects',{name:'合成已存在项目，不供 A08 写入'},201),oldBefore=footprints(old.id);
    await api(runs,{mode:'batch',confirm:true,requestId:key(),projectId:old.id},400);
    await api(runs,{mode:'batch',confirm:false,requestId:key()},400);
    const start={mode:'batch',confirm:true,requestId:key()};
    const b:A08Mutation=await api(runs,start,201);
    expect(await api(runs,start,200)).toEqual({...b,replayed:true});
    await api(runs,{...start,mode:'individual'},409);
    const i=await make('individual');
    expect(new Set([old.id,b.run.projectId,i.run.projectId]).size).toBe(3);
    expect(b.run.next).toMatchObject({action:'prepare',group:1});
    expect(b.run.tasks.map(t=>t.status)).toEqual(Array(12).fill('pending'));
    expect(new Set(b.run.tasks.map(t=>t.taskId)).size).toBe(12);
    const batch=await finish(b.run),individual=await finish(i.run);
    for(const [run,n] of [[batch,6],[individual,12]] as const){
      expect(run).toMatchObject({state:'completed',passed:12,pending:0,failed:0,scans:n,synthetic:true,next:null});
      expect(run.tasks).toHaveLength(12);
      const report=await out(run.id);
      expect(report.totals).toEqual({expectedRows:6000,expectedAmountFen:'300321000',
        passedRows:6000,passedAmountFen:'300321000',independentPass:true});
      for(const group of run.groups){
        const k=group.group;
        const [count,amt]=run.tasks.filter(t=>t.group===k);
        expect(count?.id).toBe('A08-G0'+k+'-COUNT');expect(amt?.id).toBe('A08-G0'+k+'-AMOUNT');
        expect(count?.receipt?.result).toMatchObject({value:'1000',unit:'行'});
        expect(amt?.receipt?.result).toMatchObject({value:String(50_050_000+1000*k),unit:'分'});
        expect(amt?.receipt?.result.byCategory).toEqual([1,2,3,4].map(j=>({key:'C'+j,value:String(12_450_000+25_000*j+250*k)})));
        expect(count?.receipt?.trace.matchedPositions).toBe(1004);
        expect(count?.receipt?.scanId===amt?.receipt?.scanId).toBe(n===6);
        for(const t of [count,amt]){
          const {receiptHash,...data}=t!.receipt!;
          expect(digest(JSON.stringify(data))).toBe(receiptHash);
        }
      }
      expect(run.groups[5]?.fact?.parts?.map(p=>p.rows)).toEqual([500,500]);
      const response=await rt.app.inject({url:runs+'/'+run.id+'/evidence/download'});
      expect(response.statusCode,response.body.slice(0,300)).toBe(200);
      expect(response.headers['x-content-sha256']).toBe(digest(response.rawPayload));
      expect(response.json()).toEqual(report);
    }
    const list:A08RunList=await api(runs+'?projectId='+batch.projectId);
    expect(list.items.map(r=>r.id)).toEqual([batch.id]);
    expect(footprints(old.id)).toEqual(oldBefore);
    expect(rt.db.db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  },60000);

  it('真实故障只影响该组；相同总额错分类不可通过；保留其他十项',async()=>{
    const faults:A08Fault[]=[{group:6,kind:'missing-shard'},{group:2,kind:'duplicate-dimension'},
      {group:3,kind:'signature-change'},{group:4,kind:'same-total-wrong-group'}];
    for(const fault of faults){
      const r=await finish((await make('batch',fault)).run);
      expect(r).toMatchObject({state:'completed-with-issues',passed:10,failed:2,pending:0,scans:5});
      expect(r.tasks.filter(t=>t.group===fault.group).every(t=>t.status==='failed'&&!t.receipt)).toBe(true);
      const g=r.groups[fault.group-1]!;
      expect(g.status).toBe('failed');
      expect(g.diagnostic!.group).toBe(fault.group);
      if(fault.kind==='missing-shard')expect(g.diagnostic?.nativeCode).toBe('SHARD_INCOMPLETE');
      if(fault.kind==='duplicate-dimension')expect(g.diagnostic?.stage).toBe('relationship');
      
      if(fault.kind==='signature-change'){
        expect(g.diagnostic).toMatchObject({stage:'verification',nativeCheck:'metric.pair.independent',nativeCode:'CONFLICT'});
        expect(rt.db.db.prepare("SELECT max(revision) AS rev FROM t4_knowledge_events WHERE project_id=? AND asset_id=? AND field_key='col_amount'")
          .get(r.projectId,g.fact!.assetId)?.rev).toBe(4);
        expect(rt.db.db.prepare("SELECT unit FROM t4_knowledge_events WHERE project_id=? AND asset_id=? AND revision=3 AND field_key='col_amount'")
          .get(r.projectId,g.fact!.assetId)?.unit).toBe('万元');
      }
      if(fault.kind==='same-total-wrong-group')expect(g.diagnostic?.assessment).toMatchObject({
        nativeMatched:true,actualRows:1000,actualAmountFen:'50054000',positionMismatches:2,mismatchedCategories:['C1','C2']});
      expect((await out(r.id)).totals.independentPass).toBe(false);
    }
  },60000);

  it('取消、重启、撤权、明确恢复，不冒认余下任务；CAS/幂等与只读引用',async()=>{
    let r=(await make('batch')).run;
    r=await next(r);
    const step={expectedRevision:r.revision,requestId:key()};
    const once:A08Mutation=await api(runs+'/'+r.id+'/advance',step);
    expect((await api(runs+'/'+r.id+'/advance',step)).replayed).toBe(true);
    await api(runs+'/'+r.id+'/advance',{...step,requestId:key()},409);
    const interrupted=await next(once.run,'cancel');
    expect(interrupted).toMatchObject({state:'cancelled',passed:2,pending:10,scans:1,next:{group:2,action:'prepare'}});
    const before=footprints(interrupted.projectId);
    await rt.close();rt=await createTestRuntime({}, {dataRoot:root,cleanup:false});
    expect(await read(interrupted.id)).toEqual(interrupted);
    expect(footprints(interrupted.projectId)).toEqual(before);
    await api(runs+'/'+r.id+'/advance',{expectedRevision:interrupted.revision,requestId:key()},409);
    const revoked=await next(interrupted,'revoke');
    expect(revoked).toMatchObject({state:'cancelled',authority:'revoked',passed:2,pending:10});
    await api(runs+'/'+r.id+'/resume',{expectedRevision:revoked.revision,requestId:key()},409);
    const restored=await next(revoked,'resume',true);
    expect(restored).toMatchObject({state:'active',authority:'granted',passed:2,pending:10});
    expect(restored.tasks.slice(0,2)).toEqual(once.run.tasks.slice(0,2));
    expect(await finish(restored)).toMatchObject({state:'completed',passed:12,failed:0,scans:6});
    const fixture=await api(apiRoute+'/materials');
    const part=fixture.items.find((p:{key:string})=>p.key==='rowIndex');
    expect(part.name).toBe('source-row-index.csv');
    const body=await rt.app.inject({url:apiRoute+'/materials/rowIndex'});
    expect(body.statusCode).toBe(200);expect(digest(body.rawPayload)).toBe(part.sha256);
    await api(apiRoute+'/materials/private',undefined,404);
  },60000);
  it('批量封存第二项失败时两项同回滚，不留下半成功或无法继续的预约',async()=>{
    const first=await next((await make('batch')).run);
    rt.db.db.exec("CREATE TEMP TRIGGER interrupted_second BEFORE UPDATE ON main.engineering_a08_tasks "+
      "WHEN NEW.group_no=1 AND NEW.metric='amount' AND NEW.status='passed' BEGIN SELECT RAISE(ABORT,'synthetic second seal failure'); END;");
    let failed:A08Run;
    try{failed=await next(first);}finally{rt.db.db.exec('DROP TRIGGER temp.interrupted_second');}
    expect(failed).toMatchObject({state:'active',passed:0,failed:2,pending:10,interrupted:false,
      next:{action:'prepare',group:2}});
    expect(failed.tasks.slice(0,2).every(t=>t.status==='failed'&&!t.receipt)).toBe(true);
    expect(rt.db.db.prepare("SELECT count(*) AS n FROM project_events WHERE project_id=? AND type='engineering.a08.metric.verified'")
      .get(failed.projectId)?.n).toBe(0);
    expect(await finish(failed)).toMatchObject({state:'completed-with-issues',passed:10,failed:2,interrupted:false});
  });

  it('固定材料清单与原始资料锁 SHA，篡改隔离副本不会被视为可用',async()=>{
    const dir=path.join(root,'materials-copy');
    mkdirSync(path.join(dir,'docs'),{recursive:true});
    for(const f of ['manifest.json','docs/schema.sql','expected.json']) copyFileSync(path.join(repoRoot,'fixtures/synthetic/a08',f),path.join(dir,f));
    expect(readA08Material(dir,'ddl').name).toBe('schema.sql');
    appendFileSync(path.join(dir,'docs/schema.sql'),'-- synthetic altered');
    expect(()=>readA08Material(dir,'ddl')).toThrow(/SHA/);
    appendFileSync(path.join(dir,'manifest.json'),' ');
    expect(()=>readA08Material(dir,'expected')).toThrow(/摘要/);
  });
});
