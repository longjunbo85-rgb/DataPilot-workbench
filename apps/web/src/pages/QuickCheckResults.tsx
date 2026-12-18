import {WorkflowWhy,focusEvidence} from '../components/WorkflowWhy';
import {useRef,useState} from 'react';
import type {AssetField,QuickCheckReport} from '@datapilot/contracts';
import {Button} from '../components/ui/Button';
import {Badge} from '../components/ui/Badge';
import {exportLabel,ruleLabel,statusLabel,conclusion,type ExportKind} from '../lib/quickCheckView';

type Props={report:QuickCheckReport; fields:AssetField[]; locked:boolean; historical:boolean; onPreview:()=>void; onExport:(k:ExportKind)=>void; onRecheck:(()=>void)|null};
export function QuickCheckResults({report:r,fields,locked,historical,onPreview,onExport,onRecheck}:Props){
  const [page,setPage]=useState(0),rowHead=useRef<HTMLHeadingElement>(null);
  const fieldName=(s:string)=>fields.find(f=>f.stableKey===s)?.name??s;
  const entries=r.details.slice(page*12,page*12+12), pages=Math.max(1, Math.ceil(r.details.length/12));
  return <section className="p02-report" aria-labelledby="p02-report-title" data-testid="p02-report">
    <div className="p02-section-head"><div><p className="p02-kicker">02 / 检查结果</p>
      <h2 id="p02-report-title" tabIndex={-1}>{historical?'这是处理前的结果':conclusion(r)}</h2></div>
      <Badge tone={historical?'neutral':r.scope==='partial'||r.issueHits?'warning':'info'}>{historical?'历史批次':r.scope==='partial'?'部分检查':'扫描完成'}</Badge></div>
    <p className="p02-note">{r.scopeNote} 扫描 {r.rows} 行；命中规则 {r.issueHits} 次，涉及 {r.affectedRows} 行。一行可能命中不止一条规则。</p>
    <div className="p02-counts">
      <div><strong>{r.exactGroups}</strong><span>组完全重复</span></div><div><strong>{r.conflictGroups}</strong><span>组同号异值</span></div>
      <div><strong>{r.missingValues}</strong><span>处必填值缺失</span></div><div><strong>{r.missingKeys}</strong><span>处编号缺失</span></div>
    </div>
    <details className="p02-source"><summary>看这次检查了什么</summary><p>表格：{r.assetName}；数据源：{r.sourceName}。编号列：{fieldName(r.settings.keyField)}；必填列：{fieldName(r.settings.requiredField)}；一行代表{r.settings.rowMeaning==='person'?'一人（一个编号一行）':'一次记录（允许相同编号）'}。</p>
    <ul>{r.files.map((f,i)=><li key={i}>{f.file}{f.sheet?' · '+f.sheet:' · CSV'}</li>)}</ul></details>
    <WorkflowWhy flow="P02" projectRoot={'/projects/'+encodeURIComponent(r.projectId)}
      finding={'本次检查 '+r.rows+' 行，命中所选规则 '+r.issueHits+' 次，涉及 '+r.affectedRows+' 行。'}
      impact={r.affectedRows?'命中项提示哪些记录需要核实，不等于这些记录都应删除。':'没有命中不证明全部数据正确。'}
      limit={historical?'这是处理前的记录，不能代表新版本的复检结果。':r.scope==='partial'?'本次只检查部分范围，不能外推整表。':'只检查所选版本、编号和必填列；未读取文档作为判定依据。'}
      next={entries.length?'展开一条问题记录，对照表页、原始行和当时的值。':historical?'如需判断新版本，请先对新版本复检。':'复核规则与范围；本页没有可以定位的问题原行。'}
      evidenceLabel="定位本次检查的原始行" onEvidence={entries.length?()=>focusEvidence(rowHead.current):null}/>
    <h3 ref={rowHead} tabIndex={-1} data-p06-target="P02">需要核实的原始行</h3>
    <p className="p02-note">查看原行不会改变数据，也不代表问题已处理。{r.detailsTruncated?'共有 '+r.detailTotal+' 条明细，本页最多提供前 '+r.detailLimit+' 条。':'可查明细 '+r.detailTotal+' 条。'}</p>
    {entries.length>0?<ul className="p02-rows">{entries.map((d,i)=><li key={page*12+i}><details>
      <summary><span className="p02-rule">{ruleLabel[d.rule]}</span><span>{d.file}{d.sheet?' / '+d.sheet:''} · 原始第 {d.sourceRow} 行</span><span className="p02-detail-status">{statusLabel[d.status]}</span></summary>
      <div className="p02-raw"><p>{d.message}</p><p>来源：{d.file} · {d.sheet||'CSV'} · 原始第 {d.sourceRow} 行。检查列：{d.fieldKey?fieldName(d.fieldKey):'整行'}。</p><dl>{Object.entries(d.raw).map(([k,v])=><div key={k}><dt>{fieldName(k)}</dt><dd>{v===''||v==null?<em>空值</em>:v}</dd></div>)}</dl></div>
    </details></li>)}</ul>:<p className="p02-note">{r.scope==='partial'?'已检查范围没有可展示明细；未检查的部分仍未知。':r.rows===0?'没有数据行，因此没有明细。':'本次规则没有返回问题明细。'}</p>}
    {pages>1&&<div className="p02-actions"><Button size="sm" disabled={page===0} onClick={()=>setPage(n=>n-1)}>上一页</Button><span>{page+1} / {pages}</span><Button size="sm" disabled={page+1>=pages} onClick={()=>setPage(n=>n+1)}>下一页</Button></div>}
    <div className="p02-output"><h3>处理与交付</h3><p>{historical?'此结果不证明新版本已复检。':r.canClean?'可先预览会去掉哪几行。编号冲突不自动删除，空金额不补零。':r.blockedReason||'没有可自动去掉的完全重复副本。请核实其余记录。'}</p>
    <div className="p02-actions">
      {!historical&&r.canClean&&<Button variant="primary" data-testid="p02-preview" disabled={locked} onClick={onPreview}>预览去掉重复副本</Button>}
      <Button variant={historical?'primary':'secondary'} data-testid="p02-recheck" disabled={locked||!onRecheck} onClick={()=>onRecheck?.()}>检查新版本</Button>
      <Button data-testid="p02-issues" disabled={locked||historical} onClick={()=>onExport('issues')}>{exportLabel.issues}</Button>
      <Button data-testid="p02-copy" disabled={locked||historical||!r.canExportCopy} onClick={()=>onExport('copy')}>{exportLabel.copy}</Button>
      <Button data-testid="p02-summary" disabled={locked||historical} onClick={()=>onExport('summary')}>{exportLabel.summary}</Button>
    </div>{!r.canExportCopy&&!historical&&<p className="p02-note">生成新版本后才能复检；只有按新版本检查后，才可保存处理后副本。</p>}</div>
  </section>;
}