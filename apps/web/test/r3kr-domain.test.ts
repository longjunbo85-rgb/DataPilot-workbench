import {describe,it,expect} from 'vitest'
import {createReport,flowSteps,newCanvas,noteFromText,numText,objectRef,relationWalk,snapshot,svgFlow,uniqRefs,type Obj,type ReportBody} from '../src/studio/knowledgeReports/domain'
import {defaults,redact,reportCsv,reportHtml} from '../src/studio/knowledgeReports/export'
const sensitive='原始学生标记S001'
function run():Obj{return {id:'k-synthetic-run',title:sensitive,kind:'run',revision:1,refs:[],body:{assetId:'asset-only',versionId:'version-only',definitionId:'def-only',result:{metric:'均值',unit:'分',filteredRows:48,usedRows:48,total:{value:'79.94',valid:48},groups:[{label:sensitive,value:'79.25'},{label:'另一标记',value:'80.63'}]}}}}
function report():ReportBody{const r=createReport('class');r.blocks.push({id:'q',heading:sensitive,text:sensitive,type:'table',source:objectRef(run()),snapshot:snapshot(run())});return r}
describe('R06 knowledge and finite flows',()=>{
 it('parses BOM, Markdown chapters and exact Chinese',()=>expect(noteFromText('\ufeff# 摘要\n合成材料\n## 方法\n按记录').map(c=>[c.heading,c.text])).toEqual([['摘要','合成材料'],['方法','按记录']]));
 it('empty note retains an editable section',()=>expect(noteFromText('')).toHaveLength(1));
 it('research diagram has branch, cycle and bounded traversal',()=>{const c=newCanvas('research');expect(c.nodes).toHaveLength(5);expect(c.edges).toHaveLength(5);expect(new Set(relationWalk(c.nodes[0]!.id,c.edges,2)).size).toBe(4);expect(flowSteps(c).some(l=>l.includes('否：'))).toBe(true)});
 it('SVG retains far node in viewbox and encodes title literally',()=>{const c=newCanvas('research');c.nodes[0]!.x=1200;c.nodes[0]!.title='A&B';expect(svgFlow(c)).toContain('A&amp;B');expect(parseInt(/width="(\d+)"/.exec(svgFlow(c))![1]!)).toBeGreaterThan(1300)});
 it('deduplicates identical exact versions but keeps different revisions',()=>expect(uniqRefs([objectRef(run()),objectRef(run()),{...objectRef(run()),toRevision:2}])).toHaveLength(2))
})
describe('R07 snapshots, exports and privacy',()=>{
 for(const template of ['class','survey','activity','audit'] as const)it('creates independent '+template+' template',()=>{const a=createReport(template),b=createReport(template);expect(a.blocks).toHaveLength(3);expect(a.blocks[0]!.id).not.toBe(b.blocks[0]!.id);expect(a.status).toBe('draft');expect(reportHtml(a,'private',1)).toMatch(/来源附录/)});
 it('immutable extraction detaches source objects',()=>{const o=run();const s=snapshot(o);o.title='changed';expect(s.title).toBe(sensitive);expect(s.valid).toBe(48);expect(s.aggregate).toBe('79.94')});
 it('exports only approved total and counts by default',()=>{const h=reportHtml(report(),sensitive,2,defaults);expect(h).toContain('79.94');for(const word of [sensitive,'另一标记','k-synthetic-run','asset-only','version-only','def-only','79.25'])expect(h).not.toContain(word);expect(h).not.toContain('<script');expect(h).toContain('当前范围 48 行')});
 it('masked groups do not expose raw labels; strict CSV quotes',()=>{const p={maskedGroups:true,reviewedText:false};expect(reportHtml(report(),sensitive,2,p)).toContain('79.25');expect(reportHtml(report(),sensitive,2,p)).not.toContain(sensitive);expect(reportCsv(report(),p)).toContain('分组 2');expect(reportCsv(report(),p)).not.toContain(sensitive)});
 it('private note does not enter markup or embedded objects',()=>{const r=report();r.blocks.push({id:'m',type:'note',text:'',heading:'任意',snapshot:{kind:'note',revision:2,title:sensitive,excerpt:sensitive}});expect(reportHtml(r,'',1)).not.toContain(sensitive)});
 it('empty, zero, negative and malformed decimal exports differ',()=>{expect(['0','-1.25',null,'a',0].map(numText)).toEqual(['0','-1.25','—','—','0'])});
 it('reviewed text still removes typical identifiers and local paths',()=>{expect(redact('学号：S001 联系 id@example.invalid C:\\private\\a.csv')).not.toMatch(/S001|example|private/)})
})
