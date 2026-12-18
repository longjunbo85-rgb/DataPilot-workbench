import { isDeepStrictEqual as same } from 'node:util';
import type { PairLocation, PairRatioCalculation, PairRatioPath, PairRatioPeriod,
  PairRatioQuery, PairRatioReport, PairRatioView } from '@datapilot/contracts';
import { classifyRaw } from '@datapilot/ingest';
import { checkPeriod, METRIC_LIMITS, reject } from '../metrics/model.js';
import { reconcileArchivedRows } from './ledger.js';

export function validKey(key:unknown):key is string {
  return typeof key==='string'&&!!key&&key===key.trim()&&Buffer.byteLength(key)<=METRIC_LIMITS.idBytes&&
    Buffer.from(key).toString()===key&&!/[\x00-\x1f\x7f]/.test(key)&&classifyRaw(key)==='value';
}
function exact(obj:unknown,keys:string[]) {
  return !!obj&&typeof obj==='object'&&!Array.isArray(obj)&&
    Object.keys(obj).length===keys.length&&keys.every(k=>Object.hasOwn(obj,k));
}
export function validPosition(c:PairLocation,seen:Set<string>,partLimit=Number.MAX_SAFE_INTEGER) {
  if(!exact(c,['part','row'])||!Number.isSafeInteger(c.part)||c.part<1||c.part>partLimit||
    !Number.isSafeInteger(c.row)||c.row<1) return false;
  const k=c.part+':'+c.row;
  if(seen.has(k)) return false;
  seen.add(k);
  return true;
}
export function validatePeriod(q:PairRatioPeriod) {
  if(!q||typeof q.from!=='string'||typeof q.asOf!=='string'||!['missing','confirmed-zero'].includes(q.noReceipts))
    reject('请选择有效期间及无流水处理规则。');
  checkPeriod({from:q.from,asOf:q.asOf,mode:'contract-grain',activeValue:null});
}

function viewOf(path:PairRatioView):PairRatioView {
  return {rows:path.rows,groups:path.groups,total:path.total};
}

/** First compare both complete pathways, including source coordinates and discarded cohorts. */
export function comparePairRatioPaths(primary:PairRatioPath,reference:PairRatioPath) {
  if(same(primary,reference)) return;
  const repeated=reference.trace.find(t=>t.receipts.length>1);
  const reason=repeated?'合同分片 '+repeated.contract.part+' 第 '+repeated.contract.row+' 行对应 '+
    repeated.receipts.length+' 笔流水，直接关联明细会重复计算合同额。':'请检查合同重复来源及流水归属。';
  reject('双表回款率与独立台账的合同、分组、总计或来源不一致，拒绝通过。'+reason);
}

const limit=METRIC_LIMITS.rowsPerTable;
const count=(n:number)=>Number.isSafeInteger(n)&&n>=0&&n<=limit;
function broken():never {reject('双表回款率回执的来源、金额、笔数、缺失状态或复算结果不一致。');}
const maxFen=10n**38n-1n;
const decimal=(s:string|null)=>s===null||typeof s==='string'&&s!=='-0.00'&&/^-?(?:0|[1-9]\d{0,39})\.\d{2}$/.test(s);
const fen=(s:string|null)=>s===null?0n:BigInt(s.replace('.',''));

/**
 * A portable receipt can prove internal arithmetic and source accounting, not authorship.
 * Recovery additionally checks the pinned definition, exact original bytes and source mapping.
 * Do not treat a recovered historical match as permission to execute against another project.
 */
export function assertPairRatioCalculation(value:unknown,q:PairRatioPeriod&Partial<Pick<PairRatioQuery,'group'>>):
  asserts value is PairRatioCalculation {
  validatePeriod(q);
  if(!value||typeof value!=='object') broken();
  const c=value as PairRatioCalculation;
  const {rows,groups,trace,excluded,total,reference}=c;
  if(c.verified!==true||!total||c.coverageComplete!==total.coverageComplete||!Array.isArray(rows)||
    rows.length>limit||!Array.isArray(trace)||trace.length!==rows.length||!Array.isArray(groups)||groups.length>rows.length||
    !exact(excluded,['contracts','receiptsOutOfPeriod','receiptsOutsideCohort'])||
    !count(excluded.contracts)||!count(excluded.receiptsOutOfPeriod)||!count(excluded.receiptsOutsideCohort)||
    !count(rows.length+excluded.contracts)||(!excluded.contracts&&excluded.receiptsOutsideCohort>0)||
    !exact(reference,['rows','groups','total'])||!same(viewOf(c),reference)) broken();

  const source=(value as Partial<PairRatioReport>).source;
  const contractPositions=new Set<string>(),paymentPositions=new Set<string>(),keys=new Set<string>(),ids=new Set<string>();
  const grouped=q.group===undefined?trace[0]?.group!=null:q.group!==null;
  for(const [i,r] of rows.entries()) {
    const t=trace[i];
    if(!r||!validKey(r.key)||keys.has(r.key)||!t||!exact(t,['key','group','contract','receipts'])||t.key!==r.key||
      (grouped?!validKey(t.group):t.group!==null)||!validPosition(t.contract,contractPositions,source?.left.acceptedParts)||
      !Array.isArray(t.receipts)||!count(r.receipts)||r.receipts!==t.receipts.length||ids.size+r.receipts>limit||
      !count(r.missingReceipts)||!count(r.refunds)||r.refunds+r.missingReceipts>r.receipts||
      !decimal(r.contractYuan)||!decimal(r.receiptYuan)) broken();
    keys.add(r.key);
    for(const line of t.receipts) {
      if(!exact(line,['id','coordinate'])||!validKey(line.id)||ids.has(line.id)||
        !validPosition(line.coordinate,paymentPositions,source?.right.acceptedParts)) broken();
      ids.add(line.id);
    }
    const principal=fen(r.contractYuan),paid=fen(r.receiptYuan),refunds=BigInt(r.refunds);
    // A refund is at least one negative cent; unknown cells never count as refunds.
    if(principal<0n||principal>maxFen||paid< -refunds*maxFen||
      paid>BigInt(r.receipts-r.missingReceipts-r.refunds)*maxFen-refunds) broken();
  }
  const receiptCount=ids.size+excluded.receiptsOutsideCohort+excluded.receiptsOutOfPeriod;
  if(!count(receiptCount)||source&&(source.left.scannedRows!==rows.length+excluded.contracts||
    source.right.scannedRows!==receiptCount)) broken();
  // Check even when both serialized views were changed together, including group attribution.
  if(!same(reconcileArchivedRows(rows,trace,q),reference)) broken();
}
