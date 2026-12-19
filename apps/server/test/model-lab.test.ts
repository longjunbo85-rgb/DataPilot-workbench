import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import path from 'node:path';
import AdmZip from 'adm-zip';
import { afterEach,beforeEach,describe,expect,it,vi } from 'vitest';
import type { ModelLabProvider,ModelLabView } from '@datapilot/contracts';
import { MODEL_LAB_CONFIG_KEY } from '../src/constants.js';
import * as probe from '../src/modules/agent-provider/offline-probe.js';
import { repoRoot } from '../src/paths.js';
import { createTestRuntime,type TestRuntime } from './helpers.js';

describe('项目级模型预演 · 无凭据、无真实服务',()=>{
  let rt:TestRuntime,root:string,p:string;
  const base=(id=p)=>'/api/v1/projects/'+id;
  const lab=(id=p)=>base(id)+'/agent/model-lab';
  function raw(url:string,body?:object) {
    return rt.app.inject({method:body?'POST':'GET',url,payload:body,headers:{'idempotency-key':randomUUID()}});
  }
  async function request(url:string,body?:object,expected=200) {
    const r=await raw(url,body);
    expect(r.statusCode,r.body.slice(0,300)).toBe(expected);
    if(url.includes('/model-lab') && expected===200) expect(r.headers['cache-control']).toBe('no-store');
    return expected<300?r.json().data:r.json().error;
  }
  const read=async(id=p):Promise<ModelLabView>=>request(lab(id));
  const command=(expectedRevision:number,b:Record<string,unknown>)=>({expectedRevision,requestId:randomUUID(),...b});
  const create=(kind:ModelLabProvider,rev=0,patch:object={})=>
    command(rev,{action:'create',kind,timeoutMs:500,callLimit:2,tokenLimit:1200,...patch});
  const createAndSelect=async (kind:ModelLabProvider,rev=0,patch={})=>{
    const {settings}=await request(lab(),create(kind,rev,patch));
    const profileId=settings.profiles.at(-1).id as string;
    const {settings:selected}=await request(lab(),command(rev+1,{action:'select',profileId}));
    return {profileId,revision:selected.revision as number};
  };
  const check=(expectedRevision:number,profileId:string,mode:'normal'|'timeout'|'illegal-tool'='normal')=>
    command(expectedRevision,{profileId,case:mode,confirmSimulation:true});
  beforeEach(async()=>{
    root=mkdtempSync(path.join(repoRoot,'evidence','codex','checks','model-lab-fixture-'));
    rt=await createTestRuntime({},{dataRoot:root,cleanup:false});
    p=(await request('/api/v1/projects',{name:'模型预演隔离项目'},201)).id;
  });
  afterEach(async()=>{ vi.restoreAllMocks();if(rt) await rt.close(); });

  it('创建、编辑、选择、重启和删除：持久、项目隔离，幂等且不修改项目原版本',async()=>{
    expect(await read()).toEqual({projectId:p,revision:0,selectedId:null,profiles:[],execution:'local-rules',liveModel:false});
    const body=create('ollama');
    const {settings}=await request(lab(),body);
    const profileId=settings.profiles[0].id;
    expect(settings.profiles[0]).toMatchObject({kind:'ollama',version:1,number:1,lastTest:null,timeoutMs:500});
    expect(await request(lab(),body)).toEqual({settings,replayed:true});
    await request(lab(),{...body,timeoutMs:600},409);
    await request(lab(),command(0,{action:'select',profileId}),409);
    const other=(await request('/api/v1/projects',{name:'其他项目'},201)).id;
    await request(lab(other),command(0,{action:'select',profileId}),404);
    await request(lab(),command(1,{action:'select',profileId}));
    const result=await request(lab(),command(2,{action:'edit',profileId,kind:'openai-compatible',timeoutMs:1450,callLimit:4,tokenLimit:3200}));
    await rt.close();rt=await createTestRuntime({},{dataRoot:root,cleanup:false});
    expect(await read()).toEqual(result.settings);
    expect(await read(other)).toMatchObject({selectedId:null,revision:0,profiles:[]});
    const project=await request(base());
    expect(project.revision).toBe(1);
    expect(JSON.stringify(project)).not.toContain(MODEL_LAB_CONFIG_KEY);
    expect(result.settings.profiles[0]).toMatchObject({id:profileId,timeoutMs:1450,version:2});
    await request(lab(),command(3,{action:'remove',profileId}),400);
    const removed=await request(lab(),command(3,{action:'remove',profileId,confirm:true}));
    expect(removed.settings).toMatchObject({profiles:[],selectedId:null,revision:4});
  });

  it('三个协议使用真实模拟适配、有限预算和幂等请求，业务任务仍只用本地规则',async()=>{
    for(const [i,kind] of (['ollama','deepseek','openai-compatible'] as const).entries()){
      const {profileId,revision}=await createAndSelect(kind,i*3);
      const c=check(revision,profileId);
      const result=await request(lab()+'/test',c);
      const test=result.settings.profiles.at(-1).lastTest;
      expect(test).toMatchObject({transport:kind==='ollama'?'loopback-fixture':'in-process-fixture',kind,evidence:'simulated',
        profileVersion:1,status:'passed',executedTools:0,realCalls:0,usedTokens:34,usedCalls:2,transportCalls:2,
        steps:[
          {result:'accepted',tokens:17,attempted:true}, {result:'accepted',tokens:17,attempted:true},
          {result:'blocked',reason:'budget',tokens:0,attempted:false}
        ]});
      expect(await request(lab()+'/test',c)).toEqual({settings:result.settings,replayed:true});
    }
    await rt.close();rt=await createTestRuntime({},{dataRoot:root,cleanup:false});
    expect((await read()).profiles.every(p=>p.lastTest?.status==='passed')).toBe(true);
    const db=rt.db.db;
    expect(db.prepare("SELECT count(*) AS n FROM agent_provider_calls").get()?.n).toBe(0);
    expect(db.prepare("SELECT count(*) AS n FROM audit_events WHERE action='agent.lab.checked'").get()?.n).toBe(3);
    const begin=base()+'/agent/control-runs';
    const {run}=await request(begin,{requestId:randomUUID(),confirmRead:true},201);
    const {run:plan}=await request(begin+'/'+run.id+'/suggest',{requestId:randomUUID(),revision:1,generation:1},201);
    expect(plan).toMatchObject({provider:'local',nextTool:'project.counts',calls:[{provider:'local',evidence:'local',chargedTokens:0}]});
  });

  it('预算不足、拒绝越权、超时精确计入模拟回执；缺授权、外部参数、无效数值和归档拦截',async()=>{
    for(const extra of [{timeoutMs:10},{tokenLimit:-1},{callLimit:'2'},{model:'test'},{apiKey:'TEST-SECRET-MUST-NOT-LEAK'},
      {endpoint:'http://example.invalid'},{scope:'real'},{authorization:'external'},{userPrompt:'business'}]) {
      const e=await request(lab(),create('ollama',0,extra),400);
      expect(JSON.stringify(e)).not.toContain('TEST-SECRET-MUST-NOT-LEAK');
    }
    expect((await read()).profiles).toEqual([]);
    const {profileId,revision}=await createAndSelect('ollama',0,{tokenLimit:1119});
    await request(lab()+'/test',{...check(revision,profileId),confirmSimulation:false},400);
    await request(lab()+'/test',{...check(revision,profileId),realModel:true},400);
    const test=async (current:number,type:'normal'|'timeout'|'illegal-tool')=>{
      const data=await request(lab()+'/test',check(current,profileId,type));
      return data.settings.profiles[0].lastTest;
    };
    expect(await test(2,'normal')).toMatchObject({status:'budget',usedTokens:0,transportCalls:0,usedCalls:0});
    await request(lab(),command(3,{action:'edit',profileId,kind:'ollama',timeoutMs:400,callLimit:1,tokenLimit:1120}));
    expect((await read()).profiles[0]?.lastTest).toBeNull();
    const timeout=await test(4,'timeout');
    expect(timeout).toMatchObject({status:'timeout',usedTokens:1120,usedCalls:1,steps:[{accounting:'reserved',reason:'timeout'}]});
    expect(await test(5,'illegal-tool')).toMatchObject({status:'illegal-tool',usedTokens:1120,transportCalls:1,
      executedTools:0,steps:[{result:'rejected',reason:'illegal-tool'}]});
    await request(lab()+'?model=http',undefined,400);
    const archive=await rt.app.inject({method:'PATCH',url:base()+'/status',payload:{status:'archived',expectedRevision:1}});
    expect(archive.statusCode).toBe(200);
    await request(lab(),undefined,409);
    await request(lab()+'/test',check(6,profileId),409);
  });
  
  it('模拟中切换或修改范围，不保存迟到回执，也不启动重复验证',async()=>{
    const {profileId,revision}=await createAndSelect('deepseek');
    let entered!:()=>void,release!:()=>void;
    const began=new Promise<void>(resolve=>{entered=resolve;});
    const unhold=new Promise<void>(resolve=>{release=resolve;});
    const actual=probe.runModelLab;
    const call=vi.spyOn(probe,'runModelLab').mockImplementationOnce(async (...args)=>{
      entered();
      await unhold;
      return actual(...args);
    });
    const c=check(revision,profileId);
    const pending=raw(lab()+'/test',c);
    await began;
    try {
      await request(lab()+'/test',c,429);
      await request(lab(),command(revision,{action:'select',profileId:null}));
    } finally { release(); }
    expect((await pending).statusCode).toBe(409);
    expect(call).toHaveBeenCalledTimes(1);
    expect(await read()).toMatchObject({selectedId:null,revision:3,profiles:[{lastTest:null}]});
    expect(rt.db.db.prepare("SELECT count(*) AS n FROM audit_events WHERE action='agent.lab.checked'").get()?.n).toBe(0);
  });

  it('项目 ZIP、配置 ZIP、恢复和隔离：不携带预设、请求或回执，也不接受旧 ZIP 中伪造设置',async()=>{
    const {profileId,revision}=await createAndSelect('deepseek');
    await request(lab()+'/test',check(revision,profileId));
    const value=rt.db.db.prepare('SELECT config FROM projects WHERE id=?').get(p)?.config;
    for(const scope of ['project','configuration']){
      const info=await request(base()+'/backups?scope='+scope,{},201);
      const file=await raw(base()+'/backups/'+info.id+'/download');
      expect(file.statusCode).toBe(200);
      const zip=new AdmZip(file.rawPayload);
      const manifest=JSON.parse(zip.getEntry('manifest.json')!.getData().toString('utf8'));
      expect(JSON.stringify(manifest)).not.toContain(profileId);
      expect(JSON.stringify(manifest)).not.toContain(MODEL_LAB_CONFIG_KEY);
      manifest.project.config={...manifest.project.config,[MODEL_LAB_CONFIG_KEY]:JSON.parse(String(value))[MODEL_LAB_CONFIG_KEY]};
      zip.updateFile('manifest.json',Buffer.from(JSON.stringify(manifest)));
      const restored=await rt.app.inject({method:'POST',url:'/api/v1/projects/restores?name='+encodeURIComponent('恢复 '+scope),
        headers:{'idempotency-key':randomUUID(),'content-type':'application/zip'},payload:zip.toBuffer()});
      expect(restored.statusCode,restored.body).toBe(201);
      const next=restored.json().data.project.id;
      expect(await read(next)).toEqual({projectId:next,revision:0,selectedId:null,profiles:[],execution:'local-rules',liveModel:false});
    }
    expect((await read()).profiles[0]?.lastTest?.evidence).toBe('simulated');
    expect(rt.db.db.prepare('PRAGMA user_version').get()?.user_version).toBe(23);
  });
});
