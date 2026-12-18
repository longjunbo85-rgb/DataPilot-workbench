import type { PairRatioInput, PairRatioPath, PairRatioPeriod, PairRatioRow, PairRatioTrace } from '@datapilot/contracts';

// No SQL results, grouping, date comparison, decimal parser or rounding are shared with this calculation.
// The validator has already rejected placeholders and overprecision. Non-numeric here means blank or null.
function toFen(raw:string) {
  const match=/^([+-]?)(\d+)(?:\.(\d{1,2}))?$/.exec(raw);
  if(!match) return null;
  const [,sign,yuan,part]=match;
  const magnitude=BigInt(yuan!)*100n+BigInt(part??'0')*(part?.length===1?10n:1n);
  return sign==='-'?-magnitude:magnitude;
}
function format(sum:bigint) {
  const a=sum<0n?-sum:sum;
  return (sum<0n?'-':'')+String(a/100n)+'.'+String(a%100n).padStart(2,'0');
}
function ratio(value:bigint,base:bigint) {
  const scaled=value*10000n;
  let result=scaled/base;
  const remainder=scaled%base;
  if(remainder*2n>=base) result++;
  if(remainder*2n<=-base) result--;
  return format(result);
}

interface Book {
  key:string; principal:bigint; paid:bigint;
  contracts:number; receipts:number; refunds:number;
  missingContracts:number; missingReceipts:number; withoutReceipts:number;
}
function book(key:string):Book {
  return {key,principal:0n,paid:0n,contracts:0,receipts:0,refunds:0,
    missingContracts:0,missingReceipts:0,withoutReceipts:0};
}
function statement(b:Book,countAbsent:boolean):PairRatioRow {
  const {key,principal,paid,contracts,receipts,refunds,missingContracts,missingReceipts,withoutReceipts}=b;
  let numeratorStatus:PairRatioRow['numeratorStatus']='empty';
  let denominatorStatus:PairRatioRow['denominatorStatus']='empty';
  let contractYuan:string|null=null,receiptYuan:string|null=null;
  if(contracts) {
    if(missingContracts===contracts) denominatorStatus='all-missing';
    else {
      contractYuan=format(principal);
      if(missingContracts) denominatorStatus='partial';
      else denominatorStatus=principal===0n?'zero':'positive';
    }
    if(receipts===0) {
      if(countAbsent) {numeratorStatus='confirmed-zero';receiptYuan='0.00';}
      else numeratorStatus='no-receipts';
    } else if(missingReceipts===receipts&&!(countAbsent&&withoutReceipts)) {
      numeratorStatus='all-missing';
    } else {
      receiptYuan=format(paid);
      if(missingReceipts||(!countAbsent&&withoutReceipts)) numeratorStatus='partial';
      else if(paid===0n) numeratorStatus=refunds>0?'offset':'zero';
      else numeratorStatus=paid<0n?'negative':'positive';
    }
  }
  const coverageComplete=(denominatorStatus==='zero'||denominatorStatus==='positive')&&
    !['empty','partial','all-missing','no-receipts'].includes(numeratorStatus);
  const percent=coverageComplete&&principal>0n?ratio(paid,principal):null;
  return {key,contractYuan,receiptYuan,percent,contracts,receipts,refunds,missingContracts,missingReceipts,
    withoutReceipts,coverageComplete,numeratorStatus,denominatorStatus};
}

export function ratioLedger(input:PairRatioInput,period:PairRatioPeriod,guard:()=>void):PairRatioPath {
  const start=(day:string)=>Date.parse(day+'T00:00:00+08:00');
  const first=start(period.from),end=start(period.asOf)+86400000;
  const inPeriod=(day:string)=>{const timestamp=start(day);return timestamp>=first&&timestamp<end;};
  const included=new Map<string,{source:PairRatioInput['contracts'][number];lines:PairRatioInput['receipts'][number][]}>();
  const excluded={contracts:0,receiptsOutOfPeriod:0,receiptsOutsideCohort:0};
  for(const source of input.contracts) {
    guard();
    if(inPeriod(source.day)) included.set(source.key,{source,lines:[]});
    else excluded.contracts++;
  }
  for(const receipt of input.receipts) {
    guard();
    if(!inPeriod(receipt.day)) {excluded.receiptsOutOfPeriod++;continue;}
    const contract=included.get(receipt.contractKey);
    if(contract) contract.lines.push(receipt);
    else excluded.receiptsOutsideCohort++;
  }
  const rows:PairRatioRow[]=[],trace:PairRatioTrace[]=[];
  const subjects=new Map<string,Book>(),all=book('合计');
  const close=(b:Book)=>statement(b,period.noReceipts==='confirmed-zero');
  for(const {source,lines} of included.values()) {
    guard();
    const {key,group}=source;
    const t:PairRatioTrace={key,group,contract:{...source.coordinate},receipts:[]};
    const one=book(key),levels=[one,all];
    if(group!==null) {
      if(!subjects.has(group)) subjects.set(group,book(group));
      levels.push(subjects.get(group)!);
    }
    const principal=toFen(source.amount);
    for(const level of levels) {
      level.contracts++;
      if(principal===null) level.missingContracts++;
      else level.principal+=principal;
      if(!lines.length) level.withoutReceipts++;
    }
    for(const line of lines) {
      guard();
      t.receipts.push({id:line.key,coordinate:{...line.coordinate}});
      const payment=toFen(line.amount);
      for(const level of levels) {
        level.receipts++;
        if(payment===null) level.missingReceipts++;
        else {
          level.paid+=payment;
          if(payment<0n) level.refunds++;
        }
      }
    }
    rows.push(close(one));
    trace.push(t);
  }
  return {rows,groups:[...subjects.values()].map(close),total:close(all),trace,excluded};
}

/** Reconcile an archived view from its contract-grain facts, without querying or reactivating old sources. */
export function reconcileArchivedRows(rows:PairRatioRow[],trace:PairRatioTrace[],period:PairRatioPeriod) {
  const subjects=new Map<string,Book>(),all=book('合计'),rebuilt:PairRatioRow[]=[];
  const close=(b:Book)=>statement(b,period.noReceipts==='confirmed-zero');
  rows.forEach((row,i)=>{
    const {group}=trace[i]!;
    const one=book(row.key),levels=[one,all];
    if(group!==null) {
      if(!subjects.has(group)) subjects.set(group,book(group));
      levels.push(subjects.get(group)!);
    }
    for(const level of levels) {
      level.contracts++;
      if(row.contractYuan===null) level.missingContracts++;
      else level.principal+=toFen(row.contractYuan)!;
      if(!row.receipts) level.withoutReceipts++;
      if(row.receiptYuan!==null) level.paid+=toFen(row.receiptYuan)!;
      level.receipts+=row.receipts;
      level.refunds+=row.refunds;
      level.missingReceipts+=row.missingReceipts;
    }
    rebuilt.push(close(one));
  });
  return {rows:rebuilt,groups:[...subjects.values()].map(close),total:close(all)};
}
