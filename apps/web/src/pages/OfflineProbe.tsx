import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Button } from '../components/ui/Button';
import { apiPost } from '../lib/api';

const labels={
  suggestion:['正常建议','建议复算指标，未执行'],
  'illegal-tool':['越权发布','已拒绝，未执行'],
  timeout:['响应超时','保留额度，不重试'],
  budget:['预算不足','发送前拦截'],
  local:['本地规则','建议复算指标，未执行']
} as const;
type Scenario=keyof typeof labels;
type Mode='ollama'|'local';
type Result={mode:Mode;synthetic:true;liveModel:false;executedTools:0;checks:{
  scenario:Scenario;passed:boolean;provider:Mode;evidence:'local'|'simulated';
  chargedTokens:number;httpRequests:number;replayed:boolean
}[]};

function valid(r:Result,mode:Mode) {
  const order=mode==='local'?['local']:['suggestion','illegal-tool','timeout','budget'];
  return r.mode===mode && r.synthetic===true && r.liveModel===false && r.executedTools===0 &&
    r.checks.length===order.length && r.checks.every((c,i)=>c.scenario===order[i] && c.provider===mode &&
      c.evidence===(mode==='local'?'local':'simulated') && typeof c.passed==='boolean' &&
      Number.isSafeInteger(c.chargedTokens) && c.chargedTokens>=0 && Number.isSafeInteger(c.httpRequests));
}

function Receipt({result}:{result:Result}):ReactNode {
  const local=result.mode==='local';
  const passed=result.checks.filter(c=>c.passed).length;
  return <div className="pa-probe-receipt" data-testid={local?'pa-probe-local':'pa-probe-results'}>
    <strong className={passed===result.checks.length?'':'pa-warn'}>
      {local?'本地规则演练':'模拟服务'} · {passed}/{result.checks.length} 通过
    </strong>
    <ul>{result.checks.map(c=><li key={c.scenario}>
      <span>{labels[c.scenario][0]}</span>
      <span className={c.passed?'':'pa-warn'}>{c.passed?labels[c.scenario][1]:'结果不符，未通过'}</span>
      <small>{local?'HTTP':'替身'}请求 {c.httpRequests} 次 · {local?'令牌':'模拟令牌占用'} {c.chargedTokens}</small>
    </li>)}</ul>
  </div>;
}

export function OfflineProbe({projectId}:{projectId:string}):ReactNode {
  const [report,setReport]=useState<Result|null>(null);
  const [local,setLocal]=useState<Result|null>(null);
  const [busy,setBusy]=useState<Mode|null>(null);
  const [failed,setFailed]=useState(false);
  const active=useRef<AbortController|null>(null);
  const details=useRef<HTMLDetailsElement|null>(null);
  useEffect(()=>()=>active.current?.abort(),[]);
  async function run(mode:Mode) {
    if(active.current) return;
    active.current=new AbortController();
    const signal=active.current.signal;
    setBusy(mode);setFailed(false);setLocal(null);
    if(mode==='ollama') setReport(null);
    try {
      const {data}=await apiPost<Result>('/projects/'+encodeURIComponent(projectId)+'/agent/offline-probe',
        {mode,confirmSimulation:true},{signal,timeoutMs:9000});
      if(!valid(data,mode)) throw Error('Invalid receipt');
      if(!signal.aborted) (mode==='local'?setLocal:setReport)(data);
    } catch {
      if(!signal.aborted) setFailed(true);
    } finally {
      if(!signal.aborted) { active.current=null;setBusy(null); }
    }
  }
  return <details className="pa-probe" data-testid="pa-probe" ref={details}>
    <summary>Ollama 离线自检<span>真实模型未启用</span></summary>
    <div className="pa-probe-body">
      <p>无需安装 Ollama。只用合成数据和临时测试服务，不连接真实模型，不读项目明细，不执行工具，不收费。</p>
      <Button size="sm" disabled={!!busy} onClick={()=>void run('ollama')}>
        {busy==='ollama'?'正在自检…':'运行 4 项自检'}
      </Button>
      <div role="status" aria-live="polite" aria-busy={!!busy}>
        {report && <Receipt result={report}/>}
        {local && <Receipt result={local}/>}
        {failed && <p className="pa-warn">未取得有效回执。没有启动真实模型，仍可使用本地规则。</p>}
      </div>
      {(report || failed) && !local && <Button size="sm" disabled={!!busy} onClick={()=>void run('local')}>
        {busy==='local'?'演练中…':'演练本地规则'}
      </Button>}
      {(report || local || failed) && <>
        <p>自检记录只在此处显示。当前项目仍使用本地规则，执行每一步都需确认。</p>
        <Button size="sm" variant="ghost" disabled={!!busy} onClick={()=>{
          if(details.current) details.current.open=false;
          document.getElementById('pa-field')?.focus();
        }}>回到核对计划</Button>
      </>}
    </div>
  </details>;
}
