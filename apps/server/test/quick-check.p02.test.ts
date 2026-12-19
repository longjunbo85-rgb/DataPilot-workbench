import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import AdmZip from 'adm-zip';
import { afterAll, beforeAll, describe, it, expect } from 'vitest';
import type { AssetDetail, QuickCheckReport } from '@datapilot/contracts';
import { quickCsvCell } from '../src/modules/quality/quick-check.js';
import { createTestRuntime, type TestRuntime } from './helpers.js';

// Entire metadata database is private to this process. Native ingest/dedup files contain these fixtures only.
const B=[['编号','姓名','学院','金额'],['001','甲','理','10'],['001','甲','理','10'],['002','乙','文','20'],['002','乙','理','20'],['003','丙','工',''],['004','丁','工','0']];
const csv=(data:string[][])=>Buffer.from(data.map(row=>row.map(v=>'"'+v.replaceAll('"','""')+'"').join(',')).join('\r\n')+'\r\n');
function xlsx(rows:string[][]){
  const z=new AdmZip(),put=(path:string,x:string)=>z.addFile(path,Buffer.from(x));
  put('xl/workbook.xml','<workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="名单" sheetId="1" r:id="rId1"/></sheets></workbook>');
  put('xl/_rels/workbook.xml.rels','<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet"/></Relationships>');
  put('xl/worksheets/sheet1.xml','<worksheet><sheetData>'+rows.map((r,i)=>'<row r="'+(i+1)+'">'+r.map((v,j)=>v===''?'':'<c r="'+String.fromCharCode(65+j)+(i+1)+'" t="inlineStr"><is><t>'+v+'</t></is></c>').join('')+'</row>').join('')+'</sheetData></worksheet>'); return z.toBuffer();
}
let rt:TestRuntime;
type Scope=Awaited<ReturnType<typeof seed>>;
async function seed(fmt:'csv'|'xlsx',data=B,declare=true){
  async function api(url:string,payload?:object,method?:'PATCH'){
    const r=await rt.app.inject({method:method??(payload?'POST':'GET'),url,headers:{'idempotency-key':randomUUID()},payload});expect(r.statusCode,r.body).toBeLessThan(300);return r.json().data;
  }
  const project=(await api('/api/v1/projects',{name:'P02-'+randomUUID()})).id,base='/api/v1/projects/'+project;
  const source=(await api(base+'/data-sources',{name:'合成来源'})).id;
  const batch=base+'/ingest/batches/'+(await api(base+'/ingest/batches',{sourceId:source})).id;
  const up=await rt.app.inject({method:'POST',url:batch+'/files?name=register_part1.'+fmt,payload:fmt==='csv'?csv(data):xlsx(data),headers:{'content-type':'application/octet-stream'}});
  expect(up.statusCode,up.body).toBe(201);
  const group=up.json().data.groups[0];
  const [{assetId:asset,versionId}]=(await api(batch+'/commit',declare?{groups:[{groupId:group.id,declaredParts:1}],groupIds:[group.id]}:{})).assets;
  const detail:AssetDetail=await api(base+'/assets/'+asset),byName=(n:string)=>detail.fields.find(f=>f.name===n)!.stableKey;
  const settings={versionId,keyField:byName('编号'),requiredField:byName('金额'),rowMeaning:'person'};
  const call=(endpoint:string,payload:object)=>rt.app.inject({method:'POST',url:base+'/assets/'+asset+'/quick-check/'+endpoint,payload,headers:{'idempotency-key':randomUUID()}});
  return {api,project,base,source,asset,settings,call};
}
async function scan(s:Scope,settings=s.settings):Promise<QuickCheckReport>{const r=await s.call('scan',settings);expect(r.statusCode,r.body).toBe(200);return r.json().data;}
describe('P02 · 单表快速检查（真实服务/内存 SQLite /独立合成行文件）',()=>{
  beforeAll(async()=>{rt=await createTestRuntime({}, {memoryDb:true});});
  afterAll(async()=>{expect(existsSync(rt.ctx.paths.databaseFile)).toBe(false);await rt?.close();});
  it.each(['csv','xlsx'] as const)('B %s：6→5，5 命中→3，真版本回执、原行号与文本、导出三件套',async format=>{
    const s=await seed(format),first=await scan(s),b={...s.settings,stamp:first.stamp};
    expect(first).toMatchObject({scope:'complete',rows:6,issueHits:5,affectedRows:5,exactGroups:1,conflictGroups:1,missingValues:1,removableRows:1,canClean:true,canExportCopy:false});
    expect(first.details.map(d=>[d.sourceRow,d.rawValue,d.status])).toEqual([[2,'001','keep'],[3,'001','candidate'],[4,'002','review'],[5,'002','review'],[6,'','review']]);
    expect(first.details.every(d=>d.sheet===(format==='csv'?'':'名单'))).toBe(true);
    expect(first.files[0]?.file).toBe('register_part1.'+format);
    const exp=await s.call('export',{...b,kind:'issues'});expect(exp.statusCode,exp.body).toBe(200);expect(exp.body).toContain('"001"');expect(exp.body).toContain('"原始行"');expect(exp.body.split('\r\n')).toHaveLength(7);
    const sum=await s.call('export',{...b,kind:'summary'});expect(sum.json()).toMatchObject({rows:6,issueHits:5,includesSourceRows:false});expect(sum.json()).not.toHaveProperty('details');expect(sum.body).not.toContain('"001"');
    expect((await s.call('export',{...b,kind:'copy'})).statusCode).toBe(409);
    const pv=await s.call('preview',b);expect(pv.statusCode,pv.body).toBe(200);const planId=pv.json().data.planId;
    expect(pv.json().data).toMatchObject({rowsBefore:6,rowsAfter:5,removeRows:1});
    expect((await s.api(s.base+'/assets/'+s.asset)).activeVersionId).toBe(b.versionId); // preview alone or cancellation never writes a version
    expect((await s.call('apply',{...b,planId,confirm:false})).statusCode).toBeGreaterThanOrEqual(400);
    expect((await s.call('apply',{...b,planId,confirm:'true'})).statusCode).toBeGreaterThanOrEqual(400);
    expect((await s.call('apply',{...b,planId,confirm:true,stamp:'0'.repeat(64)})).statusCode).toBe(409);
    const generic=await rt.app.inject({method:'POST',url:s.base+'/quality/cleaning-plans/'+planId+'/execute',payload:{expectedVersionId:b.versionId}});
    expect(generic.statusCode,generic.body).toBe(409); // native route must not bypass the P02 rule stamp
    const replies=await Promise.all([1,2].map(()=>s.call('apply',{...b,planId,confirm:true})));expect(replies.map(r=>r.statusCode),replies[0]!.body).toEqual([200,200]);const result=replies[0]!.json().data;
    expect(replies[1]!.json().data).toEqual(result);expect(result.resultVersionId).not.toBe(b.versionId);
    expect((await s.call('scan',s.settings)).statusCode).toBe(409);
    expect((await s.api(s.base+'/assets/'+s.asset+'/preview?versionId='+b.versionId)).total).toBe(6);
    const nb={...s.settings,versionId:result.resultVersionId},second=await scan(s,nb);
    expect(second).toMatchObject({scope:'complete',rows:5,issueHits:3,affectedRows:3,exactGroups:0,conflictGroups:1,missingValues:1,canClean:false,canExportCopy:true});expect(second.details.map(d=>d.sourceRow)).toEqual([4,5,6]);
    expect((await s.call('export',{...nb,stamp:first.stamp,kind:'copy'})).statusCode).toBe(409);
    const copy=await s.call('export',{...nb,stamp:second.stamp,kind:'copy'});expect(copy.statusCode,copy.body).toBe(200);
    expect(copy.body.replace(/^\uFEFF/,'')).toBe(csv([B[0]!,B[1]!,...B.slice(3)]).toString());
    const re=await s.api(s.base+'/quality/cleaning-plans/'+planId);expect(re).toMatchObject({status:'executed',resultVersionId:nb.versionId,recheck:{assetVersionId:nb.versionId}});
  });
  it('同键组内含完全相同副本也全部保留；空编号不合并，零和空白分开', async()=>{
    const data=[B[0]!,B[1]!,B[1]!,['001','甲','工','10'],['','戊','工',''],['','戊','工',''],['010','丁','工','0']];
    const s=await seed('csv',data),r=await scan(s);expect(r).toMatchObject({rows:6,issueHits:11,affectedRows:5,exactGroups:2,conflictGroups:1,missingValues:2,missingKeys:2,removableRows:0,canClean:false});
    expect(r.details.every(d=>d.status==='review')).toBe(true);expect((await s.call('preview',{...s.settings,stamp:r.stamp})).statusCode).toBe(409);
  });
  it('一行一次活动：重复仅提示，不按人合并，不报同号冲突',async()=>{
    const s=await seed('csv'),b={...s.settings,rowMeaning:'event'},r=await scan(s,b);expect(r).toMatchObject({exactGroups:1,conflictGroups:0,removableRows:0,canClean:false});expect((await s.call('preview',{...b,stamp:r.stamp})).statusCode).toBe(409);
  });
  it('未声明完整度时不以样本冒充全表；照录已接收范围但禁止写入/下载处理副本',async()=>{
    const s=await seed('csv',B,false),r=await scan(s);expect(r).toMatchObject({scope:'partial',canClean:false,canExportCopy:false});expect((await s.call('preview',{...s.settings,stamp:r.stamp})).statusCode).toBe(409);
    const issues=await s.call('export',{...s.settings,stamp:r.stamp,kind:'issues'});expect(issues.body).toContain('仅限已接收行');
  });
  it('换规则后旧签章、其他项目、归档和停用来源不能写入',async()=>{
    const s=await seed('csv'),r=await scan(s),b={...s.settings,stamp:r.stamp};expect((await s.call('preview',{...b,rowMeaning:'event'})).statusCode).toBe(409);
    const p=(await s.call('preview',b)).json().data.planId;
    const other=await seed('csv');expect((await other.call('apply',{...b,confirm:true,planId:p})).statusCode).toBeGreaterThanOrEqual(400);
    rt.db.db.prepare("UPDATE data_sources SET status='disabled' WHERE id=?").run(s.source);
    expect((await s.call('apply',{...b,confirm:true,planId:p})).statusCode).toBe(409);expect((await scan(s)).canClean).toBe(false);
    rt.db.db.prepare("UPDATE data_sources SET status='enabled' WHERE id=?").run(s.source);
    rt.db.db.prepare("UPDATE projects SET status='archived' WHERE id=?").run(s.project);
    expect((await s.call('apply',{...b,confirm:true,planId:p})).statusCode).toBe(409);expect((await s.api(s.base+'/assets/'+s.asset)).activeVersionId).toBe(s.settings.versionId);
  });
  it('模拟发布回执中断：回滚指针、版本和行；显式重试仅发布一次',async()=>{
    const s=await seed('csv'),r=await scan(s),b={...s.settings,stamp:r.stamp},planId=(await s.call('preview',b)).json().data.planId;
    rt.db.db.exec("CREATE TEMP TRIGGER p02_stop BEFORE UPDATE OF status ON cleaning_plans WHEN NEW.status='executed' BEGIN SELECT RAISE(ABORT,'fixture failure'); END");
    const payload={...b,planId,confirm:true};try{expect((await s.call('apply',payload)).statusCode).toBe(500);}finally{rt.db.db.exec('DROP TRIGGER p02_stop');}
    expect((await s.api(s.base+'/assets/'+s.asset)).activeVersionId).toBe(b.versionId);
    expect((await scan(s)).issueHits).toBe(5);expect(rt.db.db.prepare('SELECT count(*) n FROM asset_versions WHERE asset_id=?').get(s.asset)?.n).toBe(1);
    expect((await s.call('apply',payload)).statusCode).toBe(200);expect(rt.db.db.prepare('SELECT count(*) n FROM asset_versions WHERE asset_id=?').get(s.asset)?.n).toBe(2);
  });
  it('列数异常保留受限范围，零行与无法读到行/原列凭据分开报告',async()=>{
    const a=await seed('xlsx',[...B,['099','多列','文','12','拒绝']]),ar=await scan(a);expect(ar).toMatchObject({rows:6,scope:'partial',removableRows:0,canClean:false});expect(ar.scopeNote).toContain('拒绝行');
    const e=await seed('csv',[B[0]!]),er=await scan(e);expect(er).toMatchObject({rows:0,issueHits:0,canClean:false});expect(er.blockedReason).toContain('没有数据行');
    const bad=await seed('csv',[['编号','金额','金额'],['001','10','20'],['001','10','21']]);expect((await bad.call('scan',bad.settings)).statusCode).toBe(409);
    rt.db.db.prepare("UPDATE asset_versions SET content_hash=? WHERE id=?").run('0'.repeat(64),a.settings.versionId);
    expect((await a.call('scan',a.settings)).statusCode).toBe(409);
  });
  it('显式选择一个表页，不保存别的表页；取消暂存和不存在页都无正式资产',async()=>{
    const s=await seed('csv'),count=()=>rt.db.db.prepare('SELECT count(*) n FROM assets WHERE project_id=?').get(s.project)?.n;
    async function stage(){
      const batch=s.base+'/ingest/batches/'+(await s.api(s.base+'/ingest/batches',{sourceId:s.source})).id;
      const z=new AdmZip(xlsx(B)),book=z.readAsText('xl/workbook.xml').replace('</sheets>','<sheet name="其他表" sheetId="2" r:id="rId2"/></sheets>'),
        rel=z.readAsText('xl/_rels/workbook.xml.rels').replace('</Relationships>','<Relationship Id="rId2" Target="worksheets/sheet2.xml" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet"/></Relationships>');
      z.updateFile('xl/workbook.xml',Buffer.from(book));z.updateFile('xl/_rels/workbook.xml.rels',Buffer.from(rel));z.addFile('xl/worksheets/sheet2.xml',Buffer.from(z.readAsText('xl/worksheets/sheet1.xml')));
      const up=await rt.app.inject({method:'POST',url:batch+'/files?name=two.xlsx',payload:z.toBuffer(),headers:{'content-type':'application/octet-stream'}});expect(up.statusCode,up.body).toBe(201);return {batch,groups:up.json().data.groups as {id:string;tableName:string}[]};
    }
    const cancel=await stage();await s.api(cancel.batch+'/cancel',{});expect(count()).toBe(1);
    const active=await stage();expect(active.groups).toHaveLength(2);const pick=active.groups[0]!;
    const unknown=await rt.app.inject({method:'POST',url:active.batch+'/commit',payload:{groupIds:[pick.id,'g_123456789abc_12345678']}});expect(unknown.statusCode).toBe(400);expect(count()).toBe(1);
    const saved=await s.api(active.batch+'/commit',{groups:[{groupId:pick.id,declaredParts:1}],groupIds:[pick.id]});expect(saved.assets).toHaveLength(1);expect(count()).toBe(2);
  });
  it('完整清单不等于仅展示 200 条；CSV 公式样文本被中和不执行；原值仍保留',async()=>{
    const row=['=2+2','姓名','工',''],data=[B[0]!,...Array.from({length:220},()=>row)],s=await seed('csv',data),r=await scan(s);expect(r.detailsTruncated).toBe(true);expect(r.details).toHaveLength(200);expect(r.detailTotal).toBe(440);
    const full=await s.call('export',{...s.settings,stamp:r.stamp,kind:'issues'});expect(full.body.split('\r\n')).toHaveLength(442);expect(full.body).toContain('"\'=2+2"');expect(r.details[0]!.rawValue).toBe('=2+2');
    expect(quickCsvCell(' "x",\nnext')).toBe('" ""x"",\nnext"');for(const v of [' =2','\t01','－12','@x'])expect(quickCsvCell(v)).toBe('"\''+v+'"');
  });
});
