import {it,expect} from 'vitest';
import {samples,checkLedger,mappedLedger,cents} from '@datapilot/contracts';

it('确认主从关系、覆盖和孤儿行',()=>{
 const d=samples();
 expect(checkLedger(d)).toEqual({matched:3,unpaid:1});
 d.payments[0]!.contract='C99';
 expect(()=>checkLedger(d)).toThrow('P01 → 未知合同 C99');
});
it('拒绝无决策、重复键与不可无损换算的金额',()=>{
 const d=samples();
 expect(()=>checkLedger({...d,decision:''})).toThrow();
 expect(()=>checkLedger({...d,subjects:['A','A']})).toThrow();
 expect(()=>cents('0.001','元')).toThrow();
 expect(cents('0.000001','万元')).toBe(1);
});
it('任意表名和列顺序，保留文本主键',()=>{
 const d=mappedLedger([
  {name:'主体表',headings:['编号'],rows:[['001']],keys:{id:0}},
  {name:'资助',headings:['钱','何时','合同','单位'],rows:[['120','2026-06-01','C','001']],keys:{id:2,owner:3,date:1,amount:0}},
  {name:'入账',headings:['编号','钱','合同','日期'],rows:[['P','20','C','2026-06-02']],keys:{id:0,amount:1,contract:2,date:3}}
 ],'元','字典');
 expect(d.contracts[0]?.owner).toBe('001');
});

import {calculate} from '../src/modules/ledger/compute.js';
it('V01–V04 运行 SQLite 比较分批回款',()=>{
 const d=samples();
 expect(calculate(d,false).rows[0]).toEqual({owner:'A',count:3,amount:25000,paid:5000});
 expect(calculate(d,true).rows[0]).toEqual({owner:'A',count:2,amount:15000,paid:5000});
 expect(calculate({...d,month:7},true).rows[0]?.paid).toBe(6000);
 d.payments[1]!.amount='10';
 d.payments.push({...d.payments[1]!,amount:'20',id:'P04'});
 expect(calculate(d,false).rows[0]?.amount).toBe(35000);
 expect(calculate(d,true).rows[0]?.paid).toBe(5000);
});
it('V05、V07、V08、V11 月末、撤销、等额合同和小数',()=>{
 const d=samples();
 d.contracts[1]!.amount='100';
 expect(calculate(d,true).rows[0]?.amount).toBe(20000);
 d.payments.push({id:'P4',contract:'C02',amount:'5',date:'2026-06-30 23:59:59'},{id:'P5',contract:'C02',amount:'7',date:'2026-07-01 00:00:00'});
 expect(calculate(d,true).rows[0]?.paid).toBe(5500);
 expect(calculate({...d,month:7},true).rows[0]?.paid).toBe(7200);
 d.contracts[1]!.revoked='2026-07-01';
 expect(calculate({...d,month:7},true).rows[0]?.paid).toBe(5000);
 const v=samples();
 v.contracts.push({...v.contracts[0]!,id:'C04',amount:'17.35'});
 expect(calculate(v,true).rows[0]?.amount).toBe(16735);
});

import {percent,reconcileLedger,fileTrial} from '@datapilot/contracts';
it('V09 拦截相消、缺行、重复行和错误样例',()=>{
 const d=samples(),r=calculate(d,true).rows;
 expect(reconcileLedger(d,r).passed).toBe(true);
 expect(percent(r[0]!)).toBe('33.33%');
 expect(percent(r[1]!)).toBe('—');
 expect(reconcileLedger(d,calculate(d,false).rows).diffs).toEqual(['A']);
 expect(reconcileLedger(d,r.slice(0,1)).diffs).toEqual(['B']);
 expect(reconcileLedger(d,[...r,r[1]!]).passed).toBe(false);
 r[0]!.amount-=1000;r[1]!.amount+=1000;
 expect(reconcileLedger(d,r).diffs).toEqual(['A','B']);
});
it('离线与 SQL 跨月份多组随机形状对比',()=>{
 for(let i=1;i<=20;i++){
   const d=samples();d.month=i%2===0?6:7;
   d.contracts[1]!.amount=String(i*11);
   for(let j=0;j<i;j++)d.payments.push({...d.payments[j%3]!,id:'N'+j,amount:String(j+2)});
   for(const fixed of [true,false]){
     const rows=calculate(d,fixed).rows;
     expect(fileTrial(d,fixed)).toEqual(rows);
     expect(reconcileLedger(d,rows).passed).toBe(fixed);
   }
 }
});

import {plan,localPlan} from '../src/modules/ledger/assistant.js';
it('受控规划只接受允许的动作，模拟超时与无效回答',async()=>{
 const run=(content:string)=>plan('核验七月',{month:6,contracts:3,payments:3,subjects:2},{url:'http://127.0.0.1',model:'mock'},async()=>{
   if(!content)throw Error('超时');
   return Response.json({choices:[{message:{content}}]});
 });
 expect(localPlan('核验七月')).toBe('july');
 expect(await run('{"action":"repair"}')).toBe('repair');
 await expect(run('{"action":"publish"}')).rejects.toThrow();
 await expect(run('{"action":"inspect","amount":150}')).rejects.toThrow();
 await expect(run('')).rejects.toThrow();
});
