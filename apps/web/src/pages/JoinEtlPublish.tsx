import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { Alert } from '../components/ui/Alert';
import { Button } from '../components/ui/Button';
import { Badge } from '../components/ui/Badge';
import { apiPost, toApiClientError } from '../lib/api';
import { formatTimeOnly } from '../lib/format';
import { EtlLineageTrace } from './EtlLineageTrace';
import { count, type JoinResult, type Tables } from './MultiPilotModel';
import './JoinEtlPublish.css';

interface Preview {
  task:{ id:string; planHash:string; plan:{
    projectId:string; engine:string; fingerprint:string; resultHash:string; impacts:string[];
    spec:{name:string;layer:string;query:JoinResult['query']};
    source:JoinResult['source'];
  }};
  mode:'preview'; previewHash:string; expiresAt:string; truncated:boolean;
  columns:string[]; rows:string[][]; outputRows:number; resultHash:string;
  requiresImpactAcknowledgment:boolean;
}
interface Receipt {
  taskId:string; requestId:string; status:string; planHash:string; fingerprint:string;
  resultHash:string; outputRows:number; acceptedImpact:boolean; replayed:boolean;
  artifact:{assetId:string;assetName:string;versionId:string};
  lineage:Array<{side:string;inputVersionId:string;outputVersionId:string;granularity:string}>;
}

function blocker(result:JoinResult) {
  if (!result.totalRows) return '没有输出记录，不生成空资产。';
  if (result.truncated || result.rows.length!==result.totalRows || result.totalRows>200) {
    return result.totalRows>200 ? '超过 200 行，请先缩小筛选范围。不能只发布预览片段。'
      : '结果已截断。请将预览行数调到至少 '+result.totalRows+'，再运行关联。';
  }
  if (result.rows.some(row=>row.includes(null))) {
    return '结果含 SQL NULL。CSV 无法无损区分 NULL 和空串，请检查输出字段或连接方式。';
  }
  if (result.rows.some(row=>row.every(cell=>!cell?.trim()))) return '结果有全空记录，请增加非空标识字段。';
  return '';
}

function impacts({diagnostics:d,totalRows}:JoinResult) {
  const flags=new Map<string,string>();
  if (d.leftRepeated || d.rightRepeated) flags.set('repeated_input',
    '左表 '+count(d.leftRepeated)+' 行、右表 '+count(d.rightRepeated)+' 行在关联时多次匹配。');
  if (d.leftUnmatched || d.rightUnmatched) flags.set('unmatched_input',
    '左表 '+count(d.leftUnmatched??0)+' 行、右表 '+count(d.rightUnmatched??0)+' 行未匹配。');
  if (d.joinRows!==totalRows) flags.set('filtered_rows','关联后筛除了 '+count(d.joinRows-totalRows)+' 行。');
  if (d.amount && d.amount.filtered!==d.amount.uniqueFiltered) flags.set('duplicated_amount',
    '输出明细合计 '+d.amount.filtered+'，按源行只计一次为 '+d.amount.uniqueFiltered+'。');
  return flags;
}

const same=(a:unknown,b:unknown)=>JSON.stringify(a)===JSON.stringify(b);
const token=/^[a-f0-9]{64}$/;
function validPreview(p:Preview,r:JoinResult,name:string,layer:string) {
  const plan=p.task.plan;
  const flags=impacts(r);
  return !!p.task.id && p.mode==='preview' && p.truncated===false && token.test(p.previewHash) &&
    Date.parse(p.expiresAt)>Date.now() && plan.projectId===r.source.projectId && plan.engine==='signed-pair-v1' &&
    plan.spec.name===name && plan.spec.layer===layer && same(plan.spec.query,r.query) &&
    plan.fingerprint===r.fingerprint && same(plan.source,r.source) && token.test(p.task.planHash) &&
    p.outputRows===r.totalRows && token.test(p.resultHash) && plan.resultHash===p.resultHash &&
    same(p.columns,r.columns) && same(p.rows,r.rows) && p.requiresImpactAcknowledgment===(flags.size>0) &&
    plan.impacts.length===flags.size && [...flags.keys()].every(flag=>plan.impacts.includes(flag));
}

function validReceipt(data:Receipt,p:Preview,requestId:string,result:JoinResult) {
  const sides=['left','right'] as const;
  return data.status==='succeeded' && data.taskId===p.task.id && data.requestId===requestId &&
    data.planHash===p.task.planHash && data.fingerprint===result.fingerprint &&
    data.acceptedImpact===p.requiresImpactAcknowledgment && data.resultHash===p.resultHash &&
    data.outputRows===p.outputRows && !!data.artifact?.assetId && !!data.artifact.versionId &&
    data.lineage.length===2 && sides.every(side=>{
      const source=result.source[side];
      return data.artifact.assetId!==source.assetId && data.artifact.versionId!==source.versionId &&
        data.lineage.some(edge=>edge.side===side && edge.granularity==='version' &&
          edge.inputVersionId===source.versionId && edge.outputVersionId===data.artifact.versionId);
    });
}

const shortName=(value:string)=>Array.from(value.replace(/[^\p{L}\p{N}_· .()（）-]/gu,'_')).slice(0,9).join('');
export function JoinEtlPublish({result,tables,projectId}:{result:JoinResult;tables:Tables;projectId:string}) {
  const [name,setName]=useState(()=>shortName(tables.left.name)+'_'+shortName(tables.right.name)+'_明细');
  const [layer,setLayer]=useState('DWD');
  const [preview,setPreview]=useState<Preview|null>(null);
  const [accepted,setAccepted]=useState(false);
  const [expired,setExpired]=useState(false);
  const [busy,setBusy]=useState<'preview'|'execute'|null>(null);
  const [error,setError]=useState('');
  const [retry,setRetry]=useState('');
  const [receipt,setReceipt]=useState<Receipt|null>(null);
  const pending=useRef<AbortController|null>(null);
  const feedback=useRef<HTMLDivElement>(null);
  const base='/projects/'+encodeURIComponent(projectId);
  const path=base+'/etl/join-tasks/';
  const reason=blocker(result);
  const validName=/^[\p{L}\p{N}_· .()（）-]+$/u.test(name.trim()) && name.length<=40;
  const flags=impacts(result);
  useEffect(()=>()=>pending.current?.abort(),[]);
  useEffect(()=>{
    if (!preview || receipt) return;
    const timer=setTimeout(()=>setExpired(true),Math.max(0,Date.parse(preview.expiresAt)-Date.now()));
    return ()=>clearTimeout(timer);
  },[preview,receipt]);
  useEffect(()=>{
    if (!busy && (preview || error || receipt)) feedback.current?.scrollIntoView({block:'nearest'});
  },[preview,error,receipt,busy]);

  function clear() {
    setPreview(null);
    setError('');
    setAccepted(false);
    setExpired(false);
    setRetry('');
  }
  async function perform(run:boolean) {
    if (pending.current || reason || receipt || !validName || (!run && retry)) return;
    if (run && (!preview || (preview.requiresImpactAcknowledgment && !accepted))) return;
    if (run && preview && !retry && Date.parse(preview.expiresAt)<=Date.now()) {setExpired(true);return;}
    const flight=new AbortController();
    pending.current=flight;
    setBusy(run?'execute':'preview');
    setError('');
    let requestId='';
    try {
      const options={signal:flight.signal,timeoutMs:30000};
      if (run && preview) {
        // A lost response may still mean a committed write. Reuse the same request and token.
        requestId=retry || crypto.randomUUID();
        const {data}=await apiPost<Receipt>(path+encodeURIComponent(preview.task.id)+'/execute',{
          previewHash:preview.previewHash,requestId,confirm:true,
          ...(preview.requiresImpactAcknowledgment && accepted ? {acceptedImpact:true} : {})
        },options);
        if (flight.signal.aborted) return;
        if (!validReceipt(data,preview,requestId,result)) throw Error('回执与预览不一致');
        setReceipt(data);
        setRetry('');
      } else {
        clear();
        const {data}=await apiPost<Preview>(path+'preview',{
          name:name.trim(),layer,query:result.query,expectedFingerprint:result.fingerprint
        },options);
        if (flight.signal.aborted) return;
        if (!validPreview(data,result,name.trim(),layer)) throw Error('预览与原试算不一致，请重新运行关联。');
        setPreview(data);
      }
    } catch (failure) {
      if (flight.signal.aborted) return;
      const e=toApiClientError(failure);
      if (run && requestId && (!e.httpStatus || e.httpStatus>=500 || e.code==='INVALID_RESPONSE')) {
        setRetry(requestId);
        setError('生成结果尚未确认。请先查看加工记录，或用原请求重试，不要另建同一任务。');
      } else {
        clear();
        setError(e.message);
      }
    } finally {
      if (!flight.signal.aborted) {pending.current=null;setBusy(null);}
    }
  }
  if (result.source.projectId!==projectId || !result.relationshipId || result.query.relationshipIds || tables.middle) return null;
  const disabled=!!busy || !!retry;
  const history=<Link className="sp-link" to={base+'/etl'}>查看加工记录</Link>;
  return <section className="panel jp-panel" aria-label="双表加工" data-testid="jp-panel">
    <div className="sp-bar">
      <div className="sp-actions">
        <h2 className="panel-title">生成双表资产</h2>
        {!reason && <Badge tone="accent">{result.totalRows} 行 · {result.columns.length} 列</Badge>}
      </div>
      {history}
    </div>
    {reason ? <p className="sp-muted" data-testid="jp-block">{reason}</p> : !receipt && <>
      <div className="jp-setup">
        <label className="field"><span className="field-label">加工任务名称</span>
          <input className="input" value={name} maxLength={40} aria-invalid={!validName} disabled={disabled}
            onChange={e=>{clear();setName(e.target.value);}}/>
        </label>
        <label className="field"><span className="field-label">输出层级</span>
          <select className="input" value={layer} disabled={disabled} onChange={e=>{clear();setLayer(e.target.value);}}>
            {['ODS','DWD','DWS','ADS','DIM'].map(item=><option key={item}>{item}</option>)}
          </select>
        </label>
        <Button disabled={disabled || !validName} data-testid="jp-preview" onClick={()=>void perform(false)}>
          {busy==='preview'?'正在复算…':preview?'重新预览':'保存任务并预览'}
        </Button>
      </div>
      {!validName ? <p className="mp-limited">请填写名称，可用中文、字母、数字、空格、括号、短横线和下划线。</p> :
        !preview && <p className="sp-muted">预览会在本项目保存查询和筛选参数，请勿填写密钥。确认后才生成独立资产，不修改两张原表。</p>}
    </>}
    <div className="jp-feedback" ref={feedback} aria-busy={!!busy}>
      {error && <Alert tone="danger" title={retry?'请核对执行回执':'未通过核对'}>{error}</Alert>}
      {receipt ? <div data-testid="jp-receipt" className="jp-review">
        <div className="sp-bar">
          <p role="status"><strong>{receipt.replayed?'已取回生成回执':'新资产已生成'}</strong> · {receipt.outputRows} 行 · 两个输入版本已核对</p>
          <Link className="sp-link" to={base+'/assets/'+encodeURIComponent(receipt.artifact.assetId)}>
            打开 {receipt.artifact.assetName} ↗
          </Link>
        </div>
        <EtlLineageTrace key={receipt.artifact.versionId} projectId={projectId} versionId={receipt.artifact.versionId}/>
        <details className="sp-note"><summary>查看执行回执</summary>
          <dl className="sp-record">
            <div><dt>任务编号</dt><dd>{receipt.taskId}</dd></div>
            <div><dt>原试算指纹</dt><dd>{receipt.fingerprint}</dd></div>
            <div><dt>左表版本</dt><dd>{result.source.left.versionId}</dd></div>
            <div><dt>右表版本</dt><dd>{result.source.right.versionId}</dd></div>
            <div><dt>产物版本</dt><dd>{receipt.artifact.versionId}</dd></div>
            <div><dt>内容指纹</dt><dd>{receipt.resultHash}</dd></div>
          </dl>
        </details>
      </div> : preview && <div className="jp-review" data-testid="jp-review">
        <div className="sp-bar">
          <strong>已逐行核对 · {preview.outputRows} 行与原试算一致</strong>
          <span className="sp-muted">预览有效至 {formatTimeOnly(preview.expiresAt)}</span>
        </div>
        <div className="data-table-wrap jp-table" role="region" aria-label="新资产完整预览" tabIndex={0}>
          <table className="data-table">
            <thead><tr>{preview.columns.map(c=><th scope="col" key={c}>{c}</th>)}</tr></thead>
            <tbody>{preview.rows.map((row,i)=><tr key={i}>
              {row.map((value,j)=><td key={j}>{value===''?<i className="sp-null">空串</i>:value}</td>)}
            </tr>)}</tbody>
          </table>
        </div>
        {preview.requiresImpactAcknowledgment && <div className="jp-warning">
          <p id="jp-impact">{preview.task.plan.impacts.map(key=>flags.get(key)).join(' ')}</p>
          <label><input type="checkbox" aria-describedby="jp-impact" disabled={disabled} checked={accepted}
            onChange={e=>setAccepted(e.target.checked)}/>我已核对并接受以上影响，按当前明细生成，不自动去重。</label>
        </div>}
        <div className="sp-bar">
          <p className={expired && !retry?'mp-limited':'sp-muted'}>{expired && !retry?'预览已过期，请重新预览。':
            '只新增一个本地资产，不覆盖原表。'}</p>
          <Button variant="primary" data-testid="jp-execute"
            disabled={!!busy || (expired && !retry) || (preview.requiresImpactAcknowledgment && !accepted)}
            onClick={()=>void perform(true)}>
            {busy==='execute'?'核对并生成中…':retry?'用原请求重试':'确认生成新资产'}
          </Button>
        </div>
      </div>}
    </div>
  </section>;
}
