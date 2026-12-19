import { randomUUID } from 'node:crypto';
import { existsSync,mkdtempSync,readFileSync,realpathSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { A05LinkReport,A05LinkStatus,A05LinkTicket,A05View } from '@datapilot/contracts';
import { describe,expect,it } from 'vitest';
import { createTestRuntime,type TestRuntime } from './helpers.js';
import { repoRoot } from '../src/paths.js';
import { callMs,hash,linkProtocol,report,ticket } from '../src/modules/a05-rehearsal/bridge-protocol.js';
import { home,holdFile,recoverLinked,resultFile,runLinked,type Admitter } from '../src/modules/agent-provider/a05-flash/linked-run.js';
import { LINKED_BODY,linkedWireHash,MAX_INPUT,UNTIL } from '../src/modules/agent-provider/a05-flash/policy.js';
import { checkOffer,linkedOffer } from '../src/modules/agent-provider/a05-flash/linked-policy.js';
import { simulated } from '../src/modules/agent-provider/a05-flash/response.js';

const result:A05LinkReport={kind:'review',advice:'metric.verify',usage:{prompt:64,completion:8,total:72,cached:0}};
const hold=hash('made-up-test-hold'),once=(doc:A05View)=>{
  const r=doc.current;
  return {runId:r?.runId??null,revision:r?.head.revision??0,generation:r?.head.generation??0,head:r?.head.hash??null};
};
function tmp(){
  const base=realpathSync.native(tmpdir()),p=mkdtempSync(path.join(base,'a05-link-test-'));
  return {p,remove:()=>{if(path.dirname(realpathSync.native(p))===base)rmSync(p,{recursive:true,force:true});}};
}
async function create(rt:TestRuntime){
  const r=await rt.app.inject({method:'POST',url:'/api/v1/projects',headers:{'idempotency-key':randomUUID()},
    payload:{name:'A05 detached '+randomUUID().slice(0,8),templateId:'blank'}});
  expect(r.statusCode,r.body).toBe(201);
  return r.json().data.id as string;
}
function client(rt:TestRuntime,p:string){
  const base='/api/v1/projects/'+p+'/agent/a05-rehearsal';
  async function post<T>(to:string,payload:object,status:number,headers:Record<string,string>={}){
    const local={host:'127.0.0.1:'+rt.ctx.config.config.server.port};
    const r=await rt.app.inject({method:'POST',url:base+to,payload,headers:{...local,...headers}});
    expect(r.statusCode,r.body).toBe(status);
    expect(r.headers['cache-control']).toBe('no-store');
    return r.json().data as T;
  }
  const get=async()=>{
    const r=await rt.app.inject({method:'GET',url:base});
    expect(r.statusCode,r.body).toBe(200);return r.json().data as A05View;
  };
  const act=async(action:string,extra:object={},code=201,s?:A05View)=>post<A05View>('',{...once(s??await get()),
    confirm:true,requestId:randomUUID(),action,...extra},code);
  const issue=async(code=201)=>post<A05LinkTicket>('/bridge/ticket',{...once(await get()),confirm:true},code);
  const claim=(t:A05LinkTicket,code=201,mode='simulated')=>post<{claimSha256:string;dispatchBefore:number}>(
    '/bridge/claim',{ticket:t,holdSha256:hold,mode},code);
  const accept=(t:A05LinkTicket,id:string,report:unknown,code=201)=>post<{replayed:boolean;status:A05LinkStatus}>(
    '/bridge/return',{ticket:t,claimSha256:id,report},code);
  const adapter:Admitter={
    claim:(ticket,mode,holdSha256)=>post('/bridge/claim',{ticket,mode,holdSha256},201),
    finish:(ticket,claimSha256,report)=>post('/bridge/return',{ticket,claimSha256,report},201)
  };
  return {post,get,act,issue,claim,accept,adapter};
}

describe('独立本机 A05 交接，仅内存替身，零真实请求',()=>{
  it('从本地盘点接入合成助手，台账登记不执行，手动采用才延续已存在 A05 核对链',async()=>{
    const storage=tmp();let rt=await createTestRuntime({}, {cleanup:false});
    try{
      const p=await create(rt);let c=client(rt,p);
      const base=await c.act('start',{callLimit:2}),t=await c.issue();
      await c.issue(409);await c.act('draft',{},409);
      expect(t).toMatchObject({projectId:p,...once(base)});
      expect(JSON.stringify(await c.get())).not.toContain(t.nonce);
      expect(await runLinked(repoRoot,storage.p,t,{kind:'simulated'},c.adapter)).toBe('registered');
      expect(await runLinked(repoRoot,storage.p,t,{kind:'simulated'},c.adapter)).toBe('blocked');
      const v=await c.get();
      expect(v.current).toEqual(base.current);
      expect(v.link).toMatchObject({stage:'registered',mode:'simulated',report:result,externallyVerified:false,workbenchExternalRequests:0});
      expect(v.realCalls).toBe(0);
      expect(JSON.stringify(rt.db.db.prepare('SELECT safe_payload FROM project_events WHERE type=?').all(linkProtocol))).not.toContain(t.nonce);
      const keep=rt.dataRoot;await rt.close();rt=await createTestRuntime({}, {dataRoot:keep});c=client(rt,p);
      expect(await c.get()).toEqual(v);
      await c.act('draft',{bridgeReceipt:hash('wrong')},409);
      const draft=await c.act('draft',{bridgeReceipt:v.link!.receiptSha256});
      expect(draft.current?.head).toMatchObject({phase:'review',result:null,bridgeReceipt:v.link!.receiptSha256});
      const trial=await c.act('verify');
      expect(trial.current?.head.result?.june.rows[0]?.contractAmount).toBe('250.00');
      const paused=await c.act('pause'),sql=paused.sql['contract-grain'];
      const plan=await c.post<{impactSha256:string}>('/impact',{...once(paused),sql},200);
      await c.act('edit',{sql,impactSha256:plan.impactSha256});
      await c.act('resume');
      const fixed=await c.act('verify');
      expect(fixed.current?.head.result).toMatchObject({passed:true,
        june:{rows:[{contractAmount:'150.00',receiptAmount:'50.00',ratePct:'33.33'},{ratePct:null}]},
        july:{rows:[{contractAmount:'150.00',receiptAmount:'60.00',ratePct:'40.00'},{ratePct:null}]}});
      expect(fixed.current?.head.inventory).toBe(base.current?.head.inventory);
      expect(fixed.link?.stage).toBe('registered');
      for(const table of ['assets','asset_versions','permission_grants']){
        expect(rt.db.db.prepare('SELECT count(*) n FROM '+table).get()?.n).toBe(0);
      }
    }finally{await rt.close();storage.remove();}
  });
  it('单次本地额度、无当前盘点、不同项目、伪造票据、跨站和两次领取都阻断',async()=>{
    const rt=await createTestRuntime();
    try{
      const p=await create(rt),c=client(rt,p),other=client(rt,await create(rt));
      await c.issue(409);await c.act('start',{callLimit:1});await c.issue(409);
      expect((await c.act('draft')).current?.head.phase).toBe('budget');
      await c.act('start',{callLimit:2});
      const t=await c.issue();
      await other.claim(t,409);await c.claim({...t,nonce:hash('x')},409);
      await c.claim({...t,expiresAt:t.expiresAt+1},409);
      await c.post('/bridge/claim',{ticket:t,mode:'simulated',holdSha256:hold},403,{'sec-fetch-site':'cross-site'});
      await c.post('/bridge/claim',{ticket:t,mode:'simulated',holdSha256:hold,credential:'sentinel'},400);
      const [first]=await Promise.all([c.claim(t),c.claim(t,409)]);
      await c.accept(t,hash('wrong'),result,409);
      await c.accept(t,first.claimSha256,{...result,usage:{...result.usage,total:73}},400);
      const landed=await c.accept(t,first.claimSha256,result);
      const repeat=await c.accept(t,first.claimSha256,result,200);
      expect(repeat).toEqual({...landed,replayed:true});
      await c.accept(t,first.claimSha256,{kind:'held',reason:'transport'},409);
    }finally{await rt.close();}
  });
  it('撤权前没领取就彻底阻断；撤权前已领取只留迟到记录，不能推进',async()=>{
    const rt=await createTestRuntime();
    try{
      const c=client(rt,await create(rt));
      await c.act('start',{callLimit:2});const first=await c.issue();
      await c.act('revoke');await c.claim(first,409);
      await c.act('cancel');await c.act('start',{callLimit:2});
      const second=await c.issue(),issued=await c.claim(second,201,'companion-attested');
      await c.act('revoke');
      const late=await c.accept(second,issued.claimSha256,result);
      expect(late.status).toMatchObject({stage:'quarantined',mode:'companion-attested',externallyVerified:false,workbenchExternalRequests:0});
      await c.act('grant');await c.act('resume');
      await c.act('draft',{bridgeReceipt:late.status.receiptSha256},409);
      await c.act('draft',{},409);
      expect((await c.get()).current?.calls).toHaveLength(1);
    }finally{await rt.close();}
  });
  it('回执冲突或丢失固定为未知；恢复只能重交原回执，不能再次领取',async()=>{
    const storage=tmp(),rt=await createTestRuntime();
    try{
      const c=client(rt,await create(rt));
      await c.act('start',{callLimit:2});const t=await c.issue(),claims:string[]=[];
      const adapter:Admitter={claim:(ticket,mode,holdSha256)=>{
        const slot=home(storage.p,mode);
        expect(existsSync(path.join(slot,holdFile))).toBe(true);claims.push(holdSha256);
        return c.adapter.claim(ticket,mode,holdSha256);
      },finish:async()=>{throw Error('lost after durable result');}};
      expect(await runLinked(repoRoot,storage.p,t,{kind:'simulated'},adapter)).toBe('unknown');
      expect((await c.get()).link?.stage).toBe('claimed');
      const f=path.join(home(storage.p,'simulated'),resultFile),before=readFileSync(f);
      await c.act('draft',{},409);
      expect(await runLinked(repoRoot,storage.p,t,{kind:'simulated'},adapter)).toBe('blocked');
      expect(await recoverLinked(storage.p,t,'simulated',c.adapter)).toBe('registered');
      expect(readFileSync(f)).toEqual(before);
      expect(claims).toHaveLength(1);
    }finally{await rt.close();storage.remove();}
  });
  it('领取事务审计失败则没有已领取记录；同一能力仍可重新领取但 CLI 不自动重发',async()=>{
    const rt=await createTestRuntime();
    try{
      const c=client(rt,await create(rt));
      await c.act('start',{callLimit:2});const t=await c.issue();
      rt.db.db.exec("CREATE TEMP TRIGGER bad_claim BEFORE INSERT ON audit_events WHEN NEW.action='agent.a05.detached.v1.claim' BEGIN SELECT RAISE(ABORT,'injected'); END;");
      await c.claim(t,500);
      rt.db.db.exec('DROP TRIGGER bad_claim');
      expect((await c.get()).link?.stage).toBe('issued');
      await c.claim(t);
    }finally{await rt.close();}
  });
  it('固定正文无票据、SQL、路径或真实行；短有效期和固定费率拒绝越权预留',()=>{
    const now=UNTIL-200_000,t=ticket({protocol:'a05-detached-ticket-v1',projectId:randomUUID(),
      runId:randomUUID(),revision:1,generation:1,head:hash('head'),nonce:hash('nonce'),expiresAt:now+150_000});
    expect(Buffer.byteLength(LINKED_BODY)).toBeLessThanOrEqual(MAX_INPUT);
    expect(LINKED_BODY).toMatch(/metric\.verify/);expect(linkedWireHash).toHaveLength(64);
    for(const bad of [t.nonce,t.runId,t.projectId,'SELECT','C01','project.counts'])expect(LINKED_BODY).not.toContain(bad);
    const grant=linkedOffer(t,now);
    expect(checkOffer(t,grant,now)).toMatchObject({tokens:560,micros:1408,requests:1});
    expect(()=>checkOffer({...t,generation:2},grant,now)).toThrow();
    expect(()=>checkOffer(t,grant,grant.approval.expiresAtMs)).toThrow();
    expect(()=>linkedOffer({...t,expiresAt:now+1},now)).toThrow();
    expect(()=>linkedOffer(t,UNTIL)).toThrow();
  });
  it('合成费用路径替身：预留槽→原子领取→调用一次，本机权限取消时不调用',async()=>{
    for(const allow of [true,false]){
      const s=tmp();
      try{
        const now=UNTIL-200_000,t=ticket({protocol:'a05-detached-ticket-v1',projectId:randomUUID(),runId:randomUUID(),
          revision:1,generation:1,head:hash('head'),nonce:hash('nonce'),expiresAt:now+150_000});
        const scope=linkedOffer(t,now);let calls=0,admitted=false;const stage=allow?'registered':'held';
        const a:Admitter={claim:async()=>{
          expect(existsSync(path.join(home(s.p,'companion-attested'),holdFile))).toBe(true);
          admitted=true;return {claimSha256:hash('claim'),dispatchBefore:now+1500};
        },finish:async(t,_id,r)=>{
          expect(r.kind).toBe(allow?'review':'held');
          return {replayed:false,status:{stage,report:r,runId:t.runId,mode:'companion-attested',
            receiptSha256:hash(r),externallyVerified:false,workbenchExternalRequests:0}};
        }};
        const mock=async()=>{expect(admitted).toBe(true);calls++;
          return {...simulated(),bytes:Buffer.from(Buffer.from(simulated().bytes).toString('utf8').replace('project.counts','metric.verify'))};};
        const g={kind:'companion-attested' as const,review:scope,freshApproval:()=>allow||!admitted,one:mock};
        expect(await runLinked(repoRoot,s.p,t,g,a,()=>now)).toBe(stage);
        expect(await runLinked(repoRoot,s.p,t,g,a,()=>now)).toBe('blocked');
        expect(calls).toBe(allow?1:0);
        expect(existsSync(path.join(home(s.p,'simulated'),holdFile))).toBe(false);
      }finally{s.remove();}
    }
  });

  it('API rejects LAN bind, nonloopback sockets, proxy or foreign authorities, and cross-origin preflights',async()=>{
    const lan=await createTestRuntime({DATAPILOT_HOST:'0.0.0.0',DATAPILOT_ALLOW_NON_LOOPBACK:'1'});
    try{
      const c=client(lan,await create(lan));
      await c.act('start',{callLimit:2});await c.issue(403);
      expect((await c.get()).link).toBeUndefined();
    }finally{await lan.close();}
    const rt=await createTestRuntime();
    try{
      const p=await create(rt),c=client(rt,p);
      const s=await c.act('start',{callLimit:2}),port=rt.ctx.config.config.server.port;
      const endpoint='/api/v1/projects/'+p+'/agent/a05-rehearsal/bridge/ticket';
      const headers={host:'127.0.0.1:'+port};
      for(const req of [
        {method:'POST' as const,headers,remoteAddress:'192.0.2.23'},
        {method:'POST' as const,headers:{host:'localhost:'+port}},
        {method:'POST' as const,headers:{host:'127.0.0.1:'+String(port+1)}},
        {method:'POST' as const,headers:{...headers,origin:'https://outside.invalid'}},
        {method:'POST' as const,headers:{...headers,'x-forwarded-for':'127.0.0.1'}},
        {method:'OPTIONS' as const,headers:{...headers,origin:'https://outside.invalid',
          'access-control-request-method':'POST'}}
      ]){
        const r=await rt.app.inject({...req,url:endpoint,
          ...(req.method==='POST'?{payload:{...once(s),confirm:true}}:{})});
        expect(r.statusCode,r.body).toBe(403);
        expect(r.headers).not.toHaveProperty('access-control-allow-origin');
      }
      expect((await c.get()).link).toBeUndefined();
      const accepted=await rt.app.inject({method:'POST',url:endpoint,headers:{...headers,
        origin:'http://'+headers.host,'sec-fetch-site':'same-origin'},payload:{...once(s),confirm:true}});
      expect(accepted.statusCode,accepted.body).toBe(201);
    }finally{await rt.close();}
  });
  it.each([{kind:'review',advice:'metric.verify',usage:{...result.usage,prompt:513}},
    {kind:'review',advice:'metric.verify',usage:{...result.usage,completion:49}},
    {...result,advice:'publish'}, {...result,rawText:'not persisted'}, {kind:'held',reason:'service says secret'},
    {},null])('严格脱敏返回值拒绝 %#',x=>expect(()=>report(x)).toThrow());

  it('本机模拟记录超期，或绑定的保存点改变后，不视作经过确认的建议',async()=>{
    const rt=await createTestRuntime();
    try{
      const c=client(rt,await create(rt));
      await c.act('start',{callLimit:2});const a=await c.issue();
      const caps=await c.claim(a);
      expect(caps.dispatchBefore<a.expiresAt-callMs).toBe(true);
      await c.act('pause');
      const s=await c.accept(a,caps.claimSha256,result);
      expect(s.status.stage).toBe('quarantined');
    }finally{await rt.close();}
  });
});
