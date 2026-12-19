import {it,expect} from 'vitest';
import {parseCsv} from '@datapilot/ingest';
import {CleaningApplier} from '@datapilot/quality';
import {QualityExportService} from '../src/modules/quality/export-service.js';

function service(n:number, expected=n){
  const batch={id:'b',status:'completed',asset_name:'sample',rule_snapshot:'[]',counts:JSON.stringify({issueCount:20001,truncated:true,blockingCount:0}),score:'{"overall":80,"dimensions":[]}'};
  return new QualityExportService({
    findBatch:()=>batch,countIssues:()=>20000,issuesByRule:()=>[],findExecutedPlanForVersion:()=>null
  } as never,{
    getVersion:()=>({coverage:{scannedRows:expected}}),
    listVersionFields:()=>['id','txt'].map(stableKey=>({stableKey,name:stableKey})),
    iterateVersionRows:(_:string,__:string,fn:(r:unknown)=>void)=>{
      for(let i=0;i<n;i++)fn({r:{id:'00'+i,txt:'中文,"精度"\n12345678901234567890.001'}});
    }
  } as never);
}
it.each([0,49999,50000,50001,120000])('完整 CSV %i 行',n=>{
  const output=service(n).generate('p','cleaned_csv','b');
  const {records}=parseCsv(output.buffer.toString().trimStart());
  expect(records.length).toBe(n+1);
  expect(records.slice(1).every(({cells},i)=>cells[0]==='00'+i && cells[1]==='中文,"精度"\n12345678901234567890.001')).toBe(true);
});
it('拒绝不完整文件，历史批次不报零',()=>{
  expect(()=>service(9,10).generate('p','cleaned_csv','b')).toThrow(/行数/);
  expect(()=>service(9).generate('p','review_csv','b')).toThrow(/不完整/);
  const report=JSON.parse(service(9).generate('p','report_json','b').buffer.toString());
  expect(report.batch.score).toBeNull();
  expect(report.issuesBySeverity).toBeNull();
  expect(report.batch.counts.blockingCount).toBeNull();
});
it('复合键和缺失字段不误合并',()=>{
 const fields=['a','b'].map(stableKey=>({stableKey,name:stableKey,logicalType:'string' as const}));
 const c=new CleaningApplier(fields as never,{keyFields:['a','b'],removeExactDuplicates:true});
 const rows:Record<string,string>[]=[{a:'AB\u001fC',b:'D'},{a:'AB',b:'C\u001fD'},{a:'x'},{a:'x',b:''}];
 rows.forEach((values,i)=>expect(c.apply({recordNumber:i+1,sourceRow:i+1,partId:null,partOrdinal:0,parseErrors:{},values}).removed).toBe(false));
 expect(c.finish().conflicts).toHaveLength(0);
});
