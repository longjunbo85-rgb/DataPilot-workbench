import { describe, it, expect } from 'vitest';
import { compareRows, verifyMetrics, type MetricInput, type Period } from '../src/modules/metrics/engine.js';

const june:Period={from:'2026-01-01',asOf:'2026-06-30',mode:'contract-grain',activeValue:'生效'};
const july:Period={...june,asOf:'2026-07-31'};
function sample():MetricInput {
  return {
    subjects:[{subjectId:'A'},{subjectId:'B'}],
    contracts:[
      {contractId:'C01',subjectId:'A',amount:'100.00',startDay:'2026-06-01',status:'生效'},
      {contractId:'C02',subjectId:'A',amount:'50.00',startDay:'2026-06-10',status:'生效'},
      {contractId:'C03',subjectId:'B',amount:'0.00',startDay:'2026-06-12',status:'生效'}
    ],
    receipts:[
      {receiptId:'R1',contractId:'C01',amount:'20.00',paidDay:'2026-06-05'},
      {receiptId:'R2',contractId:'C01',amount:'30.00',paidDay:'2026-06-20'},
      {receiptId:'R3',contractId:'C02',amount:'10.00',paidDay:'2026-07-10'}
    ]
  };
}
const a={subjectId:'A',contractCount:2,contractAmount:'150.00',receiptCount:2,receiptAmount:'50.00',ratePct:'33.33'};
const b={subjectId:'B',contractCount:1,contractAmount:'0.00',receiptCount:0,receiptAmount:'0.00',ratePct:null};

describe('T6 独立核验：真实 SQLite 合同粒度与 TypeScript 逐笔台账',()=>{
  it('A03 两个窗口、零额合同与无合同主体的手工期望，不改输入',()=>{
    const input=sample();
    input.subjects.push({subjectId:'C'});
    const before=structuredClone(input);
    const c={...b,subjectId:'C',contractCount:0};
    const x=verifyMetrics(input,june), y=verifyMetrics(input,july);
    expect(x).toMatchObject({status:'matched',verified:true,rows:[a,b,c],reference:[a,b,c],issueCount:0,differenceCount:0});
    const next=[{...a,receiptCount:3,receiptAmount:'60.00',ratePct:'40.00'},b,c];
    expect(y.rows).toEqual(next); expect(y.reference).toEqual(next);
    expect(input).toEqual(before);
  });
  it('故意错 JOIN 实算出 250 / 20%，逐项拦截并保留对应源记录；巧合相同时仍为教学模式',()=>{
    const wrong=verifyMetrics(sample(),{...june,mode:'detail-join'});
    expect(wrong).toMatchObject({status:'mismatch',verified:false,differenceCount:3,reference:[a,b]});
    expect(wrong.rows[0]).toEqual({...a,contractCount:3,contractAmount:'250.00',ratePct:'20.00'});
    expect(wrong.differences.map(d=>[d.subjectId,d.field,d.delta])).toEqual([
      ['A','contractCount','1'],['A','contractAmount','100.00'],['A','ratePct','-13.33']]);
    expect(wrong.trace[0]!.records.map(r=>r.id)).toEqual(['A','C01','C02','R1','R2']);
    expect(verifyMetrics(sample(),{...june,mode:'detail-join',asOf:'2026-06-05'})).toMatchObject({
      verified:false,status:'teaching-only',differenceCount:0});
  });
  it('总额相同、主体间串账仍拒绝；不按排序比较，不吞掉重复结果行',()=>{
    const x=compareRows([{...b,contractAmount:'1.00'},{...a,contractAmount:'149.00'}],[a,b],100);
    expect(x.differences.map(d=>[d.subjectId,d.delta])).toEqual([['A','-1.00'],['B','1.00']]);
    expect(compareRows([b,a],[a,b],100).differenceCount).toBe(0);
    expect(compareRows([b,b],[a,b],100).differences.map(d=>d.field)).toEqual(['rowCount','rowCount']);
    expect(compareRows([{...b,ratePct:'0.00'}],[b],100).differences[0]!.delta).toBeNull();
    expect(compareRows([{...b,subjectId:'X'}],[b],1)).toMatchObject({differenceCount:2,differencesTruncated:true});
  });
  it('任意上海日历闭区间、撤销合同、等额异合同、未来到账、冲销负数及半分点独立取舍',()=>{
    const input=sample();
    input.contracts[0]!.status='撤销';
    input.contracts[1]!.amount='16.00';
    input.contracts[2]!.amount='16';
    input.contracts[2]!.subjectId='A';
    input.receipts.push({receiptId:'R4',contractId:'C02',amount:'-0.2',paidDay:'2026-06-10'});
    const w={...june,from:'2026-06-10',asOf:'2026-06-12'};
    expect(verifyMetrics(input,w)).toMatchObject({verified:true,rows:[
      {contractCount:2,contractAmount:'32.00',receiptCount:1,receiptAmount:'-0.20',ratePct:'-0.63'},
      {contractCount:0,ratePct:null}]});
    input.receipts[3]!.amount='+0.20';
    expect(verifyMetrics(input,{...w,from:'2026-06-01'}).rows[0]!.ratePct).toBe('0.63');
    expect(verifyMetrics(input,{...w,asOf:'2026-07-10'}).rows[0]!.receiptAmount).toBe('10.20');
  });
  it('超出 Number 与 SQLite 整数精度的金额逐分无损；分母零即使有回款也保持 NULL',()=>{
    const input=sample();
    input.contracts[0]!.amount='922337203685477580812345678901234567.92';
    input.contracts[1]!.amount='0000.09';
    input.receipts.push({receiptId:'R4',contractId:'C03',amount:'1.01',paidDay:'2026-06-12'});
    expect(verifyMetrics(input,june)).toMatchObject({verified:true,rows:[
      {contractAmount:'922337203685477580812345678901234568.01',ratePct:'0.00'},
      {contractAmount:'0.00',receiptAmount:'1.01',ratePct:null}]});
  });
  it('未知合同、未知主体、三表主键重复、坏日期、预付款和缺失金额均可定位，不默补零',()=>{
    const input=sample();
    input.subjects.push({subjectId:'A'});
    input.contracts.push({...input.contracts[0]!,subjectId:'Z'});
    input.receipts.push({...input.receipts[0]!,contractId:'X',amount:''});
    input.receipts[1]!.paidDay='2026-02-29';
    input.receipts[2]!.paidDay='2026-05-01';
    const x=verifyMetrics(input,june);
    expect(x).toMatchObject({status:'blocked',verified:false,rows:[],reference:[],sql:null,issueCount:8});
    expect(x.issues.map(i=>i.code)).toEqual(['duplicate_id','duplicate_id','orphan_subject',
      'invalid_date','before_contract','duplicate_id','orphan_contract','invalid_amount']);
    expect(x.issues[6]).toMatchObject({table:'receipts',row:4,field:'contractId',id:'R1'});
  });
  it('拒绝非十进制、空值、混单位、多余小数和未知资格；限制只截断诊断样本',()=>{
    const input=sample();
    for (const amount of ['1.001','1e3','100万元','NULL','12,345',' ','.01','0x10','000.', '1\n']) {
      input.receipts[0]!.amount=amount;
      expect(verifyMetrics(input,june).issues[0]!.code).toBe('invalid_amount');
    }
    input.contracts[0]!.status='';
    input.contracts[1]!.amount='-0.01';
    for (let i=0;i<120;i++) input.receipts.push({...input.receipts[1]!});
    expect(verifyMetrics(input,june)).toMatchObject({issueCount:123,issuesTruncated:true});
  });
  it('非法截止日、逆窗口及 5001 行拒绝而非局部计算',()=>{
    expect(()=>verifyMetrics(sample(),{...june,asOf:'2026-02-29'})).toThrow(/起止日/);
    expect(()=>verifyMetrics(sample(),{...june,from:'2026-07-01'})).toThrow(/起止日/);
    const input=sample();
    input.subjects=Array.from({length:5001},(_,i)=>({subjectId:String(i)}));
    expect(()=>verifyMetrics(input,june)).toThrow(/5,000/);
  });
  it('5,000 个合同及回款：三轮乱序，七类主体总额、数量与逐独立闭式期望一致',()=>{
    const input:MetricInput={subjects:[],contracts:[],receipts:[]};
    for (let j=0;j<7;j++) input.subjects.push({subjectId:'0'+j});
    for (let i=0;i<5000;i++) {
      input.contracts.push({contractId:'C'+i,subjectId:'0'+i%7,startDay:'2024-02-29',amount:String(i+1),status:'生效'});
      input.receipts.unshift({receiptId:'R'+i,contractId:'C'+i,amount:'0.01',paidDay:'2024-02-29'});
    }
    for (let round=0;round<3;round++) {
      const x=verifyMetrics(input,{...june,from:'2024-02-29',asOf:'2024-02-29'});
      expect(x.verified).toBe(true);
      x.rows.forEach((row,j)=>{
        const n=Math.floor((4999-j)/7)+1,whole=(2*(j+1)+(n-1)*7)*n/2;
        expect(row).toMatchObject({contractCount:n,contractAmount:whole+'.00',receiptCount:n,
          receiptAmount:String(n).slice(0,-2)+'.'+String(n).slice(-2)});
      });
      input.contracts.reverse();input.receipts.reverse();
    }
  });
});
