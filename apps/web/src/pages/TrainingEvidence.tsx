import { useEffect, useState, type ReactNode } from 'react';
import { Badge } from '../components/ui/Badge';
import { Button } from '../components/ui/Button';
import { Icon } from '../components/Icon';
import { apiGet } from '../lib/api';
import { formatDateTime } from '../lib/format';
import { confirmed,type Lesson,type Material,type Receipt,type Session } from './TrainingModel';

const names={'hosts.csv':'主体','contracts.csv':'合同','receipts.csv':'回款'};
const columns:Record<string,string>={subject_id:'主体编号',subject_name:'主体名称',contract_id:'合同编号',
  receipt_id:'回款编号',amount:'金额（元）',start_day:'生效日',paid_day:'回款日'};
const save=(blob:Blob,name:string)=>{
  const url=URL.createObjectURL(blob);
  const a=document.createElement('a');
  a.href=url;a.download=name;document.body.append(a);a.click();a.remove();
  window.setTimeout(()=>URL.revokeObjectURL(url),2000);
};
async function verify(file:Material) {
  const bytes=new TextEncoder().encode(file.text);
  const actual=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)),
    b=>b.toString(16).padStart(2,'0')).join('');
  const rows=file.text.replace(/^\uFEFF/,'').replace(/\r\n/g,'\n').trimEnd().split('\n').map(x=>x.split(','));
  return actual===file.sha256 && JSON.stringify(rows)===JSON.stringify([file.columns,...file.rows]);
}

type Trace={subject:string;contract?:string;record:string};
function trace(file:Material,row:string[],files:Material[]):Trace {
  const record=row[0]!;
  if(file.name==='hosts.csv') return {record,subject:record};
  if(file.name==='contracts.csv') return {record,subject:row[1]!,contract:record};
  const contract=row[1]!;
  return {record,contract,subject:files[1]!.rows.find(x=>x[0]===contract)?.[1]??''};
}

export function Evidence({lesson}:{lesson:Lesson}):ReactNode {
  const [index,setIndex]=useState(0);
  const [pin,setPin]=useState<Trace|null>(null);
  const [verified,setVerified]=useState<boolean|null>(null);
  const file=lesson.files[index]!;
  useEffect(()=>{
    let current=true;
    void Promise.all(lesson.files.map(verify)).then(checks=>{if(current)setVerified(checks.every(Boolean));})
      .catch(()=>{if(current)setVerified(false);});
    return ()=>{current=false;};
  },[lesson]);
  function matches(item:Trace) {
    return pin && pin.subject===item.subject && (!pin.contract || !item.contract || item.contract===pin.contract);
  }
  const links=file.rows.map(row=>trace(file,row,lesson.files));
  return <section className="card tr-card tr-material" aria-label="原始 CSV 取证" data-testid="tr-source">
    <div className="tr-row"><h2><Icon name="database" size={16}/> 原始 CSV</h2>
      <Badge tone="info">合成素材 · 非答案</Badge></div>
    <div className="tr-selector" role="group" aria-label="切换数据表">
      {lesson.files.map((f,i)=><button key={f.name} type="button" aria-pressed={index===i}
        onClick={()=>setIndex(i)}>{names[f.name]} <span>{f.rows.length}</span></button>)}
    </div>
    {verified===false?<p role="alert">原始文件校验未通过，已停用查看及下载。请刷新材料。</p>:verified===null?
      <p role="status">正在核对三个文件的字节与表格…</p>:<>
      <div className="tr-row"><span className="tr-file"><Icon name="file" size={14}/>{file.name}</span>
        <Button size="sm" icon={<Icon name="download" size={14}/>} onClick={()=>save(new Blob([file.text],{type:'text/csv;charset=utf-8'}),file.name)}>
          下载原始 CSV</Button>
      </div>
      {pin?<div className="tr-row tr-pin" role="status">
        <span>追踪 {pin.record} · 本表关联 {links.filter(matches).length} 行</span>
        <Button size="sm" variant="ghost" onClick={()=>setPin(null)}>清除追踪</Button>
      </div>:<p>选择首列编号，再切换数据表，查看关联记录。高亮不改变原表。</p>}
      <table aria-label={file.name+' 原始记录'}>
        <thead><tr>{file.columns.map(c=><th key={c} scope="col">{columns[c]??c}<small>{c}</small></th>)}</tr></thead>
        <tbody>{file.rows.map((row,i)=>
          <tr key={i} data-traced={!!matches(links[i]!)}>
            {row.map((value,j)=><td key={j} data-caption={columns[file.columns[j]!]}>
              {j===0?<button type="button" aria-pressed={pin?.record===value} aria-label={'追踪 '+value}
                onClick={()=>setPin(pin?.record===value?null:links[i]!)}>{value}</button>:value}
            </td>)}
          </tr>)}</tbody>
      </table>
      <details key={file.name}><summary>原始文本与文件指纹</summary>
        <pre>{file.text}</pre><p>已核对 SHA-256</p><code>{file.sha256}</code>
      </details>
    </>}
    <details><summary>练习口径</summary><ul>{lesson.rules.map(rule=><li key={rule}>{rule}</li>)}</ul></details>
  </section>;
}

export function Completion({session,lesson,root}:{session:Session;lesson:Lesson;root:string}):ReactNode {
  const [nonce,request]=useState(0);
  const [state,setState]=useState<{checked?:Receipt;error?:boolean}>({});
  const proof=state.checked;
  useEffect(()=>{
    if(!nonce) return;
    const controller=new AbortController();
    void apiGet<{receipt:Receipt}>(root+'/'+encodeURIComponent(session.id)+'/receipt',
      {signal:controller.signal,timeoutMs:30000}).then(({data})=>{
        if(!controller.signal.aborted) setState(confirmed(data.receipt,lesson,session)?{checked:data.receipt}:{error:true});
      }).catch(()=>{if(!controller.signal.aborted)setState({error:true});});
    return ()=>controller.abort();
  },[root,nonce,lesson,session]);
  if(!session.completion || session.state!=='completed') return null;
  const busy=nonce!==0 && !proof && !state.error;
  return <section className="tr-completion" aria-label="本地完成回执">
    <div className="tr-row"><h3>四关已通过 · {session.attemptCount} 次提交</h3>
      <Badge tone="success" dot>仅本地</Badge></div>
    <p>{formatDateTime(session.completion.at)} · 这是合成练习记录，不是教师评分或业务发布。</p>
    <div className="tr-wrap">
      <Button size="sm" disabled={busy} onClick={()=>{setState({});request(n=>n+1);}}>
        {busy?'复核中…':'复核本地回执'}
      </Button>
      {proof && <Button size="sm" icon={<Icon name="download" size={14}/>} onClick={()=>{
        // Only the verified teaching receipt. Exclude raw submissions and answer keys.
        const {id,receiptHash,at,attemptCount,lessonHash,version,source,evidenceHash}=proof;
        const file={id,receiptHash,at,attemptCount,lessonHash,version,source,evidenceHash,localOnly:true,
          synthetic:true,rechecked:true,files:proof.files.map(({name,sha256})=>({name,sha256})),
          steps:proof.steps.map(({step,revision,receiptHash})=>({step,revision,receiptHash}))};
        save(new Blob([JSON.stringify(file,null,2)],{type:'application/json'}),'A03-练习回执-'+id.slice(0,8)+'.json');
      }}>下载复核记录</Button>}
    </div>
    {state.error && <p role="alert">当前回执未能通过复核，请重新载入这次练习。</p>}
    {proof && <div role="status"><strong>已复核四关记录与三份原始文件</strong>
      <details><summary>查看复核指纹</summary>
        <p>完成回执 <code>{proof.receiptHash}</code></p>
        <p>独立复核 <code>{proof.evidenceHash}</code></p>
        {proof.steps.map((x,i)=><p key={x.step}>第 {i+1} 关 <code>{x.receiptHash}</code></p>)}
      </details>
    </div>}
  </section>;
}
