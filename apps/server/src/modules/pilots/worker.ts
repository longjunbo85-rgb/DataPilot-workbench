// Isolated SQLite worker. This module has no runtime dependency on the app,
// project filesystem, configuration, or user SQL. Do not import it in-process.
import { DatabaseSync } from 'node:sqlite';
import type { Plan } from './parser.js';

export interface WorkerInput {
  plan: Plan;
  width: number;
  records: Array<Array<string | null>>;
  params: string[];
  maxResultBytes: number;
}
export interface WorkerOutput {
  indexes: number[];
  rows: Array<Array<string|null>>;
  truncated: boolean;
}
export type WorkerReply = { ok:true; output:WorkerOutput } | { ok:false; reason:'size'|'failed' };

function calculate({plan,width,records,params,maxResultBytes}: WorkerInput): WorkerReply {
  if (!Number.isSafeInteger(width) || width < 1 || width > 32 ||
      records.length > 5000 || !plan.columns.length || plan.columns.length > 32 ||
      !Number.isSafeInteger(plan.limit) || plan.limit < 1 || plan.limit > 200) {
    throw Error('Invalid bounded plan');
  }
  const names = Array.from({length:width},(_,i)=>'c'+i);
  const name = (n: number):string => {
    if (!Number.isSafeInteger(n) || n < 0 || n >= width) throw Error('Invalid field');
    return names[n]!;
  };
  const db = new DatabaseSync(':memory:', {
    allowExtension:false, enableDoubleQuotedStringLiterals:false
  });
  try {
    db.exec('PRAGMA temp_store=MEMORY; PRAGMA trusted_schema=OFF; PRAGMA max_page_count=4096;');
    db.exec('CREATE TABLE input (idx INTEGER PRIMARY KEY, '+names.map(n=>n+' TEXT').join(', ')+') STRICT; BEGIN');
    const insert = db.prepare('INSERT INTO input VALUES (?,'+names.map(()=>'?').join(',')+')');
    records.forEach((row,i) => insert.run(i,...row));
    db.exec('COMMIT; PRAGMA query_only=ON');
    const conditions = plan.filters.map(({col,op}) => {
      const key = name(col);
      switch (op) {
        case '=': return key+' = ?';
        case '<>': return key+' <> ?';
        case 'IS NULL': return key+' IS NULL';
        case 'IS NOT NULL': return key+' IS NOT NULL';
        default: throw Error('Invalid operator');
      }
    });
    const pick = plan.columns.map(name);
    const statement = 'SELECT idx,'+pick.join(',')+' FROM input'+
      (conditions.length ? ' WHERE '+conditions.join(' AND ') : '')+
      ' ORDER BY '+ (plan.order ? name(plan.order.col)+' COLLATE BINARY '+
        (plan.order.descending?'DESC':'ASC')+', ' : '')+'idx ASC LIMIT ?';
    const result: WorkerOutput = {indexes:[],rows:[],truncated:false};
    let bytes = 0;
    for (const r of db.prepare(statement).iterate(...params,plan.limit+1)) {
      if (result.rows.length === plan.limit) {
        result.truncated=true;
        break;
      }
      const row = pick.map(k=>r[k] as string|null);
      bytes += Buffer.byteLength(JSON.stringify(row),'utf8') + 1;
      if (bytes > maxResultBytes) return {ok:false,reason:'size'};
      result.indexes.push(Number(r.idx));
      result.rows.push(row);
    }
    return {ok:true,output:result};
  } finally {
    db.close();
  }
}

process.once('message',(input:WorkerInput)=>{
  let reply:WorkerReply;
  try {reply=calculate(input)}
  catch {reply={ok:false,reason:'failed'}}
  process.send!(reply,()=>{ if (process.connected) process.disconnect(); });
});
