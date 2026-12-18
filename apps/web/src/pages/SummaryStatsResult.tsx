import {Modal} from '../components/ui/Modal';
import {DraftEvidenceView} from './StatsPinnedAsset';
import type {SourceCoord} from './statsSourceLookup';
import {WorkflowWhy,focusEvidence} from '../components/WorkflowWhy';
import {useMemo,useRef,useState} from 'react';
import {Link} from 'react-router-dom';
import {Badge} from '../components/ui/Badge';
import {Button} from '../components/ui/Button';
import {reasonNames,ruleLabel,statusText,valueText,type Snap,type Bucket,type EvidenceBookmark} from './summaryStatsModel';
const enc=encodeURIComponent;
export function SummaryStatsResult({s,root,bookmark=null}:{s:Snap;root:string;bookmark?:EvidenceBookmark|null}){
 const rowSummary=useRef<HTMLElement>(null);
 const r=s.result,unit=s.rule.mode==='ratio'?'%':s.rule.unit;
 const initialFilter=bookmark?.filter??'all',limit=15;
 const [page,setPage]=useState(()=>bookmark?Math.max(0,Math.floor(r.audit.filter(a=>initialFilter==='all'||a.included===(initialFilter==='in')).findIndex(a=>a.n===bookmark.n)/limit)):0);
 const [rowFilter,setFilter]=useState<string>(initialFilter),[opened,open]=useState(!!bookmark),[groups,showGroups]=useState(20);
 const [peek,setPeek]=useState<{asset:string;version:string;coord:SourceCoord}|null>(null);
 const byN=useMemo(()=>new Map(s.evidence.map(e=>[e.n,e])),[s]);
 const rows=r.audit.filter(a=>rowFilter==='all'||a.included===(rowFilter==='in'));
 const tallies=useMemo(()=>{const m=new Map<string,number>();for(const a of r.audit)if(!a.included)m.set(a.reason,(m.get(a.reason)??0)+1);return [...m]},[s]);
 const resultRows=r.groups.length?r.groups:[r.global];
 const max=Math.max(1,...resultRows.map(b=>Math.abs(Number(b.value)||0)));
 const numerator=(b:Bucket)=>s.rule.mode==='ratio'&&b.numerator!==null&&b.denominator!==null?<small>分子 {b.numerator} ÷ 分母 {b.denominator}（{s.rule.unit}）</small>:null;
 return <section className="p05-box" aria-labelledby="p05-out"><div className="p05-overline">02 / 结果</div><h2 id="p05-out" tabIndex={-1}>这份结果说明什么？</h2>
 <p><Badge tone={s.current&&s.status==='verified'?'success':'warning'}>{statusText(s)}</Badge> <span>未签认 · 未发布</span></p>
 {!s.current&&<p className="p05-warn">来源版本已变化或不可用。以下是当时保存的值，不是当前结论，不能复算或导出。</p>}
 <div className="p05-keycards"><div><span>全局{s.rule.mode==='count_distinct'?'去重':''}结果</span><strong data-testid="p05-global">{valueText(r.global,unit)}</strong>{numerator(r.global)}</div><div><span>本次纳入 / 输入</span><strong>{r.includedRows} / {r.inputRows} 行</strong><small>排除 {r.excludedRows} 行</small></div></div>
 {s.rule.mode==='count_distinct'&&<p>同一个键出现在不同组时，全局只计一次。各组去重数不能相加当作全局人数。</p>}
 <p><b>范围与口径：</b>{ruleLabel(s.rule,s.source.fields)}</p>
 <p>来源：「{s.source.assetName}」。{tallies.length?'排除原因：'+tallies.map(([k,v])=>(reasonNames[k]??k)+' '+v+' 行').join('；')+'。':'没有排除的记录。'}</p>
 <details><summary>查看来源版本和计算规则原文</summary><p>资产 {s.source.assetId}<br/>版本 {s.source.versionId}</p><p>{r.ruleText}</p>{s.createdAt&&<p>草稿创建：{s.createdAt}</p>}{s.verifiedAt&&<p>独立复算：{s.verifiedAt}</p>}</details>
 <WorkflowWhy flow="P05" projectRoot={root}
 finding={'本次 '+r.inputRows+' 行中纳入 '+r.includedRows+' 行，全局结果：'+valueText(r.global,unit)+'。'}
 impact={s.rule.mode==='count_distinct'?'跨组出现的同一键在全局只计一次，所以分组去重数不能相加当作总人数。':s.rule.mode==='ratio'?'按合计分子和分母算比率。分母为零时结果不适用，不是 0%。':s.rule.mode==='sum'?'只累计纳入范围内的有效数值，不能用缺失值补零。':'一条纳入的记录计一次；计行数本身不能证明有多少不同的人。'}
 limit={!s.current?'来源版本已变更或不可用，只解释当时保存的值。':s.status==='verified'?'已有独立复算回执，不等于业务签认或发布。':'这是未复算的草稿，不是签认结论。'}
 next={rows.length?'查看纳入与排除原因。只在文件、版本和物理行能核实时才定位原始记录。':'本筛选没有依据行；可检查期间、字段或筛选条件。'}
 evidenceLabel="定位本报告的逐行依据" onEvidence={r.audit.length?()=>focusEvidence(rowSummary.current):null}/>
 <h3>分组结果与全局对照</h3><p>图和表来自同一份结果。图条表示数值的绝对大小；以标注的正负值为准。空范围、缺失或分母为零不画成零。</p>
 <div data-testid="p05-chart" className="p05-chart" role="img" aria-label="分组数值图，准确数据见下方等价表格。">{resultRows.slice(0,12).map((b,i)=><div className="p05-bar-row" key={i} aria-hidden="true"><span>{b.key??'全局'}</span><div>{b.status==='ok'&&<i style={{width:(Math.min(100,Math.abs(Number(b.value)||0)/max*100))+'%'}}/>}</div><small>{valueText(b,unit)}</small></div>)}</div>
 {resultRows.length>12&&<p>图中仅展示前 12 组，表格可展开其余组。下载包含所有分组。</p>}
 <div className="p05-table-wrap" tabIndex={0} role="region" aria-label="统计等价表格，可横向滚动"><table data-testid="p05-table"><caption>分组与全局 · {unit}</caption><thead><tr><th scope="col">范围</th><th scope="col">结果</th><th scope="col">范围内行数</th><th scope="col">有效行数</th></tr></thead><tbody>{r.groups.slice(0,groups).map((b,i)=><tr key={i}><th scope="row">{b.key??'未分组'}</th><td>{valueText(b,unit)}{numerator(b)}</td><td>{b.scoped}</td><td>{b.included}</td></tr>)}</tbody><tfoot><tr><th scope="row">全局（单独计算）</th><td>{valueText(r.global,unit)}{numerator(r.global)}</td><td>{r.global.scoped}</td><td>{r.global.included}</td></tr></tfoot></table></div>
 {groups<r.groups.length&&<Button onClick={()=>showGroups(v=>v+50)}>展开更多分组（已显示 {groups}/{r.groups.length}）</Button>}
 <details className="p05-evidence" open={opened} data-testid="p05-lineage" onToggle={e=>open(e.currentTarget.open)}><summary ref={rowSummary} data-p06-target="P05">逐行查看：哪条记录能说明这一结果？</summary>{opened&&<>
 <label>显示范围 <select aria-label="依据行范围" value={rowFilter} onChange={e=>{setFilter(e.target.value);setPage(0)}}><option value="all">所有记录</option><option value="in">只看纳入</option><option value="out">只看排除</option></select></label>
 <p>共 {rows.length} 行。依据仅属于当时版本；从合并表回查时优先列出原月报坐标。技术标识不是依据本身。</p>
 {rows.slice(page*limit,(page+1)*limit).map(a=>{const e=byN.get(a.n);return <article data-testid="p05-evidence-row" className="p05-proof" key={a.n}><b>记录 {a.n} · {a.included?'纳入':'排除'}</b>　{a.group?'组别：'+a.group:'未分组或组别为空'}<p>{reasonNames[a.reason]??a.reason}</p>
 {e?.file&&e.kind!=='unavailable'&&e.physicalRow!==null?<><p>{e.kind==='monthly'?'原月报':'来源'}：{e.file} › {e.sheet??'CSV（无工作表）'} › 原始第 {e.physicalRow} 行</p><small>来源版本：{e.versionId}</small>{s.id?<Link id={'p08-return-record-'+a.n} state={{reportId:s.id,reportBookmark:{report:s.id,stamp:s.stamp,n:a.n,filter:rowFilter},summaryEvidence:{file:e.file,sheet:e.sheet,physicalRow:e.physicalRow}}} to={root+'/assets/'+enc(e.assetId)+'/statistics-source?evidenceVersion='+enc(e.versionId)}>查看对应版本</Link>:<Button size="sm" onClick={()=>{if(e.file&&e.physicalRow!==null)setPeek({asset:e.assetId,version:e.versionId,coord:{file:e.file,sheet:e.sheet,physicalRow:e.physicalRow}})}}>查看对应版本（保留试算）</Button>}</>:<p>缺少可核实的原始文件或行坐标，不能据此定位原始行。</p>}</article>})}
 {!rows.length&&<p>此筛选范围没有依据行。</p>}{rows.length>limit&&<div className="p05-actions"><Button disabled={!page} onClick={()=>setPage(x=>x-1)}>上一页</Button><span>{page+1} / {Math.ceil(rows.length/limit)}</span><Button disabled={(page+1)*limit>=rows.length} onClick={()=>setPage(x=>x+1)}>下一页</Button></div>}</>}</details>
 <Modal open={!!peek && !!s.projectId} title="核对原始版本" description="这是只读核对；关闭后返回刚才的试算，不会保存或修改报告。" onClose={()=>setPeek(null)} footer={<Button onClick={()=>setPeek(null)}>返回试算</Button>}>{peek&&s.projectId&&<DraftEvidenceView project={s.projectId} asset={peek.asset} version={peek.version} coord={peek.coord}/>}</Modal>
 </section>
}
