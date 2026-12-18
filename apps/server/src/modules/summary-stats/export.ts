import {quickCsvCell} from '../quality/quick-check.js';
import {quota,limit,type present} from './store.js';
type Snap=ReturnType<typeof present>;
const statuses:Record<string,string>={ok:'有效',empty_scope:'所选范围为空',no_valid_data:'没有有效数据',zero_denominator:'分母为零，不适用'};
const reasons:Record<string,string>={included:'纳入',blank_group:'组别为空',outside_period:'不在所选期间',missing_date:'日期为空',missing_value:'统计字段缺失',missing_pair:'分子或分母字段缺失'};
function csv(lines:(string|number)[][]){let n=3;const result=['\uFEFF'];for(const r of lines){const l=r.map(quickCsvCell).join(',')+'\r\n';n+=Buffer.byteLength(l);if(n>limit)return quota('完整导出超过 8 MiB，不提供截断文件。');result.push(l);}return result.join('');}
function escape(x:unknown){return String(x).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;').replaceAll("'","&#39;");}
export function download(s:Snap,format:'csv'|'details'|'summary'){
  const r=s.result,q=s.rule,globalCount=r.includedRows;
  const title=[['范围','组别','进入范围行数','纳入行数','结果','状态','分子','分母','单位','期间','来源版本','复核状态','全部输入行','全部纳入行','全部排除行','口径','缺失策略','字段及口径说明','排除明细计数']];
  const name=(k:string|undefined|null)=>k?s.source.fields.find(f=>f.key===k)?.name??k:'无';
  const period=q.period?name(q.period.dateKey)+'：'+q.period.from+' 至 '+q.period.to:'全部期间（不按日期筛选）';
  const meta='分组：'+name(q.groupKey)+'；统计字段：'+name(q.valueKey)+'；分母字段：'+name(q.denominatorKey)+'；'+(q.mode==='ratio'?'按纳入行分别合计后相除；百分比按两位小数舍入，不平均行比率。':q.mode==='count_distinct'?'按原文键精确匹配，各组与全范围分别去重，组内人数不可相加当作总人数。':q.mode==='sum'?'纳入金额逐行相加，不按相同金额去重。':'每个纳入记录计一行。');
  const state=s.status==='verified'?'已独立复算，未签认、未发布':'草稿，未复算、未签认、未发布';
  const missing=q.missing==='exclude'?'排除缺失值，保留原因':'缺失时中止';
  const counts=new Map<string,number>();for(const a of r.audit)if(!a.included)counts.set(a.reason,(counts.get(a.reason)??0)+1);
  const exclude=[...counts].map(([k,n])=>(reasons[k]??k)+'：'+n).join('；')||'无';
  const rows:(string|number)[][]=[...title];
  for(const [scope,b] of [['全局',r.global] as const,...r.groups.map(g=>['分组',g] as const)])rows.push([scope,b.key??'',b.scoped,b.included,b.value??'',statuses[b.status]??b.status,b.numerator??'',b.denominator??'',q.mode==='ratio'?'%':q.unit,period,s.source.versionId,state,r.inputRows,globalCount,r.excludedRows,r.ruleText,missing,meta,exclude]);
  if(format==='csv')return {ext:'csv',type:'text/csv; charset=utf-8',body:csv(rows)};
  if(format==='details'){
    const coord=new Map(s.evidence.map(e=>[e.n,e]));const lines:(string|number)[][]=[['版本记录号','组别','纳入','原因','来源文件','表页','物理行','来源版本','依据','统计版本','复核状态']];
    for(const a of r.audit){const e=coord.get(a.n);lines.push([a.n,a.group??'',a.included?'是':'否',reasons[a.reason]??a.reason,e?.file??'',e?.sheet??'',e?.physicalRow??'',e?.versionId??'',e?.kind==='monthly'?'月报合并回执':e?.kind==='original'?'源表原始行':'缺少依据',s.source.versionId,state]);}
    return {ext:'csv',type:'text/csv; charset=utf-8',body:csv(lines)};
  }
  const body='<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; base-uri \'none\'; form-action \'none\'"><title>数智清源 · 统计摘要</title><style>body{font:16px/1.65 system-ui,sans-serif;color:#172f34;max-width:56rem;margin:auto;padding:2rem}h1{line-height:1.2}table{border-collapse:collapse;width:100%}th,td{padding:.5rem;border-bottom:1px solid #bbcaca;text-align:left}th{background:#eef5f3}section{overflow:auto}small{overflow-wrap:anywhere}</style><main><p>数智清源 · 离线统计摘要</p><h1>'+escape(s.source.assetName)+'</h1><p>'+escape(state)+'</p><p>输入 '+r.inputRows+' 行，纳入 '+globalCount+' 行，排除 '+r.excludedRows+' 行。排除原因：'+escape(exclude)+'。</p><p>期间：'+escape(period)+'；单位：'+escape(q.mode==='ratio'?'%（分子、分母同单位：'+q.unit+'）':q.unit)+'。'+escape(meta)+' 缺失策略：'+escape(missing)+'。</p><p>'+escape(r.ruleText)+'</p><section><table><caption>全局和各组的等价汇总表</caption><thead><tr>'+rows[0]!.slice(0,8).map(x=>'<th scope="col">'+escape(x)+'</th>').join('')+'</tr></thead><tbody>'+rows.slice(1).map(rr=>'<tr>'+rr.slice(0,8).map(x=>'<td>'+escape(x)+'</td>').join('')+'</tr>').join('')+'</tbody></table></section><p>此文件仅含汇总，组名可能可识别；不含逐行原始值。请在原项目打开同一份报告，按记录号核对文件、表页和原始行。</p><small>来源版本 '+escape(s.source.versionId)+' · 报告 '+escape(s.id)+' · 保存时间 '+escape(s.createdAt)+' · 摘要 '+escape(s.stamp)+'</small></main></html>';
  if(Buffer.byteLength(body)>limit)return quota('完整摘要超过 8 MiB，未导出部分文件。');
  return {ext:'html',type:'text/html; charset=utf-8',body};
}
