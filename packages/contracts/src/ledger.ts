// Browser and server share input validation. Neither path accepts a user SQL string.
export type LedgerInput = {
  subjects: string[];
  contracts: {id:string; owner:string; amount:string; date:string; revoked?:string}[];
  payments: {id:string; contract:string; amount:string; date:string}[];
  month: 6 | 7;
  unit: '元' | '万元';
  decision: string;
};
export type Metric = {owner:string; count:number; amount:number; paid:number};
export const samples = ():LedgerInput => ({
  subjects:['A','B'], month:6, unit:'元',decision:'合成教学字典 v1 · 合同与到账均为元',
  contracts:[
    {id:'C01',owner:'A',amount:'100',date:'2026-06-01'},
    {id:'C02',owner:'A',amount:'50',date:'2026-06-10'},
    {id:'C03',owner:'B',amount:'0',date:'2026-06-12'}
  ],
  payments:[
    {id:'P01',contract:'C01',amount:'20',date:'2026-06-05'},
    {id:'P02',contract:'C01',amount:'30',date:'2026-06-20'},
    {id:'P03',contract:'C02',amount:'10',date:'2026-07-10'}
  ]
});

export function cents(value:string,unit:string):number {
  const scale=unit==='元'?2:6;
  if(typeof value!=='string'|| !/^\d{1,12}(\.\d{1,6})?$/.test(value)) throw Error('金额应为非负十进制文本');
  const [a,b='']=value.split('.');
  if(b.slice(scale).replace(/0/g,''))throw Error('金额精度超过分，请调整口径');
  const amount=Number(a+b.slice(0,scale).padEnd(scale,'0'));
  if(!Number.isSafeInteger(amount))throw Error('金额超出安全范围');
  return amount;
}

export function checkLedger(d:LedgerInput) {
  if(!d || ![6,7].includes(d.month)||!['元','万元'].includes(d.unit)||typeof d.decision!=='string'||!d.decision.trim())throw Error('请先确认字典、金额单位与统计期间');
  if(![d.subjects,d.contracts,d.payments].every(rows=>Array.isArray(rows)&&rows.length<=5000)||!d.subjects.length||!d.contracts.length)throw Error('主体和合同不能为空，每表最多 5,000 行');
  const ids=new Set<string>(),owners=new Set<string>(),tx=new Set<string>();
  const unique=(s:Set<string>,v:string,table:string)=>{
    if(typeof v!=='string'|| !v.trim()||v!==v.trim()||v.length>100||s.has(v))throw Error(table+'主键缺失、重复或含首尾空白 '+String(v));
    s.add(v);
  };
  const date=(v:string)=>{
    if(typeof v!=='string'|| !/^\d{4}-\d\d-\d\d([ T]([01]\d|2[0-3]):[0-5]\d:[0-5]\d)?$/.test(v)||!Number.isFinite(Date.parse(v.slice(0,10)))||new Date(v.slice(0,10)).toISOString().slice(0,10)!==v.slice(0,10))throw Error('日期无效 '+v);
  };
  // Compare validated wall times only. A bare date starts at midnight; preserve raw input.
  const timeKey=(v:string)=>v.length===10?v+'T00:00:00':v.replace(' ','T');
  for(const id of d.subjects)unique(owners,id,'主体');
  const sizes=new Map<string,number>();
  for(const c of d.contracts){
    unique(ids,c.id,'合同'); date(c.date);
    if(c.revoked){date(c.revoked); if(timeKey(c.revoked)<timeKey(c.date))throw Error('撤销日早于生效日 '+c.id)}
    if(!owners.has(c.owner))throw Error(c.id+' → 未知主体 '+c.owner);
    cents(c.amount,d.unit);
  }
  let total=0;
  for(const p of d.payments){
    unique(tx,p.id,'流水');date(p.date);
    if(!ids.has(p.contract))throw Error(p.id+' → 未知合同 '+p.contract+'，请核对原始流水');
    total+=cents(p.amount,d.unit);
    sizes.set(p.contract,(sizes.get(p.contract)??0)+1);
  }
  for(const c of d.contracts)total+=cents(c.amount,d.unit)*(sizes.get(c.id)||1);
  if(!Number.isSafeInteger(total))throw Error('合计超出安全计算范围');
  return {matched:d.payments.length,unpaid:d.contracts.filter(c=>!sizes.has(c.id)).length};
}

export type MappedTable = {name:string; headings:string[]; rows:string[][]; keys:Record<string,number>; lines?:number[]};
export function mappedLedger(tables:MappedTable[],unit:LedgerInput['unit'],decision:string):LedgerInput{
  if(tables.length!==3)throw Error('需要主体、合同和流水三张表');
  const [a,b,c]=tables as [MappedTable,MappedTable,MappedTable];
  for(const t of tables){
    if(!t.headings.length||t.rows.some(r=>r.length!==t.headings.length))throw Error(t.name+' 列数不一致');
    const picks=Object.values(t.keys).filter(v=>v>=0);
    if(new Set(picks).size!==picks.length)throw Error(t.name+' 多个字段指向同一列');
  }
  const get=(t:MappedTable,r:string[],k:string)=>{
    const v=r[t.keys[k]??-1];
    if(v===undefined)throw Error(t.name+' 缺少字段 '+k);
    return v;
  };
  const d:LedgerInput={unit,decision,month:6,
    subjects:a.rows.map(r=>get(a,r,'id')),
    contracts:b.rows.map(r=>({id:get(b,r,'id'),owner:get(b,r,'owner'),date:get(b,r,'date'),amount:get(b,r,'amount'),revoked:r[b.keys['revoked']??-1]??''})),
    payments:c.rows.map(r=>({id:get(c,r,'id'),contract:get(c,r,'contract'),date:get(c,r,'date'),amount:get(c,r,'amount')}))};
  checkLedger(d);
  return d;
}

// The verifier walks primary records. It never consumes SQL aggregates as inputs.
export function reconcileLedger(d:LedgerInput, candidate:Metric[]){
  checkLedger(d);
  const end=d.month===6?'2026-06-30':'2026-07-31';
  const inside=(day:string)=>day.slice(0,10)>='2026-01-01' && day.slice(0,10)<=end;
  const totals=new Map(d.subjects.map(owner=>[owner,{owner,count:0,amount:0,paid:0}]));
  const contributions=new Map<string,{id:string;owner:string;amount:number;receipts:string[];paid:number}>();
  const excluded:{id:string;reason:string}[]=[];
  for(const c of d.contracts){
    if(!inside(c.date)||c.revoked&&c.revoked.slice(0,10)<=end){
      excluded.push({id:c.id,reason:!inside(c.date)?'期间外合同':'合同已撤销'});continue;
    }
    const entry=totals.get(c.owner)!;
    const amount=cents(c.amount,d.unit);
    entry.count++; entry.amount+=amount;
    contributions.set(c.id,{id:c.id,owner:c.owner,amount,receipts:[],paid:0});
  }
  for(const p of d.payments){
    const entry=contributions.get(p.contract);
    if(!inside(p.date)||!entry){
      excluded.push({id:p.id,reason:!inside(p.date)?'期间外流水':'关联的合同未生效或已撤销'});continue;
    }
    const amount=cents(p.amount,d.unit);
    entry.receipts.push(p.id); entry.paid+=amount;
    totals.get(entry.owner)!.paid+=amount;
  }
  const diffs:string[]=[];
  const seen=new Set<string>();
  for(const m of candidate){
    const expected=totals.get(m.owner);
    if(!expected || seen.has(m.owner)||expected.count!==m.count||expected.amount!==m.amount||expected.paid!==m.paid)diffs.push(m.owner);
    seen.add(m.owner);
  }
  for(const owner of totals.keys())if(!seen.has(owner))diffs.push(owner);
  return {expected:Array.from(totals.values()),contributions:Array.from(contributions.values()),excluded,diffs,passed:diffs.length===0};
}

export function percent(x:Metric){
  if(!x.amount)return '—';
  const value=(BigInt(x.paid)*20000n+BigInt(x.amount))/(2n*BigInt(x.amount));
  return String(value/100n)+'.'+String(value%100n).padStart(2,'0')+'%';
}

// File-only edition materializes the left join without a server.
export function fileTrial(d:LedgerInput,fixed:boolean){
  checkLedger(d);
  const next=d.month===6?'2026-07-01':'2026-08-01';
  const active=(date:string)=>date>='2026-01-01'&&date<next;
  const groups=new Map<string,number[]>();
  for(const r of d.payments.filter(p=>active(p.date))){
    if(!groups.has(r.contract))groups.set(r.contract,[]);
    groups.get(r.contract)!.push(cents(r.amount,d.unit));
  }
  const rows=new Map(d.subjects.map(owner=>[owner,{owner,amount:0,paid:0,count:0}]));
  for(const c of d.contracts.filter(c=>active(c.date)&&(!c.revoked||c.revoked>=next))){
    const matches=groups.get(c.id)??[0];
    const row=rows.get(c.owner)!;
    for(const value of fixed?[matches.reduce((a,b)=>a+b,0)]:matches){
      row.count++; row.amount+=cents(c.amount,d.unit); row.paid+=value;
    }
  }
  return Array.from(rows.values());
}

export function localPlan(question:string) {
  if(/七月|7月/.test(question))return 'july';
  if(/六月|6月/.test(question))return 'june';
  if(/修|汇总|纠/.test(question))return 'repair';
  if(/核验|复算|检查/.test(question))return 'verify';
  return 'inspect';
}
