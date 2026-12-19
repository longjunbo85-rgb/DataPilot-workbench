import {describe,it,expect} from 'vitest';
import {validBookmark,type Snap} from '../src/pages/summaryStatsModel';
const s={id:'report-a',stamp:'sha-a',result:{audit:[{n:1,included:true},{n:3,included:false}]}} as Snap;
const row={report:'report-a',stamp:'sha-a',filter:'in',n:1};
describe('P08 报告往返只复用通过现行报告核对的位置',()=>{
 it('同一报告和摘要可以返回纳入行或排除行',()=>{expect(validBookmark(row,s)).toEqual(row);expect(validBookmark({...row,filter:'out',n:3},s)?.n).toBe(3)});
 it('报告不同以及同一编号的摘要过期一律不定位',()=>{expect(validBookmark({...row,report:'other'},s)).toBeNull();expect(validBookmark({...row,stamp:'old'},s)).toBeNull()});
 it('排除筛选不得锚定纳入记录，反之亦然',()=>{expect(validBookmark({...row,filter:'out'},s)).toBeNull();expect(validBookmark({...row,n:3},s)).toBeNull()});
 it('不存在或无效的行号和筛选不作猜测',()=>{for(const n of [NaN,-1,1.5,2,999])expect(validBookmark({...row,n},s)).toBeNull();expect(validBookmark({...row,filter:'unknown'},s)).toBeNull()});
 it('未保存的试算不能套用已存报告书签',()=>{expect(validBookmark(row,{...s,id:null})).toBeNull();expect(validBookmark(null,s)).toBeNull()});
 it('只返回报告、摘要、记录序号和过滤，不携带额外原文',()=>{expect(validBookmark({...row,raw:'临时文本',file:'不应保留',arbitrary:{value:1}},s)).toEqual(row)});
});
