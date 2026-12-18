import type {RepaymentBasisState,RepaymentPoint,RepaymentReportFile,RepaymentSeries,RepaymentValueState} from '@datapilot/contracts';
import {invalid,object,stale} from '../etl/engine.js';
import type {EtlDeps} from '../etl/service.js';
import {hashOf,repaymentSeries} from './service.js';

export const esc=(value:string|number|null)=>String(value??'—').replace(/[&<>"']/g,
  x=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[x]!));
const valLabel:Record<RepaymentValueState,string>={verified:'两路一致',incomplete:'覆盖不完整 · 不给出比率',
  'undefined-ratio':'分母为零 · 不给出比率','missing-group':'该分组不在期间内'};
const basisLabel:Record<RepaymentBasisState,string>={aligned:'签认版本一致，仍为历史回执',drift:'依据已变 · 历史回执',
  unavailable:'当前来源不可用 · 历史回执',archived:'项目已归档 · 历史回执'};
const money=(s:string|null|undefined)=>s==null?'—':esc(s)+' 元';
const pct=(s:string|null|undefined)=>s==null?'—':esc(s)+'%';
const keyOf=(s:string|null)=>s===null?'全体':s===''?'空值分组':s;
export const line=(label:string,value:string|number|null)=>'<dt>'+esc(label)+'</dt><dd>'+esc(value)+'</dd>';
function tableRow(p:RepaymentPoint){
  const v=p.value,ref=p.reference;
  return '<tr><th scope="row">'+esc(p.asOf)+'</th><td>'+money(v?.contractYuan)+'</td><td>'+money(v?.receiptYuan)+
    '</td><td>'+pct(v?.percent)+'</td><td>'+pct(ref?.percent)+'</td><td>'+esc(valLabel[p.valueState])+
    '<br>'+esc(basisLabel[p.basis])+'</td><td><a href="#e-'+esc(p.ref.receiptId)+'">原回执</a></td></tr>';
}
function pointProof(p:RepaymentPoint){
  const r=p.ref, x=p.reference;
  return '<section id="e-'+esc(r.receiptId)+'"><h3>'+esc(p.asOf)+' · '+esc(p.name)+'</h3><p>'+esc(p.basisReason??basisLabel[p.basis])+
    '</p><dl>'+line('原定义',r.definitionId)+line('定义 SHA-256',r.definitionHash)+line('原回执',r.receiptId)+
    line('回执 SHA-256',r.receiptHash)+line('核验内容 SHA-256',r.fingerprint)+line('原审计事件',p.auditId)+line('原留档时间（UTC）',p.recordedAt)+
    line('独立复算合同额 / 净到账 / 比率',(x?.contractYuan??'—')+' 元 / '+(x?.receiptYuan??'—')+' 元 / '+
      (x?.percent==null?'—':x.percent+'%'))+
    line('期间外合同 / 期间外流水 / 不属于本期合同的流水',
      [p.excluded.contracts,p.excluded.receiptsOutOfPeriod,p.excluded.receiptsOutsideCohort].join(' / '))+'</dl></section>';
}
export function printableReport(s:RepaymentSeries) {
  const c=s.cohort;
  const pins=([
    ['合同',c.source.left,[c.query.contractKey,c.query.contractAmount,c.query.contractDate,...(c.query.group?[c.query.group]:[])]],
    ['到账流水',c.source.right,[c.query.receiptKey,c.query.receiptId,c.query.receiptAmount,c.query.receiptDate]]
  ] as const).map(([label,v,fields])=>'<section><h3>'+label+'</h3><dl>'+line('资产',v.assetId)+line('封存版本',v.versionId)+
    line('内容 SHA-256',v.contentHash)+line('结构 SHA-256',v.schemaHash)+line('坐标 SHA-256',v.coordinateHash)+
    line('文件范围',v.scannedRows+' 行 / '+v.acceptedParts+' 分片')+line('字段 / 签认版 / 签认编号',
      fields.map(f=>f.key+' v'+f.revision+' '+f.knowledgeId).join('；'))+'</dl></section>').join('');
  return '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'+
    '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; base-uri \'none\'; form-action \'none\'">'+
    '<title>数智清源 · 累计回款分析</title><style>'+
    'html{font:15px/1.62 system-ui,sans-serif;color:#152c29;background:#f3f6f6}body{max-width:1000px;margin:0 auto;padding:4vw}'+
    'header,section{background:white;border:1px solid #dce7e4;border-radius:10px;padding:1rem 1.3rem;margin:0 0 1rem}'+
    'h1,h2,h3,p{margin:.3rem 0 .7rem}small{letter-spacing:.08em;color:#155d57}td,th{padding:.55rem;text-align:left;vertical-align:top;border-bottom:1px solid #dce7e4}'+
    'table{border-collapse:collapse;width:100%;font-size:.94rem;font-variant-numeric:tabular-nums}.table{overflow:auto}'+
    'dl{display:grid;grid-template-columns:minmax(120px,1fr) 3fr;gap:.15rem .8rem;margin:0}dd{margin:0;overflow-wrap:anywhere}a{color:#155d57}'+
    '@media print{html{background:white}body{margin:0;padding:0}section{break-inside:avoid}}@media(max-width:560px){dl{display:block}dd{margin:0 0 .6rem}}'+
    '</style><body><header><small>数智清源 DataPilot · 回执分析 · 仅供本地查证</small><h1>累计回款分析</h1>'+
    '<p>范围：'+esc(keyOf(s.group))+'。统一起始日 '+esc(c.from)+'，截至各期末（上海自然日，含首尾）。</p>'+
    '<p>这是已经留档的历史比较，不代表现在重新核验、签认或发布。不同截止日不可相加。未核验、缺失及零分母不补作零。'+
    '报告不含逐行原值、原 SQL、文档正文、凭据或外部链接。</p></header>'+
    '<section><h2>期间结果</h2><div class="table"><table><thead><tr><th scope="col">截止日</th><th scope="col">合同额</th>'+
    '<th scope="col">净到账</th><th scope="col">回款率</th><th scope="col">独立比率</th><th scope="col">覆盖 / 来源状态</th>'+
    '<th scope="col">依据</th></tr></thead><tbody>'+s.points.map(tableRow).join('')+'</tbody></table></div></section>'+
    '<section><h2>比较口径</h2><dl>'+line('项目编号',s.projectId)+line('视图 SHA-256',s.viewHash)+line('口径族 SHA-256',c.sha256)+
    line('规则',c.rule)+line('分组字段',c.groupField??'未分组')+
    line('无流水策略',c.noReceipts==='missing'?'保留缺失':'已确认无流水计零')+
    line('关系编号 / 签认校验',c.relationId+' / '+c.relationshipHash)+line('关系确认时间（UTC）',c.confirmedAt)+'</dl></section>'+
    pins+'<section><h2>回执身份与独立复算</h2><p>编号和哈希用于回到本项目原版本。哈希是完整性校验，不是数字签名。</p></section>'+
    s.points.map(pointProof).join('')+'</body></html>\n';
}

export function repaymentReport(d:EtlDeps,p:string,raw:unknown):RepaymentReportFile{
  const input=object(raw,['series','viewHash','format']),expected=hashOf(input.viewHash),{format}=input;
  if(format!=='json'&&format!=='html')invalid('仅支持 JSON 和可打印离线 HTML。');
  const current=repaymentSeries(d,p,input.series);
  if(current.viewHash!==expected)stale('该页面的来源状态或选择已变化。请重新打开分析，再导出。未生成替代报告。');
  const fileName='DataPilot-累计回款分析-'+expected.slice(0,12)+'.'+format;
  // Group choices are navigation metadata, not part of the selected scope.
  const {groups:_choices,groupCount:_count,...selected}=current;
  return {version:1,projectId:p,viewHash:expected,format,fileName,
    contentType:format==='json'?'application/json':'text/html',
    body:format==='json'?JSON.stringify(selected,null,2)+'\n':printableReport(current)};
}
