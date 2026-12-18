import { DatabaseSync, type SQLOutputValue } from 'node:sqlite';
import { classifyRaw } from '@datapilot/ingest';
import type { PairRatioInput, PairRatioPath, PairRatioPeriod, PairRatioRow, PairRatioTrace } from '@datapilot/contracts';

// Decimal strings keep cents exact even when a single amount exceeds int64.
// All non-missing raw values were checked before either path was started.
function cents(raw:string) {
  if(classifyRaw(raw)!=='value') return null;
  const [integer,fraction='']=raw.split('.');
  return BigInt(integer!+fraction.padEnd(2,'0')).toString();
}
function fixed(n:bigint) {
  const digits=String(n).replace(/^-/,'').padStart(3,'0');
  return (n<0n?'-':'')+digits.slice(0,-2)+'.'+digits.slice(-2);
}
function render(x:Record<string,SQLOutputValue>,zero:boolean):PairRatioRow {
  const contracts=Number(x.n),receipts=Number(x.m),refunds=Number(x.refunds);
  const missingContracts=Number(x.missing),missingReceipts=Number(x.unknown),withoutReceipts=Number(x.absent);
  const d=BigInt(String(x.principal??'0')),a=BigInt(String(x.proceeds??'0'));
  const hasContract=contracts>missingContracts;
  const hasPayment=receipts>missingReceipts||(zero&&withoutReceipts>0);
  const incomplete=missingReceipts>0||(!zero&&withoutReceipts>0);
  const coverageComplete=contracts>0&&!missingContracts&&!incomplete;
  const denominatorStatus=!contracts?'empty':!hasContract?'all-missing':missingContracts?'partial':d===0n?'zero':'positive';
  const numeratorStatus=!contracts?'empty':!receipts?(zero?'confirmed-zero':'no-receipts'):
    !hasPayment?'all-missing':incomplete?'partial':a>0n?'positive':a<0n?'negative':refunds?'offset':'zero';
  let percent:string|null=null;
  if(coverageComplete&&d>0n) {
    const magnitude=a<0n?-a:a;
    const scaled=(magnitude*20000n+d)/(d*2n);
    percent=fixed(a<0n?-scaled:scaled);
  }
  return {key:String(x.name),contractYuan:hasContract?fixed(d):null,receiptYuan:hasPayment?fixed(a):null,percent,
    contracts,receipts,refunds,missingContracts,missingReceipts,withoutReceipts,coverageComplete,numeratorStatus,denominatorStatus};
}

// Each row of cohort is already at the contract grain. No detail join can multiply principal.
const measures=`
  COUNT(*) AS n, COUNT(*)-COUNT(c) AS missing, SUM(line_count=0) AS absent,
  SUM(line_count) AS m, SUM(unknown_count) AS unknown, SUM(refund_count) AS refunds,
  sum_cent(c) AS principal, sum_cent(paid) AS proceeds
  FROM cohort`;

export function sqliteRatio(input:PairRatioInput,period:PairRatioPeriod,guard:()=>void):PairRatioPath {
  const {from,asOf,noReceipts}=period;
  const db=new DatabaseSync(':memory:',{allowExtension:false,enableDoubleQuotedStringLiterals:false});
  try {
    db.exec(`
      PRAGMA trusted_schema=OFF; PRAGMA temp_store=MEMORY;
      CREATE TABLE contracts(k TEXT UNIQUE NOT NULL, g TEXT, day TEXT NOT NULL, c TEXT, part INTEGER, line INTEGER) STRICT;
      CREATE TABLE receipts(id TEXT UNIQUE NOT NULL, k TEXT NOT NULL, day TEXT NOT NULL, c TEXT, part INTEGER, line INTEGER) STRICT;
      CREATE INDEX receipt_key ON receipts(k);
      BEGIN`);
    const contract=db.prepare('INSERT INTO contracts VALUES(?,?,?,?,?,?)');
    const receipt=db.prepare('INSERT INTO receipts VALUES(?,?,?,?,?,?)');
    for(const row of input.contracts) {
      guard();
      contract.run(row.key,row.group,row.day,cents(row.amount),row.coordinate.part,row.coordinate.row);
    }
    for(const row of input.receipts) {
      guard();
      receipt.run(row.key,row.contractKey,row.day,cents(row.amount),row.coordinate.part,row.coordinate.row);
    }
    db.exec('COMMIT');
    db.aggregate<string>('sum_cent',{start:'0',step:(sum,v)=>v===null?sum:(BigInt(sum)+BigInt(String(v))).toString()});
    // Both bounds are business dates, not a relationship validity window.
    guard();
    db.prepare(`
      CREATE TEMP TABLE cohort AS
      WITH paid_by_contract AS MATERIALIZED (
        SELECT k, COUNT(*) AS n, COUNT(*)-COUNT(c) AS missing,
               COUNT(*) FILTER (WHERE substr(c,1,1)='-') AS refunds, sum_cent(c) AS cents
        FROM receipts WHERE day BETWEEN ? AND ? GROUP BY k
      )
      SELECT h.rowid AS seq,h.k,h.g,h.c,h.part,h.line,
             COALESCE(p.n,0) AS line_count, COALESCE(p.missing,0) AS unknown_count,
             COALESCE(p.refunds,0) AS refund_count,p.cents AS paid
      FROM contracts AS h LEFT JOIN paid_by_contract AS p ON h.k=p.k
      WHERE h.day BETWEEN ? AND ?`).run(from,asOf,from,asOf);
    db.exec('CREATE UNIQUE INDEX cohort_key ON cohort(k); PRAGMA query_only=ON');
    const toRow=(x:Record<string,SQLOutputValue>)=>{guard();return render(x,noReceipts==='confirmed-zero');};
    guard();
    const rows=db.prepare('SELECT k AS name,'+measures+' GROUP BY seq ORDER BY seq').all().map(toRow);
    const groups=db.prepare('SELECT g AS name,'+measures+' WHERE g IS NOT NULL GROUP BY g ORDER BY MIN(seq)').all().map(toRow);
    const total=toRow(db.prepare("SELECT '合计' AS name,"+measures).get()!);
    const trace:PairRatioTrace[]=db.prepare('SELECT k,g,part,line FROM cohort ORDER BY seq').all().map(x=>({
      key:String(x.k),group:x.g===null?null:String(x.g),contract:{part:Number(x.part),row:Number(x.line)},receipts:[]
    }));
    const provenance=new Map(trace.map(t=>[t.key,t.receipts]));
    // The only row-level join is for provenance; it never reads either amount.
    for(const x of db.prepare(`
      SELECT r.k,r.id,r.part,r.line FROM receipts r JOIN cohort c ON r.k=c.k
      WHERE r.day BETWEEN ? AND ? ORDER BY r.rowid`).iterate(from,asOf)) {
      guard();
      provenance.get(String(x.k))!.push({id:String(x.id),coordinate:{part:Number(x.part),row:Number(x.line)}});
    }
    const excluded=db.prepare(`
      SELECT (SELECT COUNT(*) FROM contracts WHERE day NOT BETWEEN ? AND ?) AS h,
             COUNT(*) FILTER(WHERE day NOT BETWEEN ? AND ?) AS r,
             COUNT(*) FILTER(WHERE day BETWEEN ? AND ? AND NOT EXISTS (SELECT 1 FROM cohort WHERE cohort.k=receipts.k)) AS o
      FROM receipts`).get(from,asOf,from,asOf,from,asOf)!;
    guard();
    return {rows,groups,total,trace,excluded:{contracts:Number(excluded.h),
      receiptsOutOfPeriod:Number(excluded.r),receiptsOutsideCohort:Number(excluded.o)}};
  } finally {db.close();}
}
