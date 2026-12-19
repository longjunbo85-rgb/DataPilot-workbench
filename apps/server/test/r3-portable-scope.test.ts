import {readFileSync,mkdirSync,mkdtempSync,writeFileSync} from 'node:fs';
import {createHash,randomUUID} from 'node:crypto';
import path from 'node:path';
import {tmpdir} from 'node:os';
import AdmZip from 'adm-zip';
import {expect,it} from 'vitest';
import {createTestRuntime,type TestRuntime} from './helpers.js';

type D=Record<string,unknown>;
const api='/api/v1/projects',sum=(x:Buffer|string)=>createHash('sha256').update(x).digest('hex');
function request(r:TestRuntime,url:string,payload?:D,method?:'PUT'){
 return r.app.inject({url,method:method??(payload?'POST':'GET'),payload,headers:{'idempotency-key':randomUUID()}});
}
async function get<T>(r:TestRuntime,url:string,payload?:D,status=200,method?:'PUT'):Promise<T>{
 const s=await request(r,url,payload,method);expect(s.statusCode,s.body).toBe(status);return s.json().data as T;
}
type Source={toId:string;toRevision:number;relation:string};
type Selection={sourceRunId:string;versionId:string;label:string;rowIds:number[]};
type Rule={op:string;digits:number;value:string;group?:string;selection?:Selection};
type Result={metric:string;unit:string;inputRows:number;filteredRows:number;total:{value:string;valid:number};groups:Array<{label:string;value:string;rowIds:number[]}>};
type Run={id:string;revision:number;title:string;kind:string;body:{assetId:string;versionId:string;definitionId:string;definitionRevision:number;rule:Rule;result:Result};refs:Source[]};
type Table={fields:Array<{key:string;name:string}>;rows:Array<{n:number;p:number;s:number;r:Record<string,string>}>};
it('R09 exact 16-row selection, staged references, report and independent recalculation survive a clean restore',async()=>{
 const dataRoot=process.env.R3_TEST_ROOT||tmpdir();mkdirSync(dataRoot,{recursive:true});const from=mkdtempSync(path.join(dataRoot,'scope-origin-')),to=mkdtempSync(path.join(dataRoot,'scope-target-'));const r=await createTestRuntime({},{dataRoot:from,cleanup:false});
 let srcOpen=true;let fresh:TestRuntime|undefined;
 try{
 const {id:pid}=await get<{id:string}>(r,api,{name:'R09 三班离线合成',templateId:'blank'},201),p=api+'/'+pid,path3=p+'/r3';
 const csv=readFileSync('fixtures/synthetic/r3/课堂练习-合成.csv','utf8').replace(/^\uFEFF/,'').trim().split(/\r?\n/).map(x=>x.split(','));
 const [heads,...rows]=csv;expect(rows).toHaveLength(48);
 await get(r,p+'/studio/import',{name:'R09_scope.csv',heads,rows});
 const asset=(await get<{items:Array<{id:string;activeVersionId:string}>}>(r,p+'/assets')).items[0]!,pin={assetId:asset.id,versionId:asset.activeVersionId};
 const table=await get<Table>(r,path3+'/data/tables/'+pin.assetId+'?version='+pin.versionId),group=table.fields.find(f=>f.name==='班级')!.key,value=table.fields.find(f=>f.name==='分数')!.key;
 const save=(title:string,rule:Rule)=>get<{run:Run;definition:{id:string}}>(r,path3+'/data/run',{...pin,title,rule,expectedRevision:0,definitionId:randomUUID(),runId:randomUUID(),operationId:randomUUID()});
 const first=(await save('全表冻结基准',{op:'mean',digits:2,value,group})).run;
 expect(first.body.result.total.value).toBe('79.94');expect(first.body.result.filteredRows).toBe(48);
 const third=first.body.result.groups.find(g=>g.label==='三班')!;
 expect(third.rowIds).toHaveLength(16);expect(third.value).toBe('80.63');
 const selection={sourceRunId:first.id,versionId:pin.versionId,label:'三班',rowIds:third.rowIds};
 const scoped=(await save('三班 16 行固定范围',{op:'mean',digits:2,value,group,selection})).run;
 expect(scoped.body.result).toMatchObject({inputRows:48,filteredRows:16,total:{value:'80.63',valid:16}});
 const reportSource={relation:'cites',toId:scoped.id,toRevision:scoped.revision},reportId=randomUUID();
 const result=scoped.body.result;
 await get(r,path3+'/objects/'+reportId,{kind:'report',title:'三班阶段报告',operationId:randomUUID(),expectedRevision:0,body:{status:'final',template:'class',blocks:[{id:'block-A1',type:'chart',heading:'三班下钻',text:'冻结选区，不引用全表总计',source:reportSource,snapshot:{kind:'run',revision:1,title:scoped.title,aggregate:result.total.value,valid:result.total.valid,scope:result.filteredRows,metric:result.metric,unit:result.unit,groups:result.groups.map(g=>({name:g.label,value:g.value})),definitionId:scoped.body.definitionId,assetId:pin.assetId,versionId:pin.versionId}}]},refs:[reportSource]},200,'PUT');
 const precise=table.rows.filter(x=>selection.rowIds.includes(x.n)).map(x=>({record:x.n,part:x.p,line:x.s,class:x.r[group],score:Number(x.r[value])}));
 expect(precise).toHaveLength(16);expect(precise.every(x=>x.class==='三班')).toBe(true);expect(precise.reduce((n,x)=>n+x.score,0)).toBe(1290);
 const b=await get<{id:string}>(r,p+'/backups',{},201);const zip=(await request(r,p+'/backups/'+b.id+'/download')).rawPayload;expect(zip.length).toBeGreaterThan(0);
 await r.close();srcOpen=false;
 fresh=await createTestRuntime({},{dataRoot:to,cleanup:false});
 const target=fresh,restore=(bytes:Buffer,op=randomUUID(),preview=false)=>target.app.inject({method:'POST',url:api+'/restores'+(preview?'/preview':''),payload:bytes,headers:{'content-type':'application/zip','idempotency-key':op}});
 // Re-sign the package structure after corrupting only the selected source ID; valid hashes must not make it acceptable.
 const z=new AdmZip(zip),m=JSON.parse(z.readAsText('manifest.json')),items=JSON.parse(z.readAsText(m.studio.path)),rev=items.versions.find((x:Run)=>x.id===scoped.id);
 rev.body.rule.selection.sourceRunId=randomUUID();
 const broken=Buffer.from(JSON.stringify(items));z.updateFile(m.studio.path,broken);m.studio.sizeBytes=broken.length;m.studio.sha256=sum(broken);m.studio.modules.find((x:{name:string})=>x.name==='run').sha256=sum(JSON.stringify(items.versions.filter((x:Run)=>x.kind==='run')));
 z.updateFile('manifest.json',Buffer.from(JSON.stringify(m)));
 expect((await restore(z.toBuffer(),randomUUID(),true)).statusCode).toBe(400);expect(Number(target.db.db.prepare('SELECT COUNT(*) n FROM projects').get()!.n)).toBe(0);
 expect((await restore(zip,randomUUID(),true)).statusCode).toBe(200);expect(Number(target.db.db.prepare('SELECT COUNT(*) n FROM projects').get()!.n)).toBe(0);
 const op=randomUUID(),resp=await restore(zip,op);expect(resp.statusCode,resp.body).toBe(201);const dst=resp.json().data.project.id as string;expect(dst).not.toBe(pid);
 expect((await restore(zip,op)).json().data.project.id).toBe(dst);
 const q=api+'/'+dst+'/r3',reports=await get<{items:Array<{id:string}>}>(target,q+'/objects?kind=report');
 const restored=await get<{id:string;refs:Source[];body:{blocks:Array<{source:Source;snapshot:D}>}}>(target,q+'/objects/'+reports.items[0]!.id);
 expect(restored.id).not.toBe(reportId);
 const link=restored.refs[0]!,sc=await get<Run>(target,q+'/objects/'+link.toId+'?revision='+link.toRevision),sel=sc.body.rule.selection!;
 const parent=await get<Run>(target,q+'/objects/'+sel.sourceRunId+'?revision=1');
 const def=await get<Run>(target,q+'/objects/'+sc.body.definitionId+'?revision='+sc.body.definitionRevision);
 expect(sc.id).not.toBe(scoped.id);expect(parent.id).not.toBe(first.id);expect(sc.body.definitionId).not.toBe(scoped.body.definitionId);
 expect(sc.body.assetId).not.toBe(pin.assetId);expect(sc.body.versionId).not.toBe(pin.versionId);
 expect(sel).toEqual({...selection,sourceRunId:parent.id,versionId:sc.body.versionId});
 expect(def.body.rule.selection).toEqual(sel);expect(sc.refs.find(x=>x.relation==='sourceRun')).toEqual({relation:'sourceRun',toId:sel.sourceRunId,toRevision:1});expect(def.refs.find(x=>x.relation==='sourceRun')).toEqual({relation:'sourceRun',toId:sel.sourceRunId,toRevision:1});
 expect(parent.body.result.total.value).toBe('79.94');
 const block=restored.body.blocks[0]!;
 expect(block.source).toEqual(link);expect(block.snapshot).toMatchObject({aggregate:'80.63',scope:16,valid:16,definitionId:sc.body.definitionId,assetId:sc.body.assetId,versionId:sc.body.versionId});
 const newPin={assetId:sc.body.assetId,versionId:sc.body.versionId};
 const calc=await get<Result>(target,q+'/data/calculate',{...newPin,rule:sc.body.rule});
 expect(calc).toMatchObject({inputRows:48,filteredRows:16,total:{value:'80.63',valid:16}});
 const recoveredTable=await get<Table>(target,q+'/data/tables/'+newPin.assetId+'?version='+newPin.versionId);
 const recovered=recoveredTable.rows.filter(x=>sel.rowIds.includes(x.n)).map(x=>({record:x.n,part:x.p,line:x.s,class:x.r[group],score:Number(x.r[value])}));
 expect(recovered).toEqual(precise);
 const stale=await request(target,q+'/data/calculate',{...newPin,rule:{...sc.body.rule,selection}});expect(stale.statusCode).toBeGreaterThanOrEqual(400);
 const evidence=process.env.R3_SCOPE_EVIDENCE;if(evidence)writeFileSync(path.join(evidence,'scope-proof.json'),JSON.stringify({roots:[from,to],phase:'R09',sourceClosed:true,packSha256:sum(zip),old:{projectId:pid,...pin,definitionId:scoped.body.definitionId,upstreamRunId:first.id,scopedRunId:scoped.id,reportId},restored:{projectId:dst,...newPin,definitionId:sc.body.definitionId,upstreamRunId:parent.id,scopedRunId:sc.id,reportId:restored.id},selected:{rows:recovered,independentTotal:1290,mean:calc.total.value,report: block.snapshot,fullTableRows:48,fullTableMean:parent.body.result.total.value},malformedManifestRejected:true,oldIdentityRejected:true,retrySameProject:true},null,2));
 } finally {if(srcOpen)await r.close();if(fresh)await fresh.close();}
});
