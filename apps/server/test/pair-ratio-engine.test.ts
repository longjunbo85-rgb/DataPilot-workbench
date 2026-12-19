import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { PairRatioInput, PairRatioPath, PairRatioPeriod, PairRatioRow } from '@datapilot/contracts';
import { describe,expect,it } from 'vitest';
import { repoRoot } from '../src/paths.js';
import { assertPairRatioCalculation,comparePairRatioPaths,computePairRatio } from '../src/modules/pair-ratio/engine.js';

const q:PairRatioPeriod={from:'2026-06-01',asOf:'2026-06-30',noReceipts:'confirmed-zero'};
const unknown:PairRatioPeriod={...q,noReceipts:'missing'};
type Contract=[key:string,amount:string,group?:string|null,day?:string];
type Receipt=[id:string,contract:string,amount:string,day?:string];
function input(contracts:Contract[],receipts:Receipt[]) {
  return {
    contracts:contracts.map(([key,amount,group=null,day=q.from],i)=>({key,amount,day,group,coordinate:{part:1,row:i+2}})),
    receipts:receipts.map(([key,contractKey,amount,day=q.asOf],i)=>({key,contractKey,amount,day,coordinate:{part:1,row:i+2}}))
  };
}
function run(source:PairRatioInput,period=q) {
  const result=computePairRatio(source,period);
  assertPairRatioCalculation(JSON.parse(JSON.stringify(result)),period);
  return result;
}
const fixture=(name:string)=>readFileSync(path.join(repoRoot,'fixtures','synthetic','a03-workbench',name+'.csv'),'utf8')
  .trim().split(/\r?\n/).slice(1).map(line=>line.split(','));
const a03=input(fixture('contracts').map(([key,group,amount,day])=>[key!,amount!,group!,day!]),
  fixture('receipts').map(([key,contract,amount,day])=>[key!,contract!,amount!,day!]));
const amounts=(r:PairRatioRow)=>[r.key,r.contractYuan,r.receiptYuan,r.percent];

describe('pair-ratio-v1 · 合同及其期间流水，SQLite 预汇总与独立台账',()=>{
  it('A03 手算金标：001 不重复计合同、003 不按金额去重、002 无合同时不虚构行',()=>{
    const june=run(a03),july=run(a03,{...q,asOf:'2026-07-31'});
    expect(june.groups.map(amounts)).toEqual([['001','150.00','50.00','33.33'],['003','30.00','2.00','6.67']]);
    expect(june.groups[1]!.contracts).toBe(2);
    expect(amounts(june.total)).toEqual(['合计','180.00','52.00','28.89']);
    expect(amounts(july.groups[0]!)).toEqual(['001','150.00','60.00','40.00']);
    expect(amounts(july.total)).toEqual(['合计','180.00','62.00','34.44']);
    expect(june.trace[0]).toEqual({key:'C001',group:'001',contract:{part:1,row:2},receipts:[
      {id:'P001',coordinate:{part:1,row:2}},{id:'P002',coordinate:{part:1,row:3}}]});
    expect(june.excluded).toEqual({contracts:0,receiptsOutOfPeriod:1,receiptsOutsideCohort:0});
    expect(june.reference).toEqual({rows:june.rows,groups:june.groups,total:june.total});
    expect(june.reference.total).not.toBe(june.total);
  });
  it('上海含首尾；仅 7 月不借用 6 月存量合同，排除件数互斥',()=>{
    const july=run(a03,{...q,from:'2026-07-01',asOf:'2026-07-31'});
    expect(july.excluded).toEqual({contracts:4,receiptsOutOfPeriod:3,receiptsOutsideCohort:1});
    expect(july).toMatchObject({rows:[],groups:[],trace:[],coverageComplete:false,
      total:{contracts:0,receipts:0,denominatorStatus:'empty',numeratorStatus:'empty',contractYuan:null,receiptYuan:null,percent:null}});
    const bounded=run(input([['A','1'],['B','2',null,q.asOf],['C','3',null,'2026-05-31']],
      [['x','A','1',q.from],['z','A','5','2026-07-01'],['y','B','1'],['w','C','2']]));
    expect(bounded.groups).toEqual([]);
    expect(amounts(bounded.total)).toEqual(['合计','3.00','2.00','66.67']);
    expect(bounded.excluded).toEqual({contracts:1,receiptsOutOfPeriod:1,receiptsOutsideCohort:1});
  });
  it('默认无流水缺值；确认零策略仅覆盖没有流水的合同，已知小计不得冒充完整比率',()=>{
    const june=run(a03,unknown);
    expect(june).toMatchObject({verified:true,coverageComplete:false,
      total:{contractYuan:'180.00',receiptYuan:'52.00',withoutReceipts:2,percent:null,numeratorStatus:'partial'}});
    expect(june.rows[1]).toMatchObject({receiptYuan:null,numeratorStatus:'no-receipts',coverageComplete:false,percent:null});
    expect(run(a03).rows[1]).toMatchObject({receiptYuan:'0.00',numeratorStatus:'confirmed-zero',coverageComplete:true,percent:'0.00'});
    const x=run(input([['x','10'],['y','20'],['z','NULL']],[['1','x',''],['2','y','3'],['3','y','NULL'],['4','z','5']]));
    expect(x.rows[0]).toMatchObject({receiptYuan:null,percent:null,missingReceipts:1,numeratorStatus:'all-missing'});
    expect(x.rows[1]).toMatchObject({receiptYuan:'3.00',percent:null,missingReceipts:1,numeratorStatus:'partial'});
    expect(x.rows[2]).toMatchObject({contractYuan:null,receiptYuan:'5.00',percent:null,missingContracts:1,denominatorStatus:'all-missing'});
    expect(x.total).toMatchObject({contractYuan:'30.00',receiptYuan:'8.00',percent:null,missingContracts:1,missingReceipts:2,
      numeratorStatus:'partial',denominatorStatus:'partial',coverageComplete:false});
  });
  it('真实零、相消、退款、零分母均与空值区分；负零归零',()=>{
    const x=run(input([['a','1'],['b','2'],['c','3'],['d','0']],
      [['1','a','-0.0'],['2','b','+0.10'],['3','b','-0.1'],['4','c','-0.25'],['5','d','10']]));
    expect(x.rows.map(r=>[r.numeratorStatus,r.percent,r.refunds])).toEqual([
      ['zero','0.00',0],['offset','0.00',1],['negative','-8.33',1],['positive',null,0]]);
    expect(x.rows[3]).toMatchObject({denominatorStatus:'zero',contractYuan:'0.00',coverageComplete:true});
    expect(x.total).toMatchObject({refunds:2,receiptYuan:'9.75',contractYuan:'6.00',percent:'162.50'});
  });
  it('独立检验正负百分比半位远离零，先算总分再相除，不平均行比率',()=>{
    const x=run(input([['a','200'],['b','200'],['c','400'],['d','400']],
      [['1','a','0.01'],['2','b','-0.01'],['3','c','-0.01'],['4','d','0.01']]));
    expect(x.rows.map(r=>r.percent)).toEqual(['0.01','-0.01','0.00','0.00']);
    expect(x.total).toMatchObject({numeratorStatus:'offset',percent:'0.00'});
  });
  it('金额超过 int64，文本键不转数值；不同 ID 同额保留，维持封存顺序及分片坐标',()=>{
    const huge='9'.repeat(36),key="Q'中文",source=input([['01',huge+'.99',key],['1','0.01',key],['2','0.01','__proto__']],
      [['01','01','+'+huge+'.99'],['1','1','0.01'],['p','2','2'],['q','2','2']]);
    source.receipts[3]!.coordinate={part:2,row:2};
    const x=run(source);
    expect(amounts(x.groups[0]!)).toEqual([key,'1'+'0'.repeat(36)+'.00','1'+'0'.repeat(36)+'.00','100.00']);
    expect(x.rows[2]).toMatchObject({receipts:2,receiptYuan:'4.00',percent:'40000.00'});
    expect(x.trace[2]!.receipts[1]).toEqual({id:'q',coordinate:{part:2,row:2}});
  });
  it('全量校验发生在日期过滤之前：重复业务号、孤立流水、重复位置和分组缺失均阻断',()=>{
    const after='2026-08-01';
    expect(()=>run(input([['x','2'],['x','3',null,after]],[]))).toThrow(/合同主键重复/);
    expect(()=>run(input([['x','2'],['y','3']],[['A','x','2'],['A','y','3',after]]))).toThrow(/流水号.*重复/);
    expect(()=>run(input([['x','2']],[['A','y','3',after]]))).toThrow(/没有对应合同/);
    const collision=structuredClone(a03);
    collision.receipts[1]!.coordinate=collision.receipts[0]!.coordinate;
    expect(()=>run(collision)).toThrow(/来源位置/);
    expect(()=>run(input([['x','2','001'],['y','3',null]],[]))).toThrow(/分组键/);
    for(const bad of ['',' x','x ','N/A','\u0000','长'.repeat(54)]) {
      expect(()=>run(input([['x','2']],[[bad,'x','1']]))).toThrow(/流水号/);
    }
  });
  it('日期、位数、非负合同和非预付口径均硬约束，不静默近似',()=>{
    for(const bad of ['2026-02-29','2026-06-01T00:00:00+08:00','2026-6-1','']) {
      expect(()=>run(input([['x','1',null,bad]],[]))).toThrow(/自然日/);
    }
    for(const bad of ['N/A','-','1.001','1e3','0元','1'.repeat(37),' 12']) {
      expect(()=>run(input([['x','1']],[['p','x',bad]]))).toThrow(/金额/);
    }
    expect(()=>run(input([['x','-0.01']],[]))).toThrow(/合同金额不能为负/);
    expect(()=>run(input([['x','1']],[['p','x','2','2026-05-31']]))).toThrow(/预付款/);
    expect(()=>run(a03,{...q,from:'2026-07-01'})).toThrow(/起始日/);
    expect(()=>run(a03,{...q,noReceipts:'zero' as never})).toThrow(/无流水/);
  });
  it('总额相同但主体错配、错误明细关联导致 250/280 元和来源位置错配均拒绝通过',()=>{
    const {rows,groups,total,trace,excluded}=run(a03);
    const correct:PairRatioPath={rows,groups,total,trace,excluded};
    const mismatch=structuredClone(correct);
    mismatch.groups[0]!.key='003';mismatch.groups[1]!.key='001';
    expect(mismatch.total).toEqual(correct.total);
    expect(()=>comparePairRatioPaths(mismatch,correct)).toThrow(/分组/);
    const multiplied=structuredClone(correct);
    multiplied.groups[0]!.contractYuan='250.00';multiplied.total.contractYuan='280.00';
    expect(()=>comparePairRatioPaths(multiplied,correct)).toThrow(/第 2 行对应 2 笔流水.*重复计算合同额/);
    const moved=structuredClone(correct);
    moved.trace[1]!.contract.row=99;
    expect(()=>comparePairRatioPaths(moved,correct)).toThrow(/来源/);
  });
  it('归档不能只比两份 JSON；两路同时篡改仍须满足算术、分组、退款和位置守恒',()=>{
    for(const tamper of [
      (x:ReturnType<typeof run>)=>{x.total.percent=x.reference.total.percent='29.00';},
      (x:ReturnType<typeof run>)=>{x.total.contractYuan=x.reference.total.contractYuan='280.00';},
      (x:ReturnType<typeof run>)=>{x.groups[0]!.receiptYuan=x.reference.groups[0]!.receiptYuan='2.00';},
      (x:ReturnType<typeof run>)=>{x.rows[0]!.refunds=x.reference.rows[0]!.refunds=2;},
      (x:ReturnType<typeof run>)=>{x.trace[0]!.group='003';},
      (x:ReturnType<typeof run>)=>{x.trace[0]!.receipts[0]!.id='P002';},
      (x:ReturnType<typeof run>)=>{x.trace[0]!.contract.row=x.trace[1]!.contract.row;},
      (x:ReturnType<typeof run>)=>{x.excluded.receiptsOutsideCohort=1;},
    ]) {
      const calc=run(a03);
      tamper(calc);
      expect(()=>assertPairRatioCalculation(calc,q)).toThrow(/回执/);
    }
  });
  it('每表全量 5,000 条、4 MiB 门限和限时检查，不回退到抽样',()=>{
    const keys=Array.from({length:5000},(_,i)=>'k'+i);
    const source=input(keys.map((k,i)=>[k,'1.00','g'+i%7]),keys.map(k=>[k,k,'0.01']));
    const x=run(source);
    expect(x.rows).toHaveLength(5000);
    expect(x.rows.at(-1)?.key).toBe('k4999');
    expect(x.total).toMatchObject({contractYuan:'5000.00',receiptYuan:'50.00',percent:'1.00',receipts:5000});
    expect(()=>run({...source,contracts:[...source.contracts,source.contracts[0]!]})).toThrow(/5,000/);
    expect(()=>run(input([['x','1']],[['p','x','1'.repeat(4194304)]]))).toThrow(/4 MiB/);
    let steps=0;
    expect(()=>computePairRatio(source,q,()=>{if(++steps>21000) throw Error('复算时间已到');})).toThrow(/时间已到/);
  });
});
