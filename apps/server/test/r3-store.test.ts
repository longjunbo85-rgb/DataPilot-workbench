import {randomUUID,createHash} from 'node:crypto';
import {copyFileSync,mkdirSync,mkdtempSync,readdirSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import AdmZip from 'adm-zip';
import {describe,it,expect} from 'vitest';
import {createTestRuntime,type TestRuntime} from './helpers.js';
import {StudioRepo} from '../src/r3-store/repository.js';
import {migrate} from '../src/db/migrate.js';
import {repoRoot} from '../src/paths.js';
const root=process.env.R3_TEST_ROOT||tmpdir();mkdirSync(root,{recursive:true});
const fresh=(tag:string)=>mkdtempSync(path.join(root,'studio-'+tag+'-'));
const setup=(tag:string)=>createTestRuntime({},{dataRoot:fresh(tag),cleanup:false});
const payload=(kind='note',text='value',expectedRevision=0)=>({kind,title:'合成 '+kind,expectedRevision,operationId:randomUUID(),body:{text},refs:[] as Record<string,unknown>[]});
const api='/api/v1/projects';
async function project(r:TestRuntime,name='测试'){const v=await r.app.inject({method:'POST',url:api,headers:{'idempotency-key':randomUUID()},payload:{name,templateId:'blank'}});expect(v.statusCode,v.body).toBe(201);return v.json().data.id as string}
function object(r:TestRuntime,pid:string,id:string,input:unknown){return r.app.inject({method:'PUT',url:api+'/'+pid+'/r3/objects/'+id,payload:input as never})}
describe('R3 object lifecycle on isolated real SQLite',()=>{
 it('project-scoped refs, historical backlinks, replay digest, immutable runs, archived read-only, transaction rollback & service reopen',async()=>{
 const r=await setup('objects'),pid=await project(r),p2=await project(r,'隔离项目'),store=new StudioRepo(r.db.db),d=payload();
 expect((await object(r,pid,'n',d)).statusCode).toBe(200);expect((await object(r,pid,'n',d)).json().data.revision).toBe(1);
 expect((await object(r,pid,'n',{...d,title:'不同'})).json().error.code).toBe('REPLAY_MISMATCH');
 const b=payload('material');b.refs=[{relation:'cites',toId:'n',toRevision:1}];expect((await object(r,p2,'b',b)).statusCode).toBe(422);
 expect((await object(r,pid,'b',b)).statusCode).toBe(200);
 expect((await object(r,pid,'n',payload('note','浏览器 A',1))).statusCode).toBe(200);
 const conflict=await object(r,pid,'n',payload('note','浏览器 B',1));expect(conflict.statusCode).toBe(409);expect(conflict.json().error.details.current.body.text).toBe('浏览器 A');
 expect(store.edges(pid,'n',1,{}).incoming[0]?.id).toBe('b');expect(store.edges(pid,'n',2,{}).incoming).toHaveLength(0);
 expect(store.history(pid,'n',{}).total).toBe(2);expect(store.get(pid,'n',1).body.text).toBe('value');expect(()=>store.get(p2,'n')).toThrow();
 expect((await object(r,pid,'run',payload('run'))).statusCode).toBe(422);store.save(pid,'run',payload('run'));expect(()=>store.save(pid,'run',payload('run','overwrite',1))).toThrow('不可覆盖');
 r.db.db.exec("CREATE TRIGGER r3_synthetic_failure BEFORE INSERT ON r3_operations BEGIN SELECT RAISE(ABORT,'synthetic failed write'); END");
 expect((await object(r,pid,'n',payload('note','must not persist',2))).statusCode).toBe(500);
 expect(store.get(pid,'n').revision).toBe(2);r.db.db.exec('DROP TRIGGER r3_synthetic_failure');
 r.db.db.prepare("UPDATE projects SET status='archived' WHERE id=?").run(p2);expect((await object(r,p2,'blocked',payload())).statusCode).toBe(409);
 const folder=r.dataRoot;await r.close();const reopened=await createTestRuntime({},{dataRoot:folder,cleanup:false});
 expect(new StudioRepo(reopened.db.db).get(pid,'n').body.text).toBe('浏览器 A');await reopened.close();
 });
 it('v22 migration reconciles raw identities, notes, links and coordinates; unresolved view is never guessed',()=>{
 const dir=fresh('v22'),m=path.join(dir,'db22');mkdirSync(m);
 for(const f of readdirSync(path.join(repoRoot,'db','migrations')).filter(f=>/^\d{3}_/.test(f)&&Number(f.slice(0,3))<=22))copyFileSync(path.join(repoRoot,'db','migrations',f),path.join(m,f));
 const db=new DatabaseSync(path.join(dir,'v22.sqlite'));db.exec('PRAGMA foreign_keys=ON');migrate(db,m);
 db.prepare('INSERT INTO projects(id,name,workspace_id,idempotency_key,created_at,updated_at,directory_name) VALUES(?,?,?,?,?,?,?)').run('p','SYNTHETIC','w','i','t','t','p');
 db.exec("INSERT INTO data_sources(id,project_id,name,created_at,updated_at) VALUES('s','p','demo','t','t'); INSERT INTO assets(id,project_id,source_id,name,created_at,updated_at) VALUES('asset','p','s','v22 synthetic','t','t'); INSERT INTO asset_versions(id,asset_id,project_id,version_number,schema_hash,content_hash,coverage,profile,created_at) VALUES('ver','asset','p',1,hex(zeroblob(32)),hex(zeroblob(32)),'{}','{}','t');");
 for(const [i,k] of ['category','value'].entries()){db.prepare('INSERT INTO asset_fields(id,asset_id,project_id,stable_key,name,ordinal,logical_type,type_profile,created_at) VALUES(?,?,?,?,?,?,?,?,?)').run('f'+i,'asset','p',k,k,i,'string','{}','t');db.prepare('INSERT INTO field_mappings(id,asset_version_id,project_id,field_id,source_column,source_ordinal,type_profile) VALUES(?,?,?,?,?,?,?)').run('map'+i,'ver','p','f'+i,k,i,'{}')}
 const doc={notes:[{id:'v',title:'可验视图',source:'合成',body:'三',links:[],view:{asset:'asset',version:'ver',field:1,group:0,filter:-1}},{id:'a',title:'甲',source:'合成',body:'一',links:['b'],view:{asset:'old',version:'lost',field:1,group:0}},{id:'b',title:'乙',source:'合成',body:'二',links:[]}],boxes:[{id:'box01',title:'框',x:42,y:33,noteId:'a',links:[]}]};
 db.prepare('INSERT INTO studio_documents VALUES(?,?,?)').run('p',7,JSON.stringify(doc));expect(migrate(db,path.join(repoRoot,'db','migrations')).applied).toContain(23);
 const s=new StudioRepo(db);expect(s.list('p',{}).total).toBe(4);expect(s.get('p','v').body).toMatchObject({binding:'verified-version',groupFieldId:'category',valueFieldId:'value',versionId:'ver'});expect(s.get('p','a').body.binding).toBe('unverified-legacy-view');expect(s.get('p','a').refs[0]).toEqual({toId:'b',toRevision:1,relation:'related'});expect(s.get('p','r3:legacy-board').body.boxes).toEqual(doc.boxes);
 expect(JSON.parse(String(db.prepare('SELECT document FROM studio_documents').get()!.document))).toEqual(doc);db.close();
 });
 it('101st object, bounded summary paging, invalid kind, missing ref, oversized data and old JSON safe preview/import retry',async()=>{
 const r=await setup('paging'),p=await project(r),s=new StudioRepo(r.db.db);for(let i=0;i<101;i++)s.save(p,'obj'+i,payload());
 expect(s.list(p,{limit:100,offset:100}).items).toHaveLength(1);expect(s.get(p,'obj100').id).toBe('obj100');expect(s.list(p,{limit:1}).items[0]).not.toHaveProperty('body');
 expect(()=>s.save(p,'bad',payload('unknown'))).toThrow();expect(()=>s.save(p,'max',payload('note','x'.repeat(2200000)))).toThrow();expect(s.list(p,{}).total).toBe(101);
 const doc={notes:[{id:'x',title:'旧',body:'不可信旧视图',source:'旧',links:[],view:{asset:'none'}}],boxes:[]},base=api+'/'+p+'/r3/legacy';
 const peek=await r.app.inject({method:'POST',url:base+'/preview',payload:doc});expect(peek.json().data.counts.unboundViews).toBe(1);expect(s.list(p,{}).total).toBe(101);
 const input={document:doc,digest:peek.json().data.sha256,operationId:randomUUID()};const run=()=>r.app.inject({method:'POST',url:base+'/import',payload:input});
 const first=(await run()).json().data;expect((await run()).json().data).toEqual(first);expect(s.list(p,{}).total).toBe(102);await r.close();
 });
});
describe('R09 portable project in independent workspaces',()=>{
 it('seals and restores exact inputs in second root after source closed; old packages disclosed; corrupt & disk failure atomic; retries stable',async()=>{
 const src=await setup('source'),pid=await project(src,'移交合成'),base=api+'/'+pid;
 const imported=await src.app.inject({method:'POST',url:base+'/studio/import',payload:{name:'合成表.csv',heads:['group','qty'],rows:[['A','17'],['B','20']]}});expect(imported.statusCode,imported.body).toBe(200);
 const row=src.db.db.prepare('SELECT a.id aid,a.active_version_id vid,f.stable_key field,p.id part FROM assets a JOIN asset_fields f ON f.asset_id=a.id JOIN physical_parts p ON p.asset_version_id=a.active_version_id WHERE a.project_id=? ORDER BY f.ordinal LIMIT 1').get(pid)!;
 const {aid,vid,field,part}=row;const s=new StudioRepo(src.db.db);
 expect(()=>s.save(pid,'no-header',{...payload(),refs:[{relation:'uses',assetId:aid,versionId:vid,partId:part,sourceRow:1}]})).toThrow('物理数据行');
 s.save(pid,'analysis',{...payload('analysis'),body:{assetId:aid,versionId:vid,rule:{group:field}},refs:[{relation:'uses',assetId:aid,versionId:vid,fieldId:field,partId:part,sourceRow:2}]});
 s.save(pid,'run',{...payload('run'),body:{definitionId:'analysis',definitionRevision:1,assetId:aid,versionId:vid,result:{metric:'sum',unit:'元',total:{value:37,valid:2},groups:[{label:'A',value:17}],filteredRows:2}},refs:[{relation:'uses-definition',toId:'analysis',toRevision:1}]});
 s.save(pid,'myview',{...payload('view'),body:{runId:'run',runRevision:1,chart:'bar'},refs:[{relation:'shows',toId:'run',toRevision:1}]});
 s.save(pid,'board',{...payload('dashboard'),body:{panels:[{id:'myview',revision:1}]},refs:[{relation:'contains',toId:'myview',toRevision:1}]});
 const cite={relation:'cites',toId:'run',toRevision:1};
 s.save(pid,'report',{...payload('report'),body:{status:'final',template:'class',blocks:[{id:'block1',type:'chart',heading:'合成回执',text:'',source:cite,snapshot:{kind:'run',revision:1,title:'合成 run',aggregate:'37',valid:2,scope:2,metric:'sum',unit:'元',groups:[{name:'A',value:'17'}],definitionId:'analysis',assetId:aid,versionId:vid}}]},refs:[cite]});
 const b=await src.app.inject({method:'POST',url:base+'/backups',payload:{}});expect(b.statusCode,b.body).toBe(201);
 const bytes=(await src.app.inject({method:'GET',url:base+'/backups/'+b.json().data.id+'/download'})).rawPayload;
 await src.close();const target=await setup('target');const opt={'content-type':'application/zip','idempotency-key':randomUUID()};
 const restore=(data:Buffer,headers=opt)=>target.app.inject({method:'POST',url:api+'/restores',headers,payload:data});
 const preview=(data:Buffer)=>target.app.inject({method:'POST',url:api+'/restores/preview',headers:opt,payload:data});
 const initial=()=>Number(target.db.db.prepare('SELECT count(*) n FROM projects').get()!.n);
 const semantic=new AdmZip(bytes),semManifest=JSON.parse(semantic.readAsText('manifest.json')),entryName=semManifest.studio.path;
 const snap=JSON.parse(semantic.readAsText(entryName));const badReport=snap.versions.find((v:{kind:string})=>v.kind==='report');badReport.body.blocks[0].snapshot.aggregate='9999';const modified=Buffer.from(JSON.stringify(snap)),sum=(a:Buffer|string)=>createHash('sha256').update(a).digest('hex');
 semantic.updateFile(entryName,modified);semManifest.studio.sha256=sum(modified);semManifest.studio.sizeBytes=modified.length;semManifest.studio.modules.find((m:{name:string})=>m.name==='report').sha256=sum(JSON.stringify([badReport]));semantic.updateFile('manifest.json',Buffer.from(JSON.stringify(semManifest)));
 const deceptive=await preview(semantic.toBuffer());expect(deceptive.statusCode,deceptive.body).toBe(400);expect(initial()).toBe(0);
 const invalidMods=new AdmZip(bytes),badMeta=JSON.parse(invalidMods.readAsText('manifest.json'));delete badMeta.assets;invalidMods.updateFile('manifest.json',Buffer.from(JSON.stringify(badMeta)));expect((await preview(invalidMods.toBuffer())).statusCode).toBe(400);
 const peek=await preview(bytes);expect(peek.statusCode,peek.body).toBe(200);expect(peek.json().data.warnings.join(' ')).toMatch(/5 个、5 个版本/);expect(initial()).toBe(0);
 const z=new AdmZip(bytes),old=new AdmZip(bytes);const manifest=JSON.parse(old.readAsText('manifest.json'));old.deleteFile(manifest.studio.path);delete manifest.studio;manifest.schemaVersion=22;old.updateFile('manifest.json',Buffer.from(JSON.stringify(manifest)));const oldBytes=old.toBuffer();
 expect((await preview(oldBytes)).json().data.warnings[0]).toContain('未包含 Studio');
 z.updateFile('studio/project-objects-v1.json',Buffer.from('wrong'));expect((await restore(z.toBuffer())).statusCode).toBe(400);expect(initial()).toBe(0);
 target.db.db.exec("CREATE TRIGGER r3_space BEFORE INSERT ON r3_versions BEGIN SELECT RAISE(ABORT,'synthetic ENOSPC'); END");expect((await restore(bytes)).statusCode).toBeGreaterThanOrEqual(400);expect(initial()).toBe(0);target.db.db.exec('DROP TRIGGER r3_space');
 const result=await restore(bytes);expect(result.statusCode,result.body).toBe(201);const restored=result.json().data.project.id;expect(restored).not.toBe(pid);expect((await restore(bytes)).json().data.project.id).toBe(restored);expect(initial()).toBe(1);
 const store=new StudioRepo(target.db.db),report=store.list(restored,{kind:'report'}).items[0]!;expect(report.id).not.toBe('report');const ref=store.get(restored,report.id).refs[0]!;if(!('toId'in ref))throw Error('missing report citation');
 const run=store.get(restored,ref.toId,ref.toRevision);const def=run.refs[0]!;if(!('toId' in def))throw Error('missing definition');
 const dboard=store.list(restored,{kind:'dashboard'}).items[0]!;const view=store.list(restored,{kind:'view'}).items[0]!;expect((store.get(restored,dboard.id).body.panels as {id:string}[])[0]!.id).toBe(view.id);expect(store.get(restored,view.id).body.runId).toBe(run.id);
 const analysis=store.get(restored,def.toId,def.toRevision),input=analysis.refs[0]!;if(!('assetId'in input))throw Error('missing source row');expect(input.assetId).not.toBe(aid);expect(input.versionId).not.toBe(vid);expect(input.partId).not.toBe(part);expect(input.fieldId).toBe(field);expect(input.sourceRow).toBe(2);
 const actual=await target.app.inject({method:'GET',url:api+'/'+restored+'/studio/'+input.assetId});expect(actual.statusCode,actual.body).toBe(200);expect(actual.json().data.rows[0]).toEqual(['A','17']);
 expect((store.get(restored,report.id).body.blocks as {snapshot:{definitionId:string}}[])[0]!.snapshot.definitionId).toBe(analysis.id);
 const evidence=fresh('verified');writeFileSync(path.join(evidence,'new-project.zip'),bytes);writeFileSync(path.join(evidence,'old-project.zip'),oldBytes);writeFileSync(path.join(evidence,'map.json'),JSON.stringify({source:pid,restored,oldObject:'analysis',newObject:analysis.id,input,actual:actual.json().data.rows[0]},null,2));await target.close();
 });
});
