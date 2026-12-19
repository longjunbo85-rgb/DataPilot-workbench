import { describe,expect,it } from 'vitest';
import { computeStats,parseStatsRule,type StatsRule,type StatsInputRow,type StatsResult } from '../src/modules/summary-stats/engine.js';
import { recomputeStats } from '../src/modules/summary-stats/independent.js';
const baseline:StatsRule={mode:'count_rows',groupKey:'g',missing:'exclude',unit:'人次'};
const people:StatsRule={...baseline,mode:'count_distinct',valueKey:'id',unit:'人'};
const sum:StatsRule={...baseline,mode:'sum',valueKey:'x',unit:'元'};
const ratio:StatsRule={...sum,mode:'ratio',denominatorKey:'y'};
const data=(values:string[][]):StatsInputRow[]=>values.map(([g='',id='',x='',y='',date=''],i)=>({n:i+1,r:{g,id,x,y,date}}));
const E=data([['甲','01'],['甲','01'],['甲','02'],['乙','02'],['乙','03'],['','04']]);
const run=(s:StatsRule,rows:StatsInputRow[])=>{const result=computeStats(s,rows);expect(recomputeStats(s,rows,result)).toEqual({verified:true,differences:[]});return result;};
describe('V4 P05 group worksheet and independent source replay',()=>{
  it('E: 6 source, 5 in, 1 empty group; three visits vs two in B; global not the sum of distincts',()=>{
    const a=run(baseline,E),b=run(people,E);
    expect([a.inputRows,a.includedRows,a.excludedRows]).toEqual([6,5,1]);
    expect(a.groups.map(g=>[g.key,g.value])).toEqual([['甲','3'],['乙','2']]);
    expect(a.global.value).toBe('5');expect(a.audit[5]).toEqual({n:6,group:null,included:false,reason:'blank_group'});
    expect(b.groups.map(g=>g.value)).toEqual(['2','2']);expect(b.global.value).toBe('3');
    expect(b.global.scoped).toBe(5);expect(b.ruleText).toMatch(/全局分别去重/);
  });
  it('row set has no grouping only when explicitly selected; raw "001", "1", spaces and case remain distinct',()=>{
    const rows=data([['甲','001'],['甲','1'],['甲','1 '],['乙','A'],['乙','a'],['','A']]);
    let r=run({...people,groupKey:null},rows);expect(r.groups).toEqual([]);expect(r.global.value).toBe('5');expect(r.includedRows).toBe(6);
    r=run(people,rows);expect(r.groups.map(x=>x.value)).toEqual(['3','2']);expect(r.includedRows).toBe(5);
  });
  it('exact literal group names, whitespace-only group excluded, no prototype/case folding',()=>{
    const rows=data([['__proto__','1'],['constructor','2'],['\t ','4'],['1','x'],['01','x'],['甲 ','x'],['甲','x']]);
    expect(run(baseline,rows).groups.map(x=>x.key)).toEqual(['__proto__','constructor','1','01','甲 ','甲']);
  });
  it('valid 0 vs missing vs zero denominator; global is the quotient of sums, not mean of group rates',()=>{
    const rows=data([['甲','','50','150'],['乙','','0','50'],['丙','','4','0'],['丁','','','2'],['戊','','0','0']]);
    const r=run(ratio,rows);expect(r.groups.map(x=>[x.status,x.value,x.numerator,x.denominator])).toEqual([
      ['ok','33.33','50.00','150.00'],['ok','0.00','0.00','50.00'],['zero_denominator',null,'4.00','0.00'],
      ['no_valid_data',null,null,null],['zero_denominator',null,'0.00','0.00']]);
    expect(r.global.value).toBe('27.00');expect([r.includedRows,r.excludedRows]).toEqual([4,1]);expect(r.audit[3]?.reason).toBe('missing_pair');
  });
  it('integer cents exceed JS Number precision and complete positive/negative ties round away from zero',()=>{
    const huge='123456789012345678901234567890.99';
    expect(run(sum,data([['甲','',huge],['甲','','.00'.replace('.','0.')],['乙','','-0.99']])).global.value).toBe('123456789012345678901234567890.00');
    const r=run(ratio,data([['负','','-1','32'],['正','','1','32'],['异号','','1','-32']]));
    expect(r.groups.map(x=>x.value)).toEqual(['-3.13','3.13','-3.13']);expect(r.global.value).toBe('3.13');
  });
  it('zero entered and positive/negative cancellation are not the absence of observations',()=>{
    const r=run(sum,data([['真零','','0'],['相消','','-0.01'],['相消','','0.01'],['空','','']]));
    expect(r.groups.map(x=>[x.value,x.status])).toEqual([['0.00','ok'],['0.00','ok'],[null,'no_valid_data']]);
  });
  it('invalid partner cannot be hidden behind a missing value',()=>{
    for(const rows of [data([['甲','','','2万元']]),data([['甲','','N/A','']])])expect(()=>computeStats(ratio,rows)).toThrow(/无效数值/);
    for(const bad of ['5元',' 1','1.001','1e2','0xFF','1,500','=2+2','Infinity','１２','2026-12-01'])expect(()=>computeStats(sum,data([['甲','',bad]]))).toThrow();
  });
  it('date selection uses actual dates inclusive at both ends, including leap days; no inferred timezone',()=>{
    const r={...sum,period:{dateKey:'date',from:'2024-02-29',to:'2024-03-01'}};
    const v=run(r,data([['甲','','3','','2024-02-28'],['甲','','1','','2024-02-29'],['甲','','2','','2024-03-01'],['乙','','9','','2024-03-02'],['甲','','2','','']]));
    expect(v.global.value).toBe('3.00');expect(v.audit.map(a=>a.reason)).toEqual(['outside_period','included','included','outside_period','missing_date']);
    for(const bad of ['2026-02-29','2026-04-31','2026-03-01T00:00:00Z','2026-3-1'])expect(()=>computeStats(r,data([['甲','','1','',bad]]))).toThrow(/日期/);
  });
  it('empty range is not an actual measured zero, nor all missing data',()=>{
    expect(run(people,[]).global).toMatchObject({status:'empty_scope',value:null,included:0});
    expect(run(people,data([['甲',''],['甲',' '],['','1']])).global).toMatchObject({status:'no_valid_data',value:null,included:0});
    const day={...sum,period:{dateKey:'date',from:'2024-01-01',to:'2024-02-02'}};
    expect(run(day,data([['甲','','2','','2026-05-01']])).global.status).toBe('empty_scope');
    expect(run(day,data([['甲','','2','','']])).global.status).toBe('no_valid_data');
    expect(run(baseline,data([['','id']])).global.status).toBe('no_valid_data');
  });
  it('strict missing option rejects the metric/date, not an explicitly excluded empty group',()=>{
    expect(run({...people,missing:'reject'},E).global.value).toBe('3');
    expect(()=>computeStats({...people,missing:'reject'},data([['甲','']]))).toThrow(/缺少/);
    expect(()=>computeStats({...ratio,missing:'reject'},data([['甲','','0','']]))).toThrow(/缺少/);
    expect(()=>computeStats({...sum,missing:'reject',period:{dateKey:'date',from:'2026-01-01',to:'2026-02-01'}},data([['甲','','2']]))).toThrow(/缺少统计日期/);
  });
  it('A: independent by-subject validation catches swapped allocations with an identical grand total',()=>{
    const rows=data([['甲','','15'],['甲','','135'],['乙','','50']]);const r=run(sum,rows);
    const wrong=structuredClone(r);
    [wrong.groups[0]!.value,wrong.groups[1]!.value]=[wrong.groups[1]!.value,wrong.groups[0]!.value];
    const v=recomputeStats(sum,rows,wrong);expect(v.verified).toBe(false);
    expect(v.differences.join(' ')).toMatch(/甲/);expect(v.differences.join(' ')).toMatch(/乙/);
    expect(wrong.global.value).toBe('200.00');
  });
  it('A: contract-grain input June 50/150 and July 60/150; preserves two contracts with equal value',()=>{
    const june=data([['A','C01','50','100'],['A','C02','0','50'],['B','C03','0','0']]);
    expect(run(ratio,june).groups.map(b=>[b.value,b.denominator])).toEqual([['33.33','150.00'],[null,'0.00']]);
    const july=structuredClone(june);july[1]!.r.x='10';expect(run(ratio,july).global.value).toBe('40.00');
    const equal=structuredClone(june);equal[1]!.r.y='100';expect(run(ratio,equal).global).toMatchObject({value:'25.00',denominator:'200.00'});
    const split=data([['社团','C1','60','80'],['社团','C2','0','120']]);expect(run(ratio,split).global).toMatchObject({value:'30.00',numerator:'60.00',denominator:'200.00'});
  });
  it('same sum cannot conceal a changed admission reason, repeated grouping, missing group or altered basis',()=>{
    for(const mutate of [(r:StatsResult)=>{r.audit[1]!.reason='missing_value';},(r:StatsResult)=>{r.groups[1]=r.groups[0]!;},
      (r:StatsResult)=>{r.groups.pop();},(r:StatsResult)=>{r.global.scoped--;},(r:StatsResult)=>{r.ruleText='都通过';},
      (r:StatsResult)=>{r.audit[0]!.n=234;},(r:StatsResult)=>{r.global.value='4';}]){
      const r=computeStats(people,E);mutate(r);expect(recomputeStats(people,E,r).verified).toBe(false);
    }
  });
  it('rejects invalid rule/row binding and impossible currencies instead of encoding them as 0',()=>{
    for(const bad of [{...ratio,denominatorKey:'x'},{...people,denominatorKey:'x'},{...sum,unit:''},{...sum,mode:'magic'},
      {...sum,missing:'fill'},{...sum,customSQL:'select 1'},{...sum,period:{dateKey:'date',from:'2026-02-30',to:'2026-03-01'}},
      {...sum,period:{dateKey:'date',from:'2026-02-01',to:'2026-01-01'}}])expect(()=>parseStatsRule(bad)).toThrow();
    expect(()=>computeStats(people,[E[0]!,E[0]!])).toThrow(/重复/);
    expect(()=>computeStats(people,[{n:1,r:{g:'甲'}}])).toThrow(/缺少/);
    expect(()=>computeStats(people,[{n:1,r:{g:'甲',id:'x'.repeat(513)}}])).toThrow(/512/);
  });
  it('64 reproducible synthetic permutations independently agree with simple hand-sized distinct/sum/ratio oracles',()=>{
    for(let bits=0;bits<64;bits++){
      const rows=data(Array.from({length:6},(_,i)=>[(bits&(1<<i))?'甲':'乙',String(i%3),String(i),String(10)]));
      const setA=rows.filter(row=>row.r.g==='甲');
      const d=run(people,rows), s=run(sum,rows), r=run(ratio,rows);
      expect(d.global.value).toBe('3');expect(s.global.value).toBe('15.00');expect(r.global.value).toBe('25.00');
      expect(d.groups.find(b=>b.key==='甲')?.value??null).toBe(setA.length?String(new Set(setA.map(v=>v.r.id)).size):null);
      expect(s.groups.find(b=>b.key==='甲')?.value??null).toBe(setA.length?setA.reduce((a,v)=>a+Number(v.r.x),0).toFixed(2):null);
    }
  });
});