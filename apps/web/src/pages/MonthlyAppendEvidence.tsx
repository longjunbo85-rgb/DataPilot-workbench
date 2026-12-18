import {WorkflowWhy,focusEvidence} from '../components/WorkflowWhy';
import {useRef,useState} from 'react';
import {Button} from '../components/ui/Button';
import {yuan,type Preview,type Summary,type RecordRow,type Field} from './monthlyAppendModel';

const labels={included:'纳入',rejected:'拒收',excluded:'人工排除'};
export function AppendTotals({s}:{s:Summary}){return <div data-testid="p04-summary">
 <div className="append-stats"><div><span>新表记录</span><strong>{s.included} 行</strong></div><div><span>有效金额 · 归一为元</span><strong>{yuan(s.amountCents)} 元</strong></div></div>
 <p>原始物理记录 {s.physical} 行 = 纳入 {s.included} + 拒收 {s.rejected} + 人工排除 {s.excluded}。不去重：同额记录分别保留。</p>
 <p>纳入记录中金额缺失 {s.missingAmounts} 行，不作零元；合计只含有效金额。</p>
 </div>}
export function AppendEvidence({p,fields=p.fields??[],assets=[],projectRoot,receipt=false}:{p:Preview;fields?:Field[];assets?:{name:string;id:string}[];projectRoot:string;receipt?:boolean}){
 const rowSummary=useRef<HTMLElement>(null);
 const [shown,show]=useState(false),[filter,setFilter]=useState<RecordRow['status']|'all'>('all'),[page,setPage]=useState(0);
 const rows=filter==='all'?p.rows:p.rows.filter(r=>r.status===filter),pages=Math.max(1,Math.ceil(rows.length/15));
 return <div><AppendTotals s={p.summary}/><WorkflowWhy flow="P04" projectRoot={projectRoot}
 finding={'本次范围 '+p.summary.physical+' 行，纳入 '+p.summary.included+' 行，有效金额合计 '+yuan(p.summary.amountCents)+' 元。'}
 impact={'拒收 '+p.summary.rejected+' 行、人工排除 '+p.summary.excluded+' 行，不计入合计；同额的不同记录分别保留。'}
 limit={(receipt?'这是当时写入的合并回执，不代表后来修改的版本。':'这里解释合并预览；预览本身不是写入成功的回执。')+'缺金额不作零元。'}
 next={p.rows.length?'按处理结果筛选，核实文件、表页、物理行和当时采用的单位。':'本次结果没有可定位的原行，请先检查选入的来源。'}
 evidenceLabel="定位逐行来源与排除依据" onEvidence={p.rows.length?()=>focusEvidence(rowSummary.current):null}/><details><summary>逐份核对纳入范围与排除原因</summary>{p.bySource.map(b=><div className="append-row" key={b.assetId}><strong>{assets.find(a=>a.id===b.assetId)?.name??b.assetId}</strong><p>版本：{b.versionId}</p><p>原始 {b.physical} 行 · 纳入 {b.included} · 拒收 {b.rejected} · 排除 {b.excluded} · 缺金额 {b.missingAmounts} · 有效 {yuan(b.amountCents)} 元</p>{b.excludeReason?<p>整份排除：{b.excludeReason}</p>:<SourceConvention p={p} id={b.assetId}/>}</div>)}</details><details onToggle={e=>show(e.currentTarget.open)} data-testid="p04-lineage"><summary ref={rowSummary} data-p06-target="P04">查看逐行来源、拒收与排除依据（含原始内容）</summary>
 {shown&&<div><label className="append-field">按处理结果筛选<select value={filter} data-testid="p04-filter" onChange={e=>{setPage(0);setFilter(e.target.value as typeof filter)}}><option value="all">全部记录</option><option value="included">纳入</option><option value="rejected">拒收</option><option value="excluded">人工排除</option></select></label>
 <p role="status">共 {rows.length} 行，此页 {rows.length?page*15+1:0} 至 {Math.min(rows.length,(page+1)*15)}。分页不改变全量统计。</p>
 {rows.slice(page*15,page*15+15).map((r,k)=><article className="append-row" key={k} data-testid="p04-lineage-row">
 <strong>{labels[r.status]} · {r.outputRow===null?'无输出行':'输出第 '+r.outputRow+' 行'}</strong>
 <p>{r.file} › {r.sheet||'CSV（无工作表）'} › 原始第 {r.physicalRow} 行</p>
 {r.reason&&<p>原因：{r.reason}</p>}{r.amountCents!==null&&r.amountCents!==undefined&&<p>有效金额：{yuan(r.amountCents)} 元</p>}
 <details><summary>查看字段和版本标识</summary><p>资产：{r.assetId}<br/>版本：{r.versionId}</p>
 {Array.isArray(r.values)&&<dl>{r.values.map((v,i)=><div key={i}><dt>{fields[i]?.name??('输出列 '+(i+1))}</dt><dd>{v===null||v===''?'（空）':String(v)}</dd></div>)}</dl>}</details>
 </article>)}
 {pages>1&&<div className="append-actions"><Button disabled={page===0} onClick={()=>setPage(page-1)}>上一页</Button><span>{page+1} / {pages}</span><Button disabled={page+1>=pages} onClick={()=>setPage(page+1)}>下一页</Button></div>}
 </div>}</details></div>
}

function SourceConvention({p,id}:{p:Preview;id:string}){const d=p.diagnostics?.find(x=>x.assetId===id),m=p.appliedMapping?.mappings.find(x=>x.assetId===id);if(!d||!m||!p.fields)return null;return <details><summary>当时确认的列与单位</summary><p>{p.fields.map((f,j)=>{const i=m.columns[j];return (i==null?'未映射':d.headers[i])+' → '+f.name}).join('；')}</p><p>原单位：{m.amountUnit??'未声明'} · 输出单位：元</p></details>}
