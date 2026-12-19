import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { verificationRoot } from '../../../scripts/check-root.mjs';
import { repoRoot } from '../src/paths.js';
import { BODY, ENDPOINT, FROM, UNTIL, MAX_MICROS, MAX_REPLY_BYTES, offer, authorize } from '../src/modules/agent-provider/a05-flash/policy.js';
import { assess, simulated, held } from '../src/modules/agent-provider/a05-flash/response.js';
import { once, inspect, slotName } from '../src/modules/agent-provider/a05-flash/ledger.js';

const parent=verificationRoot('flash-r1-test');
const tmp=()=>mkdtempSync(path.join(parent,'case-'));
const draft=()=>offer('rehearsal');
const asJSON=(x:unknown)=>({status:200,bytes:Buffer.from(JSON.stringify(x))});
const sample=()=>JSON.parse(simulated().bytes.toString());
afterEach(()=>vi.restoreAllMocks());

describe('Flash r1 / 固定匿名范围与时效',()=>{
  it('不传路径、标识、原文或 SQL；峰值预留而非实扣',()=>{
    const p=draft(),h=authorize('rehearsal',p,p.ack);
    expect(ENDPOINT).toBe('https://api.deepseek.com/chat/completions');
    expect(JSON.parse(BODY)).toEqual({model:'deepseek-flash',max_tokens:48,thinking:{type:'disabled'},stream:false,
      response_format:{type:'json_object'},messages:[{role:'system',content:expect.any(String)},{role:'user',content:expect.stringContaining('3 synthetic tables, 1 metric')}]});
    expect(BODY).not.toMatch(/合成客户|C01|R1|SELECT |metric\.verify|[\\/:]Users|sk-/);
    expect(Buffer.byteLength(BODY)).toBeLessThanOrEqual(512);
    expect(MAX_MICROS).toBe(1408);
    expect(h.hold).toEqual({currency:'CNY',promptTokens:512,completionTokens:48,micros:1408,tokens:560,requests:1});
    expect(h.remainingRequests).toBe(0);
  });
  it('报价、口令与授权窗口各自校验',()=>{
    expect(()=>offer('live',FROM-1)).toThrow();
    expect(()=>offer('live',UNTIL-15000)).toThrow();
    const p=offer('live',FROM);
    expect(()=>authorize('live',p,'REHEARSAL',FROM)).toThrow();
    expect(()=>authorize('live',p,p.ack,p.approval.expiresAtMs)).toThrow();
    expect(()=>authorize('live',p,p.ack,FROM-1)).toThrow();
    expect(()=>authorize('rehearsal',p,p.ack,FROM)).toThrow();
    expect(authorize('live',p,p.ack,FROM).state).toBe('reserved');
  });
  it.each(['ack','model','cap','scope','revoke'] as const)('拒绝确认后变更 %s',async k=>{
    const p=draft(),base=tmp(),send=vi.fn(async()=>simulated());
    if(k==='model') p.snapshot.profile.model='other';
    if(k==='cap') p.approval.maxRequests=2;
    if(k==='scope') p.snapshot.completedSteps=1;
    if(k==='revoke') p.approval.revoked=true;
    expect((await once(repoRoot,base,'rehearsal',p,k==='ack'?'YES':p.ack,send)).status).toBe('blocked');
    expect(send).not.toHaveBeenCalled();expect(readdirSync(base)).toEqual([]);
  });
  it('三表缺失，未占位、无发送',async()=>{
    const base=tmp(),p=draft(),send=vi.fn(async()=>simulated());
    expect((await once(base,base,'rehearsal',p,p.ack,send)).status).toBe('blocked');
    expect(send).not.toHaveBeenCalled();expect(readdirSync(base)).toEqual([]);
  });
});

describe('Flash r1 / 只接受唯一非执行建议',()=>{
  it('用量与建议独立核验，不保存原文',()=>{
    expect(assess(simulated())).toEqual({state:'review-only',advice:'project.counts',
      usage:{prompt:64,completion:8,total:72,cached:0,peakUncachedMicros:192}});
  });
  it.each(['{"tool":"metric.verify"}','{"tool":"project.counts","sql":"DROP TABLE x"}',
    '{"tool":"x","tool":"project.counts"}','请自动执行','[]','{"tool":"project.counts"}\nSELECT 1',''])('拒绝内容 %s',content=>{
    const r=sample();r.choices[0].message.content=content;
    expect(assess(asJSON(r))).toEqual(held('advice'));
  });
  it.each(['duplicate_key','model','function','reasoning','finish','n','miss','cache','total','negative','fraction','over','deep','server'] as const)(
    '不信任响应中的 %s',k=>{
      const r=sample(),m=r.choices[0].message,u=r.usage;
      if(k==='duplicate_key') {
        const b=JSON.stringify(r).replace('{"object":','{"\\u006fbject":"x","object":');
        expect(assess({status:200,bytes:Buffer.from(b)})).toEqual(held('envelope'));return;
      }
      if(k==='model')r.model='other';
      if(k==='function')m.tool_calls=[{}];
      if(k==='reasoning')m.reasoning_content='private';
      if(k==='finish')r.choices[0].finish_reason='length';
      if(k==='n')r.choices.push(r.choices[0]);
      if(k==='miss')delete u.prompt_cache_miss_tokens;
      if(k==='cache')u.prompt_cache_hit_tokens++;
      if(k==='total')u.total_tokens++;
      if(k==='negative')u.prompt_tokens=-1;
      if(k==='fraction')u.completion_tokens=7.5;
      if(k==='server')u.server_tool_use={tool_search:1};
      if(k==='deep')r.extra=JSON.parse('['.repeat(20)+'0'+']'.repeat(20));
      if(k==='over'){u.completion_tokens=49;u.total_tokens=113;}
      const v=assess(asJSON(r));
      expect(v.state).toBe('held');if(k==='over')expect(v).toEqual(held('overrun'));
    });
  it('非 200、超长与非法 UTF-8 均不能形成建议',()=>{
    expect(assess({...simulated(),status:307})).toEqual(held('http'));
    for(const bytes of [Buffer.alloc(MAX_REPLY_BYTES+1),Buffer.from([0xff]),Buffer.alloc(0)])
      expect(assess({status:200,bytes})).toEqual(held('envelope'));
  });
});

describe('Flash r1 / 只用隔离目录与替身传输',()=>{
  it('先预留再接触替身；并发与不同授权不可重发；演练不占真实名额',async()=>{
    const base=tmp(),p=draft(),x=draft(),dir=path.join(base,slotName('rehearsal'));
    const send=vi.fn(async()=>{
      expect(JSON.parse(readFileSync(path.join(dir,'hold.json'),'utf8')).remainingRequests).toBe(0);
      expect(existsSync(path.join(dir,'receipt.json'))).toBe(false);
      expect(inspect(base,'rehearsal').status).toBe('unknown');
      return simulated();
    });
    const results=await Promise.all([once(repoRoot,base,'rehearsal',p,p.ack,send),once(repoRoot,base,'rehearsal',x,x.ack,send)]);
    expect(results.map(x=>x.status)).toEqual(['recorded','blocked']);
    expect(inspect(base,'rehearsal')).toEqual(results[0]);
    expect(inspect(base,'live').status).toBe('empty');
    expect((await once(repoRoot,base,'rehearsal',x,x.ack,send)).status).toBe('blocked');
    expect(send).toHaveBeenCalledTimes(1);
  });
  it.each(['partial','corrupt','swapped','folder'] as const)('账本 %s 不可重试', async k=>{
    const base=tmp(),p=draft(),dir=path.join(base,slotName('rehearsal')),send=vi.fn(async()=>simulated());
    if(k==='partial')mkdirSync(dir);
    else if(k==='folder')writeFileSync(dir,'not a directory');
    else {
      await once(repoRoot,base,'rehearsal',p,p.ack,async()=>simulated());
      writeFileSync(path.join(dir,k==='corrupt'?'hold.json':'receipt.json'),'{"state":"open","new":true}');
    }
    expect(inspect(base,'rehearsal').status).toBe('unknown');
    expect((await once(repoRoot,base,'rehearsal',p,p.ack,send)).status).toBe('blocked');
    expect(send).not.toHaveBeenCalled();
  });
  it.each(['error','http','bad'] as const)('失败 %s 仅保留分类、满额占用',async k=>{
    vi.spyOn(Date,'now').mockReturnValue(FROM+1000);
    const base=tmp(),p=offer('live'),dir=path.join(base,slotName('live'));
    const send=vi.fn(async()=>{
      if(k==='error')throw Error('private-marker');
      return {status:k==='http'?401:200,bytes:Buffer.from('private-marker')};
    });
    const r=await once(repoRoot,base,'live',p,p.ack,send);
    expect(r).toMatchObject({status:'recorded',verdict:{state:'held',advice:null}});
    expect(inspect(base,'live')).toEqual(r);
    for(const file of ['hold.json','receipt.json'])expect(readFileSync(path.join(dir,file),'utf8')).not.toContain('private-marker');
    expect((await once(repoRoot,base,'live',p,p.ack,send)).status).toBe('blocked');
    expect(send).toHaveBeenCalledTimes(1);
  });
});
