import {createElement as h,type ReactElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {MemoryRouter} from 'react-router-dom';
import {describe,it,expect} from 'vitest';
import {COMPARE_CATEGORIES,type CompareResult,type QuickCheckReport} from '@datapilot/contracts';
import {WorkflowWhy,focusEvidence,type EvidenceFlow} from '../src/components/WorkflowWhy';
import {QuickCheckResults} from '../src/pages/QuickCheckResults';
import {ResultsEvidence} from '../src/pages/TableCompareEvidence';
import {AppendEvidence} from '../src/pages/MonthlyAppendEvidence';
import {SummaryStatsResult} from '../src/pages/SummaryStatsResult';
import type {Preview} from '../src/pages/monthlyAppendModel';
import type {Snap} from '../src/pages/summaryStatsModel';

const root='/projects/owned';
const render=(e:ReactElement)=>renderToStaticMarkup(h(MemoryRouter,null,e)).replace(/<!--.*?-->/g,'');
function why(html:string,flow:string){const start=html.indexOf('data-testid="p06-why-'+flow+'"');expect(start).toBeGreaterThan(-1);return html.slice(start,html.indexOf('</details>',start));}
const common={flow:'P02' as EvidenceFlow,projectRoot:root,finding:'tagged finding',impact:'affects',limit:'limited',next:'next',onEvidence:null,evidenceLabel:'原行'};

describe('P06 已核实的本次流程 → 离线解释、来源和独立项目搜索',()=>{
 for(const flow of ['P02','P03','P04','P05'] as const)it(flow+' 仅传项目和来源流程，不传私有单元格或名字，不替用户发起查询',()=>{
  const s=why(render(h(WorkflowWhy,{...common,flow,finding:'行内私有词'})),flow.toLowerCase());
  expect(s.match(/href="([^"]+)"/)?.[1]).toBe(root+'/knowledge?view=project-search&amp;fromWorkflow='+flow);
  expect(s).toContain('rel="noopener noreferrer"');expect(s).toContain('target="_blank"');
  for(const a of ['发现','影响','限制','下一步','不调用模型','不等于签认规则'])expect(s).toContain(a);
 });
 it('没有已核实项目路径或无原行时不制造链接或按钮',()=>{
  const s=render(h(WorkflowWhy,{...common,projectRoot:'https://outside.invalid/'}));expect(s).not.toContain('href=');expect(s).not.toContain('<button');
  expect(()=>focusEvidence(null)).not.toThrow();
 });
 it('单表：部分扫描不能外推；历史不是复检；没有原行时不给行按钮',()=>{
  const report={projectId:'owned',assetId:'a',assetName:'表',sourceName:'源',files:[],settings:{keyField:'id',requiredField:'v',rowMeaning:'person'},scope:'partial',rows:12,issueHits:0,affectedRows:0,details:[],detailTotal:0} as unknown as QuickCheckReport;
  const get=(historical:boolean)=>why(render(h(QuickCheckResults,{report,fields:[],locked:false,historical,onPreview:()=>{},onExport:()=>{},onRecheck:null})),'p02');
  expect(get(false)).toMatch(/命中所选规则 0 次/);expect(get(false)).toContain('不能外推整表');expect(get(false)).not.toContain('p06-why-p02-rows');expect(get(true)).toContain('不能代表新版本');
 });
 it('双表：只报告安全配对数，版本未核实不宣称当前有效',()=>{
  const z={left:0,right:0};const r={details:[],totalGroups:0,truncated:false,summary:{physical:z,uniqueOriginalNonblankKeys:z,uniqueMatchingKeys:z,counts:Object.fromEntries(COMPARE_CATEGORIES.map(k=>[k,z])),joinedPairs:{equal:0,different:0}}} as unknown as CompareResult;
  const s=why(render(h(ResultsEvidence,{r,roles:{left:'左',right:'右'},projectRoot:root,current:false})),'p03');
  expect(s).toContain('0 对一致，0 对');expect(s).toContain('当前版本尚未核实');expect(s).not.toContain('p06-why-p03-rows');
 });
 it('合并：严格区分预览与写入回执，不编造文件、行或缺失金额',()=>{
  const p={stamp:'s',rows:[],bySource:[],summary:{physical:4,included:2,excluded:2,rejected:0,missingAmounts:1,amountCents:'3000',deduplicated:0}} satisfies Preview;
  const get=(receipt:boolean)=>why(render(h(AppendEvidence,{p,projectRoot:root,receipt})),'p04');
  expect(get(false)).toContain('30.00 元');expect(get(false)).toContain('人工排除 2 行');expect(get(false)).toContain('预览本身不是写入成功');expect(get(true)).toContain('当时写入的合并回执');expect(get(true)).not.toContain('p06-why-p04-rows');
 });
 it('统计：零分母、历史、草稿和已复算分别说明；仅使用引擎快照',()=>{
  const b={key:null,scoped:0,included:0,value:null,status:'zero_denominator' as const,denominator:'0',numerator:'1'};
  const s:Snap={id:'r',stamp:'s',createdAt:null,verifiedAt:null,current:true,status:'draft',signed:false,published:false,rule:{mode:'ratio',groupKey:null,missing:'exclude',unit:'元'},source:{assetId:'a',versionId:'v',assetName:'合成表',fields:[]},result:{inputRows:0,includedRows:0,excludedRows:0,groups:[],global:b,audit:[],ruleText:'r'},evidence:[]};
  const get=(state:Partial<Snap>)=>why(render(h(SummaryStatsResult,{s:{...s,...state},root})),'p05');
  expect(get({})).toContain('不适用（分母为零）');expect(get({})).toContain('未复算的草稿');expect(get({current:false})).toContain('只解释当时保存');expect(get({status:'verified'})).toContain('不等于业务签认或发布');
 });
});
