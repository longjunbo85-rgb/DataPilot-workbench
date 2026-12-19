import {describe,it,expect} from 'vitest';
import {belongs,conclusion,exportScope,knownPlan,matchesApply,matchesPreview,sameRules} from '../src/lib/quickCheckView';
import type {CleaningPlan,QuickCheckReport,QuickCheckSettings} from '@datapilot/contracts';
const a: QuickCheckSettings={versionId:'v1',rowMeaning:'person',keyField:'id',requiredField:'amount'};
const r={projectId:'p',assetId:'a',versionId:'v1',settings:a,stamp:'h'} as QuickCheckReport;
describe('单表结果必须与本次输入、授权项目和版本一致',()=>{
  it('checks every user choice and identity',()=>{expect(belongs(r,'p','a',a)).toBe(true);for(const changed of [{keyField:'x'},{requiredField:'x'},{rowMeaning:'event' as const},{versionId:'v2'}])expect(sameRules(a,{...a,...changed})).toBe(false);expect(belongs(r,'other','a',a)).toBe(false);expect(belongs(r,'p','other',a)).toBe(false);expect(belongs({...r,stamp:''},'p','a',a)).toBe(false);});
  it('does not confirm a preview from a different scan, a changed row count, an empty plan or a partial range',()=>{
    const r={versionId:'v1',stamp:'s',rows:6,rowsAfter:5,removableRows:1,canClean:true};
    const p={versionId:'v1',stamp:'s',planId:'job',rowsBefore:6,removeRows:1,rowsAfter:5};
    expect(matchesPreview(p,r)).toBe(true);
    for(const change of [{versionId:'v2'},{stamp:'other'},{planId:''},{rowsBefore:5},{removeRows:2},{rowsAfter:6}])expect(matchesPreview({...p,...change},r)).toBe(false);
    expect(matchesPreview(p,{...r,canClean:false})).toBe(false);
  });
  it('a lost receipt cannot be interpreted as this operation without the right project, asset, original plan and resulting version',()=>{
    const t={planId:'op',baseVersionId:'v1'},a={...t,resultVersionId:'v2'};
    expect(matchesApply(a,t)).toBe(true);
    for(const change of [{planId:'other'},{baseVersionId:'other'},{resultVersionId:''},{resultVersionId:'v1'}])expect(matchesApply({...a,...change},t)).toBe(false);
    const p={id:t.planId,projectId:'p',assetId:'a',assetVersionId:'v1',status:'executed',resultVersionId:'v2',recheck:{assetVersionId:'v2'},options:{quickCheck:{},removeExactDuplicates:true,actions:[]}} as unknown as CleaningPlan;
    expect(knownPlan(p,t,'p','a')).toBe(true);
    expect(knownPlan(p,t,'other','a')).toBe(false);expect(knownPlan(p,t,'p','other')).toBe(false);
    expect(knownPlan({...p,options:{...p.options,quickCheck:undefined}} as CleaningPlan,t,'p','a')).toBe(false);
    expect(knownPlan({...p,recheck:null},t,'p','a')).toBe(false);
  });
  it('a partial or empty input never implies all rows passed',()=>{expect(conclusion({scope:'partial',rows:6,issueHits:0,affectedRows:0})).toContain('不能判断');expect(conclusion({scope:'complete',rows:0,issueHits:0,affectedRows:0})).toContain('没有可供');expect(conclusion({scope:'complete',rows:6,issueHits:7,affectedRows:3})).toContain('3 行');});
  it('all export scopes differ, including incomplete and screen-truncated evidence',()=>{const partial={scope:'partial' as const,detailsTruncated:true,detailTotal:201};expect(exportScope('issues',partial)).toContain('仅含已检查范围');expect(exportScope('copy',partial)).toContain('不回写');expect(exportScope('summary',partial)).toContain('不含原始行');});
});