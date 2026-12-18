export const modeNames={count_rows:'计行（人次、笔数）',count_distinct:'按键去重（人数、单数）',sum:'求和',ratio:'比率（合计后相除）'} as const;
export type Mode=keyof typeof modeNames;
export type Rule={mode:Mode;groupKey:string|null;valueKey?:string|null;denominatorKey?:string|null;period?:{dateKey:string;from:string;to:string}|null;missing:'exclude'|'reject';unit:string};
export type Bucket={key:string|null;scoped:number;included:number;value:string|null;status:'ok'|'empty_scope'|'no_valid_data'|'zero_denominator';numerator:string|null;denominator:string|null};
export const reasonNames:Record<string,string>={included:'纳入',blank_group:'没有填写组别',outside_period:'不在所选期间',missing_date:'缺少日期',missing_value:'缺少统计字段值',missing_pair:'分子或分母缺失'};
export type Audit={n:number;group:string|null;included:boolean;reason:string};
export type Evidence={n:number;assetId:string;versionId:string;file:string|null;sheet:string|null;physicalRow:number|null;kind:'original'|'monthly'|'unavailable'};
export type Snap={id:string|null;projectId?:string;stamp:string;status:'draft'|'verified';current:boolean;createdAt:string|null;verifiedAt:string|null;signed:false;published:false;source:{assetId:string;versionId:string;assetName:string;fields:{key:string;name:string}[]};rule:Rule;result:{inputRows:number;includedRows:number;excludedRows:number;global:Bucket;groups:Bucket[];audit:Audit[];ruleText:string};evidence:Evidence[]};
export type Hist={id:string;assetName:string;versionId:string;createdAt:string;status:'draft'|'verified';mode:Mode;current:boolean};
export const defaultUnit=(m:Mode)=>m==='count_rows'?'人次':m==='count_distinct'?'人':'元';
const integers=(v:unknown)=>typeof v==='number'&&Number.isSafeInteger(v)&&v>=0;
export function verified(s:Snap,p:{project:string;asset?:string;version?:string;id?:string;stamp?:string}):Snap {
 const err=()=>{throw Error('无法核实报告的来源、范围或保存状态，本次不显示结果。')};
 if(!s||s.projectId!==p.project||!s.stamp||typeof s.current!=='boolean'||s.signed!==false||s.published!==false||
 !['draft','verified'].includes(s.status)||s.status==='verified'&&(!s.id||!s.verifiedAt)||!s.source?.assetId||!s.source.versionId||!Array.isArray(s.source.fields)||!s.rule||!Object.hasOwn(modeNames,s.rule.mode)||!s.rule.unit||
 p.asset&&s.source.assetId!==p.asset||p.version&&s.source.versionId!==p.version||p.id&&p.id!==s.id||p.stamp&&p.stamp!==s.stamp)err();
 const r=s.result;if(!r||!integers(r.inputRows)||!integers(r.includedRows)||!integers(r.excludedRows)||r.inputRows!==r.includedRows+r.excludedRows||!Array.isArray(r.groups)||!Array.isArray(r.audit)||!Array.isArray(s.evidence)||r.inputRows!==r.audit.length||r.audit.length!==s.evidence.length||!r.global)err();
 const ns=new Set(r.audit.map(a=>a.n));if(ns.size!==r.inputRows||new Set(s.evidence.map(e=>e.n)).size!==ns.size||s.evidence.some(e=>!ns.has(e.n)||!['original','monthly','unavailable'].includes(e.kind))||r.audit.some(a=>!integers(a.n)||typeof a.included!=='boolean'||typeof a.reason!=='string')||r.includedRows!==r.audit.filter(a=>a.included).length)err();
 for(const b of [r.global,...r.groups]){if(!integers(b.scoped)||!integers(b.included)||b.included>b.scoped||!['ok','empty_scope','no_valid_data','zero_denominator'].includes(b.status)||(b.status==='ok'?typeof b.value!=='string'||!/^[-+]?\d+(?:\.\d+)?$/.test(b.value):b.value!==null))err();}
 if(r.global.included!==r.includedRows)err();return s
}
export function valueText(b:Bucket,unit:string){
 if(b.status==='empty_scope')return '所选范围为空';if(b.status==='no_valid_data')return '没有有效数据';if(b.status==='zero_denominator')return '不适用（分母为零）';
 return b.value+' '+unit
}
export function statusText(s:Pick<Snap,'status'|'current'|'id'>){return (s.current?'':'历史版本 · ')+(s.status==='verified'?'已独立复算':s.id?'已保存草稿 · 未复算':'试算草稿 · 未保存')}
export function ruleLabel(r:Rule,fields:{key:string;name:string}[]){const name=(k:string|null|undefined)=>fields.find(f=>f.key===k)?.name??'未选字段';return [
 r.groupKey?'按「'+name(r.groupKey)+'」分组，空组别不纳入':'不分组，统计全表',
 r.mode==='count_rows'?'每条有效记录计一次，不去重':r.mode==='count_distinct'?'对「'+name(r.valueKey)+'」原文精确去重，组内和全局分别计数':r.mode==='sum'?'合计「'+name(r.valueKey)+'」':'「'+name(r.valueKey)+'」合计 ÷「'+name(r.denominatorKey)+'」合计，百分比四舍五入至两位',
 r.period?'「'+name(r.period.dateKey)+'」从 '+r.period.from+' 至 '+r.period.to+'（含首尾）':'不限制日期，包含整张已选版本',
 '单位：'+r.unit+(r.mode==='ratio'?'（分子与分母相同），结果用 %':'')+'；'+(r.missing==='exclude'?'有缺失的统计值或期间日期不纳入，不当作零':'需要的统计值或期间日期缺失则停止计算')
].join('。')+'。'}
export const formatName={summary:'离线摘要（HTML）',csv:'分组与全局汇总（CSV）',details:'逐行依据（CSV）'} as const;
export type ExportFormat=keyof typeof formatName;

// A return bookmark is only a position in the currently revalidated report.
// No row contents, user-entered terms, or authorization are stored in it.
export type EvidenceBookmark={report:string;stamp:string;n:number;filter:'all'|'in'|'out'};
export function validBookmark(input:unknown,s:Snap):EvidenceBookmark|null{
 if(!input||typeof input!=='object'||!s.id)return null;
 const h=input as Partial<EvidenceBookmark>;
 if(h.report!==s.id||h.stamp!==s.stamp||!Number.isSafeInteger(h.n)||(h.filter!=='all'&&h.filter!=='in'&&h.filter!=='out'))return null;
 const a=s.result.audit.find(x=>x.n===h.n);
 return a&&(h.filter==='all'||(h.filter==='in')===a.included)?{report:s.id,stamp:s.stamp,n:a.n,filter:h.filter}:null;
}
