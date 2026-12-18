import { useEffect,useRef,useState } from 'react';
import { Link } from 'react-router-dom';
import { CONTRACT_REPAIR_EXAMPLES,CONTRACT_REPAIR_RULE,type MetricRepairProposal,
  type MetricRepairReceipt,type TrustedRepairRef } from '@datapilot/contracts';
import { Badge } from '../components/ui/Badge';
import { Button } from '../components/ui/Button';
import { Modal } from '../components/ui/Modal';
import { apiPost,toApiClientError } from '../lib/api';
import type { MetricCheck } from './MetricsPage';
import './MetricRepair.css';

const roles=['subjects','contracts','receipts'] as const;
const labels={subjects:'主体',contracts:'合同',receipts:'回款'};
const fingerprint=/^[0-9a-f]{64}$/;
const amount=/^-?\d+\.\d\d$/;
const key=(x:unknown)=>JSON.stringify(x);
async function hash(value:object) {
  const digest=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(JSON.stringify(value)));
  return Array.from(new Uint8Array(digest),b=>b.toString(16).padStart(2,'0')).join('');
}
async function checked(r:MetricRepairProposal,data:MetricCheck) {
  const {plan:p,planHash}=r;
  if(!p || p.projectId!==data.projectId || p.rule!==CONTRACT_REPAIR_RULE ||
    p.beforeFingerprint!==data.fingerprint || p.oldMode!=='detail-join' || p.nextMode!=='contract-grain' ||
    p.from!==data.from || p.asOf!==data.asOf || !fingerprint.test(p.scopeHash) ||
    !Array.isArray(p.source) || p.source.length!==roles.length ||
    key(p.relationshipHashes)!==key(data.relationshipHashes) ||
    p.before.differences!==data.differenceCount || p.reference.differences!==0 ||
    !amount.test(p.before.contractAmount) || !amount.test(p.reference.contractAmount) || !amount.test(p.extraAmount) ||
    !Number.isSafeInteger(p.contractsAffected) || p.contractsAffected<0 ||
    (p.cause!=='fanout' && p.cause!=='no-fanout') || (p.cause==='fanout')!==(p.contractsAffected>0) ||
    !Array.isArray(p.examples) || p.examples.length!==Math.min(CONTRACT_REPAIR_EXAMPLES,p.contractsAffected) ||
    !p.source.every((pin,i)=>{
      const role=roles[i]!,s=data.source[role];
      return pin.table===role && pin.assetId===s.assetId && pin.versionId===s.versionId &&
        pin.contentHash===s.contentHash && pin.coordinateHash===s.coordinateHash && pin.schemaHash===s.schemaHash;
    })) throw Error('Repair plan not bound to the current check');
  if(await hash(p)!==planHash) throw Error('Repair plan digest mismatch');
}
type ReceiptWithEvidence=MetricRepairReceipt&{evidence?:TrustedRepairRef};
type Verified=ReceiptWithEvidence & {report:MetricCheck};
async function resultChecked(r:Verified,before:MetricCheck,proposal:MetricRepairProposal) {
  await checked(r,before);
  const {proof,report}=r;
  if(r.planHash!==proposal.planHash || proof?.format!=='datapilot.metric-repair-proof.v1' ||
    proof.scopeHash!==proposal.plan.scopeHash || proof.planHash!==proposal.planHash ||
    proof.beforeFingerprint!==before.fingerprint || proof.afterFingerprint!==report?.fingerprint ||
    proof.evidence!=='local-deterministic' || proof.arithmetic!=='exact-integer-cents' || proof.appliedWrites!==0 ||
    proof.sameSources!==true || proof.confirmedRead!==true || proof.verifiedIndependently!==true ||
    key(proof.after)!==key(proposal.plan.reference) ||
    report.projectId!==before.projectId || report.mode!=='contract-grain' || report.status!=='matched' ||
    !report.verified || report.differenceCount!==0 || key(report.source)!==key(before.source) ||
    key(report.relationshipHashes)!==key(before.relationshipHashes) ||
    await hash(proof)!==r.proofHash) throw Error('Repair result mismatch');
}

export function MetricRepairAction({before,accept}:{before:MetricCheck;accept:(verified:MetricCheck,r:MetricRepairReceipt)=>void}) {
  const path='/projects/'+encodeURIComponent(before.projectId)+'/metrics/repair/';
  const [open,setOpen]=useState(false);
  const [recordEvidence,record]=useState(false);
  const [proposal,setProposal]=useState<MetricRepairProposal|null>(null);
  const [busy,setBusy]=useState<'explain'|'verify'|null>(null);
  const [error,setError]=useState('');
  const active=useRef<AbortController|null>(null);
  useEffect(()=>()=>active.current?.abort(),[]);
  function close() {
    active.current?.abort();active.current=null;setBusy(null);setOpen(false);setProposal(null);setError('');record(false);
  }
  async function run(mode:'explain'|'verify') {
    if(active.current || (mode==='verify' && !proposal)) return;
    const c=new AbortController();active.current=c;
    setBusy(mode);setError('');
    const query={query:before.query,beforeFingerprint:before.fingerprint};
    try {
      if(mode==='explain') {
        setOpen(true);
        const {data}=await apiPost<MetricRepairProposal>(path+'diagnose',query,{signal:c.signal,timeoutMs:30000});
        await checked(data,before);
        if(!c.signal.aborted) setProposal(data);
      } else if(proposal) {
        const {data}=await apiPost<Verified>(path+'verify',{...query,planHash:proposal.planHash,confirmRead:true,...(recordEvidence?{recordEvidence:true}:{})},
          {signal:c.signal,timeoutMs:30000});
        await resultChecked(data,before,proposal);
        if(recordEvidence&&(!data.evidence||!/^[0-9a-f-]{36}$/.test(data.evidence.id)||!fingerprint.test(data.evidence.sha256)))
          throw Error('未能确认差异凭据已留档。');
        if(!c.signal.aborted) {
          const {report,...receipt}=data;
          accept(report,receipt);
          close();
        }
      }
    } catch(error) {
      if(c.signal.aborted) return;
      const e=toApiClientError(error);
      setProposal(null);
      setError(e.httpStatus===409?'来源、字段或口径已变更。请返回刷新来源，重新试算明细错例。':
        e.httpStatus===422?'这份差异不能用当前建议完整解释。请核对数据及口径后再试。':
        '没有取得可核对的建议或回执。未更改数据、定义或签认。');
    } finally {
      if(active.current===c) { active.current=null;setBusy(null); }
    }
  }
  return <>
    <Button size="sm" variant="primary" onClick={()=>void run('explain')}>改按合同重算</Button>
    <Modal open={open} title="审阅合同重计修复" description="只读核对这次差异。不会清洗源表、保存指标或发布。"
      onClose={close}
      footer={<><Button onClick={close} data-initial-focus>{busy?'停止等待':'返回原结果'}</Button>
        <Button variant="primary" disabled={!!busy || !proposal} onClick={()=>void run('verify')}>
          {busy==='verify'?'正在同源复算…':'确认并同源复算'}</Button></>}>
      {busy && <p role="status" className="mt-hint">{busy==='explain'?'正在定位合同重复计入的来源…':'正在读取原版本并独立复算…'}</p>}
      {error && <p className="mr-warning" role="alert">{error}</p>}
      {proposal && <><Proposal data={proposal}/>
        <label className="mt-consent"><input type="checkbox" checked={recordEvidence} disabled={!!busy}
          onChange={e=>record(e.target.checked)}/>
          留存本次差异证据，让可信助手日后能引用原始前后结果。不保存业务签认或新增指标定义。</label>
      </>}
    </Modal>
  </>;
}

function Proposal({data}:{data:MetricRepairProposal}) {
  const p=data.plan;
  return <div className="mr-body" data-testid="mr-proposal">
    <div className="mr-cause">
      <div className="mt-bar"><strong>{p.cause==='fanout'?'已定位：同一合同被多笔回款重复计入':'本期未发生重复计入'}</strong>
        <Badge tone={p.cause==='fanout'?'warning':'neutral'}>确定性诊断</Badge></div>
      <p>{p.cause==='fanout'?p.contractsAffected+' 份合同涉及 '+p.subjectsAffected+' 个主体，合同额多计 '+p.extraAmount+' 元。':
        '仍可按单合同粒度核验；没有需要消除的金额放大。'}</p>
      <p>建议先按合同编号汇总回款，再关联主体。没有回款的合同保留，同金额的不同合同也保留。</p>
    </div>
    <dl className="mr-pair">
      <div><dt>明细试算合同额</dt><dd>{p.before.contractAmount} 元</dd></div>
      <div><dt>独立口径参考</dt><dd>{p.reference.contractAmount} 元</dd></div>
    </dl>
    <p className="mt-hint">范围：{p.from} 至 {p.asOf}。确认后使用同一三表版本和字段重新执行合同粒度计算，再与独立台账逐主体比较。</p>
    {p.examples.length>0 && <details className="mr-rows" open={p.examples.length===1 || undefined}>
      <summary>查看合同回源样本（{p.examples.length}/{p.contractsAffected}）</summary>
      <ul>{p.examples.map(row=><li key={row.recordNumber}>
        <strong>{row.contractId} · 主体 {row.subjectId}</strong>
        <p>合同分片 {row.part} / 源行 {row.row} · {row.receipts} 笔回款 · 重复计入 {row.extraCopies} 次</p>
        <p>单笔合同金额 {row.contractAmount} 元，超计 {row.extraAmount} 元。</p>
      </li>)}</ul>
      {p.examplesTruncated && <p className="mt-hint">仅展示前 {p.examples.length} 份合同；全量金额与份数未经抽样。</p>}
    </details>}
    <details className="mr-rows"><summary>本次固定输入</summary>
      {p.source.map(s=><p key={s.table}>{labels[s.table]} · 版本 <code>{s.versionId}</code></p>)}
      <p>方案指纹 <code>{data.planHash}</code></p>
    </details>
  </div>;
}

function save(r:MetricRepairReceipt) {
  const url=URL.createObjectURL(new Blob([JSON.stringify(r,null,2)+'\n'],{type:'application/json'}));
  const a=document.createElement('a');
  a.href=url;a.download='DataPilot-合同修复比对-'+r.proof.afterFingerprint.slice(0,12)+'.json';
  a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);
}
export function MetricRepairOutcome({data}:{data:ReceiptWithEvidence}) {
  const {plan:p,proof:q}=data;
  return <section className="mr-body mr-confirmed" aria-label="修复前后" data-testid="mr-result">
    <div className="mt-bar"><div className="mt-actions"><h3>修复前后 · 同一数据版本</h3>
      <Badge tone="success">独立复算一致</Badge></div>
      <Button size="sm" onClick={()=>save(data)}>下载比对回执</Button></div>
    <dl className="mr-pair">
      <div><dt>修复前合同总额</dt><dd>{p.before.contractAmount} 元</dd><small>{p.before.differences} 项差异</small></div>
      <div><dt>修复试算合同总额</dt><dd>{q.after.contractAmount} 元</dd><small>{q.after.differences} 项差异</small></div>
    </dl>
    {data.evidence&&<div className="mt-actions" data-testid="trusted-repair-saved"><Badge tone="neutral">差异证据已留存</Badge>
      <Link className="mt-link" to={'/projects/'+encodeURIComponent(p.projectId)+'/knowledge?view=trusted&repair='+encodeURIComponent(data.evidence.id)}>
        让可信助手解释这份差异
      </Link>
    </div>}
    <p>回款总额仍为 {q.after.receiptAmount} 元；核对了 {q.after.subjects} 个主体。未改数据、未签认、未发布。</p>
    <details className="mr-rows"><summary>查看前后回执指纹</summary>
      <p>原明细 <code>{q.beforeFingerprint}</code></p>
      <p>修复试算 <code>{q.afterFingerprint}</code></p>
      <p>比对回执 <code>{data.proofHash}</code></p>
    </details>
  </section>;
}
