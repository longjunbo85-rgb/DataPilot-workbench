import { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { AppError } from '../../errors.js';
import { ratioLedger } from '../metrics/group-ratio.js';
import { describeStatsRule,parseStatsRule,type StatsRule,type StatsResult,type StatsInputRow,type StatsBucket,type StatsAudit,type StatsReason } from './engine.js';

function invalid(message:string):never{throw new AppError(422,'VALIDATION_FAILED',message);}
const numPattern=/^([+-]?)([0-9]{1,36})(?:\.([0-9]{1,2}))?$/;
function money(s:string):bigint{
  const m=numPattern.exec(s);if(!m)invalid('独立复算：数值格式不支持');
  const fraction=m[3]??'';
  return BigInt(m[1]==='-'?-1:1)*(BigInt(m[2]!)*100n+(fraction===''?0n:BigInt(fraction)*(fraction.length===1?10n:1n)));
}
function display(x:bigint):string{const a=x<0n?-x:x;return (x<0n?'-':'')+a/100n+'.'+String(a%100n).padStart(2,'0');}
function naturalDay(s:string):boolean{
  const m=/^([1-9][0-9]{3})-([0-9]{2})-([0-9]{2})$/.exec(s);if(!m)return false;
  const y=+m[1]!,month=+m[2]!,d=+m[3]!;
  return month>=1&&month<=12&&d>=1&&d<=[31,(y%4===0&&(y%100!==0||y%400===0))?29:28,31,30,31,30,31,31,30,31,30,31][month-1]!;
}
interface Inferred {inputRows:number;includedRows:number;excludedRows:number;global:StatsBucket;groups:StatsBucket[];audit:StatsAudit[]}
function reference(rule:StatsRule,rows:readonly StatsInputRow[]):Inferred {
  if(!Array.isArray(rows)||rows.length>10000)invalid('独立复算要求不超过 10,000 条完整源行');
  const db=new DatabaseSync(':memory:',{allowExtension:false,enableDoubleQuotedStringLiterals:false});
  try{
    db.exec('PRAGMA temp_store=MEMORY; PRAGMA trusted_schema=OFF; CREATE TABLE input(pos INTEGER PRIMARY KEY,n INTEGER UNIQUE NOT NULL,g TEXT,x TEXT,y TEXT,t TEXT) STRICT; BEGIN');
    const add=db.prepare('INSERT INTO input VALUES(?,?,?,?,?,?)');
    for(const [i,row] of rows.entries()){
      if(!row||!Number.isSafeInteger(row.n)||row.n<1||!row.r||typeof row.r!=='object'||Array.isArray(row.r))invalid('独立复算无法绑定来源记录');
      function field(k:string|null|undefined){
        if(!k)return null;
        const s=row.r[k];if(!Object.hasOwn(row.r,k)||typeof s!=='string'||s.includes('\0')||Buffer.from(s).toString()!==s)invalid('独立复算找不到有效的来源字段');
        return s;
      }
      const g=field(rule.groupKey);
      if(g!==null&&Buffer.byteLength(g)>512)invalid('分组键过长');
      add.run(i,row.n,g,field(rule.valueKey),field(rule.denominatorKey),field(rule.period?.dateKey));
    }
    db.exec('COMMIT');
    db.function('is_blank',{deterministic:true},v=>v===null||String(v).trim()===''?1:0);
    db.function('valid_day',{deterministic:true},v=>naturalDay(String(v))?1:0);
    db.function('valid_num',{deterministic:true},v=>numPattern.test(String(v))?1:0);
    // Derive scope, inclusion, and exclusion FROM RAW PROJECTIONS, not from the
    // draft ledger. Bound values only: column names & predicates aren't user SQL.
    db.prepare("CREATE TEMP TABLE classified AS SELECT *, CASE "+
      "WHEN ? AND is_blank(t) THEN 'missing_date' WHEN ? AND NOT valid_day(t) THEN 'invalid_date' "+
      "WHEN ? AND (t<? OR t>?) THEN 'outside_period' "+
      "WHEN ? AND is_blank(g) THEN 'blank_group' "+
      "WHEN ? IN ('sum','ratio') AND ((NOT is_blank(x) AND NOT valid_num(x)) OR (NOT is_blank(y) AND NOT valid_num(y))) THEN 'invalid_number' "+
      "WHEN ?='count_distinct' AND length(cast(x as blob))>512 AND NOT is_blank(x) THEN 'invalid_key' "+
      "WHEN ?='ratio' AND (is_blank(x) OR is_blank(y)) THEN 'missing_pair' "+
      "WHEN ?!='count_rows' AND is_blank(x) THEN 'missing_value' "+
      "ELSE 'included' END AS reason FROM input ORDER BY pos").run(
        +!!rule.period,+!!rule.period,+!!rule.period,rule.period?.from??'',rule.period?.to??'',+(rule.groupKey!==null),
        rule.mode,rule.mode,rule.mode,rule.mode);
    db.exec('PRAGMA query_only=ON');
    if(db.prepare("SELECT 1 FROM classified WHERE reason IN ('invalid_date','invalid_number','invalid_key') LIMIT 1").get())
      invalid('独立复算发现日期、金额或键格式无效');
    if(rule.missing==='reject'&&db.prepare("SELECT 1 FROM classified WHERE reason IN ('missing_date','missing_pair','missing_value') LIMIT 1").get())
      invalid('独立复算检测到缺少日期或度量，按当前规则停止');
    const allRecords=db.prepare('SELECT n,g,reason FROM classified ORDER BY pos').all();
    const audit:StatsAudit[]=allRecords.map(v=>({n:Number(v.n),group:v.g===null||String(v.g).trim()===''?null:String(v.g),
      included:v.reason==='included',reason:v.reason as StatsReason}));
    const empty=audit.length===0||audit.every(v=>v.reason==='outside_period');
    // Integer cents as text for arbitrary-length sums; SQLite REAL is never used.
    db.aggregate<string>('sum_exact',{start:'0',step:(prev,v)=>(BigInt(prev)+money(String(v))).toString()});
    const fields="count(*) AS scoped, count(*) FILTER (WHERE reason='included') AS valid, "+
      "count(DISTINCT x COLLATE BINARY) FILTER (WHERE reason='included') AS uniq, "+
      (rule.mode==='sum'?"sum_exact(x) FILTER (WHERE reason='included')":"NULL")+" AS s ";
    const eligible=" FROM classified WHERE reason IN ('included','missing_value','missing_pair')";
    const summary=db.prepare('SELECT NULL AS g,'+fields+eligible).get()!;
    const grouped=rule.groupKey===null?[]:db.prepare('SELECT g,'+fields+eligible+' GROUP BY g COLLATE BINARY ORDER BY min(pos)').all();
    const input=rule.mode==='ratio'?db.prepare("SELECT g,x,y FROM classified WHERE reason='included' ORDER BY pos").all().map(row=>({
      key:String(row.g??''),amount:String(row.x),denominator:String(row.y)})):[];
    const refRatios=ratioLedger(input);
    const index=new Map(refRatios.map(row=>[row.key,row]));
    const whole=rule.mode==='ratio'&&rule.groupKey!==null?ratioLedger(input.map(row=>({...row,key:''})))[0]:refRatios[0];
    function bucket(v:typeof summary,global:boolean):StatsBucket{
      const value:StatsBucket={key:v.g===null?null:String(v.g),scoped:Number(v.scoped),included:Number(v.valid),value:null,
        status:global&&empty?'empty_scope':'no_valid_data',numerator:null,denominator:null};
      if(value.included===0)return value;
      value.status='ok';
      switch(rule.mode){
        case 'count_rows':value.value=String(v.valid);break;
        case 'count_distinct':value.value=String(v.uniq);break;
        case 'sum':value.value=display(BigInt(String(v.s)));break;
        case 'ratio':{
          const result=global?whole:index.get(value.key!);
          if(!result?.ratio||result.measured!==value.included)invalid('独立复算缺少完整的比率底稿');
          value.numerator=result.sumYuan;value.denominator=result.ratio.denominatorYuan;value.value=result.ratio.percent;
          if(result.ratio.status==='zero-denominator')value.status='zero_denominator';break;
        }
      }
      return value;
    }
    const global=bucket(summary,true);
    return {inputRows:audit.length,includedRows:global.included,excludedRows:audit.length-global.included,
      global,groups:grouped.map(row=>bucket(row,false)),audit};
  }finally{db.close();}
}
/** Independent source replay. Never infer verification from a saved draft's totals
 * or digest; compare each group and each actual row's admission/rejection reason. */
export function recomputeStats(input:StatsRule,rows:readonly StatsInputRow[],claimed:StatsResult):{verified:boolean;differences:string[]}{
  const rule=parseStatsRule(input),r=reference(rule,rows);
  let count=0;const differences:string[]=[];
  const diff=(msg:string)=>{count++;if(differences.length<40)differences.push(msg);};
  if(!claimed||typeof claimed!=='object')return {verified:false,differences:['没有可复核的结果']};
  for(const k of ['inputRows','includedRows','excludedRows'] as const)if(claimed[k]!==r[k])diff('统计范围数量不一致：'+k);
  if(!isDeepStrictEqual(claimed.global,r.global))diff('全局值、范围或状态不一致');
  if(!Array.isArray(claimed.groups)||claimed.groups.length!==r.groups.length)diff('分组数量不一致');
  const keys=new Map(r.groups.map(g=>[g.key,g])),seen=new Set<string|null>();
  if(Array.isArray(claimed.groups))for(const bucket of claimed.groups){
    if(!bucket||typeof bucket!=='object'){diff('分组值缺失');continue;}
    if(seen.has(bucket.key)||!keys.has(bucket.key)||!isDeepStrictEqual(keys.get(bucket.key),bucket))
      diff('分组「'+String(bucket.key)+'」数值、依据或状态不一致');
    seen.add(bucket.key);
  }
  for(const k of keys.keys())if(!seen.has(k))diff('结果缺少分组「'+String(k)+'」');
  if(!Array.isArray(claimed.audit)||claimed.audit.length!==r.audit.length)diff('依据行数量不一致');
  if(Array.isArray(claimed.audit))for(let i=0;i<r.audit.length;i++)if(!isDeepStrictEqual(claimed.audit[i],r.audit[i]))diff('封存记录 '+r.audit[i]!.n+' 的纳入情况或依据不一致');
  if(claimed.ruleText!==describeStatsRule(rule))diff('口径说明和所选条件不一致');
  if(count>differences.length)differences.push('其余 '+(count-differences.length)+' 项未展开');
  return {verified:count===0,differences};
}
