import { createHash } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import type { GroupMetricField, GroupMetricQuery, GroupMetricReport, GroupMetricRow } from '@datapilot/contracts';
import { GROUP_RATIO_RULE } from '@datapilot/contracts';
import { checkRatio, ratioLedger, type RawRow } from './group-ratio.js';
import { classifyRaw } from '@datapilot/ingest';
import { withReadTransaction } from '../../db/transaction.js';
import { definition, identifier, invalid, makePlan, object, requireProject, safeDirs, sha, stale } from '../etl/engine.js';
import { getKnowledgeSnapshot } from '../knowledge/service.js';
import type { MetricDeps } from './bindings.js';
import { METRIC_LIMITS, reject } from './model.js';

export function parseGroupMetricQuery(body:unknown):GroupMetricQuery {
  const o=object(body,['assetId','versionId','group','amount','ratio']);
  function field(raw:unknown):GroupMetricField {
    const {key,revision}=object(raw,['key','revision']);
    if (typeof key!=='string' || !key || key!==key.trim() || key.length>128 ||
        typeof revision!=='number' || !Number.isSafeInteger(revision) || revision<0) invalid('请重新选择字段及签认版本');
    return {key,revision};
  }
  const group=field(o.group);
  const amount=o.amount===null?null:field(o.amount);
  if (group.key===amount?.key) invalid('分组键和金额不能使用同一列');
  const query:GroupMetricQuery={assetId:identifier(o.assetId),versionId:identifier(o.versionId),group,amount};
  if(Object.hasOwn(o,'ratio')) {
    const ratio=object(o.ratio,['denominator','rule']);
    const denominator=field(ratio.denominator);
    if(!amount||denominator.key===group.key||denominator.key===amount.key) invalid('分组、分子、分母须选择三个不同的字段');
    if(ratio.rule!==GROUP_RATIO_RULE) invalid('不支持的比率口径，请重新选择');
    query.ratio={denominator,rule:GROUP_RATIO_RULE};
  }
  return query;
}

function snapshot(d:MetricDeps,p:string,q:GroupMetricQuery) {
  const dir=requireProject(d,p).directoryName;
  const fields=q.amount?[q.group,q.amount]:[q.group];
  if(q.ratio) fields.push(q.ratio.denominator);
  const asset=d.assets.getAsset(p,q.assetId);
  safeDirs(d.storage,dir);
  const plan=makePlan(d,p,definition({
    name:'单表分组核验',layer:'ADS',assetId:q.assetId,assetVersionId:q.versionId,
    columns:fields.map(({key},i)=>({source:key,as:'f'+i}))
  }));
  const coverage=asset.activeVersion!.version.coverage;
  const bindings=fields.map(({key,revision},i)=>{
    const entry=getKnowledgeSnapshot(d.db,p,q.assetId,q.versionId,key);
    if (entry.revision!==revision) stale('所选字段口径已变化，请刷新来源后重试');
    if(q.ratio && i===0 && entry.status!=='confirmed') stale('比率的分组字段也须在当前版本签认');
    if (i>0 && (entry.status!=='confirmed' || entry.confirmed?.unit!=='元')) {
      stale('求和字段须在当前版本的知识字典中签认为「元」');
    }
    return {key,name:asset.fields.find(f=>f.stableKey===key)!.name,revision,
      knowledgeId:entry.confirmed?.id??null,unit:entry.confirmed?.unit??null};
  });
  if (!plan.inputRows) reject('该版本没有可核对的记录');
  const folder=lstatSync(d.storage.derivedAbsolute(dir,q.versionId),{throwIfNoEntry:false});
  if (!folder?.isDirectory() || folder.isSymbolicLink()) stale('版本目录不可用');
  const file=lstatSync(d.storage.rowStorePaths(dir,q.versionId).rows,{throwIfNoEntry:false});
  if (!file?.isFile() || file.isSymbolicLink()) stale('无法读取封存资产');
  const bytesLimit=METRIC_LIMITS.inputBytesPerTable;
  if (file.size>bytesLimit+512*1024) reject('单表分组上限为 4 MiB 规范化内容，未截取样本');
  const content=createHash('sha256'), raw:RawRow[]=[];
  let bytes=0;
  const parts=new Set<number>();
  const scan=d.assets.iterateVersionRows(p,q.versionId,row=>{
    const line=JSON.stringify({r:row.r,e:row.e??null})+'\n';
    bytes+=Buffer.byteLength(line);
    if (bytes>bytesLimit) reject('单表分组上限为 4 MiB 规范化内容，未截取样本');
    if (row.n!==raw.length+1 || row.n>plan.inputRows || !Number.isSafeInteger(row.p) ||
        row.p<0 || !Number.isSafeInteger(row.s) || row.s<1) stale('输入记录顺序或分片异常');
    parts.add(row.p); content.update(line);
    function cell(key:string):string {
      const value=row.r[key];
      if (!Object.hasOwn(row.r,key) || typeof value!=='string' || value.includes('\0') ||
          Buffer.from(value).toString()!==value) stale('缺少原始字段或包含无效文本');
      return value;
    }
    const key=cell(q.group.key);
    if (Buffer.byteLength(key)>512) reject('第 '+row.n+' 条记录的分组键超过 512 字节');
    // Preserve literal grouping keys (including zero prefixes and empty keys). Only
    // empty and ingestion NULL tokens may be omitted from the monetary sum.
    function money(f:GroupMetricField):string|null {
      const value=cell(f.key), kind=classifyRaw(value);
      if (kind!=='empty' && kind!=='null') {
        if (!/^[+-]?\d{1,36}(?:\.\d{1,2})?$/.test(value)) {
          reject('第 '+row.n+' 条记录的金额无效。仅接受元为单位的十进制数，最多两位小数；占位符、空格和混合单位不按零处理。');
        }
        return value;
      }
      return null;
    }
    // Validate each non-empty token even when its partner is missing.
    raw.push({key,amount:q.amount?money(q.amount):null,denominator:q.ratio?money(q.ratio.denominator):null});
  });
  if (scan.rowCount!==plan.inputRows || raw.length!==plan.inputRows ||
      content.digest('hex')!==plan.contentHash || scan.partsByOrdinal.size!==coverage.acceptedParts ||
      [...parts].some(n=>!scan.partsByOrdinal.has(n))) stale('封存内容或分片已变更，未生成结果');
  return {raw,source:{contentHash:plan.contentHash,schemaHash:plan.schemaHash,inputRows:raw.length,
    parts:coverage.acceptedParts,declaredParts:coverage.declaredParts,bindings}};
}

// SQLite groups exact UTF-8 strings and accumulates arbitrary-size integer cents.
// Parameters only. No SQL or user-provided identifiers enter the query text.
function sqlCheck(input:RawRow[],money:boolean):GroupMetricRow[] {
  const db=new DatabaseSync(':memory:',{allowExtension:false,enableDoubleQuotedStringLiterals:false});
  try {
    db.exec('PRAGMA temp_store=MEMORY; PRAGMA trusted_schema=OFF; CREATE TABLE items(k TEXT NOT NULL,c TEXT) STRICT; BEGIN');
    const add=db.prepare('INSERT INTO items VALUES (?,?)');
    for (const {key,amount} of input) {
      if (amount===null) {add.run(key,null);continue;}
      const [whole,fraction='']=amount.split('.');
      add.run(key,BigInt(whole!+fraction.padEnd(2,'0')).toString());
    }
    db.exec('COMMIT; PRAGMA query_only=ON');
    db.aggregate<string>('plus_cents',{start:'0',
      step:(sum,value)=>value===null?sum:(BigInt(sum)+BigInt(String(value))).toString()});
    const rows=db.prepare('SELECT k, count(*) AS n, count(c) AS m, plus_cents(c) AS s FROM items GROUP BY k ORDER BY min(rowid)').all();
    return rows.map(({k,n,m,s})=>{
      const digits=String(s).replace(/^-/,'').padStart(3,'0');
      const value=(String(s).startsWith('-')?'-':'')+digits.slice(0,-2)+'.'+digits.slice(-2);
      return {key:String(k),count:Number(n),measured:money?Number(m):null,sumYuan:money && m?value:null};
    });
  } finally {db.close();}
}

// Independent from the SQL grouping/conversion: visit original tokens in source
// order and compute whole and fractional contributions without string appending.
function ledger(input:RawRow[],money:boolean):GroupMetricRow[] {
  const groups=new Map<string,{count:number;measured:number;sum:bigint}>();
  for(const {key,amount} of input){
    const x=groups.get(key)??{count:0,measured:0,sum:0n};
    x.count++; groups.set(key,x);
    if (amount===null) continue;
    const [whole,part='']=amount.replace(/^[+-]/,'').split('.');
    const fraction=part.length===0?0n:BigInt(part)*(part.length===1?10n:1n);
    x.sum+=(amount[0]==='-'?-1n:1n)*(BigInt(whole!)*100n+fraction);
    x.measured++;
  }
  return [...groups].map(([key,{count,measured,sum}])=>{
    const abs=sum<0n?-sum:sum;
    const value=(sum<0n?'-':'')+String(abs/100n)+'.'+String(abs%100n).padStart(2,'0');
    return {key,count,measured:money?measured:null,sumYuan:money && measured?value:null};
  });
}

export function compareGroups(rows:GroupMetricRow[],reference:GroupMetricRow[],total:number) {
  const refs=new Map(reference.map(x=>[x.key,x]));
  const seen=new Set<string>();
  let differences=0;
  for (const row of rows) {
    const other=refs.get(row.key);
    if (seen.has(row.key) || !other || row.count!==other.count ||
        row.measured!==other.measured || row.sumYuan!==other.sumYuan ||
        row.ratio?.status!==other.ratio?.status || row.ratio?.percent!==other.ratio?.percent ||
        row.ratio?.denominatorYuan!==other.ratio?.denominatorYuan) differences++;
    seen.add(row.key);
  }
  for (const key of refs.keys()) if (!seen.has(key)) differences++;
  if (refs.size!==reference.length || !total || [rows,reference].some(a=>a.reduce((n,x)=>n+x.count,0)!==total))
    differences++;
  return differences;
}

export function verifyGroupMetric(d:MetricDeps,p:string,body:unknown):GroupMetricReport {
  const query=parseGroupMetricQuery(body);
  // Standalone preview takes a read snapshot. A definition mutation already owns a write
  // transaction, so the verified bytes and signed pins commit together with its metadata.
  const collect=()=>snapshot(d,p,query);
  const {raw,source}=d.db.isTransaction?collect():withReadTransaction(d.db,collect);
  const rows=query.ratio?checkRatio(raw):sqlCheck(raw,!!query.amount);
  const reference=query.ratio?ratioLedger(raw):ledger(raw,!!query.amount);
  const differences=compareGroups(rows,reference,source.inputRows);
  const report:Omit<GroupMetricReport,'fingerprint'>={projectId:p,query,source,
    method:'sqlite-and-ledger',version:'group-check-v1',scope:'sealed-version',published:false,
    rows,reference,differences,verified:differences===0};
  const encoded=JSON.stringify(report);
  if (Buffer.byteLength(encoded)>METRIC_LIMITS.responseBytes) reject('核验结果超过 6 MiB，请缩小输入；未截断输出');
  return {...report,fingerprint:sha(encoded)};
}
