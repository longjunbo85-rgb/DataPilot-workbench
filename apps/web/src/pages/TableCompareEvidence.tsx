import {WorkflowWhy,focusEvidence} from '../components/WorkflowWhy';
import {createContext,useContext,useRef,useState,type ReactNode} from 'react';
import type {CompareCategory,CompareGroup,ComparePreflight,CompareResult,CompareRow,CompareScalar,CompareSource} from '@datapilot/contracts';
export const categoryLabels:Record<CompareCategory,string>={only_left:'仅左表有',only_right:'仅右表有',different:'同键字段不同',conflict:'需要确认：键冲突',missing_key:'缺少匹配键',invalid_key:'匹配键不是原文本',equal:'两边一致'};
const categories=Object.keys(categoryLabels) as CompareCategory[];
type Roles={left:string;right:string};
const sides=['left','right'] as const;
const RawContext=createContext(false);
function MaskedValues({children,section}:{children:ReactNode;section:string}){
  const [reveal,setReveal]=useState(false);
  return <RawContext.Provider value={reveal}><label className="p03-check"><input type="checkbox" data-testid={'p03-reveal-'+section} checked={reveal} onChange={e=>setReveal(e.target.checked)}/>显示本次所选字段原值（默认遮挡，请注意身边环境）</label>{children}</RawContext.Provider>;
}
function cell(value:CompareScalar,reveal:boolean){return reveal?raw(value):value===null||value===''?'（空）':'••••'}
function raw(value:CompareScalar){return value===null?'（空值）':typeof value==='string'?JSON.stringify(value):String(value)+'（非文本）'}
function fmt(n:number){return n.toLocaleString('zh-CN')}
export function RowEvidence({rows,src,role}:{rows:CompareRow[];src:CompareSource;role:string}){
  const reveal=useContext(RawContext);
  return <div className="p03-evidence-side"><h4>{role}</h4>{!rows.length?<p>该侧无对应原行。</p>:rows.map((r,i)=><div className="p03-row" key={i}>
    <p><strong>{r.file}</strong> {r.sheet!==null&&<> / 工作表 {r.sheet}</>} · 原始第 {r.row} 行 · 记录 {r.record}</p>
    <dl><dt>键 · {src.keyName}</dt><dd><code>{cell(r.key,reveal)}</code></dd>{src.fieldNames.map((f,j)=><div key={j}><dt>{f}</dt><dd><code>{cell(r.values[j]??null,reveal)}</code></dd></div>)}</dl>
  </div>)}</div>
}
function GroupEvidence({g,sources,roles,idx}:{g:CompareGroup;sources:ComparePreflight;roles:Roles;idx:number}){
  const reveal=useContext(RawContext),first=g.left[0]??g.right[0];
  const [expanded,setExpanded]=useState(false);
  return <details className="p03-group" onToggle={e=>setExpanded(e.currentTarget.open)} data-testid={'p03-group-'+idx}><summary>
    <span>{categoryLabels[g.category]}</span> · <code>{first?cell(first.key,reveal):'（无键）'}</code>
    <small> {roles.left} {g.left.length} 行 / {roles.right} {g.right.length} 行{g.previewOnly?'（部分样例）':''}</small>
    </summary>{g.category==='conflict'&&<p>任一侧键重复或去空格后发生碰撞，该键两侧都不自动配对。</p>}
    {g.category==='missing_key'&&<p>空键不能用于身份匹配，保留原行并单独计数。</p>}
    {g.category==='different'&&<p>不同字段：{g.changedFields.map(i=>sources.left.fieldNames[i]+' ↔ '+sources.right.fieldNames[i]).join('；')}</p>}
    {g.previewOnly&&<p>此组仅展示部分原行；完整分类不受折叠或预览上限影响。</p>}
    <div className="p03-columns">{expanded&&sides.map(s=><RowEvidence key={s} rows={g[s]} src={sources[s]} role={roles[s]}/>)}</div>
  </details>
}
export function PreflightEvidence({p,roles}:{p:ComparePreflight;roles:Roles}){
  const conflicts=(p as ComparePreflight&{conflicts?:CompareGroup[]}).conflicts??[];
  return <MaskedValues section="preview"><div className="p03-columns">{sides.map(s=><div className="p03-well" key={s}><h3>{roles[s]} · {p[s].assetName}</h3>
    <p>参与 {fmt(p.summary.physical[s])} 行 · 原始非空唯一编号 {fmt(p.summary.uniqueOriginalNonblankKeys[s])} 个</p>
    <p>空键 {p.summary.counts.missing_key[s]} 行；冲突 {p.summary.counts.conflict[s]} 行；非文本键 {p.summary.counts.invalid_key[s]} 行。</p>
    <details><summary>查看来源和已选字段样例</summary><p>版本 <code>{p[s].versionId}</code></p>
    <ul>{p[s].files.map((f,i)=><li key={i}>{f.file}{f.sheet===null?'':' / '+f.sheet}</li>)}</ul>
    <RowEvidence rows={p.samples[s]} src={p[s]} role={'键：'+p[s].keyName}/></details></div>)}</div>
    {conflicts.length>0&&<details className="p03-samples"><summary>查看待确认样例（{conflicts.length} 组）</summary>{conflicts.map((g,i)=><GroupEvidence key={i} idx={i} g={g} roles={roles} sources={p}/>)}</details>}
  </MaskedValues>
}
export function ResultsEvidence({r,roles,projectRoot,current}:{r:CompareResult;roles:Roles;projectRoot:string;current:boolean}){
  const rowHead=useRef<HTMLHeadingElement>(null);
  const [filter,setFilter]=useState<CompareCategory|'all'>('all'),[page,setPage]=useState(0);
  const groups=r.details.filter(x=>filter==='all'||x.category===filter);
  const pages=Math.max(1,Math.ceil(groups.length/12)),currentPage=Math.min(page,pages-1),start=currentPage*12;
  const all=(side:'left'|'right')=>categories.reduce((n,c)=>n+r.summary.counts[c][side],0);
  return <MaskedValues section="result">
    <div className="p03-totals">{sides.map(s=><div key={s}><span>{roles[s]} · 输入物理行</span><strong>{fmt(r.summary.physical[s])}</strong>
      <p>原始非空唯一编号：{fmt(r.summary.uniqueOriginalNonblankKeys[s])} 个<br/>按本次键规则去重：{fmt(r.summary.uniqueMatchingKeys[s])} 个</p></div>)}</div>
    <p>仅统计记录和编号，不推断实际人数。安全配对：一致 {fmt(r.summary.joinedPairs.equal)} 对，不同 {fmt(r.summary.joinedPairs.different)} 对。</p>
    <table className="p03-count-table" data-testid="p03-counts"><caption>左右原行分别归类，每行只计一次</caption><thead><tr><th scope="col">分类</th><th scope="col">{roles.left}（行）</th><th scope="col">{roles.right}（行）</th></tr></thead>
      <tbody>{categories.map(c=><tr key={c} data-testid={'p03-count-'+c}><th scope="row">{categoryLabels[c]}</th><td>{r.summary.counts[c].left}</td><td>{r.summary.counts[c].right}</td></tr>)}</tbody>
      <tfoot><tr><th scope="row">分类合计</th><td>{all('left')}</td><td>{all('right')}</td></tr></tfoot></table>
    <WorkflowWhy flow="P03" projectRoot={projectRoot}
      finding={'在可安全配对的编号中，'+r.summary.joinedPairs.equal+' 对一致，'+r.summary.joinedPairs.different+' 对所选字段不同。'}
      impact="空键和重复键没有被强行配对。两边各有多少人，不能由差异行数推出。"
      limit={!current?'这个结果的来源或选择已变更，或当前版本尚未核实；只看当时的记录。':r.truncated?'分类覆盖本次输入，但屏幕只给部分原行；不能把样例当完整清单。':'只比较已选择的键和字段，不推断两份名单的业务权威性。'}
      next={r.details.length?'选择一种分类，再展开一组，分别核对左右文件的表页和行号。':'没有可展示的分组原行，请先核实两表的输入范围。'}
      evidenceLabel="定位左右表的差异依据" onEvidence={r.details.length?()=>focusEvidence(rowHead.current):null}/>
    <div className="p03-section-head"><h3 ref={rowHead} tabIndex={-1} data-p06-target="P03">从差异回到原行</h3><label>查看类别 <select value={filter} onChange={e=>{setPage(0);setFilter(e.target.value as CompareCategory|'all')}}><option value="all">全部类别</option>{categories.map(c=><option key={c} value={c}>{categoryLabels[c]}</option>)}</select></label></div>
    <p>全量共 {fmt(r.totalGroups)} 组，当前预览 {fmt(r.details.length)} 组。{r.truncated?'明细已截取，分类统计仍覆盖全部输入。':'筛选不会改变分类统计。'} 展开可查看所选字段的原值和文件行号。</p>
    <p role="status" className="p03-window" aria-live="polite">{groups.length?'当前筛选 '+groups.length+' 组，本页显示第 '+(start+1)+' 至 '+Math.min(start+12,groups.length)+' 组。':'当前筛选没有预览组。'}</p>
    {groups.length?groups.slice(start,start+12).map((g,i)=><GroupEvidence key={filter+'-'+(start+i)} idx={start+i} g={g} roles={roles} sources={r}/>):<p>本次预览范围内没有此类明细。</p>}
    {pages>1&&<nav className="p03-pagination" aria-label="差异分组翻页"><button type="button" className="btn btn-secondary btn-sm" disabled={!currentPage} onClick={()=>setPage(currentPage-1)}>上一页</button><span>{currentPage+1} / {pages}</span><button type="button" className="btn btn-secondary btn-sm" disabled={currentPage+1>=pages} onClick={()=>setPage(currentPage+1)}>下一页</button></nav>}
  </MaskedValues>
}