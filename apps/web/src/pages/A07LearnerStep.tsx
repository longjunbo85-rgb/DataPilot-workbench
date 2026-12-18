import {useEffect,useRef,useState,type FormEvent} from 'react';
import type {A07LearnerAttempt,A07LearnerCode,A07LearnerProgress,A07LearnerSubmit,A07LearnerView,A07Prediction,A07Row} from '@datapilot/contracts';
import {Alert} from '../components/ui/Alert';
import {Badge} from '../components/ui/Badge';
import {Button} from '../components/ui/Button';
import {apiGet,apiPost,apiUrl,toApiClientError} from '../lib/api';

const fields=[['contractCount','合同份数'],['contractAmount','合同额（元）'],['receiptCount','到账笔数'],
  ['receiptAmount','到账额（元）'],['ratePct','到账率（%）']] as const;
type DraftRow=Record<(typeof fields)[number][0],string>;
const blank=():DraftRow=>({contractCount:'',contractAmount:'',receiptCount:'',receiptAmount:'',ratePct:''});
type Draft={june:[DraftRow,DraftRow];july:[DraftRow,DraftRow]};
type Command={requestId:string;revision:number;attemptCount:number;confirm:true;sql:string;predicted:A07Prediction};
const periods=[['june','6 月 30 日'],['july','7 月 31 日']] as const;
const prompt:Record<A07LearnerCode,string>={
  'query-evidence':'检查查询结果是否覆盖指定合同的所有到账记录，核对到账编号和原始行。',
  'zero-denominator':'检查零合同额与到账额恰好为零的区别。没有分母时不填百分比。',
  'contract-grain':'同一合同可能对应多笔到账。检查合同是否按业务编号重复累计。',
  'receipt-window':'从同一统计起点累计到各自截止日。检查到账日期，别把累计写成本月。',
  ratio:'先核对分子和分母，只在最终百分比保留两位小数。',
  matched:'查询来源和两期预测均与封存证据一致。'
};
const shape=(r:A07Row):DraftRow=>({contractCount:String(r.contractCount),contractAmount:r.contractAmount,
  receiptCount:String(r.receiptCount),receiptAmount:r.receiptAmount,ratePct:r.ratePct??''});
function asGuess(d:Draft):A07Prediction{
  const shape=(r:DraftRow,subjectId:string):A07Row=>{
    const count=(v:string)=>{if(!/^[0-9]$/.test(v))throw Error('合同份数和到账笔数请填写 0 至 9 的整数。');return Number(v);};
    if(!r.contractAmount||!r.receiptAmount)throw Error('请填写两个单位两期的合同额和到账额；到账率可留空。');
    return {subjectId,contractCount:count(r.contractCount),contractAmount:r.contractAmount,
      receiptCount:count(r.receiptCount),receiptAmount:r.receiptAmount,ratePct:r.ratePct===''?null:r.ratePct};
  };
  return {june:[shape(d.june[0],'U001'),shape(d.june[1],'U002')],july:[shape(d.july[0],'U001'),shape(d.july[1],'U002')]};
}
interface Props {projectId:string;revision:number;status:A07LearnerProgress;blocked:boolean;finished:boolean;onSaved:(p:A07LearnerProgress)=>void}
export function A07LearnerStep({projectId,revision,status,blocked,finished,onSaved}:Props){
  const url='/training/a07/sessions/'+encodeURIComponent(projectId);
  const [sql,setSql]=useState('');
  const [draft,setDraft]=useState<Draft>(()=>({june:[blank(),blank()],july:[blank(),blank()]}));
  const [attempts,setAttempts]=useState<A07LearnerAttempt[]>([]);
  const [pending,wait]=useState<Command|null>(null),[retryable,allowRetry]=useState(false);
  const [checking,setChecking]=useState(false),[message,setMessage]=useState(''),[ready,setReady]=useState(false);
  const current=useRef<AbortController|null>(null),initial=useRef(true);
  const end=useRef<HTMLHeadingElement>(null);
  const remember=(a:A07LearnerAttempt)=>{
    setSql(a.sql);
    setDraft({june:[shape(a.predicted.june[0]),shape(a.predicted.june[1])],
      july:[shape(a.predicted.july[0]),shape(a.predicted.july[1])]});
  };
  function apply(data:A07LearnerView){
    if(data.projectId!==projectId||data.progress.mode!=='learner'||data.progress.attemptCount!==data.attempts.length)
      throw Error('本机没有返回这个项目的提交历史。');
    setAttempts(data.attempts);setReady(true);onSaved(data.progress);
    if(initial.current){
      initial.current=false;
      const last=data.attempts.at(-1);if(last)remember(last);
    }
  }
  function token(){
    current.current?.abort();
    const c=new AbortController();current.current=c;
    setChecking(true);return c;
  }
  function finish(c:AbortController){if(current.current===c){current.current=null;setChecking(false);}}
  async function reload(command=pending){
    const c=token();setMessage('');allowRetry(false);
    try{
      const {data}=await apiGet<A07LearnerView>(url+'/attempts',{signal:c.signal,timeoutMs:12000});
      if(c.signal.aborted)return;
      apply(data);
      if(command){
        const recovered=data.attempts.find(row=>row.requestId===command.requestId);
        if(recovered){wait(null);remember(recovered);end.current?.focus();}
        else if(data.progress.attemptCount===command.attemptCount){
          allowRetry(true);setMessage('保存点未发现这次提交。可使用原编号重试，不会自动重发。');
        }else{wait(null);setMessage('该项目已有其他新提交，请按保存点重新核对。');}
      }
    }catch(e){if(!c.signal.aborted)setMessage(toApiClientError(e).message);}
    finally{finish(c);}
  }
  useEffect(()=>{
    void reload(null);
    return ()=>{current.current?.abort();current.current=null;};
  // A learner step is keyed by project ID. No background write or replay.
  },[projectId]);
  function update(period:keyof Draft,index:0|1,key:keyof DraftRow,value:string){
    setDraft(data=>{
      const next:[DraftRow,DraftRow]=[{...data[period][0]},{...data[period][1]}];
      next[index][key]=value;return {...data,[period]:next};
    });
  }
  async function send(body:Command){
    if(checking||blocked)return;
    const c=token();wait(body);allowRetry(false);setMessage('');
    try{
      const {data}=await apiPost<A07LearnerSubmit>(url+'/attempts',body,{signal:c.signal,timeoutMs:12000});
      if(c.signal.aborted)return;
      if(data.projectId!==projectId||data.attempt.requestId!==body.requestId||data.progress.latest?.attemptSha256!==data.attempt.attemptSha256&&
        !data.replayed)throw Error('返回的提交与本项目的请求不符。');
      if(data.replayed&&data.progress.attemptCount>data.attempt.sequence){
        await reload(body);return;
      }
      setAttempts(old=>[...old.filter(x=>x.requestId!==body.requestId),data.attempt].sort((a,b)=>a.sequence-b.sequence));
      onSaved(data.progress);wait(null);requestAnimationFrame(()=>end.current?.focus());
    }catch(e){
      if(c.signal.aborted)return;
      const error=toApiClientError(e);
      if(error.httpStatus===undefined||error.httpStatus>=500){
        setMessage('没有收到提交确认。先读取保存点，不会自动重发。');
      }else{wait(null);setMessage(error.message);}
    }finally{finish(c);}
  }
  function submit(e:FormEvent){
    e.preventDefault();if(blocked||checking||pending||!ready||finished||status.canSeal||!sql.trim())return;
    try{
      const predicted=asGuess(draft);
      void send({requestId:crypto.randomUUID(),revision,attemptCount:status.attemptCount,confirm:true,sql,predicted});
    }catch(e){setMessage(e instanceof Error?e.message:'请填写完整预测。');}
  }
  const last=attempts.at(-1);
  const enabled=ready&&!finished&&!status.canSeal&&status.attemptCount<status.maxAttempts;
  const unavailable=checking||blocked||!!pending;
  return <section className="a7-learner" aria-label="先提交，再对照" data-testid="a07-learner">
    <div className="a7-inline"><div><p className="a7-eyebrow">学习路线 · SQL 实证</p>
      <h3 ref={end} tabIndex={-1}>先提交，再对照</h3></div>
      <Badge tone={status.canSeal?'success':'neutral'}>已保存 {status.attemptCount}/{status.maxAttempts}</Badge>
    </div>
    <p className="a7-note">先用 SQL 找出合同 C01 的到账记录，再填写两个单位的累计结果。提交保存前不显示参考。</p>
    {message&&<Alert tone="warning" title="提交说明">{message}</Alert>}
    {(!ready||pending)&&<div className="a7-actions">
      <Button type="button" size="sm" disabled={checking} data-testid="a07-learner-read" onClick={()=>void reload()}>读取提交保存点</Button>
      {retryable&&pending&&<Button type="button" size="sm" disabled={checking||blocked} onClick={()=>void send(pending)}>用原编号重试</Button>}
    </div>}
    {last&&<div className="a7-learner-feedback" data-testid="a07-learner-feedback">
      <Badge tone={last.passed?'success':'warning'}>{last.passed?'已对账':'已保存 · 尚有差异'}</Badge>
      <p>{prompt[last.code]}</p>
      {last.queryRows.length>0&&<p className="a7-note">你查到的行：{last.queryRows.map(row=>row.receiptId+' · '+row.amount+' 元 · 分片 '+row.part+' / 行 '+row.row).join('；')}</p>}
      <details><summary>回看已保存的原 SQL</summary><pre>{last.sql}</pre></details>
    </div>}
    {enabled&&<form className="a7-learner-form" onSubmit={submit}>
      <label className="a7-learner-input">自己的 SQL
        <textarea className="input a7-learner-sql" value={sql} disabled={unavailable} rows={3} maxLength={1024}
          spellCheck={false} data-testid="a07-learner-sql" aria-describedby="a07-learner-syntax" onChange={e=>setSql(e.target.value)}/>
      </label>
      <p className="a7-note" id="a07-learner-syntax">只查询 INPUT（治理到账表），依次输出 col_receipt_id、col_amount。用一个参数位置 ? 筛选 col_contract_id，工作台会填入 C01。不支持 JOIN 或任意表名。</p>
      {periods.map(([k,label])=><fieldset className="a7-learner-period" key={k}>
        <legend>截至 {label} · 累计预测</legend>
        <div className="a7-learner-units">{([0,1] as const).map(i=><div key={i} className="a7-learner-unit">
          <strong>单位 {i===0?'A · U001':'B · U002'}</strong>
          {fields.map(([key,name])=><label key={key}>
            {name}<input className="input" aria-label={label+'单位 '+(i===0?'A':'B')+name}
              value={draft[k][i][key]} disabled={unavailable} inputMode={key.endsWith('Count')?'numeric':'decimal'}
              maxLength={15} data-testid={'a07-guess-'+k+'-'+i+'-'+key}
              placeholder={key==='ratePct'?'无比率留空':undefined} onChange={e=>update(k,i,key,e.target.value)}/>
          </label>)}
        </div>)}</div>
      </fieldset>)}
      <div className="a7-actions"><Button variant="primary" type="submit" data-testid="a07-learner-submit" disabled={unavailable||!sql.trim()}>
        {checking?'正在执行并保存…':'提交 SQL 和两期预测'}</Button></div>
    </form>}
    {status.attemptCount>0&&<a className="btn btn-secondary btn-sm" data-testid="a07-learner-summary" href={apiUrl(url+'/learner-summary')} download>
      下载匿名提交摘要</a>}
  </section>;
}

