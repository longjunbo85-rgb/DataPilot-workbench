import type {QualityService} from '../quality/service.js';
import type {QualityRepository} from '../quality/repository.js';
import {materialize} from '../table-compare/sources.js';
import {monthlyTrace} from '../monthly-append/routes.js';
import {identifier,requireProject,safeDirs,sha,stale,invalid,type EngineDeps} from '../etl/engine.js';
import type {StatsRule,StatsInputRow} from './engine.js';
export type Pin={assetId:string,versionId:string};
export type Coord=Pin&{n:number,file:string|null,sheet:string|null,physicalRow:number|null,kind:'original'|'monthly'|'unavailable'};
export type Perm={quality:QualityService,repo:QualityRepository};
const missing=()=>stale('源表或上游来源已停用、缺失或不属于此项目。');
/** Checks active source grants on both asset and importing batch, including the nearest original
 * batch behind a P02 cleaned version. A snapshot never grants access to a revoked source. */
export function access(d:EngineDeps,p:string,pin:Pin){
  requireProject(d,p);
  const a=d.db.prepare('SELECT a.source_id,a.active_version_id,s.status,s.scope,s.updated_at AS grant_at FROM assets a JOIN data_sources s ON s.id=a.source_id AND s.project_id=a.project_id WHERE a.project_id=? AND a.id=?').get(p,pin.assetId);
  if(!a||a.status!=='enabled')return missing();
  let vId=pin.versionId;
  const trail=new Set<string>();
  for(;;){
    if(trail.has(vId)||trail.size>=64)return missing();trail.add(vId);
    const v=d.db.prepare('SELECT id,parent_id,source_batch_id,status,content_hash,schema_hash FROM asset_versions WHERE project_id=? AND id=? AND asset_id=?').get(p,vId,pin.assetId);
    if(!v)return missing();
    const b=v.source_batch_id&&d.db.prepare("SELECT s.id,s.status,s.scope,s.updated_at FROM ingest_batches b JOIN data_sources s ON s.id=b.source_id AND s.project_id=b.project_id WHERE b.id=? AND b.project_id=? AND b.status='completed'").get(v.source_batch_id,p);
    if(b&&typeof b==='object'){if(b.status!=='enabled')return missing();return {current:a.active_version_id===pin.versionId&&d.db.prepare("SELECT 1 FROM asset_versions WHERE id=? AND project_id=? AND status='sealed'").get(pin.versionId,p)!==undefined,derived:a.scope==='datapilot:etl:local:v1'||b.scope==='datapilot:etl:local:v1',rootVersion:vId,auth:[a.source_id,a.grant_at,b.id,b.updated_at]};}
    if(!v.parent_id)return missing();vId=String(v.parent_id);
  }
}
export function sourceRows(d:EngineDeps,perm:Perm,p:string,pin:Pin,rule:StatsRule){
  const pjt=requireProject(d,p);safeDirs(d.storage,pjt.directoryName);
  const a=d.assets.getAsset(p,identifier(pin.assetId)),v=a.activeVersion,permission=access(d,p,pin);
  if(!v||!permission.current||v.version.id!==identifier(pin.versionId))return stale('输入版本已变化，请重新选择当前封存版本。');
  const realKeys=new Set([rule.groupKey,rule.valueKey,rule.denominatorKey,rule.period?.dateKey].filter((k):k is string=>typeof k==='string'));
  const numericKeys=new Set([...(rule.mode==='sum'||rule.mode==='ratio'?[rule.valueKey]:[]),...(rule.mode==='ratio'?[rule.denominatorKey]:[])].filter((k):k is string=>typeof k==='string'));
  if(rule.groupKey)numericKeys.delete(rule.groupKey);
  if(rule.period)numericKeys.delete(rule.period.dateKey);
  const fields=v.mappings.map(m=>({key:m.stableKey,name:m.sourceColumn}));
  if(!fields.length||[...realKeys].some(k=>!fields.some(f=>f.key===k)))return invalid('统计字段不属于当前表及版本。');
  // Input unit is an explicit declaration, not a currency conversion. Header conflicts must fail closed.
  const measured=new Set(rule.mode==='ratio'?[rule.valueKey,rule.denominatorKey]:rule.mode==='sum'?[rule.valueKey]:[]);
  const normUnit=(u:string)=>({人民币元:'元',RMB:'元',CNY:'元',USD:'美元',EUR:'欧元',JPY:'日元',GBP:'英镑',kg:'千克',公斤:'千克'}[u]??u);
  const units=/^(?:万元|千元|亿元|元|人民币元|分|角|美元|欧元|日元|英镑|USD|EUR|JPY|GBP|RMB|CNY|人|件|吨|千克|kg|公斤|米|千米|平方米|小时|天)$/u;
  for(const f of fields)if(measured.has(f.key)){
    const tokens=Array.from(f.name.matchAll(/[（(]([^()（）]+)[)）]/gu),m=>m[1]!.trim().replace(/^单位\s*[:：]?\s*/u,'').trim());
    const suffix=f.name.match(/(?:[/／_\s]|单位\s*[:：]?\s*)([^\s()（）/:：]+)\s*$/u)?.[1];
    if(suffix)tokens.push(suffix);
    const tagged=new Set(tokens.filter(x=>units.test(x)).map(normUnit));
    if(/百分比|[%％]/u.test(f.name)||tagged.size>1||/万元|千元|亿元|美元|欧元|日元|英镑/u.test(f.name)&&!tagged.size)
      return invalid('数值列标注了百分比、冲突或不明确的单位，请先核实单位，不自动换算。');
    if(tagged.size&&!tagged.has(normUnit(rule.unit)))return invalid('「'+f.name+'」表头的单位与已选「'+rule.unit+'」不同；不会把原值换标签或跨单位计算。');
  }
  const picked=[...realKeys],first=picked.shift()??fields[0]!.key;
  const trace=monthlyTrace(d,p,pin.versionId);
  if(permission.derived&&!trace)return stale('该加工表缺少可核验的上游依据，不能当作原始表统计；可选择原始导入表或有回执的月报合并结果。');
  const calc=materialize(d.assets,d.storage,perm.quality,perm.repo,p,pjt.directoryName,a,{...pin,keyField:first},picked,{selectedKeys:realKeys,decimalKeys:numericKeys});
  const source={...pin,assetName:a.name,fields};
  const upstream=trace?[...trace.inputs]:[];
  const auth=upstream.map(u=>access(d,p,u));
  // The P04 output is pinned. New previews cannot silently use stale upstream as the current dataset.
  if(auth.some(x=>!x.current))return stale('合并表的一份月报已更新，请重新合并或选择当前版本。');
  const tracemap=new Map((trace?.rows??[]).filter(x=>x.status==='included').map(x=>[x.outputRow,x]));
  if(trace&&tracemap.size!==calc.rows.length)return stale('合并回执与封存表行数不一致。');
  const evidence:Coord[]=[], rows:StatsInputRow[]=[];
  for(const row of calc.rows){
    const n=row.record,r:Record<string,string>=Object.create(null) as Record<string,string>;
    if(typeof row.key!=='string'||row.values.some(value=>typeof value!=='string'))return stale('规范化值未保持原始文本。');
    r[first]=row.key;picked.forEach((k,i)=>r[k]=String(row.values[i]));
    rows.push({n,r});
    if(trace){
      const t=tracemap.get(n);
      if(!t||!t.values||!trace.inputs.some(u=>u.assetId===t.assetId&&u.versionId===t.versionId)||!t.file||!Number.isSafeInteger(t.physicalRow)||t.physicalRow<1||[first,...picked].some(k=>(t.values![v.mappings.find(m=>m.stableKey===k)!.sourceOrdinal]??'')!==r[k]))return stale('合并回执与原始行或映射值不符。');
      evidence.push({n,assetId:t.assetId,versionId:t.versionId,file:t.file,sheet:t.sheet,physicalRow:t.physicalRow,kind:'monthly'});
    }else evidence.push({...pin,n,file:row.file,sheet:row.sheet,physicalRow:row.row,kind:'original'});
  }
  return {rows,source,evidence,upstream,bindings:sha(JSON.stringify([permission.auth,auth.map(x=>x.auth),calc.binding,trace?.sourceStamp??null]))};
}
