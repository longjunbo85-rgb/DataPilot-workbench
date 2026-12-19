import {personShares} from './people.js';
// All authoritative arithmetic uses integers. A fraction never passes through binary floating point.
export type Row = {n:number; p:number; s:number; r:Record<string,string>};
export type Field = {key:string;name:string;type:string;unit?:string};
export type Op = 'count'|'valid'|'distinct'|'sum'|'mean'|'median'|'min'|'max'|'share'|'ratio'|'personShare';
export type Filter = {key:string;test:'eq'|'ne'|'contains'|'empty'|'notEmpty'|'gte'|'lte';value?:string};
export type Rule = {op:Op;selection?:{sourceRunId:string;versionId:string;rowIds:number[];label:string};personPolicy?:'review'|'exclude_conflicts'|'first'|'last';value?:string;denominator?:string;group?:string;cross?:string;grain?:'day'|'month'|'quarter'|'year';filters?:Filter[];unit?:string;digits?:number;sort?:'label'|'asc'|'desc';top?:number};
type Frac={a:bigint;b:bigint};
const frac=(a:bigint,b=1n):Frac=>b<0n?{a:-a,b:-b}:{a,b};
export const decimal=(raw:string):Frac|null=>{const s=raw.trim();if(!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(s)||s.replace(/\D/g,'').length>64)return null;
 const [i='',j='']=s.replace(/^[+-]/,'').split('.');return frac(BigInt((i+j)||'0')*(s[0]==='-'?-1n:1n),10n**BigInt(j.length));};
const sum=(arr:Frac[])=>arr.reduce((s,x)=>s.b>=x.b?frac(s.a+x.a*(s.b/x.b),s.b):frac(s.a*(x.b/s.b)+x.a,x.b),frac(0n));
const cmp=(a:Frac,b:Frac)=>{const d=a.a*b.b-b.a*a.b;return d<0n?-1:d>0n?1:0};
const div=(a:Frac,b:Frac)=>frac(a.a*b.b,a.b*b.a);
export function fmt(x:Frac,k=2){const abs=x.a<0n?-x.a:x.a,n=abs*10n**BigInt(k),v=n/x.b+((n%x.b)*2n>=x.b?1n:0n),s=v.toString().padStart(k+1,'0');return (x.a<0n&&v!==0n?'-':'')+(k?s.slice(0,-k)+'.'+s.slice(-k):s);}
export const labels:Record<Op,string>={count:'记录数',valid:'有效数',distinct:'去重数',sum:'总和',mean:'均值',median:'中位数',min:'最小值',max:'最大值',share:'反馈条数占比',ratio:'成对比率',personShare:'按人占比'};
function period(s:string,g:Rule['grain']):string|null {if(!g)return s;const m=/^(\d{4})-(\d{2})-(\d{2})(?:[T ](?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?)?$/.exec(s.trim());if(!m)return null;
 const iso=m[1]+'-'+m[2]+'-'+m[3],d=new Date(iso+'T00:00:00Z');if(Number.isNaN(+d)||d.toISOString().slice(0,10)!==iso)return null;
 return g==='day'?iso:g==='year'?m[1]!:g==='quarter'?m[1]+'-Q'+Math.ceil(Number(m[2])/3):iso.slice(0,7);}
export function matches(raw:string,f:Filter){const val=f.value??'';switch(f.test){case 'eq':return raw===val;case 'ne':return raw!==val;case 'contains':return raw.toLocaleLowerCase().includes(val.toLocaleLowerCase());case 'empty':return !raw.trim();case 'notEmpty':return !!raw.trim();case 'gte':case 'lte':{const x=decimal(raw),y=decimal(val);if(!x||!y)return false;const c=cmp(x,y);return f.test==='gte'?c>=0:c<=0;}default:throw Error('未知筛选条件');}}
export function calculate(fields:Field[],rows:Row[],q:Rule){
 if(!q||!Object.hasOwn(labels,q.op))throw Error('请选择支持的指标');
 const keys=new Map(fields.map(f=>[f.key,f])),filters=q.filters??[],digits=q.digits??2;
 if(!Array.isArray(filters)||filters.length>20||!Number.isInteger(digits)||digits<0||digits>8||q.top!==undefined&&(!Number.isInteger(q.top)||q.top<1||q.top>5000))throw Error('筛选、精度或显示范围无效');
 if(q.grain&&(!['day','month','quarter','year'].includes(q.grain)||!q.group))throw Error('日期分组需要选择日期字段');
 if(q.cross&&!q.group)throw Error('交叉表需要两个分组字段');
 if(!['count','share'].includes(q.op)&&!q.value||q.op==='ratio'&&!q.denominator)throw Error('指标字段不完整');
 const selected=[q.value,q.denominator,q.group,q.cross,...filters.map(f=>f.key)].filter(Boolean) as string[];
 if(selected.some(k=>!keys.has(k)))throw Error('字段标识不属于此版本，请重新映射；不会按列号猜测。');
 if(filters.some(f=>!['eq','ne','contains','empty','notEmpty','gte','lte'].includes(f.test)||(['gte','lte'].includes(f.test)&&!decimal(f.value??''))))throw Error('筛选条件或数值无效');
 const unitKey=(s:string)=>(({CNY:'元','人民币元':'元',kg:'千克','公斤':'千克'} as Record<string,string>)[s]??s);
 const detected=(f?:Field)=>{if(!f)return '';if(f.unit)return unitKey(f.unit);return unitKey(f.name.match(/[(（](万元|元|分|小时|分钟|千克|kg|吨|人|件|%|％|USD|美元|CNY)[)）]/)?.[1]??'')};
 const unit=detected(keys.get(q.value??'')),denunit=detected(keys.get(q.denominator??''));
 if(!['count','distinct','valid','share'].includes(q.op)&&q.unit&&unit&&unitKey(q.unit)!==unit)throw Error('输入单位与表头单位不一致，不做隐式换算');
 if(q.op==='ratio'&&unit&&denunit&&unit!==denunit)throw Error('分子分母单位不一致，先统一口径');
 const ids=q.selection?new Set(q.selection.rowIds):null;if(q.selection&&(!Array.isArray(q.selection.rowIds)||q.selection.rowIds.length>5000||q.selection.rowIds.some(n=>!Number.isSafeInteger(n)||n<1)||ids!.size!==q.selection.rowIds.length))throw Error('下钻范围无效');const filtered=rows.filter(x=>(!ids||ids.has(x.n))&&filters.every(f=>matches(x.r[f.key]??'',f))),dropped:{n:number,reason:string}[]=[];
 if(q.op==='personShare')return personShares(fields,rows,filtered,q);
 const mapped=filtered.flatMap(x=>{const val=q.group?period(x.r[q.group]??'',q.grain):'全部';if(val===null){dropped.push({n:x.n,reason:'日期无效'});return [];}return [{x,key:[val,...(q.cross?[x.r[q.cross]??'']:[])]}];});
 const all=mapped.map(o=>o.x),den=BigInt(all.length);
 function stat(rs:Row[]){const excluded:{n:number,reason:string}[]=[],numer:Frac[]=[],denom:Frac[]=[],ids=new Set<string>();
 for(const r of rs){if(q.op==='count'||q.op==='share')continue;const raw=r.r[q.value!]??'';if(!raw.trim()){excluded.push({n:r.n,reason:'空白'});continue;}
 if(q.op==='distinct'){ids.add(raw);continue;}const a=decimal(raw);if(!a){excluded.push({n:r.n,reason:'非十进制数或精度超限'});continue;}
 if(q.op==='ratio'){const braw=r.r[q.denominator!]??'',b=decimal(braw);if(!b){excluded.push({n:r.n,reason:braw.trim()?'分母非数值':'分母空白'});continue;}denom.push(b);}numer.push(a);}
 const n=numer.length;let v:Frac|null=null,state='ok';
 if(q.op==='count')v=frac(BigInt(rs.length));else if(q.op==='valid')v=frac(BigInt(n));else if(q.op==='distinct')v=frac(BigInt(ids.size));else if(q.op==='share'){if(den)v=frac(BigInt(rs.length)*100n,den);else state='empty_scope';}
 else if(!n)state=q.op==='ratio'?'no_pairs':rs.length?'no_valid_values':'empty_scope';
 else if(q.op==='ratio'){const d=sum(denom);if(!d.a)state='zero_denominator';else v=div(sum(numer.map(x=>frac(x.a*100n,x.b))),d);}
 else if(q.op==='sum'||q.op==='mean'){v=sum(numer);if(q.op==='mean')v=div(v,frac(BigInt(n)));}
 else{const ordered=numer.sort(cmp);if(q.op==='min')v=ordered[0]!;if(q.op==='max')v=ordered[n-1]!;if(q.op==='median'){const middle=Math.floor(n/2);v=n%2?ordered[middle]!:div(sum([ordered[middle-1]!,ordered[middle]!]),frac(2n));}}
 const precision=['count','distinct','valid'].includes(q.op)?0:digits;
 return {value:v?fmt(v,precision):null,exact:v?{numerator:String(v.a),denominator:String(v.b)}:null,state,rows:rs.length,valid:['count','share'].includes(q.op)?rs.length:rs.length-excluded.length,excluded};}
 const partitions=new Map<string,{key:string[],rs:Row[]}>();for(const {key,x} of mapped){const j=JSON.stringify(key);if(!partitions.has(j))partitions.set(j,{key,rs:[]});partitions.get(j)!.rs.push(x);}
 const group=(p:{key:string[],rs:Row[]},other=false)=>({key:p.key,other,label:p.key.map(k=>k===''?'（空白）':k).join(' / '),...stat(p.rs),rowIds:p.rs.map(x=>x.n)});
 const result=[...partitions.values()].map(p=>group(p)),alpha=(a:string[],b:string[])=>JSON.stringify(a).localeCompare(JSON.stringify(b),'zh-CN',{numeric:true});
 result.sort((a,b)=>{if(q.sort!=='asc'&&q.sort!=='desc')return alpha(a.key,b.key);if(!a.exact||!b.exact)return a.exact?-1:b.exact?1:alpha(a.key,b.key);
 return cmp(frac(BigInt(a.exact.numerator),BigInt(a.exact.denominator)),frac(BigInt(b.exact.numerator),BigInt(b.exact.denominator)))*(q.sort==='desc'?-1:1)||alpha(a.key,b.key);});
 const shown=result.slice(0,q.top??result.length);if(shown.length<result.length){const ids=new Set(result.slice(shown.length).flatMap(x=>x.rowIds));shown.push(group({key:['其他（其余 '+(result.length-shown.length)+' 组）'],rs:all.filter(r=>ids.has(r.n))},true));}
 const total=stat(all);return {metric:labels[q.op],unit:q.op==='share'||q.op==='ratio'?'%':['count','distinct','valid'].includes(q.op)?'':(q.unit??unit),inputRows:rows.length,filteredRows:filtered.length,usedRows:all.length,total,groups:result,display:shown,dateExclusions:dropped,explanation:labels[q.op]+'：所选版本共 '+rows.length+' 行，筛选后 '+filtered.length+' 行；纳入 '+total.valid+' 行。'+(q.op==='ratio'?'仅纳入同时有效的分子和分母，以各自合计相除。':q.op==='distinct'?'按原始文本精确去重，总计在全范围重新计算。':q.op==='share'?'分母是同一筛选范围全部参与分组的记录，不以人数作分母。':q.op==='mean'?'合计除以有效数，不平均各组均值。':'总计从明细重新计算。')};}
