import { describe,it,expect } from 'vitest';
import { computePair } from '../src/modules/metrics/pair-engine.js';

const source=(rows:string[][])=>({rows,coordinates:rows.map((_,i)=>({part:1,row:i+2}))});
const run=(keys:string[],rows:string[][])=>computePair(source(keys.map(k=>[k])),source(rows));
describe('双表固定口径 · LEFT 主从精确复算',()=>{
  it('按主表原顺序输出，保留前导零、无明细、全空和正负相抵，重复同额不合并',()=>{
    const x=run(['01','1','z','a','3'],[['a','-0.1'],['1',''],['a','+0.10'],['3','2'],['3','2'],['01','-0.01'],['3','']]);
    expect(x.rows).toEqual([
      {key:'01',count:1,measured:1,sumYuan:'-0.01'}, {key:'1',count:1,measured:0,sumYuan:null},
      {key:'z',count:0,measured:0,sumYuan:null},{key:'a',count:2,measured:2,sumYuan:'0.00'},
      {key:'3',count:3,measured:2,sumYuan:'4.00'}]);
    expect(x.reference).toEqual(x.rows);
    expect(x.totals).toEqual({masters:5,unmatched:1,measured:5,details:7,sumYuan:'3.99'});
    expect(x.trace[3]).toEqual({master:{part:1,row:5},details:[{part:1,row:2},{part:1,row:4}]});
    expect(run(['x'],[['x','']]).totals.sumYuan).toBeNull();
  });
  it('超过 int64 的整数分、符号及特殊文本键仍精确',()=>{
    const huge='9'.repeat(36),k="Q'中文";
    const x=run([k,'002'],[[k,'+'+huge+'.99'],['002','-'+huge+'.98'],[k,'0.01']]);
    expect(x.rows[0]!.sumYuan).toBe('1'+'0'.repeat(36)+'.00');
    expect(x.totals.sumYuan).toBe('0.02');
  });
  it('重复主键、空键、孤立明细和超长键拒绝，不做修剪、补零或自动归并',()=>{
    expect(()=>run(['A','A'],[['A','1']])).toThrow(/重复/);
    expect(()=>run(['A'],[['a','1']])).toThrow(/没有对应/);
    for(const k of ['','  ','a ','\0','长'.repeat(54)]) {
      expect(()=>run([k],[[k,'1']])).toThrow(/关联键/);
      expect(()=>run(['A'],[[k,'1']])).toThrow(/关联键/);
    }
  });
  it('遇到占位符、混合单位或超精度不发布部分结果',()=>{
    for(const x of ['1元','3.111','-','1e3',' 1','1'.repeat(37)])expect(()=>run(['A'],[['A','1'],['A',x]])).toThrow(/金额/);
  });
  it('全量 5000 条而非预览抽样，超限拒绝',()=>{
    const keys=Array.from({length:5000},(_,i)=>String(i));
    const rows=keys.map(k=>[k,'0.01']);
    const x=run(keys,rows);
    expect(x.rows).toHaveLength(5000);expect(x.totals.sumYuan).toBe('50.00');
    expect(x.rows.at(-1)?.key).toBe('4999');
    expect(()=>run(keys,[...rows,['1','2']])).toThrow(/5,000/);
  });
});
