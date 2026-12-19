import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import {
  A05_FIXTURE_SHA256, a05ApprovalFingerprint, describeA05Preflight, evaluateA05Preflight
} from '../src/modules/agent-provider/a05-preflight.js';

const projectId='3a6bfa1c-6b81-43cc-9656-9fad8c9b86ad';
const runId='29b513ff-0118-43a1-8daf-ee37fc9e12f8';
const approvalId='52229269-78f0-42d6-8610-bf7cb4191309';
const t=5_000;
const digest=(s:string)=>createHash('sha256').update(s,'utf8').digest('hex');
const draft=()=>({
  scope:{projectId,runId,generation:1,basisSha256:digest('fixed A03 sealed versions/sign-offs'),
    sources:{...A05_FIXTURE_SHA256} as Record<keyof typeof A05_FIXTURE_SHA256,string>},
  profile:{kind:'deepseek',model:'test-anonymous-model',profileVersionSha256:digest('host approved profile v1'),
    wirePolicySha256:digest('both bounded anonymous envelopes v1'),promptTokenUpper:400,completionTokenUpper:64,quote:{
      currency:'CNY',revisionSha256:digest('illustrative training tariff'),validFromMs:1_000,expiresAtMs:20_000,
      inputMicrosPerMillion:15_703,outputMicrosPerMillion:47_029,fixedMicrosPerRequest:3
    }},
  completedSteps:0
});
type Draft=ReturnType<typeof draft>;
type Grant={id:string;scopeSha256:string;notBeforeMs:number;expiresAtMs:number;revoked:boolean;
  maxRequests:number;maxTokens:number;maxMicros:number};
function look(i:Draft) {
  const a=describeA05Preflight(i);
  if(!a.ok) throw Error('fixture description failed: '+a.reason);
  return a.review;
}
const grant=(i:Draft,patch:Partial<Grant>={}):Grant=>({
  id:approvalId,scopeSha256:look(i).scopeSha256,notBeforeMs:4_000,expiresAtMs:9_000,revoked:false,
  maxRequests:2,maxTokens:928,maxMicros:28,...patch
});
const meter=(g:Grant)=>({
  approvalSha256:a05ApprovalFingerprint(g),coverage:'bounded',spentRequests:0,heldRequests:0,spentTokens:0,heldTokens:0,
  spentMicros:0,heldMicros:0
});
const context=(g:Grant)=>({checkedAtMs:t,approval:g,ledger:meter(g)});
const denied=(reason:string)=>({status:'blocked',reason,evidence:'offline-preflight',realCalls:0,canDispatch:false,
  reservedTokens:0,reservedMicros:0});

describe('固定 A03 · 真实 Provider 验收的纯离线预检',()=>{
  it('固定的是综合验收原件字节，不是另一份三表教学素材',()=>{
    const exact={
      subjects:'subject_id,subject_name\nA,合成客户A\nB,合成客户B\n',
      contracts:'contract_id,subject_id,amount,start_day,state\nC01,A,100.00,2026-06-01,生效\nC02,A,50.00,2026-06-10,生效\nC03,B,0.00,2026-06-12,生效\n',
      receipts:'receipt_id,contract_id,amount,paid_day\nR1,C01,20.00,2026-06-05\nR2,C01,30.00,2026-06-20\nR3,C02,10.00,2026-07-10\n'
    };
    expect(Object.fromEntries(Object.entries(exact).map(([k,v])=>[k,digest(v)]))).toEqual(A05_FIXTURE_SHA256);
    const i=draft(),g=grant(i);
    i.scope.sources.receipts=digest(exact.receipts+'R4,unknown,5.00,2026-06-22\n');
    expect(describeA05Preflight(i)).toEqual({ok:false,reason:'fixture'});
    expect(evaluateA05Preflight(i,context(g))).toMatchObject({...denied('fixture'),review:null});
  });

  it('同一审批只看当前步工具、固定形状统计，拒绝已不就绪工具越界',()=>{
    const i=draft(),a=look(i),g=grant(i);
    expect(a.anonymous).toEqual({allowedTools:['project.counts'],summary:{assetCount:3,metricCount:1,completedSteps:0}});
    i.completedSteps=1;
    const b=look(i);
    expect(b.anonymous).toEqual({allowedTools:['metric.verify'],summary:{assetCount:3,metricCount:1,completedSteps:1}});
    expect(b.scopeSha256).toBe(a.scopeSha256);
    expect(b.payloadSha256).not.toBe(a.payloadSha256);
    expect(evaluateA05Preflight(i,context(g))).toMatchObject({status:'reviewable'});
    expect(evaluateA05Preflight({...i,completedSteps:2},context(g))).toMatchObject(denied('input'));
  });

  it('匿名预览和预检凭据不带工作区标识、模型名、原始签名、行或 SQL',()=>{
    const i=draft(),g=grant(i),result=evaluateA05Preflight(i,context(g));
    const safe=JSON.stringify(result);
    for(const string of [projectId,runId,approvalId,i.scope.basisSha256,i.profile.model,
      i.profile.profileVersionSha256,A05_FIXTURE_SHA256.contracts,'合成客户','C01','SELECT']) expect(safe).not.toContain(string);
    expect(result).toMatchObject({status:'reviewable',evidence:'offline-preflight',canDispatch:false,
      realCalls:0,reservedTokens:0,reservedMicros:0});
  });

  it.each(['rawSql','question','endpoint','apiKey','path','summary','allowedTools'] as const)(
    '不接受 %s 旁路字段，也不把被拒输入回显', key=>{
      const i=draft(),g=grant(i);
      const raw={...i,[key]:'private-injected-value'};
      expect(evaluateA05Preflight(raw,context(g))).toMatchObject({...denied('input'),review:null});
      expect(JSON.stringify(evaluateA05Preflight(raw,context(g)))).not.toContain('private-injected-value');
    });

  it('拒绝嵌套额外字段、访问器、不可枚举和 symbol 属性',()=>{
    const i=draft(),g=grant(i);
    expect(describeA05Preflight({...i,profile:{...i.profile,url:'not a local profile ref'}})).toEqual({ok:false,reason:'input'});
    const getter=vi.fn(()=>i.profile);
    const withGetter=Object.defineProperty({...i},'profile',{get:getter});
    expect(evaluateA05Preflight(withGetter,context(g))).toMatchObject(denied('input'));
    expect(getter).not.toHaveBeenCalled();
    expect(describeA05Preflight(Object.defineProperty({...i},'scope',{enumerable:false}))).toEqual({ok:false,reason:'input'});
    expect(describeA05Preflight({...i,[Symbol('not JSON')]:1})).toEqual({ok:false,reason:'input'});
  });

  it('需要独立审批：现有预览或形似标识都不能开通',()=>{
    const i=draft(),g=grant(i);
    expect(evaluateA05Preflight(i,{checkedAtMs:t,approval:null,ledger:null})).toMatchObject(denied('approval-required'));
    expect(evaluateA05Preflight(i,{...context(g),approval:{...g,id:'not-a-grant'}})).toMatchObject(denied('approval-scope'));
    expect(a05ApprovalFingerprint({...g,pretend:true})).toBeNull();
  });

  const moves:[string,(i:Draft)=>void][]=[
    ['工作区',i=>{i.scope.projectId='f1e06001-17e1-4601-8c27-26a1791ac16b';}],
    ['运行',i=>{i.scope.runId='18108b94-715d-4df8-b05c-2c307a3ef8f9';}],
    ['授权代次',i=>{i.scope.generation++;}],
    ['签认/来源版本依据',i=>{i.scope.basisSha256=digest('changed basis');}],
    ['协议',i=>{i.profile.kind='openai-compatible';}],
    ['模型',i=>{i.profile.model='different-model';}],
    ['配置引用',i=>{i.profile.profileVersionSha256=digest('profile v2');}],
    ['序列化政策',i=>{i.profile.wirePolicySha256=digest('framing v2');}],
    ['输入上界',i=>{i.profile.promptTokenUpper++;}],
    ['输出上界',i=>{i.profile.completionTokenUpper++;}],
    ['费率版本',i=>{i.profile.quote.revisionSha256=digest('price v2');}],
    ['实际费率内容',i=>{i.profile.quote.outputMicrosPerMillion++;}],
    ['费率时效',i=>{i.profile.quote.expiresAtMs++;}]
  ];
  it.each(moves)('%s变化后旧审批不能套用',(_name,change)=>{
    const i=draft(),g=grant(i);
    change(i);
    expect(look(i).scopeSha256).not.toBe(g.scopeSha256);
    expect(evaluateA05Preflight(i,context(g))).toMatchObject(denied('approval-scope'));
  });

  it('审批起始时刻可审查，到期、撤销、报价过期不通过',()=>{
    const i=draft(),g=grant(i),c=context(g);
    expect(evaluateA05Preflight(i,{...c,checkedAtMs:g.notBeforeMs-1})).toMatchObject(denied('approval-window'));
    expect(evaluateA05Preflight(i,{...c,checkedAtMs:g.notBeforeMs})).toMatchObject({status:'reviewable'});
    expect(evaluateA05Preflight(i,{...c,checkedAtMs:g.expiresAtMs})).toMatchObject(denied('approval-window'));
    expect(evaluateA05Preflight(i,context({...g,revoked:true}))).toMatchObject(denied('approval-revoked'));
    const priceLater=grant(i,{notBeforeMs:0,expiresAtMs:25_000});
    for(const ms of [0,20_000]) {
      expect(evaluateA05Preflight(i,{...context(priceLater),checkedAtMs:ms})).toMatchObject(denied('pricing-window'));
    }
    expect(evaluateA05Preflight(i,{...context(priceLater),checkedAtMs:1_000})).toMatchObject({status:'reviewable'});
  });

  it('保守微元计费：ceil(400×15703/1e6)=7，ceil(64×47029/1e6)=4，再加 3',()=>{
    const i=draft(),g=grant(i,{maxRequests:1,maxTokens:464,maxMicros:14});
    expect(look(i).worstCase).toEqual({requests:1,tokens:464,promptTokens:400,completionTokens:64,micros:14,currency:'CNY'});
    expect(evaluateA05Preflight(i,context(g))).toMatchObject({status:'reviewable',remaining:{requests:1,tokens:464,micros:14}});
    expect(evaluateA05Preflight(i,context({...g,maxMicros:13}))).toMatchObject(denied('cost-cap'));
    expect(evaluateA05Preflight(i,context({...g,maxTokens:463}))).toMatchObject(denied('token-cap'));
    expect(evaluateA05Preflight(i,context({...g,maxRequests:0}))).toMatchObject(denied('request-cap'));
  });

  it('大费率和 Token 上界使用精确整数乘法，超过审批直接拒绝',()=>{
    const i=draft();
    i.profile.promptTokenUpper=32_768;
    i.profile.quote.inputMicrosPerMillion=999_999_999_999;
    i.profile.quote.outputMicrosPerMillion=1;
    i.profile.quote.fixedMicrosPerRequest=0;
    const g=grant(i,{maxTokens:100_000,maxMicros:10_000_000});
    expect(look(i).worstCase.micros).toBe(32_768_000_001);
    expect(evaluateA05Preflight(i,context(g))).toMatchObject(denied('cost-cap'));
  });

  it('同一审批已花与在途占用叠加，低额度第二步不能偷放',()=>{
    const i=draft(),g=grant(i,{maxMicros:14}),c=context(g);
    expect(evaluateA05Preflight(i,c)).toMatchObject({status:'reviewable'});
    i.completedSteps=1;
    expect(evaluateA05Preflight(i,{...c,ledger:{...c.ledger,spentRequests:1,spentTokens:5,spentMicros:1}}))
      .toMatchObject(denied('cost-cap'));
    expect(evaluateA05Preflight(i,{...c,ledger:{...c.ledger,heldRequests:1,heldTokens:464,heldMicros:14}}))
      .toMatchObject(denied('cost-cap'));
    const h=grant(i,{maxRequests:2,maxMicros:28}),q=context(h);
    expect(evaluateA05Preflight(i,{...q,ledger:{...q.ledger,spentRequests:1,spentTokens:5,spentMicros:1,
      heldRequests:1,heldTokens:464,heldMicros:14}})).toMatchObject(denied('request-cap'));
  });

  it('外部回执未知或部分预留、缺账、旧账本、硬改审批上限均 fail closed',()=>{
    const i=draft(),g=grant(i),c=context(g);
    for(const ledger of [null,{...c.ledger,coverage:'unbounded'},{...c.ledger,approvalSha256:digest('old')},
      {...c.ledger,heldRequests:1,heldTokens:463,heldMicros:14},
      {...c.ledger,heldRequests:1,heldTokens:464,heldMicros:13},
      {...c.ledger,spentMicros:1},{...c.ledger,heldMicros:1},{...c.ledger,spentRequests:-1}]) {
      expect(evaluateA05Preflight(i,{...c,ledger})).toMatchObject(denied('ledger-unavailable'));
    }
    expect(evaluateA05Preflight(i,{...c,approval:{...g,maxMicros:g.maxMicros+1}}))
      .toMatchObject(denied('ledger-unavailable'));
  });

  it('拒绝越界值、字符串钱、未知账币和多行模型名，不悄悄估算',()=>{
    const i=draft(),g=grant(i),c=context(g);
    for(const bad of [NaN,Infinity,-1,0,96.1,97,'9',Number.MAX_SAFE_INTEGER+1]){
      expect(evaluateA05Preflight({...i,profile:{...i.profile,completionTokenUpper:bad}},c)).toMatchObject(denied('input'));
    }
    for(const quote of [{...i.profile.quote,currency:'USD'},{...i.profile.quote,inputMicrosPerMillion:'2'},
      {...i.profile.quote,outputMicrosPerMillion:.01},{...i.profile.quote,validFromMs:20_000}]){
      expect(evaluateA05Preflight({...i,profile:{...i.profile,quote}},c)).toMatchObject(denied('input'));
    }
    expect(evaluateA05Preflight({...i,profile:{...i.profile,model:'mock\n'}},c)).toMatchObject(denied('input'));
    expect(evaluateA05Preflight(i,{...c,checkedAtMs:NaN})).toMatchObject(denied('input'));
  });

  it('重复审查是确定性只读：不占用、不派发，也不会调用 fetch',()=>{
    const f=vi.spyOn(globalThis,'fetch').mockRejectedValue(Error('unexpected I/O'));
    try {
      const i=draft(),g=grant(i),c=context(g),before=JSON.stringify({i,c});
      const first=evaluateA05Preflight(i,c);
      expect(evaluateA05Preflight(i,c)).toEqual(first);
      expect(JSON.stringify({i,c})).toEqual(before);
      expect(first).toMatchObject({status:'reviewable',canDispatch:false,realCalls:0,reservedTokens:0,reservedMicros:0});
      expect(f).not.toHaveBeenCalled();
    } finally { f.mockRestore(); }
  });
});
