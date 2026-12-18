/* Local DataPilot public-example smoke. No external services and no user-supplied data. */
import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {existsSync,lstatSync,mkdtempSync,readFileSync,realpathSync,rmSync} from 'node:fs';
import {createRequire,syncBuiltinESMExports} from 'node:module';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';

const expectedDigests=Object.freeze({
  'rack-bookings.csv':'5cad3b178e31f0b38df210dd26dee534f982993178151088c973d04851f0a027',
  'venue-roster.csv':'c90140ae191c6495cfefced101ac76b685ddd1ebd62cbe2a9261548b7f22b04d',
  'venue-checkin.csv':'39525764283ea42527a90ae62b4af500f4f2ef9c619e834f4a6f3948627f601a'
});
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const usage='Usage: node examples/workbench/smoke.mjs single|compare [--repo <built DataPilot root>]';
const args=process.argv.slice(2);
if(!['single','compare'].includes(args[0])||(args.length!==1&&!(args.length===3&&args[1]==='--repo'))){
  console.error(usage);process.exitCode=2;
}else{
  try {console.log(JSON.stringify(await smoke(args[0],realpathSync(args[2]??path.resolve(path.dirname(fileURLToPath(import.meta.url)),'../..'))),null,2));}
  catch(e){console.error('FAIL: '+(e instanceof Error?e.message:String(e)));process.exitCode=1;}
}
async function smoke(name,repo){
  assert.equal(process.versions.node.split('.')[0],'24','Use Node.js 24.');
  const product=JSON.parse(readFileSync(path.join(repo,'package.json'),'utf8'));
  assert.equal(product.name,'datapilot','--repo must point at a DataPilot checkout.');
  assert.ok(existsSync(path.join(repo,'apps/server/dist/app.js')),'Build the backend first: npm run build:backend.');
  const load=n=>import(pathToFileURL(path.join(repo,'apps','server','dist',n+'.js')).href);
  function fixture(name){
    assert.ok(Object.hasOwn(expectedDigests,name));
    const dir=path.join(repo,'examples','workbench'),file=path.join(dir,name),s=lstatSync(file);
    assert.ok(s.isFile()&&!s.isSymbolicLink()&&s.size>0&&s.size<2048&&path.dirname(realpathSync(file))===realpathSync(dir));
    const b=readFileSync(file);
    assert.equal(sha(b),expectedDigests[name],'Public example bytes changed; no different input accepted.');
    return b;
  }
  const needed=name==='single'?['rack-bookings.csv']:['venue-roster.csv','venue-checkin.csv'];
  const originals=Object.fromEntries(needed.map(n=>[n,fixture(n)]));
  const sqlite=createRequire(import.meta.url)('node:sqlite'),Native=sqlite.DatabaseSync;
  const forbidden=[],opened=[],checks=[];
  const ck=(label,got,want)=>{assert.deepEqual(got,want,label);checks.push(label);};
  const tempParent=realpathSync(tmpdir()),scratch=mkdtempSync(path.join(tempParent,'datapilot-open-smoke-'));
  const priorFetch=globalThis.fetch;
  let app,db,log,root;
  try{
    sqlite.DatabaseSync=class extends Native {
      constructor(file,...opts){opened.push(String(file));if(file!==':memory:')throw Error('Refusing any file-backed database.');super(file,...opts);this.exec('PRAGMA temp_store=MEMORY;');}
    };
    syncBuiltinESMExports();
    globalThis.fetch=async()=>{forbidden.push('fetch');throw Error('Public fixture smoke does not make network requests.');};
    const [{buildApp},{createPathLayout,ensureRuntimeDirectories},{openDatabase},{migrate},{createLogger},contracts]=await Promise.all([
      load('app'),load('paths'),load('db/connection'),load('db/migrate'),load('logger'),
      import(pathToFileURL(path.join(repo,'packages/contracts/dist/index.js')).href)
    ]);
    const paths=createPathLayout({repoRoot:repo,dataRoot:path.join(scratch,'fixture-workspace'),databaseFile:':memory:'});
    ensureRuntimeDirectories(paths);db=openDatabase(':memory:');migrate(db.db,paths.migrationsDir);
    const config={app:{environment:'test'},server:{host:'127.0.0.1',port:0},storage:{dataRoot:paths.dataRoot},database:{file:':memory:'},logging:{level:'silent',toFile:false},security:{allowNonLoopback:false}};
    log=createLogger(config,paths.logDir);
    app=await buildApp({db,paths,config:{config,source:'default',sourcePath:null,overrides:[]},logger:log.logger,startedAt:new Date().toISOString(),
      version:product.version,stage:contracts.APP_STAGE,contractVersion:contracts.CONTRACT_VERSION},{serveWeb:false});
    const request=async(method,url,payload,status,headers={})=>{
      assert.ok(url.startsWith('/api/v1/'));
      const r=await app.inject({method,url,payload,headers:{host:'127.0.0.1','idempotency-key':randomUUID(),...headers}});
      const expected=Array.isArray(status)?status:[status];
      assert.ok(expected.includes(r.statusCode),method+' '+url.split('?')[0]+' returned '+r.statusCode+'; expected '+expected.join('/'));
      const j=r.json();return {status:r.statusCode,...j};
    };
    const data=async(...p)=>(await request(...p)).data;
    const sys=await data('GET','/api/v1/system/info',undefined,200);
    ck('isolated in-memory SQLite and loopback config',[sys.paths.databaseFile,sys.server.loopbackOnly,sys.database.schemaVersion],[':memory:',true,21]);
    const p=await data('POST','/api/v1/projects',{name:'Public synthetic examples',templateId:'blank'},201);
    root='/api/v1/projects/'+p.id;
    const source=await data('POST',root+'/data-sources',{name:'Bundled CSV fixtures'},201);
    const getAssets=async()=> (await data('GET',root+'/assets',undefined,200)).items;
    const readAsset=async id=>data('GET',root+'/assets/'+id,undefined,200);
    async function upload(filename){
      const batch=root+'/ingest/batches/'+(await data('POST',root+'/ingest/batches',{sourceId:source.id},201)).id;
      const u=await data('POST',batch+'/files?name='+encodeURIComponent(filename),originals[filename],201,{'content-type':'application/octet-stream'});
      assert.equal(u.groups.length,1);return {batch,groupId:u.groups[0].id};
    }
    async function commit({batch,groupId}){
      const w=await data('POST',batch+'/commit',{groupIds:[groupId],groups:[{groupId,declaredParts:1}]},[200,201]);
      assert.equal(w.assets.length,1);const {assetId,versionId}=w.assets[0],asset=await readAsset(assetId);
      return {assetId,versionId,columns:Object.fromEntries(asset.fields.map(f=>[f.name,f.stableKey]))};
    }
    async function preview({assetId,versionId}){
      return data('GET',root+'/assets/'+assetId+'/preview?versionId='+versionId+'&offset=0&limit=20',undefined,200);
    }
    let result;
    if(name==='single'){
      const u=await upload(needed[0]);ck('staging does not create a formal asset',(await getAssets()).length,0);
      const a=await commit(u),base=root+'/assets/'+a.assetId+'/quick-check/';
      const settings={versionId:a.versionId,keyField:a.columns['编号'],requiredField:a.columns['金额'],rowMeaning:'person'};
      const report=await data('POST',base+'scan',settings,200);
      const shape=x=>[x.rows,x.exactGroups,x.conflictGroups,x.missingValues,x.removableRows];
      ck('original six rows with one duplicate group, conflict and missing amount',shape(report),[6,1,1,1,1]);
      ck('valid zero not listed as missing',report.details.some(x=>x.sourceRow===7),false);
      const original=await preview(a);ck('six rows readable',original.total,6);
      const spec={...settings,stamp:report.stamp};
      const plan=await data('POST',base+'preview',spec,200);
      ck('preview estimates 6 -> 5', [plan.rowsBefore,plan.removeRows,plan.rowsAfter],[6,1,5]);
      const blocked=await request('POST',base+'apply',{...spec,planId:plan.planId,confirm:false},400);
      ck('unconfirmed apply rejected',blocked.status,400);
      ck('same current version after rejection',(await readAsset(a.assetId)).activeVersionId,a.versionId);
      const applied=await data('POST',base+'apply',{...spec,planId:plan.planId,confirm:true},200);
      ck('confirm created derived version',applied.resultVersionId!==a.versionId,true);
      const next=await data('POST',base+'scan',{...settings,versionId:applied.resultVersionId},200);
      ck('five rows; conflict and blank amount remain',shape(next),[5,0,1,1,0]);
      ck('original contents and coordinates unchanged',await preview(a),original);
      result={beforeRows:6,afterRows:5,unconfirmedApplyStatus:400,openItems:{conflictGroups:1,missingValues:1},originalStillReadable:true};
    }else{
      const l=await commit(await upload(needed[0])),r=await commit(await upload(needed[1]));
      const l0=await preview(l),r0=await preview(r);
      const side=x=>({assetId:x.assetId,versionId:x.versionId,keyField:x.columns['编号']});
      const spec={left:side(l),right:side(r),trim:false,fields:[{leftField:l.columns['站点'],rightField:r.columns['站点']}]};
      const c=root+'/table-compare/';
      ck('same table cannot be both roles',(await request('POST',c+'preflight',{...spec,right:spec.left},422)).status,422);
      const ready=await data('POST',c+'preflight',spec,200),report=await data('POST',c+'run',{...spec,stamp:ready.stamp},200);
      ck('real reported group counts',report.summary.counts,{equal:{left:3,right:3},different:{left:1,right:1},only_left:{left:1,right:0},only_right:{left:0,right:1},conflict:{left:2,right:1},missing_key:{left:1,right:1},invalid_key:{left:0,right:0}});
      ck('different physical row on each side',report.details.filter(g=>g.category==='different').map(g=>[g.left[0].row,g.right[0].row,g.left[0].key]),[[4,4,'R12']]);
      ck('exact IDs preserve leading zeros',report.details.filter(g=>g.category==='equal').map(g=>g.left[0].key).sort(),['007','7','R14']);
      ck('original bytes parsed consistently after comparing',[await preview(l),await preview(r)],[l0,r0]);
      ck('comparison does not generate an asset',(await getAssets()).length,2);
      result={equalPairs:3,differentPairs:1,leftOnly:1,rightOnly:1,conflictPhysicalRows:[2,1],blankIds:[1,1],sameAssetStatus:422,differencePhysicalLine:[4,4]};
    }
    ck('source fixture bytes unchanged',Object.fromEntries(needed.map(n=>[n,sha(fixture(n))])),Object.fromEntries(needed.map(n=>[n,sha(originals[n])])));
    ck('all database handles in memory',opened.length>0&&opened.every(x=>x===':memory:')&&db.db.prepare('PRAGMA database_list').all().every(row=>!row.file),true);
    ck('no outbound fetch',forbidden,[]);
    return {status:'PASS',case:name,result,assertions:checks.length,checks};
  }finally{
    try{try{await app?.close();}finally{try{db?.close();}finally{await log?.close();}}}
    finally{
      sqlite.DatabaseSync=Native;syncBuiltinESMExports();globalThis.fetch=priorFetch;
      const checked=realpathSync(scratch);
      if(path.dirname(checked)===tempParent&&path.basename(checked).startsWith('datapilot-open-smoke-')&&!lstatSync(checked).isSymbolicLink())rmSync(checked,{recursive:true});
    }
  }
}
