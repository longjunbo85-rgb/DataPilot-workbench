import { DatabaseSync } from 'node:sqlite';
import type { PairLocation, PairRow, PairTrace } from '@datapilot/contracts';
import { classifyRaw } from '@datapilot/ingest';
import { METRIC_LIMITS, reject } from './model.js';

type Input={rows:string[][];coordinates:PairLocation[]};
function key(value:string|undefined,role:string,n:number):string {
  if (!value || value!==value.trim() || /[\x00-\x1f\x7f]/.test(value) ||
      Buffer.byteLength(value)>METRIC_LIMITS.idBytes || classifyRaw(value)!=='value') {
    reject(role+'第 '+n+' 条的关联键为空、含控制符或首尾空格，或超过 160 字节。请先治理后再核对。');
  }
  return value;
}
function validate(a:Input,b:Input) {
  for(const t of [a,b]) if(!t.rows.length||t.rows.length!==t.coordinates.length||t.rows.length>METRIC_LIMITS.rowsPerTable)
    reject('双表核对要求每张表 1 至 5,000 条完整输入及对应来源位置。');
  const keys=new Set<string>();
  a.rows.forEach(([raw],i)=>{
    const k=key(raw,'主表',i+1);
    if(keys.has(k)) reject('主表第 '+(i+1)+' 条的关联键重复，不能按主键汇总。');
    keys.add(k);
  });
  b.rows.forEach(([raw,money],i)=>{
    if(!keys.has(key(raw,'明细表',i+1))) reject('明细表第 '+(i+1)+' 条没有对应主表记录，核对已停止。');
    if(typeof money!=='string')reject('缺少金额列。');
    const kind=classifyRaw(money);
    if(kind!=='empty'&&kind!=='null'&&!/^[+-]?\d{1,36}(?:\.\d{1,2})?$/.test(money))
      reject('明细表第 '+(i+1)+' 条的金额不是有效元值。最多 36 位整数、两位小数；不转换单位或占位符。');
  });
}

// Exact text comparison, parameterized inserts, and integer cents beyond SQLite int64.
function sqlRows(a:Input,b:Input) {
  const db=new DatabaseSync(':memory:',{allowExtension:false,enableDoubleQuotedStringLiterals:false});
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA temp_store=MEMORY; '+
      'CREATE TABLE masters(k TEXT NOT NULL UNIQUE) STRICT; CREATE TABLE details(k TEXT NOT NULL,c TEXT) STRICT; '+
      'CREATE INDEX by_key ON details(k); BEGIN');
    const master=db.prepare('INSERT INTO masters VALUES(?)'), item=db.prepare('INSERT INTO details VALUES(?,?)');
    for(const r of a.rows) master.run(r[0]!);
    for(const r of b.rows) {
      const raw=r[1]!;
      if(classifyRaw(raw)==='value'){
        const [whole,decimals='']=raw.split('.');
        item.run(r[0]!,BigInt(whole!+decimals.padEnd(2,'0')).toString());
      }else item.run(r[0]!,null);
    }
    db.exec('COMMIT; PRAGMA query_only=ON');
    db.aggregate<string>('plus_cents',{start:'0',step:(n,x)=>x===null?n:(BigInt(n)+BigInt(String(x))).toString()});
    const format=(s:string)=>{
      const digits=s.replace(/^-/,'').padStart(3,'0');
      return (s.startsWith('-')?'-':'')+digits.slice(0,-2)+'.'+digits.slice(-2);
    };
    const rows:PairRow[]=db.prepare('SELECT a.k AS k, count(b.rowid) AS n, count(b.c) AS m, plus_cents(b.c) AS s '+
      'FROM masters a LEFT JOIN details b ON a.k=b.k GROUP BY a.rowid ORDER BY a.rowid').all()
      .map(({k,n,m,s})=>({key:String(k),count:Number(n),measured:Number(m),sumYuan:m?format(String(s)):null}));
    const total=db.prepare('SELECT count(*) AS n,count(c) AS m,plus_cents(c) AS s FROM details').get()!;
    return {rows,count:Number(total.n),measured:Number(total.m),sumYuan:total.m?format(String(total.s)):null};
  } finally {db.close();}
}

// This ledger never uses SQL rows, SQL grouping, or SQLite's decimal parser/formatter.
function ledger(a:Input,b:Input) {
  const bins=new Map<string,{count:number;measured:number;sum:bigint;trace:PairTrace}>();
  a.rows.forEach((row,i)=>bins.set(row[0]!,{count:0,measured:0,sum:0n,trace:{master:a.coordinates[i]!,details:[]}}));
  b.rows.forEach((r,i)=>{
    const bin=bins.get(r[0]!)!;
    bin.count++;
    bin.trace.details.push(b.coordinates[i]!);
    const value=r[1]!;
    if(['empty','null'].includes(classifyRaw(value))) return;
    const [,sign,units,rest]=/^([+-]?)(\d+)(?:\.(\d+))?$/.exec(value)!;
    const cents=BigInt(units!)*100n+BigInt(rest??'0')*(rest?.length===1?10n:1n);
    bin.sum+=sign==='-'?-cents:cents;
    bin.measured++;
  });
  const format=(sum:bigint)=>{
    const n=sum<0n?-sum:sum;
    return (sum<0n?'-':'')+String(n/100n)+'.'+String(n%100n).padStart(2,'0');
  };
  const reference:PairRow[]=[],trace:PairTrace[]=[];
  let cents=0n,details=0,unmatched=0,measured=0;
  for(const [key,row] of bins) {
    if(!row.count) unmatched++;
    details+=row.count; measured+=row.measured; cents+=row.sum;
    reference.push({key,count:row.count,measured:row.measured,sumYuan:row.measured?format(row.sum):null});
    trace.push(row.trace);
  }
  return {reference,trace,totals:{masters:bins.size,details,unmatched,measured,sumYuan:measured?format(cents):null}};
}

export function computePair(a:Input,b:Input) {
  validate(a,b);
  const sql=sqlRows(a,b);
  const {reference,trace,totals}=ledger(a,b);
  if(sql.rows.length!==a.rows.length||totals.details!==b.rows.length||sql.count!==totals.details||
    sql.measured!==totals.measured||sql.sumYuan!==totals.sumYuan||JSON.stringify(sql.rows)!==JSON.stringify(reference))
    reject('双表汇总与独立复算不一致，本次不生成核对回执。');
  return {rows:sql.rows,reference,totals,trace};
}
