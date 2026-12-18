import { useEffect,useRef,useState,type ReactNode } from 'react';
import type { A05Action,A05Evidence,A05Impact,A05Mode,A05Phase,A05Row,A05View,A05LinkTicket } from '@datapilot/contracts';
import { Button } from '../components/ui/Button';
import { Badge } from '../components/ui/Badge';
import { apiGet,apiPost,toApiClientError } from '../lib/api';
import './A05Rehearsal.css';

const label:Record<A05Phase,string>={
  inventory:'盘点完成',review:'待确认试算',difference:'发现差异',paused:'已暂停',revoked:'已撤权',
  budget:'额度已用完',matched:'两期核对一致',cancelled:'已取消'
};
const names:Record<A05Action,string>={
  start:'盘点样例',draft:'选步',verify:'双路核对',pause:'暂停',edit:'人工改稿',resume:'恢复',
  revoke:'撤权',grant:'重新授权',cancel:'取消'
};
function ratio(r:A05Row){
  return r.receiptAmount+' / '+r.contractAmount+' → '+(r.ratePct===null?'NULL':r.ratePct+'%');
}
function Results({value:v}:{value:A05Evidence}) {
  return <div className="a05-results" data-testid="a05-verdict">
    {([v.june,v.july]).map(w=><section key={w.asOf}>
      <strong>{w.asOf.slice(5)} · {w.differenceCount?w.differenceCount+' 项差异':'逐项一致'}</strong>
      {w.rows.map(r=>{
        const ref=w.reference.find(x=>x.subjectId===r.subjectId);
        const different=w.differences.some(x=>x.subjectId===r.subjectId);
        return <div key={r.subjectId} className={different?'a05-diff':''}>
          <div>{r.subjectId} · {r.contractCount} 份合同 · {r.receiptCount} 笔回款</div>
          <div>{different?'SQL':'双路'}　{ratio(r)}</div>
          {different&&ref&&<div>台账　{ratio(ref)}（{ref.contractCount} 份）</div>}
        </div>;
      })}
    </section>)}
    <p>回款额 / 合同额（元）。分母为零时不计算比率。</p>
  </div>;
}
function file(label:string,body:unknown){
  const url=URL.createObjectURL(new Blob([JSON.stringify(body,null,2)],{type:'application/json'}));
  const a=document.createElement('a');
  a.href=url;a.download=label;a.click();
  window.setTimeout(()=>URL.revokeObjectURL(url),1500);
}
function download(v:A05View){
  const c=v.current!;
  const body={format:'offline-a05-receipt-v1',scope:v.scope,projectId:v.projectId,provider:v.provider,
    realCalls:v.realCalls,spentTokens:v.spentTokens,externalWrite:v.externalWrite,published:v.published,
    fixtureNow:v.fixture,sourceSha256:v.sha256,timezone:'Asia/Shanghai',from:'2026-01-01',unit:'元',
    allowedPaymentSQL:v.sql,session:c,...(v.link?{detachedAdvice:v.link}:{})};
  file('A05-'+c.runId+'-r'+c.head.revision+'.json',body);
}

export function A05Rehearsal({projectId}:{projectId:string}):ReactNode {
  const [v,setView]=useState<A05View|null>(null);
  const [draft,setDraft]=useState(''),[impact,setImpact]=useState<A05Impact|null>(null);
  const [busy,setBusy]=useState(false),[error,setError]=useState('');
  const active=useRef<AbortController|null>(null);
  const path='/projects/'+encodeURIComponent(projectId)+'/agent/a05-rehearsal';
  const c=v?.current,h=c?.head,s=h?.phase;
  const old=!!c&&c.runId!==v?.recent[0]?.runId;
  const end=s==='budget'||s==='matched'||s==='cancelled';
  const ready=v?.fixture==='verified';
  const detached=v?.link;
  const port=Number(window.location.port),localTicket=location.protocol==='http:'&&location.hostname==='127.0.0.1'&&port>=1024&&port<=65535;
  const sql=h?.mode?v!.sql[h.mode]:'';
  const dirty=draft!==sql;
  const pin={runId:c?.runId??null,revision:h?.revision??0,generation:h?.generation??0,head:h?.hash??null};
  useEffect(()=>()=>active.current?.abort(),[]);

  async function request(op:'load'|'impact'|'ticket'|A05Action,extra:Record<string,unknown>={}){
    if(active.current)return;
    const ctrl=new AbortController();active.current=ctrl;const signal=ctrl.signal;
    setBusy(true);setError('');
    try{
      if(op==='impact'){
        setImpact(null);
        const {data}=await apiPost<A05Impact>(path+'/impact',{...pin,sql:draft},{signal});
        if(data.previous!==pin.head||data.runId!==pin.runId)throw Error('保存点已改变，请重新读取。');
        if(!signal.aborted)setImpact(data);
        return;
      }
      if(op==='ticket'){
        if(!localTicket)throw Error('只允许从本机隔离工作台生成票据。');
        const {data}=await apiPost<A05LinkTicket>(path+'/bridge/ticket',{...pin,confirm:true},{signal});
        if(signal.aborted)return;
        if(data.projectId!==projectId||data.runId!==pin.runId||data.head!==pin.head||data.protocol!=='a05-detached-ticket-v1')
          throw Error('票据与当前保存点不符。');
        file('A05-本机票据-'+data.runId.slice(0,8)+'.json',{format:'a05-detached-file-v1',port,ticket:data});
      }
      const {data}=op==='load'||op==='ticket'?await apiGet<A05View>(path+(extra.id?'?runId='+encodeURIComponent(String(extra.id)):''),{signal}):
        await apiPost<A05View>(path,{...pin,action:op,requestId:crypto.randomUUID(),confirm:true,...extra},{signal});
      if(signal.aborted)return;
      if(data.projectId!==projectId||data.scope!=='fixed-A03'||data.provider!=='local'||data.realCalls!==0||
        data.published!==false||data.externalWrite!==false)throw Error('无法核对离线范围，请重新读取。');
      setView(data);setImpact(null);
      setDraft(data.current?.head.mode?data.sql[data.current.head.mode]:'');
    }catch(e){
      if(!signal.aborted)setError(toApiClientError(e).message+' 若操作未回显，请先读取保存点。');
    }finally{
      active.current=null;
      if(!signal.aborted)setBusy(false);
    }
  }
  function choose(text:string){setDraft(text);setImpact(null);setError('');}
  const useMode=(m:A05Mode)=>choose(v!.sql[m]);
  return <details className="pa-plan a05" data-testid="a05-rehearsal"
    onToggle={e=>{if(e.currentTarget.open&&!v)void request('load');}}>
    <summary>A05 接管演练<span>固定合成三表</span></summary>
    <div className="pa-plan-body" aria-busy={busy}>
      <p>工作台不调用收费模型。仅核对内置 A03，记录保存在此项目，不读项目表、不签认或发布。</p>
      {error&&<p role="alert" className="pa-warn">{error}</p>}
      {busy&&!v&&<p>读取演练记录…</p>}
      {v&&!ready&&<p className="pa-warn" role="alert">内置原件缺失或摘要不符，已停止试算。旧回执只供回看。</p>}
      {v&&v.recent.length>1&&<label>最近演练
        <select disabled={busy||dirty} value={c?.runId} onChange={e=>void request('load',{id:e.currentTarget.value})}>
          {v.recent.map((r,i)=><option key={r.runId} value={r.runId}>
            {i===0?'当前':'历史'} · {label[r.phase]} · {r.runId.slice(0,6)}
          </option>)}
        </select></label>}
      {c&&h&&s&&<div className="pa-plan-card">
        <div className="pa-row" aria-live="polite">
          <strong>{old?'历史 · ':''}{h.mode?'SQL v'+h.planVersion:'A03 盘点'}</strong>
          <Badge tone={s==='matched'?'success':s==='difference'||s==='budget'?'warning':'neutral'}>
            <span data-testid="a05-phase">{label[s]}</span></Badge>
        </div>
        <small>选步 {c.used}/{c.callLimit} · 工作台外发 0 次 · 0 Token<br/>
          3 张表，1 项指标 · 盘点 {h.inventory.slice(0,10)}<br/>
          保存点 {h.revision} · 授权代次 {h.generation}</small>
        {s==='inventory'&&<p>已确认原件摘要。下一步申请复算建议，不执行 SQL。</p>}
        {s==='inventory'&&!old&&c.callLimit===2&&!detached&&localTicket&&ready&&<details>
          <summary>独立助手选步（待真实联调）</summary>
          <p>生成本机一次性票据，仅限已盘点的合成样例。不授权收费，不传业务数据或密钥。独立助手领取后，本工作台不保证取消该次外部动作；撤权后回执不得推进任务。</p>
          <Button size="sm" disabled={busy} onClick={()=>void request('ticket')}>生成本机交接票据</Button>
        </details>}
        {detached&&<div className="a05-impact" role="status">
          <strong>本机交接 · {detached.stage==='registered'?'建议已登记':detached.stage==='claimed'?'已领取，等待回执':
            detached.stage==='issued'?'票据已生成':'未采用'}</strong>
          <p>{detached.mode==='simulated'?'独立助手的模拟回执。':detached.mode==='companion-attested'?
            '独立本机助手声明的记录，不是已验真正模型或实扣费用。':'票据不授权真实请求。仅交给同机的独立助手。'}</p>
          {detached.report?.kind==='review'&&<small>回执用量：{detached.report.usage.prompt} 入 / {detached.report.usage.completion} 出。非实扣金额。</small>}
          {detached.stage==='claimed'&&<p>结果不明时先查阅独立助手本机回执，不要重送。</p>}
          {detached.stage!=='registered'&&detached.stage!=='claimed'&&detached.stage!=='issued'&&<p>当前结果不能推进此轮。可以取消本次演练，再显式新开本地轮次。</p>}
        </div>}
        {s==='budget'&&<p>第一次盘点已完成。第二次选步在执行前被拦截，不会自动重试。</p>}
        {s==='revoked'&&<p>重新授权后仍暂停。恢复与试算需要分别确认。</p>}
        {h.mode&&<>
          <p>{h.mode==='contract-grain'?'按合同先汇总回款':'逐笔连接回款（教学错例）'} · 从 2026 年初分别累计到 6 月底、7 月底。问号由系统绑定日期。</p>
          {!old&&s==='paused'&&ready?<div className="a05-editor">
            <label>修改回款 SELECT
              <textarea rows={7} disabled={busy} spellCheck={false} maxLength={512}
                value={draft} onChange={e=>choose(e.currentTarget.value)}/>
            </label>
            <p>仅支持下面两种写法，cents_sum 按分累加。保存前可以手动调整或直接填入。</p>
            <div className="pa-buttons">
              <Button size="sm" disabled={busy} onClick={()=>useMode('contract-grain')}>填入按合同汇总</Button>
              <Button size="sm" variant="ghost" disabled={busy} onClick={()=>useMode('detail-join')}>填入明细错例</Button>
            </div>
            {dirty&&<div className="pa-buttons">
              <Button size="sm" disabled={busy} onClick={()=>choose(sql)}>放弃未存修改</Button>
              {!impact&&<Button size="sm" variant="primary" disabled={busy} onClick={()=>void request('impact')}>预览影响</Button>}
            </div>}
            {impact&&<div className="a05-impact" role="status">
              <strong>将保存 SQL v{impact.nextVersion}</strong>
              <p>复用盘点 {impact.reused.slice(0,10)}。重新核对六月、七月两期，旧回执保留。保存后仍暂停。</p>
              <Button size="sm" variant="primary" disabled={busy} onClick={()=>void request('edit',{sql:draft,impactSha256:impact.impactSha256})}>确认影响并保存</Button>
            </div>}
          </div>:<pre>{sql}</pre>}
        </>}
        {h.result&&<Results value={h.result}/>}
        {s==='difference'&&<p className="pa-warn">C01 的两笔回款让 100 元合同多算一次。暂停后可改为先按合同汇总。</p>}
        {s==='matched'&&<p>SQLite 和 TypeScript 逐合同台账已核对。仅为演练回执，未发布。</p>}
        {!old&&!end&&<>
          <div className="pa-buttons">
            {s==='inventory'&&!detached&&<Button size="sm" variant="primary" disabled={busy||!ready} onClick={()=>void request('draft')}>申请复算建议</Button>}
            {s==='inventory'&&detached?.stage==='registered'&&detached.receiptSha256&&
              <Button size="sm" variant="primary" disabled={busy||!ready} onClick={()=>void request('draft',{bridgeReceipt:detached.receiptSha256})}>采用已登记建议</Button>}
            {s==='review'&&<Button size="sm" variant="primary" disabled={busy||!ready} onClick={()=>void request('verify')}>确认试算两期</Button>}
            {s!=='paused'&&s!=='revoked'&&<Button size="sm" disabled={busy} onClick={()=>void request('pause')}>暂停并接管</Button>}
            {s==='paused'&&<Button size="sm" variant="primary" disabled={busy||dirty||!ready} onClick={()=>void request('resume')}>恢复到确认点</Button>}
            {s==='revoked'&&<Button size="sm" disabled={busy||!ready} onClick={()=>void request('grant')}>重新授权本次演练</Button>}
          </div>
          <div className="pa-buttons">
            {s!=='revoked'&&<Button size="sm" variant="ghost" disabled={busy} onClick={()=>void request('revoke')}>撤回本次授权</Button>}
            <Button size="sm" variant="ghost" disabled={busy} onClick={()=>void request('cancel')}>取消本次演练</Button>
          </div>
        </>}
        <details>
          <summary>时间线与旧回执（{c.history.length}）</summary>
          <ol>{c.history.map(e=><li key={e.hash}>
            {names[e.action]} · {label[e.phase]}{e.mode?' · v'+e.planVersion:''}
            {e.result&&<Results value={e.result}/>}
          </li>)}</ol>
        </details>
        <Button size="sm" variant="ghost" disabled={busy} onClick={()=>download(v!)}>下载演练回执 JSON</Button>
      </div>}
      {ready&&!old&&(!c||end)&&<>
        <p>只授权这一轮离线演练。可先验证限额，再开始两次选步的正常流程。</p>
        <div className="pa-buttons">
          <Button size="sm" disabled={busy} onClick={()=>void request('start',{callLimit:1})}>限额演练 · 1 次</Button>
          <Button size="sm" variant="primary" disabled={busy} onClick={()=>void request('start',{callLimit:2})}>开始接管 · 2 次</Button>
        </div>
      </>}
      <Button size="sm" variant="ghost" disabled={busy||dirty} onClick={()=>void request('load')}>读取最新保存点</Button>
    </div>
  </details>;
}
