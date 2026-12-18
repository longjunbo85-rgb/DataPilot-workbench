import {DatabaseSync} from 'node:sqlite';
import {randomUUID,createHash} from 'node:crypto';
import {checkLedger,cents,type LedgerInput,type Metric} from '@datapilot/contracts';

export function calculate(d:LedgerInput, fixed:boolean){
  checkLedger(d);
  const db=new DatabaseSync(':memory:');
  const next=d.month===6?'2026-07-01':'2026-08-01';
  const params={start:'2026-01-01',next};
  const sql=`WITH receipts AS (
  SELECT contract, ${fixed?'SUM(amount)':'amount'} AS paid FROM payments
  WHERE day >= :start AND day < :next${fixed?' GROUP BY contract':''}
)
SELECT s.id AS owner, COUNT(c.id) AS count,
       COALESCE(SUM(c.amount),0) AS amount,
       COALESCE(SUM(r.paid),0) AS paid
FROM subjects s
LEFT JOIN contracts c ON c.owner=s.id
  AND c.day >= :start AND c.day < :next
  AND (c.revoked IS NULL OR c.revoked >= :next)
LEFT JOIN receipts r ON r.contract=c.id
GROUP BY s.id ORDER BY s.rowid`;
  try{
    db.exec('CREATE TABLE subjects(id TEXT PRIMARY KEY); CREATE TABLE contracts(id TEXT PRIMARY KEY,owner TEXT,amount INTEGER,day TEXT,revoked TEXT); CREATE TABLE payments(id TEXT PRIMARY KEY,contract TEXT,amount INTEGER,day TEXT); BEGIN');
    const a=db.prepare('INSERT INTO subjects VALUES(?)'),b=db.prepare('INSERT INTO contracts VALUES(?,?,?,?,?)'),c=db.prepare('INSERT INTO payments VALUES(?,?,?,?)');
    for(const id of d.subjects)a.run(id);
    for(const r of d.contracts)b.run(r.id,r.owner,cents(r.amount,d.unit),r.date,r.revoked||null);
    for(const r of d.payments)c.run(r.id,r.contract,cents(r.amount,d.unit),r.date);
    db.exec('COMMIT; PRAGMA query_only=ON');
    const rows=db.prepare(sql).all(params) as unknown as Metric[];
    return {id:randomUUID(),snapshot:createHash('sha256').update(JSON.stringify(d)).digest('hex'),sql,params,rows};
  }finally{db.close();}
}
