// Self-contained computation in a permission-limited child, never the project database.
import { DatabaseSync } from 'node:sqlite';
export type Lane = 'left'|'middle'|'right';
export type Slot = {side:Lane; index:number};
type Key = {a:number;b:number};
export type ChainPlan = {
  first:Key[]; second:Key[]; joinType:'LEFT'|'INNER'; columns:Slot[]; amount?:Slot; limit:number;
};
type Cell = string|null;
type Source = Cell[][];
type Triple = [number,number|null,number|null];
export type ChainInput = Record<Lane,Source> & {plan:ChainPlan; maxJoinRows:number; maxResultBytes:number};
export type ChainOutput = {
  sql:string; params:string[]; indexes:Triple[]; rows:Source; totalRows:number;
  diagnostics:{
    leftRows:number; middleRows:number; rightRows:number; firstJoinRows:number; joinRows:number;
    leftRepeated:number; middleRepeated:number; rightRepeated:number;
    leftDropped:number; middleDropped:number; rightDropped:number;
    amount?:ReturnType<typeof aggregate>;
  };
};
export type ChainReply = {ok:true;output:ChainOutput} | {ok:false;reason:'failed'|'fanout'|'size'} |
  {ok:false;reason:'decimal';index:number};

// Restrict amount arithmetic to plain decimals: 38 digits, at most 18 after the point.
// Formatting is canonical, but projected cells always remain the original text.
const unit = 10n ** 18n;
function decimal(raw: Cell): bigint | null {
  if (!raw || raw.length > 40) return null;
  const parts = /^([+-]?)([0-9]{1,38})(?:\.([0-9]{1,18}))?$/.exec(raw);
  if (!parts) return null;
  const whole = parts[2]!, fraction = parts[3] ?? '';
  if (whole.length + fraction.length > 38) return null;
  const exact = BigInt(whole) * unit + BigInt(fraction.padEnd(18, '0'));
  return parts[1] === '-' ? -exact : exact;
}
function format(n: bigint): string {
  const magnitude = n < 0n ? -n : n;
  const fraction = (magnitude % unit).toString().padStart(18, '0').replace(/0+$/, '');
  return (n < 0n ? '-' : '') + (magnitude / unit).toString() + (fraction ? '.' + fraction : '');
}
function aggregate(values:bigint[], occurrences:Uint32Array) {
  let input=0n, joined=0n, extra=0n, dropped=0n, unique=0n;
  values.forEach((v,i) => {
    const n = occurrences[i]!;
    input += v;
    if (n) unique += v; else dropped += v;
    joined += BigInt(n)*v;
    if (n > 1) extra += BigInt(n-1)*v;
  });
  return {input:format(input), joined:format(joined), extra:format(extra), dropped:format(dropped),
    filtered:format(joined), uniqueFiltered:format(unique)};
}
function ensure(valid: unknown): asserts valid {
  if (!valid) throw Error('Invalid bounded plan');
}
function inRange(n: number, min: number, max: number) {
  return Number.isSafeInteger(n) && n >= min && n <= max;
}
function load(db:DatabaseSync, table:'lhs'|'mid'|'rhs', rows:Source) {
  const width = rows[0]!.length;
  ensure(inRange(width, 1, 40));
  const columns = Array.from({length:width}, (_, i) => 'c' + i + ' TEXT COLLATE BINARY');
  db.exec('CREATE TABLE ' + table + ' (idx INTEGER PRIMARY KEY, ' + columns.join(', ') + ') STRICT');
  const insert = db.prepare('INSERT INTO ' + table + ' VALUES (?,' + columns.map(() => '?').join(',') + ')');
  rows.forEach((row, index) => {
    ensure(row.length === width);
    insert.run(index, ...row);
  });
}


// Bound both intermediate and final cardinalities using exact TEXT composite keys before evaluating SQL.
// Equality is byte-preserving; the signed T4 keys must be nonempty and non-null.
function preflight({left,middle,right,plan}:ChainInput) {
  const key = (row:Cell[], keys:Key[], side:'a'|'b') => JSON.stringify(keys.map(k => {
    const value=row[k[side]];
    ensure(typeof value === 'string' && value.length > 0);
    return value;
  }));
  const bucket = (rows:Source,keys:Key[],side:'a'|'b') => {
    const map=new Map<string,number>();
    for (const row of rows) {
      const id=key(row,keys,side);
      map.set(id,(map.get(id) ?? 0)+1);
    }
    return map;
  };
  const parents=bucket(left,plan.first,'a'), children=bucket(right,plan.second,'b');
  const reached=new Set<string>();
  let firstJoinRows=0, joinRows=0;
  for (const row of middle) {
    const id=key(row,plan.first,'b');
    const n=parents.get(id) ?? 0;
    const m=children.get(key(row,plan.second,'a')) ?? 0;
    reached.add(id);
    firstJoinRows+=n;
    joinRows+=n*(m || (plan.joinType === 'LEFT' ? 1 : 0));
  }
  if (plan.joinType === 'LEFT') for (const [id,n] of parents) {
    if (!reached.has(id)) { firstJoinRows+=n; joinRows+=n; }
  }
  return {firstJoinRows,joinRows};
}

function calculate(input:ChainInput):ChainReply {
  const {left,middle,right,plan,maxJoinRows,maxResultBytes}=input;
  ensure(inRange(plan.first.length,1,8) && inRange(plan.second.length,1,8));
  ensure(inRange(plan.columns.length,1,20) && inRange(plan.limit,1,200));
  ensure(inRange(maxJoinRows,1,50000) && inRange(maxResultBytes,1,1048576));
  ensure(plan.joinType === 'LEFT' || plan.joinType === 'INNER');
  for (const rows of [left,middle,right]) ensure(inRange(rows.length,1,5000));
  function col(side:Lane, index:number) {
    ensure(side === 'left' || side === 'middle' || side === 'right');
    ensure(inRange(index,0,input[side][0]!.length-1));
    return (side === 'left' ? 'l' : side === 'middle' ? 'm' : 'r') + '.c' + index;
  }
  const on=(keys:Key[],a:Lane,b:Lane) => keys.map(k => col(a,k.a)+' = '+col(b,k.b)).join(' AND ');
  const first=' FROM lhs AS l '+plan.joinType+' JOIN mid AS m INDEXED BY mk ON '+on(plan.first,'left','middle');
  const from=first+'\n  '+plan.joinType+' JOIN rhs AS r INDEXED BY rk ON '+on(plan.second,'middle','right');
  const pick=plan.columns.map((c,i) => col(c.side,c.index)+' AS v'+i);
  const {firstJoinRows,joinRows}=preflight(input);
  if (firstJoinRows>maxJoinRows || joinRows>maxJoinRows) return {ok:false,reason:'fanout'};
  const values:bigint[]=[];
  if (plan.amount) {
    const {side,index}=plan.amount;
    col(side,index);
    for (const [i,row] of input[side].entries()) {
      const value=decimal(row[index] ?? null);
      if (value===null) return {ok:false,reason:'decimal',index:i};
      values.push(value);
    }
  }
  const db=new DatabaseSync(':memory:',{allowExtension:false,enableDoubleQuotedStringLiterals:false});
  try {
    db.exec('PRAGMA temp_store=MEMORY; PRAGMA trusted_schema=OFF; PRAGMA max_page_count=12288; BEGIN');
    load(db,'lhs',left); load(db,'mid',middle); load(db,'rhs',right);
    db.exec('CREATE INDEX mk ON mid ('+plan.first.map(k=>'c'+k.b).join(',')+')');
    db.exec('CREATE INDEX rk ON rhs ('+plan.second.map(k=>'c'+k.b).join(',')+')');
    db.exec('COMMIT; PRAGMA query_only=ON');
    const counts={left:new Uint32Array(left.length),middle:new Uint32Array(middle.length),right:new Uint32Array(right.length)};
    const indexes:Triple[]=[], rows:Source=[];
    const ids='SELECT l.idx AS li, m.idx AS mi, r.idx AS ri'+from+'\n  ORDER BY l.idx, m.idx, r.idx';
    ensure(db.prepare('SELECT count(*) AS n'+first).get()?.n === firstJoinRows);
    let totalRows=0, bytes=2;
    for (const row of db.prepare(ids+' LIMIT ?').iterate(maxJoinRows+1)) {
      if (++totalRows>maxJoinRows) return {ok:false,reason:'fanout'};
      const li=Number(row.li),mi=row.mi===null?null:Number(row.mi),ri=row.ri===null?null:Number(row.ri);
      counts.left[li]!++;
      if (mi!==null) counts.middle[mi]!++;
      if (ri!==null) counts.right[ri]!++;
      if (indexes.length < plan.limit) {
        const indexBySide={left:li,middle:mi,right:ri};
        const projected=plan.columns.map(({side,index}) => {
          const n=indexBySide[side];
          return n===null?null:input[side][n]![index];
        });
        bytes+=Buffer.byteLength(JSON.stringify(projected),'utf8')+1;
        if (bytes>maxResultBytes) return {ok:false,reason:'size'};
        indexes.push([li,mi,ri]);
      }
    }
    ensure(totalRows===joinRows);
    const sql='WITH picked AS MATERIALIZED (\n  '+ids+' LIMIT CAST(? AS INTEGER)\n)\n'+
      'SELECT p.li, p.mi, p.ri, '+pick.join(', ')+
      '\nFROM picked AS p JOIN lhs AS l ON l.idx=p.li LEFT JOIN mid AS m ON m.idx=p.mi'+
      '\nLEFT JOIN rhs AS r ON r.idx=p.ri ORDER BY p.li, p.mi, p.ri';
    const params=[String(plan.limit)];
    for (const row of db.prepare(sql).iterate(...params)) {
      const triple=indexes[rows.length]!;
      ensure(row.li===triple[0] && row.mi===triple[1] && row.ri===triple[2]);
      rows.push(plan.columns.map((_,i)=>row['v'+i] as Cell));
    }
    ensure(rows.length===indexes.length);
    const repeats=(s:Lane)=>counts[s].filter(n=>n>1).length;
    const dropped=(s:Lane)=>counts[s].filter(n=>n===0).length;
    const diagnostics:ChainOutput['diagnostics']={
      leftRows:left.length,middleRows:middle.length,rightRows:right.length,firstJoinRows,joinRows,
      leftRepeated:repeats('left'),middleRepeated:repeats('middle'),rightRepeated:repeats('right'),
      leftDropped:dropped('left'),middleDropped:dropped('middle'),rightDropped:dropped('right')
    };
    if (plan.amount) diagnostics.amount=aggregate(values,counts[plan.amount.side]);
    return {ok:true,output:{sql,params,indexes,rows,totalRows,diagnostics}};
  } finally { db.close(); }
}
process.once('message', (input:ChainInput) => {
  let result: ChainReply;
  try { result = calculate(input); }
  catch { result = {ok:false, reason:'failed'}; }
  process.send!(result, () => { if (process.connected) process.disconnect(); });
});
