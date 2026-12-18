import { AppError } from '../../errors.js';
import { checkRatio, type RawRow } from '../metrics/group-ratio.js';

export type StatsMode='count_rows'|'count_distinct'|'sum'|'ratio';
export interface StatsRule {mode:StatsMode;groupKey:string|null;valueKey?:string|null;denominatorKey?:string|null;
  period?:{dateKey:string;from:string;to:string}|null;missing:'exclude'|'reject';unit:string}
export interface StatsInputRow {n:number;r:Record<string,string>}
export type StatsReason='included'|'blank_group'|'outside_period'|'missing_date'|'missing_value'|'missing_pair';
export interface StatsAudit {n:number;group:string|null;included:boolean;reason:StatsReason}
export interface StatsBucket {key:string|null;scoped:number;included:number;value:string|null;
  status:'ok'|'empty_scope'|'no_valid_data'|'zero_denominator';numerator:string|null;denominator:string|null}
export interface StatsResult {inputRows:number;includedRows:number;excludedRows:number;global:StatsBucket;
  groups:StatsBucket[];audit:StatsAudit[];ruleText:string}

function fail(msg:string):never {throw new AppError(422,'VALIDATION_FAILED',msg);}
function record(o:unknown,allowed:string[]):Record<string,unknown>{
  if(o===null||typeof o!=='object'||Array.isArray(o)||Object.keys(o).some(k=>!allowed.includes(k))) fail('统计条件缺失或含未支持的选项');
  return o as Record<string,unknown>;
}
function key(v:unknown):string {
  if(typeof v!=='string'||!v||v.trim()!==v||v.length>128||/[\x00-\x1f\x7f]/.test(v)||Buffer.from(v).toString()!==v) fail('请选择当前来源的字段');
  return v;
}
function dateOK(v:unknown):v is string {
  if(typeof v!=='string'||!/^[1-9]\d{3}-\d\d-\d\d$/.test(v)) return false;
  const d=new Date(v+'T00:00:00Z');return Number.isFinite(d.getTime())&&d.toISOString().slice(0,10)===v;
}
export function parseStatsRule(input:unknown):StatsRule{
  const r=record(input,['mode','groupKey','valueKey','denominatorKey','period','missing','unit']);
  const mode=r.mode;
  if(mode!=='count_rows'&&mode!=='count_distinct'&&mode!=='sum'&&mode!=='ratio') fail('请选择计行、按键去重计数、求和或比率');
  const groupKey=r.groupKey===null?null:key(r.groupKey),valueKey=r.valueKey==null?null:key(r.valueKey),denominatorKey=r.denominatorKey==null?null:key(r.denominatorKey);
  if((mode==='count_rows')!==(valueKey===null)||(mode==='ratio')!==(denominatorKey!==null)) fail('所选字段和统计方法不一致');
  if(mode==='ratio'&&valueKey===denominatorKey) fail('请分别选择分子与分母字段');
  if(r.missing!=='exclude'&&r.missing!=='reject') fail('请明确缺失值是排除还是停止');
  if(typeof r.unit!=='string'||r.unit.trim()!==r.unit||!r.unit.length||r.unit.length>24||!(/^[\p{L}\p{N}·/%％（）()²³._ -]+$/u.test(r.unit))) fail('请明确单位（最多 24 字，不作单位换算）');
  let period:StatsRule['period']=null;
  if(r.period!=null){
    const p=record(r.period,['dateKey','from','to']);
    if(!dateOK(p.from)||!dateOK(p.to)||p.from>p.to) fail('期间请按 YYYY-MM-DD 输入有效的起止自然日，含首尾');
    period={dateKey:key(p.dateKey),from:p.from,to:p.to};
  }
  return {mode,groupKey,valueKey,denominatorKey,missing:r.missing,unit:r.unit,period};
}
export function describeStatsRule(r:StatsRule):string {
  const by=r.groupKey===null?'不分组':('按「'+r.groupKey+'」原文分组；空组不纳入');
  const how=r.mode==='count_rows'?'每条合格记录计一次，重复记录保留':
    r.mode==='count_distinct'?('按「'+r.valueKey+'」原文本精确去重；各组和全局分别去重，不能把各组人数直接相加'):
    r.mode==='sum'?('累计「'+r.valueKey+'」，保留重复行；每一项最多两位小数，精确加总'):
    ('在分子、分母同时有效的行上，先分别加总「'+r.valueKey+'」和「'+r.denominatorKey+'」，再相除；百分数四舍五入到两位，分母为零不适用');
  const when=r.period?('「'+r.period.dateKey+'」在 '+r.period.from+' 至 '+r.period.to+'（含首尾）'):'全部期间（未筛日期）';
  return [when,by,how,'单位：'+r.unit+(r.mode==='ratio'?'（分子与分母须同单位，结果为 %）':''),'仅空或全为空白算缺失；度量或日期缺失时'+(r.missing==='exclude'?'排除并说明原因':'停止试算')+'；无有效值不当作 0'].join('。')+'。';
}
const decimalPattern=/^[+-]?\d{1,36}(?:\.\d{1,2})?$/;
function assertNumber(s:string,n:number){if(!decimalPattern.test(s))fail('记录 '+n+' 含无效数值；只接受最多两位小数的十进制原值，不猜测单位、千分位、公式或日期');}
function cents(s:string){const [w,f='']=s.split('.');return BigInt(w!+f.padEnd(2,'0'));}
function fixed(x:bigint){const digits=String(x<0n?-x:x).padStart(3,'0');return (x<0n?'-':'')+digits.slice(0,-2)+'.'+digits.slice(-2);}
interface Acc {b:StatsBucket;ids:Set<string>;sum:bigint;raw:RawRow[]}
function newAcc(key:string|null):Acc{return {b:{key,scoped:0,included:0,value:null,status:'no_valid_data',numerator:null,denominator:null},ids:new Set(),sum:0n,raw:[]};}
function textCell(row:StatsInputRow,k:string){
  const s=row.r[k];if(!Object.hasOwn(row.r,k)||typeof s!=='string'||s.includes('\0')||Buffer.from(s).toString()!==s) fail('记录 '+row.n+' 缺少选定字段或文本无法无损读取');
  return s;
}
export function computeStats(input:StatsRule,rows:readonly StatsInputRow[]):StatsResult {
  const r=parseStatsRule(input);
  if(!Array.isArray(rows)||rows.length>10000)fail('最多统计 10,000 行完整封存记录，不抽样');
  const global=newAcc(null),groups=new Map<string,Acc>(),audit:StatsAudit[]=[];
  const ids=new Set<number>();
  let anyRange=false;
  for(const row of rows){
    if(!row||!Number.isSafeInteger(row.n)||row.n<1||ids.has(row.n)||!row.r||typeof row.r!=='object'||Array.isArray(row.r))fail('来源记录编号缺失或重复');
    ids.add(row.n);
    const g=r.groupKey===null?null:textCell(row,r.groupKey);
    if(g!==null&&Buffer.byteLength(g)>512)fail('分组键超过 512 字节，未生成截断分组');
    const group=g!==null&&g.trim()!==''?g:null;
    const event=(reason:StatsReason)=>audit.push({n:row.n,group,included:reason==='included',reason});
    if(r.period){
      const day=textCell(row,r.period.dateKey);
      if(!day.trim()){if(r.missing==='reject')fail('记录 '+row.n+' 缺少统计日期');event('missing_date');continue;}
      if(!dateOK(day))fail('记录 '+row.n+' 日期不是有效 YYYY-MM-DD；请核对原文件');
      if(day<r.period.from||day>r.period.to){event('outside_period');continue;}
    }
    anyRange=true;
    if(r.groupKey!==null&&group===null){event('blank_group');continue;}
    const acc=group!==null?(groups.get(group)??newAcc(group)):null;
    if(acc&&group!==null)groups.set(group,acc);
    const buckets=acc?[global,acc]:[global];for(const a of buckets) a.b.scoped++;
    const x=r.valueKey?textCell(row,r.valueKey):null;
    const y=r.denominatorKey?textCell(row,r.denominatorKey):null;
    const hasX=x!==null&&x.trim()!=='', hasY=y!==null&&y.trim()!=='';
    if(r.mode==='sum'||r.mode==='ratio'){
      if(hasX)assertNumber(x,row.n);
      if(hasY)assertNumber(y,row.n);
    }else if(r.mode==='count_distinct'&&hasX&&Buffer.byteLength(x)>512)fail('去重键超过 512 字节，不截短后计数');
    if((r.mode!=='count_rows'&&!hasX)||(r.mode==='ratio'&&!hasY)){
      if(r.missing==='reject')fail('记录 '+row.n+' 缺少本次统计所需的值');
      event(r.mode==='ratio'?'missing_pair':'missing_value');continue;
    }
    event('included');
    for(const a of buckets){a.b.included++;
      if(r.mode==='count_distinct')a.ids.add(x!);
      if(r.mode==='sum')a.sum+=cents(x!);
    }
    if(r.mode==='ratio')global.raw.push({key:group??'',amount:x,denominator:y});
  }
  // Use the existing exact cents / ratio-of-sums implementation. One grouped
  // query and one independent global query; never derive a global ratio by averaging.
  const ratios=r.mode==='ratio'&&global.raw.length?checkRatio(global.raw):[];
  const ratioByKey=new Map(ratios.map(x=>[x.key,x]));
  const totalRatio=r.mode==='ratio'&&global.raw.length?(r.groupKey?checkRatio(global.raw.map(x=>({...x,key:''})))[0]:ratios[0]):undefined;
  function finish(a:Acc,all:boolean):StatsBucket{
    const b=a.b;
    if(b.included===0){b.status=all&&!anyRange&&!audit.some(v=>v.reason==='missing_date')?'empty_scope':'no_valid_data';return b;}
    b.status='ok';
    if(r.mode==='count_rows')b.value=String(b.included);
    if(r.mode==='count_distinct')b.value=String(a.ids.size);
    if(r.mode==='sum')b.value=fixed(a.sum);
    if(r.mode==='ratio'){
      const result=all?totalRatio:ratioByKey.get(b.key!);
      if(!result?.ratio||result.measured!==b.included)fail('比率底稿不完整，未生成统计');
      b.numerator=result.sumYuan;b.denominator=result.ratio.denominatorYuan;b.value=result.ratio.percent;
      if(result.ratio.status==='zero-denominator')b.status='zero_denominator';
    }
    return b;
  }
  return {inputRows:rows.length,includedRows:global.b.included,excludedRows:rows.length-global.b.included,
    global:finish(global,true),groups:[...groups.values()].map(a=>finish(a,false)),audit,ruleText:describeStatsRule(r)};
}
