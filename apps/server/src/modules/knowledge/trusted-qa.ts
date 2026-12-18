import type {
  ProjectImpactSource,TrustedEvidenceTarget,TrustedQaEntry,TrustedQaReference,TrustedQaResult,TrustedQaStatement,
  TrustedQaValue,TrustedRepairDetail,TrustedRepairRef
} from '@datapilot/contracts';
import { identifier,invalid,object,stale } from '../etl/engine.js';
import type { EtlDeps } from '../etl/service.js';
import { openGroupReceipt } from '../group-metrics/store.js';
import { snapshot } from '../metric-registry/store.js';
import { findPairDefinition,readReceipt } from '../metrics/pair-archive.js';
import { findRatioDefinition,readRatioReceipt } from '../pair-ratio/store.js';
import type { DocumentLibrary } from './documents-store.js';
import { resolveMetricEvidence } from './metric-evidence.js';
import { projectImpact } from './project-impact.js';
import { parseRepairRef,readTrustedRepair,trustedQaProject,trustedRepairCoordinates } from './trusted-qa-repairs.js';

type Statement=TrustedQaStatement;
type Ref=TrustedQaReference;
type Value=TrustedQaValue;
const entries:TrustedQaEntry[]=['explain','definition','difference','impact'];
const kinds=['group','pair','ratio','triple'] as const;
const sourceText=(s:string)=>Array.from(s.replace(/[\p{Cc}\p{Cf}]/gu,' ')).slice(0,80).join('');
const statement=(kind:Statement['kind'],text:string,values:Value[]=[],references:Ref[]=[]):Statement=>({kind,text,values,references});
const missing=(why:string):Statement=>statement('missing','当前没有足够证据。'+why);
const value=(basis:Ref,field:string,label:string,v:string|number,unit:Value['unit']):Value=>({basis,field,label,value:String(v),unit});
const digest=(v:unknown)=>{
  if(typeof v!=='string'||!/^[a-f0-9]{64}$/.test(v))invalid('需要原回执的完整 SHA-256。');
  return v;
};
function parseTarget(raw:unknown):TrustedEvidenceTarget{
  const v=object(raw,['kind','origin','definitionId','receiptId','fingerprint','definitionHash','revision']);
  const kind=kinds.find(k=>k===v.kind);
  if(!kind)invalid('请选择当前项目里的已保存定义或回执。');
  if(v.origin==='receipt'){
    object(raw,['kind','origin','definitionId','receiptId','fingerprint']);
    return {kind,origin:v.origin,definitionId:identifier(v.definitionId),receiptId:identifier(v.receiptId),fingerprint:digest(v.fingerprint)};
  }
  if(v.origin==='definition'){
    object(raw,['kind','origin','definitionId','definitionHash','revision']);
    const revision=v.revision;
    if(kind==='pair'||kind==='ratio'){
      if(revision!==null)invalid('该不可变口径没有修订号。');
    }else if(typeof revision!=='number'||!Number.isSafeInteger(revision)||revision<1||revision>1e6)invalid('需要准确的定义修订号。');
    return {kind,origin:v.origin,definitionId:identifier(v.definitionId),definitionHash:digest(v.definitionHash),
      revision:revision as number|null};
  }
  return invalid('可信问答只读已有证据，不能执行试算。');
}
function parse(raw:unknown){
  const r=object(raw,['entry','question','target','subjectId','repair','impact']);
  const entry=entries.find(x=>x===r.entry);
  if(!entry)invalid('请选择解释数字、查口径、找差异或看影响。');
  const {question,subjectId}=r;
  if(question!==undefined&&(typeof question!=='string'||question.length>500||Buffer.from(question).toString()!==question||
    /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(question)))invalid('问题仅支持 500 字以内的单行普通文本。');
  if(subjectId!==undefined&&(typeof subjectId!=='string'||!subjectId.trim()||Buffer.byteLength(subjectId)>160||
    Buffer.from(subjectId).toString()!==subjectId||/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(subjectId)))invalid('需要准确的主体或分组键。');
  if(entry==='impact'?(r.target!==undefined||r.repair!==undefined||r.subjectId!==undefined):
    (r.impact!==undefined||r.repair!==undefined&&r.target!==undefined))invalid('不同入口不能混用资料。请选择唯一的原始证据。');
  return {entry,question:question as string|undefined,subjectId:subjectId as string|undefined,
    target:r.target===undefined?undefined:parseTarget(r.target),repair:r.repair===undefined?undefined:parseRepairRef(r.repair),impact:r.impact};
}
const receiptBasis=(t:TrustedEvidenceTarget):Ref=>({type:'evidence',target:t});
const repairBasis=(ref:TrustedRepairRef,side:'before'|'after'|'detail'):Ref=>({type:'repair',...ref,side});

function pairedAnswer(t:TrustedRepairDetail,entry:TrustedQaEntry,subjectId?:string){
  const {reference:ref}=t,base=repairBasis(ref,'detail');
  const refs:Ref[]=[base,...t.relationships.map(reference=>({type:'search' as const,reference}))];
  const scope=statement('fact','这份原证据在同一封存输入上实际执行了明细错例与合同粒度复算。'+
    '期间 '+t.from+' 至 '+t.asOf+'（上海自然日，含首尾）。它解释当时结果，不替代当前口径。',[],refs);
  if(entry==='definition')return {found:true,statements:[scope,statement('fact',
    '按合同编号把期间内的到账流水先汇总到合同，再回到主体。多笔到账不让同一合同多计；不同合同即使金额相同也分别保留。',[],refs)],
    ...trustedRepairCoordinates([])};
  const i=subjectId===undefined?-1:t.subjects.findIndex(x=>x.subjectId===subjectId);
  if(i<0)return {found:false,statements:[missing(subjectId===undefined?'先选择证据中的确切主体编号。':'这份证据没有所选主体，未以相近主体替代。')],
    ...trustedRepairCoordinates([])};
  const s=t.subjects[i]!,prefix='/subjects/'+i,b=repairBasis(ref,'before'),a=repairBasis(ref,'after');
  const parts=[value(b,prefix+'/before/contractAmount','明细错例合同额',s.before.contractAmount,'元'),
    value(base,prefix+'/extraAmount','重复计入金额',s.extraAmount,'元'),
    value(a,prefix+'/after/contractAmount','合同粒度合同额',s.after.contractAmount,'元')];
  const eq=s.before.contractAmount+' − '+s.extraAmount+' = '+s.after.contractAmount+' 元。';
  const out=[scope,statement('fact','主体 '+sourceText(s.subjectId)+'：'+eq,parts,[b,base,a])];
  const all=s.contracts.map((row,j)=>({row,j})).sort((x,y)=>y.row.extraCopies-x.row.extraCopies||x.j-y.j);
  for(const {row:c,j} of all.slice(0,10)){
    const path=prefix+'/contracts/'+j;
    const values=[value(base,path+'/contractAmount','原合同金额',c.contractAmount,'元'),
      value(base,path+'/receiptCount','期间到账明细',c.receiptCount,'笔')];
    if(c.extraCopies>0)values.push(value(base,path+'/extraCopies','多计次数',c.extraCopies,'项'),
      value(base,path+'/extraAmount','重复金额',c.extraAmount,'元'));
    const msg=c.extraCopies?
      '合同 '+sourceText(c.id)+' 原额 '+c.contractAmount+' 元；'+c.receiptCount+' 笔到账使它多计 '+c.extraCopies+
        ' 次（'+c.extraAmount+' 元）。纠正后本金只保留一次。':
      '合同 '+sourceText(c.id)+' 的 '+c.contractAmount+' 元仍参与合同额，'+(c.receiptCount?'没有重复计入。':'期间无这份合同的到账明细。');
    out.push(statement('fact',msg,values,refs));
  }
  if(all.length>10)out.push(statement('suggestion','这里只列部分合同；可在原纠偏证据中查看完整已留档项目。',[],[base]));
  out.push(statement('suggestion','可以先对照签认关系和封存行；如需验证现在的结果，回到指标页手动试算。',[],refs));
  return {found:true,statements:out,...trustedRepairCoordinates([s])};
}

type FoundNumbers={values:Value[];reason?:string};
const unavailable=(reason:string):FoundNumbers=>({values:[],reason});
function numbers(d:EtlDeps,p:string,t:Extract<TrustedEvidenceTarget,{origin:'receipt'}>,entry:TrustedQaEntry,subject?:string):FoundNumbers{
  const {definitionId:id,receiptId:rid,fingerprint}=t,ref=receiptBasis(t),wantDifference=entry==='difference';
  const v=(path:string,label:string,nullable:string|number|null,unit:Value['unit'])=>
    nullable===null?[]:[value(ref,path,label,nullable,unit)];
  if(t.kind==='ratio'){
    const x=readRatioReceipt(d,findRatioDefinition(d,p,id),rid),r=x.report;
    if(x.summary.fingerprint!==fingerprint)stale('原比率回执指纹已变化。');
    if(wantDifference)return unavailable('该回执保存两路独立结果，但没有配对的实际明细错例；不能据此补出另一笔金额。');
    const i=subject===undefined?-1:r.groups.findIndex(a=>a.key===subject);
    if(subject!==undefined&&i<0)return unavailable('比率回执没有所选分组。');
    const row=i<0?r.total:r.groups[i]!,path=i<0?'/total':'/groups/'+i;
    if(!row.coverageComplete)return unavailable('原回执显示金额覆盖不完整，不能给出可用比率。');
    return {values:[...v(path+'/percent','原回执回款率',row.percent,'%'),...v(path+'/contractYuan','合同额',row.contractYuan,'元'),
      ...v(path+'/receiptYuan','回款额',row.receiptYuan,'元')]};
  }
  if(t.kind==='pair'){
    const x=readReceipt(d,findPairDefinition(d,p,id),rid),r=x.report;
    if(x.summary.fingerprint!==fingerprint)stale('原双表回执指纹已变化。');
    if(wantDifference)return {values:v('/differences','原回执主路径与独立台账差异',r.differences,'项')};
    const i=subject===undefined?-1:r.rows.findIndex(a=>a.key===subject);
    if(subject!==undefined&&i<0)return unavailable('双表回执没有所选主体。');
    return i<0?{values:v('/totals/sumYuan','总金额',r.totals.sumYuan,'元')}:
      {values:[...v('/rows/'+i+'/sumYuan','原回执主体金额',r.rows[i]!.sumYuan,'元'),
        ...v('/rows/'+i+'/count','原回执明细笔数',r.rows[i]!.count,'笔')]};
  }
  if(t.kind==='group'){
    const x=openGroupReceipt(d.db,p,id,rid),r=x.report;
    if(x.fingerprint!==fingerprint)stale('原单表回执指纹已变化。');
    if(wantDifference)return {values:v('/differences','原回执两路分组差异',r.differences,'项')};
    if(subject===undefined)return {values:v('/source/inputRows','封存输入行数',r.source.inputRows,'行')};
    const i=r.rows.findIndex(a=>a.key===subject);
    if(i<0)return unavailable('分组回执没有所选分组键。');
    const row=r.rows[i]!,path='/rows/'+i;
    return {values:[...v(path+'/count','分组记录数',row.count,'行'),...v(path+'/sumYuan','分组金额',row.sumYuan,'元'),
      ...v(path+'/ratio/percent','合计比率',row.ratio?.percent??null,'%')]};
  }
  const x=snapshot(d.db,p,id,rid),r=x.report;
  if(x.fingerprint!==fingerprint)stale('原三表回执指纹已变化。');
  if(wantDifference)return r.status==='blocked'?unavailable('原三表核验被阻断，没有有效可对照的结果。'):
    {values:v('/differenceCount','原回执主路径与独立复算差异',r.differenceCount,'项')};
  if(r.status!=='matched')return unavailable('选中的是非一致或教学回执，不能当成核验后的金额。已实际配对纠偏时可选对应的纠偏证据。');
  if(subject===undefined)return unavailable('先选择原回执中的确切主体编号。');
  const i=r.rows.findIndex(a=>a.subjectId===subject);
  if(i<0)return unavailable('三表回执没有所选主体。');
  const row=r.rows[i]!,path='/rows/'+i;
  return {values:[...v(path+'/contractAmount','合同金额',row.contractAmount,'元'),
    ...v(path+'/receiptAmount','回款金额',row.receiptAmount,'元'),...v(path+'/ratePct','合同粒度回款率',row.ratePct,'%')]};
}

export function trustedAnswer(d:EtlDeps,lib:DocumentLibrary,p:string,raw:unknown):TrustedQaResult {
  const q=parse(raw);
  trustedQaProject(d,p);
  const finish=(title:string,state:TrustedQaResult['state'],statements:Statement[],coordinates:TrustedQaResult['coordinates']=[],
    coordinatesLimited=false):TrustedQaResult=>({projectId:p,entry:q.entry,state,title,statements,coordinates,coordinatesLimited,
      models:false,usedForExecution:false,checkedAt:new Date().toISOString()});
  if(q.entry==='impact'){
    if(q.impact===undefined)return finish('看影响','missing',[missing('请选择确切字段、签认关系或资料版本。')]);
    const impact=projectImpact(d,lib,p,{source:q.impact});
    const source=impact.source.source??q.impact as ProjectImpactSource,ref:Ref={type:'impact',source};
    if(!impact.items.length)return finish('看影响','missing',[
      missing(impact.coverage.limited?'本次只核对部分来源，没有确认相关指标。':'没有确认到使用所选来源的指标，未把相似口径认成依赖。')]);
    const items=impact.items.slice(0,16).map(x=>{
      const m=x.metric;
      const detail:Ref=m.kind==='history'?ref:receiptBasis({origin:'definition',kind:m.kind,definitionId:m.id,
        definitionHash:m.definitionHash,revision:m.revision});
      return statement('fact',sourceText(m.name)+' · '+x.reason,[],[ref,detail]);
    });
    if(impact.coverage.limited||impact.items.length>16)items.push(statement('suggestion','本次仅核对或展示部分来源，请打开影响列表。',[],[ref]));
    return finish('看影响','verified',items);
  }
  if(q.repair){
    const proof=readTrustedRepair(d,p,q.repair),result=pairedAnswer(proof,q.entry,q.subjectId);
    return finish('原始纠偏证据',result.found?'historical':'missing',result.statements,result.coordinates,result.coordinatesLimited);
  }
  if(!q.target)return finish('需要原始依据','missing',[
    missing('请选择原定义、已保存回执，或在指标页明确运行并留档的纠偏证据。'),
    ...(q.question?[statement('assumption','问句中的金额不作为事实，不会自动试算或补出缺少的错例。')]:[])
  ]);
  const evidence=resolveMetricEvidence(d,lib,p,{target:q.target}),pinned=receiptBasis(q.target);
  const refs:Ref[]=[pinned,...evidence.links.map(l=>({type:'search' as const,reference:{type:'document' as const,...l.document}}))];
  if(q.entry==='definition'){
    const state=evidence.state==='current'?'verified':'historical';
    return finish('查口径',state,[statement('fact',evidence.rule+' 期间：'+evidence.summary.period+
      ' 单位：'+evidence.summary.unit+'。'+(state==='historical'?'请按当时版本理解这份原依据。':''),[],refs),
      statement('suggestion','查看原定义、业务签认及资料；文档不是执行授权。',[],refs)]);
  }
  if(q.target.origin!=='receipt')return finish('需要已保存回执','missing',[missing('选中的是口径定义，不是已经核验的数值。')]);
  const n=numbers(d,p,q.target,q.entry,q.subjectId);
  if(!n.values.length)return finish('没有可引用数字','missing',[missing(n.reason??'原回执没有可用数值，不补零。')]);
  return finish(q.entry==='difference'?'原回执差异':'原回执数字','historical',[
    statement('fact','展示原保存回执当时的值；未重新计算。',n.values,[pinned]),
    statement('suggestion','可打开原回执查看字段、来源版本和两路复算。',[],refs)
  ],evidence.coordinates,evidence.coordinatesLimited);
}
