import {describe,it,expect} from 'vitest';
import {choosePart,locatePage} from '../src/pages/statsSourceLookup';
import type {AssetPreviewPage} from '@datapilot/contracts';
const sig=()=>new AbortController().signal;
const coord={file:'月份.xlsx',sheet:'付款',physicalRow:404};
const part={ordinal:0,sourceName:'月份.xlsx · 付款',sheetName:'付款',acceptedRows:1000};
function pages(count:number,mutate?:(page:AssetPreviewPage)=>void){
 const all=Array.from({length:count},(_,i)=>({recordNumber:i+1,partOrdinal:0,sourceRow:5+i*17,values:{},parseErrors:{}}));const log:number[]=[];
 return {log,fetch:async(offset:number)=>{log.push(offset);const page={offset,limit:20,total:count,items:all.slice(offset,offset+20),hasMore:offset+20<count};mutate?.(page);return page}}
}
describe('固定版本原行定位（仅完整匹配）',()=>{
 it('严格匹配工作簿文件与具体表页，不使用相似文件名、异名页或重复分片',()=>{
   expect(choosePart([part],coord)?.ordinal).toBe(0);expect(choosePart([{...part,sourceName:'月份.xlsx'}],coord)?.ordinal).toBe(0);
   expect(choosePart([{...part,sourceName:'其他月份.xlsx · 付款'}],coord)).toBeNull();
   expect(choosePart([{...part,sourceName:'月份.xlsx · 其他'}],coord)).toBeNull();
   expect(choosePart([{...part,sheetName:'其他'}],coord)).toBeNull();
   expect(choosePart([part,{...part,ordinal:1}],coord)).toBeNull()
 });
 it('稀疏 5,000 行，预估页不等于原始行；在 9 页内找到首/中/尾的物理行',async()=>{
  for(const idx of [0,2456,4999]){const p=pages(5000),r=await locatePage(p.fetch,0,5+idx*17,idx===4999?0:4999,sig());expect(r.found).toBe(true);expect(r.page.items.some(i=>i.recordNumber===idx+1)).toBe(true);expect(p.log.length).toBeLessThanOrEqual(9)}
 });
 it('没有同一行或没有同一分片不返回最接近的记录',async()=>{const f=pages(90);expect((await locatePage(f.fetch,0,203,0,sig())).found).toBe(false);expect((await locatePage(f.fetch,1,22,0,sig())).found).toBe(false)});
 it('跨界数据不做无边界扫描；页切片不完整或坐标无序均停止',async()=>{
  const a=pages(5001);expect((await locatePage(a.fetch,0,9701,0,sig())).found).toBe(false);expect(a.log.length).toBe(1);
  await expect(locatePage(pages(50,p=>{p.items.pop()}).fetch,0,39,0,sig())).rejects.toThrow();
  await expect(locatePage(pages(50,p=>{p.items.reverse()}).fetch,0,39,0,sig())).rejects.toThrow();
 });
 it('可中止，不再读取下一页',async()=>{const c=new AbortController(),p=pages(5000);await expect(locatePage(async o=>{const r=await p.fetch(o);c.abort();return r},0,80000,0,c.signal)).rejects.toThrow();expect(p.log).toEqual([0])});
});