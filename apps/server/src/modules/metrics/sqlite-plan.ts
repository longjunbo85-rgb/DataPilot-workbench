import { DatabaseSync } from 'node:sqlite';
import type { MetricInput, MetricRow, Period } from './model.js';

// Closed plans only. No user-controlled SQL, relation, path or identifier enters
// a prepared statement. TEXT cents plus a BigInt aggregate bypass SQLite REAL
// coercion and its signed 64-bit SUM overflow for large exact financial values.
const byContract = `
  SELECT contract_id, count(*) AS receipt_count, cents_sum(cents) AS paid
    FROM receipts WHERE paid_day BETWEEN ? AND ?
   GROUP BY contract_id`;
const byReceipt = `
  SELECT contract_id, 1 AS receipt_count, cents AS paid
    FROM receipts WHERE paid_day BETWEEN ? AND ?`;
export function paymentSql(mode:Period['mode']) {
  return mode==='contract-grain'?byContract:byReceipt;
}
export function sqlFor(mode:Period['mode']) {
  return `WITH payments AS (${paymentSql(mode)}),
  eligible AS (
    SELECT * FROM contracts WHERE start_day BETWEEN ? AND ? AND (? IS NULL OR state = ?)
  )
  SELECT s.id AS subjectId, count(c.id) AS contractCount,
         cents_sum(c.cents) AS capital, coalesce(sum(p.receipt_count),0) AS receiptCount,
         cents_sum(p.paid) AS paid
    FROM subjects AS s
    LEFT JOIN eligible AS c ON c.subject_id=s.id
    LEFT JOIN payments AS p ON p.contract_id=c.id
   GROUP BY s.id ORDER BY s.ordinal`;
}

function cents(raw:string):string {
  const [whole,fraction='']=raw.split('.');
  return BigInt(whole!+fraction.padEnd(2,'0')).toString();
}
function decimal(value:bigint):string {
  const digits=(value<0n?-value:value).toString().padStart(3,'0');
  return (value<0n?'-':'')+digits.slice(0,-2)+'.'+digits.slice(-2);
}
function rate(paid:bigint,capital:bigint) {
  if (capital===0n) return null;
  // Hundredths of one percent, half away from zero, final rounding only.
  const n=(paid<0n?-paid:paid)*10000n;
  return decimal((paid<0n?-1n:1n)*((2n*n+capital)/(2n*capital)));
}

type Raw = {subjectId:string; contractCount:number; capital:string; receiptCount:number; paid:string};

/** Call after validateInput. This DB is private, wholly in memory and read-only
 * after loading. It has no attachment to the project/application database. */
export function runSqlite(input:MetricInput,period:Period):MetricRow[] {
  const db=new DatabaseSync(':memory:',{allowExtension:false,enableDoubleQuotedStringLiterals:false});
  try {
    db.exec(`PRAGMA temp_store=MEMORY; PRAGMA trusted_schema=OFF;
      CREATE TABLE subjects(id TEXT PRIMARY KEY, ordinal INTEGER NOT NULL) STRICT;
      CREATE TABLE contracts(id TEXT PRIMARY KEY,subject_id TEXT NOT NULL,cents TEXT NOT NULL,
        start_day TEXT NOT NULL,state TEXT) STRICT;
      CREATE TABLE receipts(id TEXT PRIMARY KEY,contract_id TEXT NOT NULL,cents TEXT NOT NULL,paid_day TEXT NOT NULL) STRICT;
      CREATE INDEX subject_contracts ON contracts(subject_id);
      CREATE INDEX contract_receipts ON receipts(contract_id);`);
    db.aggregate<string>('cents_sum',{
      start:'0',step:(sum,value)=>value===null?sum:(BigInt(sum)+BigInt(String(value))).toString()
    });
    const s=db.prepare('INSERT INTO subjects VALUES(?,?)');
    const c=db.prepare('INSERT INTO contracts VALUES(?,?,?,?,?)');
    const r=db.prepare('INSERT INTO receipts VALUES(?,?,?,?)');
    db.exec('BEGIN');
    input.subjects.forEach((row,i)=>s.run(row.subjectId,i));
    for (const row of input.contracts) c.run(row.contractId,row.subjectId,cents(row.amount),row.startDay,row.status??null);
    for (const row of input.receipts) r.run(row.receiptId,row.contractId,cents(row.amount),row.paidDay);
    db.exec('COMMIT; PRAGMA query_only=ON;');
    const {from,asOf,mode,activeValue}=period;
    const rows=db.prepare(sqlFor(mode)).all(from,asOf,from,asOf,activeValue,activeValue) as unknown as Raw[];
    return rows.map(({subjectId,contractCount,capital,receiptCount,paid})=>({
      subjectId,contractCount,contractAmount:decimal(BigInt(capital)),receiptCount,
      receiptAmount:decimal(BigInt(paid)),ratePct:rate(BigInt(paid),BigInt(capital))
    }));
  } finally {db.close();}
}
