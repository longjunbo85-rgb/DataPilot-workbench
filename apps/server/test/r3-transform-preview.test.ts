import {afterAll,beforeAll,describe,expect,it,vi} from 'vitest';
import {randomUUID} from 'node:crypto';
import {mkdirSync,mkdtempSync,readdirSync} from 'node:fs';
import path from 'node:path';
import {createTestRuntime,type TestRuntime} from './helpers.js';
import {planTransform} from '../src/r3-data/transform.js';

describe('R03 T06: preview before changing active data',()=>{
 let rt:TestRuntime,pid:string,root:string,assetId:string,v1:string;
 async function call(url:string,data?:object,want=200){
  const res=await rt.app.inject({url,method:data?'POST':'GET',...(data?{payload:data}:{}),headers:{'idempotency-key':randomUUID()}});
  expect(res.statusCode,url+' '+res.body.slice(0,400)).toBe(want);return res.json().data;
 }
 const capture=()=>({asset:rt.db.db.prepare('SELECT active_version_id,updated_at FROM assets WHERE id=?').get(assetId),
  versions:rt.db.db.prepare('SELECT id,parent_id,content_hash FROM asset_versions WHERE asset_id=? ORDER BY version_number').all(assetId),
  audit:rt.db.db.prepare('SELECT COUNT(*) AS n FROM audit_events WHERE project_id=?').get(pid),
  tree:readdirSync(rt.dataRoot,{recursive:true}).map(String).sort()});
 const table=(v?:string)=>call(root+'/tables/'+assetId+(v?'?version='+v:''));
 const preview=(b:object)=>call(root+'/transform/preview',b);
 const commit=(b:object,id:string,status=200)=>call(root+'/transform',{...b,previewId:id},status);
 beforeAll(async()=>{
  const dir=path.resolve('../agents/analysis/test-runs');mkdirSync(dir,{recursive:true});
  rt=await createTestRuntime({},{dataRoot:mkdtempSync(path.join(dir,'r03-t06-')),cleanup:false});
  pid=(await call('/api/v1/projects',{name:'只读清洗预览·合成',templateId:'blank'},201)).id;
  root='/api/v1/projects/'+pid+'/r3/data';
  const d=await call(root+'/preview',{files:[{name:'t06.csv',data:Buffer.from('id,value,note\n001, 7 ,A\n001, 7 ,A\n002,9,B').toString('base64')}]});
  const x=(await call(root+'/confirm',{id:d.id,title:'T06合成',chosen:d.sheets.map((s:any)=>({fid:s.fid,sheet:s.sheet,mapping:s.header}))})).assets[0];assetId=x.assetId;v1=x.versionId;
 });
 afterAll(async()=>{if(rt)await rt.close();});
 it('preview, invalid binding, cancel and expiry write no versions, files, or audit events',async()=>{
  const other=(await call('/api/v1/projects',{name:'T06另一个项目·合成',templateId:'blank'},201)).id;
  const sql=()=>rt.db.db.prepare('SELECT total_changes() AS n').get();const oldWrites=sql();
  const original=capture(),trim={assetId,versionId:v1,action:'trim',field:'col_value'},dedupe={assetId,versionId:v1,action:'dedupe'};
  const p=await preview(trim);expect(p).toMatchObject({before:3,after:3,counts:{added:0,removed:0,changed:2,exception:0},samples:{changed:[{file:'t06.csv',sourceRow:2,cells:[{name:'value',before:' 7 ',after:'7'}]},{sourceRow:3}]}});
  expect(capture()).toEqual(original);
  await commit(trim,randomUUID(),409);await commit({...trim,field:'col_note'},p.id,409);await commit(dedupe,p.id,409);

  await call('/api/v1/projects/'+other+'/r3/data/transform',{...trim,previewId:p.id},409);
  await call(root+'/transform/cancel',{id:p.id});await commit(trim,p.id,409);
  const stale=await preview(trim);const clock=vi.spyOn(Date,'now').mockReturnValue(Date.parse(stale.expiresAt)+1);
  try{await commit(trim,stale.id,409);}finally{clock.mockRestore();}
  expect(capture()).toEqual(original);expect(sql()).toEqual(oldWrites);
 });
 it('confirmed trim and dedupe match preview and retain files; restore shows added rows and freezes target',async()=>{
  const trim={assetId,versionId:v1,action:'trim',field:'col_value'},stale=await preview(trim),pr=await preview(trim),r=await commit(trim,pr.id),v2=r.versionId;
  expect(r.impact).toEqual(pr.counts);expect((await table(v1)).rows[0].r.col_value).toBe(' 7 ');expect((await table(v2)).rows.map((row:any)=>row.r.col_value)).toEqual(['7','7','9']);expect((await table(v1)).parts[0].hash).toBe((await table(v2)).parts[0].hash);
  await commit(trim,pr.id,409);await commit(trim,stale.id,409);
  const dedupe={assetId,versionId:v2,action:'dedupe'},dp=await preview(dedupe);
  expect(dp).toMatchObject({before:3,after:2,counts:{removed:1,changed:0,exception:0},samples:{removed:[{sourceRow:3,reason:'全行重复，保留记录 #1'}]}});
  const dr=await commit(dedupe,dp.id),v3=dr.versionId;expect(dr.impact).toEqual(dp.counts);expect((await table(v3)).rows.map((r:any)=>r.s)).toEqual([2,4]);
  const restore={assetId,versionId:v3,action:'restore',targetVersion:v2},before=capture(),bp=await preview(restore);
  expect(bp).toMatchObject({before:2,after:3,sourceVersion:3,targetVersion:2,counts:{added:1,removed:0,changed:0,exception:0},samples:{added:[{sourceRow:3}]}});
  await commit({...restore,targetVersion:v1},bp.id,409);expect(capture()).toEqual(before);
  const back=await commit(restore,bp.id);expect(back).toMatchObject({versionId:v2,retainedVersion:v3,impact:bp.counts});
  expect((await table()).versionId).toBe(v2);expect((await table(v3)).rows).toHaveLength(2);
  const original={assetId,versionId:v2,action:'restore',targetVersion:v1},last=await preview(original);
  expect(last).toMatchObject({before:3,after:3,counts:{changed:2},samples:{changed:[{sourceRow:2,cells:[{before:'7',after:' 7 '}]},{sourceRow:3,cells:[{before:'7',after:' 7 '}]}]}});await commit(original,last.id);
  expect((await table()).rows[0].r.col_value).toBe(' 7 ');
 });
 it('normalized parse exceptions are counted, sampled and preserved rather than silently changed',()=>{
  const bad={n:1,p:0,s:2,r:{v:' malformed '},e:{v:'invalid_decimal'}},rows=[bad,{n:2,p:0,s:3,r:{v:' 7 '}}];
  const t={versionNumber:1,fields:[{key:'v',name:'数值',type:'decimal'}],rows,parts:[{id:'part',ordinal:0,name:'样例.xlsx',sheet:'数据',hash:'original'}]};
  const result=planTransform(t,{assetId:'asset',versionId:'version',action:'trim',field:'v'});
  expect(result.summary).toMatchObject({before:2,after:2,counts:{exception:1,changed:1},samples:{exception:[{sheet:'数据',file:'样例.xlsx',sourceRow:2}]}});
  expect(result.apply(bad)).toEqual({row:bad,removed:false});expect(result.apply(rows[1]!)).toMatchObject({row:{r:{v:'7'}},removed:false});
 });
});
