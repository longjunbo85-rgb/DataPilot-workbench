import type {RepaymentReportFile,TripleRepaymentReport,TripleRepaymentValue} from '@datapilot/contracts';
import {invalid,object,stale} from '../etl/engine.js';
import type {EtlDeps} from '../etl/service.js';
import {esc,line} from './report.js';
import {hashOf} from './service.js';
import {tripleSeries} from './triple.js';

const roleName={subjects:'主体',contracts:'合同',receipts:'回款'};
const basisName={aligned:'绑定相符（历史）',drift:'绑定已变（历史）',unavailable:'当前来源不可用（历史）',archived:'归档项目（历史）'};
const cell=(v:string|null)=>'<td>'+esc(v)+'</td>';
const percent=(v:TripleRepaymentValue|null)=>v?.percent==null?null:v.percent+'%';
function printable(s:TripleRepaymentReport){
  const c=s.cohort,headers=['截止日','合同额（元）','回款额（元）','主路径比率','独立比率','绑定和口径'];
  const rows=s.points.map(p=>{
    const x=p.value,y=p.reference,why=p.valueState==='undefined-ratio'?' · 分母为零，不出比率':
      p.valueState==='missing-subject'?' · 当期无此主体':'';
    return '<tr><th scope="row">'+esc(p.asOf)+'</th>'+cell(x?.contractYuan??null)+cell(x?.receiptYuan??null)+
      cell(percent(x))+cell(percent(y))+cell(basisName[p.basis]+why+(p.supersededRevision?' · 旧修订':'')+' · v'+p.ref.revision)+'</tr>';
  }).join('');
  const sources=c.sources.map(a=>'<section><h3>'+roleName[a.role]+'</h3><dl>'+
    line('资产与数据源',a.assetId+' / '+a.sourceId)+line('封存版本',a.versionId)+line('内容 SHA-256',a.contentHash)+
    line('结构 SHA-256',a.schemaHash)+line('坐标 SHA-256',a.coordinateHash)+
    line('输入范围',a.scannedRows+' 行 / '+a.acceptedParts+' 分片')+
    line('字段及签认',a.fields.map(f=>f.fieldKey+' v'+f.revision+' '+f.knowledgeId).join('；'))+'</dl></section>').join('');
  const ledger=(x:TripleRepaymentValue|null)=>x?x.contracts+' 份合同 · '+x.contractYuan+' 元；'+
    x.receipts+' 笔回款 · '+x.receiptYuan+' 元；'+(percent(x)??'不出比率'):'无所选主体';
  const originals=s.points.map(p=>'<section><h3>'+esc(p.asOf)+' · '+esc(p.name)+'</h3><p>'+
    esc(p.basisReason??basisName[p.basis])+'</p><dl>'+line('主路径（SQLite）',ledger(p.value))+line('独立台账（TypeScript）',ledger(p.reference))+
    line('定义编号 / 修订',p.ref.definitionId+' / v'+p.ref.revision)+line('定义 SHA-256',p.ref.definitionHash)+
    line('原回执',p.ref.receiptId)+line('原核验 SHA-256',p.ref.fingerprint)+line('原证据身份 SHA-256',p.ref.evidenceHash)+
    line('原审计事件',p.auditId)+line('留档（UTC）',p.recordedAt)+'</dl></section>').join('');
  return '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'+
    '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; base-uri \'none\'; form-action \'none\'">'+
    '<title>数智清源 · 三表累计回款分析</title><style>'+
    'html{font:15px/1.62 system-ui,sans-serif;color:#152c29;background:#f3f6f6}body{max-width:1000px;margin:0 auto;padding:4vw}'+
    'header,section{background:white;border:1px solid #dce7e4;border-radius:10px;padding:1rem 1.3rem;margin:0 0 1rem}'+
    'h1,h2,h3,p{margin:.3rem 0 .7rem}small{letter-spacing:.08em;color:#155d57}td,th{padding:.55rem;text-align:left;vertical-align:top;border-bottom:1px solid #dce7e4}'+
    'table{border-collapse:collapse;width:100%;font-size:.94rem;font-variant-numeric:tabular-nums}.table{overflow:auto}'+
    'dl{display:grid;grid-template-columns:minmax(120px,1fr) 3fr;gap:.15rem .8rem;margin:0}dd{margin:0;overflow-wrap:anywhere}'+
    '@media print{html{background:white}body{margin:0;padding:0}section{break-inside:avoid}}@media(max-width:560px){dl{display:block}dd{margin:0 0 .6rem}}'+
    '</style><body><header><small>数智清源 DataPilot · 三表历史核验 · 仅供查证</small><h1>三表累计回款分析</h1><p>主体：'+esc(s.subjectId)+
    '。统一从 '+esc(c.from)+' 起算（上海自然日，含首尾）。这是每个期末的累计数，不可相加。</p>'+
    '<p>不读取或推断参与行，不计算新结果，不表示重新核验、业务签认或发布。报告不含其他主体、SQL、文件正文或凭据。</p></header>'+
    '<section><h2>期间结果</h2><div class="table"><table><thead><tr>'+headers.map(n=>'<th scope="col">'+n+'</th>').join('')+
    '</tr></thead><tbody>'+rows+'</tbody></table></div></section>'+
    '<section><h2>封存口径与输入来源</h2><dl>'+line('项目编号',s.projectId)+line('分析视图 SHA-256',s.viewHash)+
    line('口径族 SHA-256',c.sha256)+line('生效规则',c.query.status==='all-effective'?'原口径确认全部为生效合同':
      c.query.status.field+' = '+c.query.status.activeValue)+line('关系及签认摘要',
      c.query.relationshipIds.map((id,i)=>id+' / '+c.relationshipHashes[i]).join('；'))+
    line('金额 / 比率单位','元 / %')+line('精度','整数分合计；百分比两位、半分位远离零；零分母为无值')+
    line('路径',c.mainAlgorithm+' / '+c.referenceAlgorithm)+'</dl>'+
    '<p>这些是原回执所引用的封存版本与字段，不是该主体逐条参与的凭证。原三表一致回执没有逐行坐标。</p></section>'+
    sources+'<section><h2>结果、独立台账与原回执</h2><p>编号和摘要可在原项目核对，哈希用于完整性检查而非数字签名。</p></section>'+
    originals+'</body></html>\n';
}
export function tripleReport(d:EtlDeps,p:string,raw:unknown):RepaymentReportFile{
  const q=object(raw,['series','viewHash','format']),expected=hashOf(q.viewHash),{format}=q;
  if(format!=='json'&&format!=='html')invalid('仅支持 JSON 和可打印离线 HTML。');
  const current=tripleSeries(d,p,q.series);
  if(current.subjectId===null)invalid('先明确选择所需主体，不能导出所有主体。');
  if(current.viewHash!==expected)stale('当前视图的回执、签认或定义状态已变化。请重新打开原回执后再导出。');
  const {subjects:_choices,subjectCount:_count,...selected}=current;
  return {version:1,projectId:p,viewHash:expected,format,
    fileName:'DataPilot-三表回款分析-'+expected.slice(0,12)+'.'+format,
    contentType:format==='json'?'application/json':'text/html',
    body:format==='json'?JSON.stringify(selected,null,2)+'\n':printable(selected)};
}
