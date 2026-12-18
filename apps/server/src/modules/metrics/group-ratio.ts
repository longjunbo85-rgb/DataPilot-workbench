import { DatabaseSync } from 'node:sqlite';
import type { GroupMetricRow } from '@datapilot/contracts';

export interface RawRow { key:string; amount:string|null; denominator:string|null }

// A ratio is the ratio of two sums over exactly the same complete source rows.
// Keep all input groups, even if every row in one group is excluded.
export function checkRatio(input:RawRow[]):GroupMetricRow[] {
  const db=new DatabaseSync(':memory:',{allowExtension:false,enableDoubleQuotedStringLiterals:false});
  function cents(v:string|null) {
    if(v===null) return null;
    const [whole,part='']=v.split('.');
    return BigInt(whole!+part.padEnd(2,'0')).toString();
  }
  function decimal(v:bigint) {
    const digits=String(v).replace(/^-/,'').padStart(3,'0');
    return (v<0n?'-':'')+digits.slice(0,-2)+'.'+digits.slice(-2);
  }
  try {
    db.exec('PRAGMA temp_store=MEMORY; PRAGMA trusted_schema=OFF; CREATE TABLE items(k TEXT NOT NULL,n TEXT,d TEXT) STRICT; BEGIN');
    const add=db.prepare('INSERT INTO items VALUES (?,?,?)');
    for(const row of input) add.run(row.key,cents(row.amount),cents(row.denominator));
    db.exec('COMMIT; PRAGMA query_only=ON');
    db.aggregate<string>('plus_cents',{start:'0',step:(sum,v)=>(BigInt(sum)+BigInt(String(v))).toString()});
    const rows=db.prepare('SELECT k,count(*) AS total,count(*) FILTER(WHERE paired) AS m,'+
      'plus_cents(n) FILTER(WHERE paired) AS numerator,plus_cents(d) FILTER(WHERE paired) AS denominator '+
      'FROM (SELECT rowid AS seq,*,n IS NOT NULL AND d IS NOT NULL AS paired FROM items) GROUP BY k ORDER BY min(seq)').all();
    return rows.map(row=>{
      const key=String(row.k), count=Number(row.total), measured=Number(row.m);
      if(!measured) return {key,count,measured,sumYuan:null,ratio:{denominatorYuan:null,percent:null,status:'no-pairs'}};
      const n=BigInt(String(row.numerator)),d=BigInt(String(row.denominator));
      const sumYuan=decimal(n),denominatorYuan=decimal(d);
      if(d===0n) return {key,count,measured,sumYuan,ratio:{denominatorYuan,percent:null,status:'zero-denominator'}};
      const num=n<0n?-n:n,den=d<0n?-d:d;
      const rounded=(num*20000n+den)/(2n*den);
      const percent=decimal((n<0n)!==(d<0n)?-rounded:rounded);
      return {key,count,measured,sumYuan,ratio:{denominatorYuan,percent,status:'ok'}};
    });
  } finally {db.close();}
}

// Re-read the original tokens. This path shares neither cent conversion,
// grouping, arithmetic nor decimal formatting with the SQLite path.
export function ratioLedger(input:RawRow[]):GroupMetricRow[] {
  function parse(v:string) {
    const [units,part='']=v.replace(/^[+-]/,'').split('.');
    const fraction=part.length===0?0n:BigInt(part)*(part.length===1?10n:1n);
    return (v[0]==='-'?-1n:1n)*(BigInt(units!)*100n+fraction);
  }
  function format(v:bigint) {
    const a=v<0n?-v:v;
    return (v<0n?'-':'')+String(a/100n)+'.'+String(a%100n).padStart(2,'0');
  }
  const groups=new Map<string,{count:number;measured:number;top:bigint;bottom:bigint}>();
  for(const {key,amount,denominator} of input) {
    const g=groups.get(key)??{count:0,measured:0,top:0n,bottom:0n};
    groups.set(key,g);
    g.count++;
    if(amount===null||denominator===null) continue;
    g.measured++;
    g.top+=parse(amount);
    g.bottom+=parse(denominator);
  }
  return [...groups].map(([key,{count,measured,top,bottom}])=>{
    let percent:string|null=null;
    if(bottom!==0n) {
      const scaled=top*10000n;
      let result=scaled/bottom;
      const remainder=scaled%bottom;
      if((remainder<0n?-2n:2n)*remainder>=(bottom<0n?-bottom:bottom))
        result+=top*bottom<0n?-1n:1n;
      percent=format(result);
    }
    return {key,count,measured,sumYuan:measured?format(top):null,
      ratio:{denominatorYuan:measured?format(bottom):null,percent,
        status:!measured?'no-pairs':bottom===0n?'zero-denominator':'ok'}};
  });
}
