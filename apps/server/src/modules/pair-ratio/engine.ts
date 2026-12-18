import type { PairLocation, PairRatioCalculation, PairRatioInput, PairRatioPeriod, PairRatioQuery } from '@datapilot/contracts';
import { classifyRaw } from '@datapilot/ingest';
import { METRIC_LIMITS, reject } from '../metrics/model.js';
import { ratioLedger } from './ledger.js';
import { comparePairRatioPaths, validKey, validPosition, validatePeriod } from './proof.js';
import { sqliteRatio } from './sql.js';

export { assertPairRatioCalculation, comparePairRatioPaths } from './proof.js';
export type { PairRatioInput } from '@datapilot/contracts';

function key(value:string,field:string) {
  if(!validKey(value)) reject(field+'不能为空、含占位符、控制符或首尾空格，且须在 160 字节以内。');
}
function raw(amount:string,day:string,label:string,principal:boolean) {
  if(typeof day!=='string'||!/^([1-9]\d{3})-\d\d-\d\d$/.test(day)||
      !Number.isFinite(Date.parse(day))||new Date(day+'T00:00:00Z').toISOString().slice(0,10)!==day)
    reject(label+'日期须为有效的上海自然日 YYYY-MM-DD。');
  if(typeof amount!=='string') reject(label+'缺失金额列。');
  const kind=classifyRaw(amount);
  if(kind==='empty'||kind==='null') return;
  if(!/^[+-]?\d{1,36}(?:\.\d{1,2})?$/.test(amount)) reject(label+'金额必须为元，最多 36 位整数、两位小数，不转换单位或占位符。');
  if(principal&&amount.startsWith('-')&&/[1-9]/.test(amount)) reject(label+'合同金额不能为负数；负数只用于退款流水。');
}
function position(value:PairLocation,seen:Set<string>,label:string) {
  if(!validPosition(value,seen)) reject(label+'来源位置无效或重复。');
  return Object.freeze({part:value.part,row:value.row});
}

/** Validate every ID, raw date, amount and coordinate before any date filtering. Keep an
 * immutable, role-only snapshot. The binding layer also enforces the original 4 MiB row-store bound. */
function snapshot(input:PairRatioInput,q:PairRatioPeriod&Partial<Pick<PairRatioQuery,'group'>>,guard:()=>void):PairRatioInput {
  if(!input||!Array.isArray(input.contracts)||!Array.isArray(input.receipts)||!input.contracts.length||
      input.contracts.length>METRIC_LIMITS.rowsPerTable||input.receipts.length>METRIC_LIMITS.rowsPerTable)
    reject('双表回款率需要合同记录，每表上限 5,000 行，不接受截断。');
  for(const table of [input.contracts,input.receipts]) {
    let size=0;
    for(const row of table) {
      guard();
      if(!row||typeof row!=='object') reject('合同或流水输入缺失。');
      size+=Buffer.byteLength(JSON.stringify(row));
      if(size>METRIC_LIMITS.inputBytesPerTable) reject('双表回款率每表最多 4 MiB，不接受截断。');
    }
  }
  const grouped=q.group===undefined?input.contracts[0]!.group!==null:q.group!==null;
  const contractsByKey=new Map<string,string>(),ids=new Set<string>();
  const contractCoords=new Set<string>(),receiptCoords=new Set<string>();
  const contracts=input.contracts.map((r,i)=>{
    guard();
    const label='合同第 '+(i+1)+' 条：';
    key(r.key,label+'合同主键');
    if(contractsByKey.has(r.key)) reject(label+'合同主键重复，直接关联会重复计算合同额。');
    if(grouped) key(r.group,label+'分组键');
    else if(r.group!==null) reject(label+'分组字段与所选口径不一致。');
    raw(r.amount,r.day,label,true);
    contractsByKey.set(r.key,r.day);
    return Object.freeze({key:r.key,amount:r.amount,day:r.day,group:r.group,
      coordinate:position(r.coordinate,contractCoords,label)});
  });
  const receipts=input.receipts.map((r,i)=>{
    guard();
    const label='回款第 '+(i+1)+' 条：';
    key(r.key,label+'流水号');
    if(ids.has(r.key)) reject(label+'流水号（业务 ID）重复，整个封存版本均须唯一，未生成结果。');
    ids.add(r.key);
    key(r.contractKey,label+'合同外键');
    const start=contractsByKey.get(r.contractKey);
    if(!start) reject(label+'没有对应合同，孤立流水须先治理。');
    raw(r.amount,r.day,label,false);
    if(r.day<start) reject(label+'到账日期早于合同生效日，当前口径不支持预付款。');
    return Object.freeze({key:r.key,contractKey:r.contractKey,amount:r.amount,day:r.day,
      coordinate:position(r.coordinate,receiptCoords,label)});
  });
  return Object.freeze({contracts:Object.freeze(contracts),receipts:Object.freeze(receipts)});
}

export function computePairRatio(input:PairRatioInput,query:PairRatioPeriod&Partial<Pick<PairRatioQuery,'group'>>,
    guard?:()=>void):PairRatioCalculation {
  const until=performance.now()+4500;
  const check=guard??(()=>{if(performance.now()>until) reject('双表回款率计算超过 4.5 秒，未生成结果。');});
  check();
  validatePeriod(query);
  const period=Object.freeze({from:query.from,asOf:query.asOf,noReceipts:query.noReceipts});
  const source=snapshot(input,query,check);
  const primary=sqliteRatio(source,period,check);
  const reference=ratioLedger(source,period,check);
  comparePairRatioPaths(primary,reference);
  if(primary.total.contracts+primary.excluded.contracts!==source.contracts.length||
     primary.total.receipts+primary.excluded.receiptsOutOfPeriod+primary.excluded.receiptsOutsideCohort!==source.receipts.length)
    reject('期间内外的笔数与封存来源不一致，未生成结果。');
  check();
  return {...primary,reference:{rows:reference.rows,groups:reference.groups,total:reference.total},
    verified:true,coverageComplete:primary.total.coverageComplete};
}
