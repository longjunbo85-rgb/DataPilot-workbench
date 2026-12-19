// Offline cold evidence bundles; the optional recovery step creates a fresh data-only workspace.
import { createHash } from 'node:crypto';
import { constants, copyFileSync, createReadStream, existsSync, lstatSync, mkdirSync, readFileSync,
  mkdtempSync, readdirSync, realpathSync, rmSync, statfsSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {asPortablePath,establishPortable,planPortable,portableLock,portableMarker,preparePortableRecovery} from './portable-layout.mjs';

const root=path.dirname(fileURLToPath(import.meta.url));
const program=existsSync(path.join(root,'service.mjs'))?root:path.dirname(root);
const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const hash=/^[a-f0-9]{64}$/;
const label='datapilot-cold-evidence-v1';
const metadata='metadata.sqlite';
const COLD_APPLICATION_ID=0x44504342;
const maxFiles=10000, maxBytes=2*1024**3, maxManifest=4*1024**2;
const credentialField=/(?:^|[_-])(?:password|passwd|secret|credential|api[_-]?key|private[_-]?key|access[_-]?token)(?:$|[_-])/i;
const credentialString=/(?:\/\/[^\/\s]+:[^\/\s]+@|\bBearer\s+\S+|-----BEGIN [^-]*PRIVATE KEY-----)/i;
const rowNames=['rows.ndjson','rows.index.json','rejects.ndjson','profile.json'];
const histEt='backup.etl-lineage.v1', histPub='backup.metric-publication.archive.v1', histQuality='backup.quality-history.v1',histTraining='backup.training-completions.v1',histWorkflow='backup.workflow-completions.v1',histMetric='backup.metric-verifications.v1',histRules='backup.quality-rules.v1',histDrafts='backup.etl-drafts.v1',histMetricArtifacts='backup.metric-artifacts.v1',histMetricObject='backup.metric-artifact-object.v1';
const fail=(message)=>{throw Error(message);};
function number(n){return Number.isSafeInteger(n)&&n>=0;}
function direct(input,isDir) {
  const s=lstatSync(input);
  if(s.isSymbolicLink() || (isDir?!s.isDirectory():!s.isFile()||s.nlink!==1) ||
    path.relative(input,realpathSync.native(input))!=='') fail('拒绝链接、特殊文件或非规范路径。');
  return s;
}
function contained(parent,file) {
  const relative=path.relative(parent,file);
  return !relative||(!relative.startsWith('..'+path.sep)&&relative!=='..'&&!path.isAbsolute(relative));
}
function local(input) {
  const full=path.resolve(input);
  if(full.startsWith('\\\\'))fail('冷备份只支持本地目录，拒绝网络共享。');
  return full;
}
function resolve(base,relative) {
  if(typeof relative!=='string'||relative.length>230||!relative||relative.includes('\\')||
      relative.split('/').some(s=>!s||s==='.'||s==='..'||!/^[a-z0-9._-]+$/i.test(s))) fail('清单路径不规范。');
  const full=path.join(base,...relative.split('/'));
  if(!contained(base,full))fail('清单文件超出隔离目录。');
  return full;
}
function prepareTarget(source,input) {
  const target=local(input);
  const parent=path.dirname(target);
  direct(parent,true);
  if(contained(source,target)||contained(target,source)||lstatSync(target,{throwIfNoEntry:false}))
    fail('目标必须是源目录之外、尚不存在的新目录。');
  return target;
}
function assertSpace(target,bytes) {
  const f=statfsSync(path.dirname(target),{bigint:true});
  if(f.bavail*f.bsize<BigInt(bytes+16*1024**2)) fail('目标磁盘空间不足；未完成的副本不会生成可验证清单。');
}
async function sum(file) {
  const h=createHash('sha256');
  for await (const bytes of createReadStream(file))h.update(bytes);
  return h.digest('hex');
}
function coldSource(input) {
  const wal=lstatSync(input+'-wal',{throwIfNoEntry:false});
  const shm=lstatSync(input+'-shm',{throwIfNoEntry:false});
  if((wal&&direct(input+'-wal',false).size!==0)||(shm&&!wal)||
      lstatSync(input+'-journal',{throwIfNoEntry:false}))
    fail('数据库存在未合并的日志或不一致的运行文件；请正常退出工作台，不要手动删除。');
  if(shm)direct(input+'-shm',false);
}
function noSidecars(input) {
  for(const suffix of ['-wal','-shm','-journal']) if(lstatSync(input+suffix,{throwIfNoEntry:false}))
    fail('检测到运行数据库的日志文件；先正常退出工作台，不要手动删除文件。');
}
function readJson(filename,limit,maxDepth=20) {
  const s=direct(filename,false);
  if(s.size>limit)fail('JSON 文件超过预检限额。');
  return parseJson(readFileSync(filename),maxDepth);
}
function parseJson(bytes,maxDepth=20) {
  const data=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));
  function walk(x,d) {
    if(d>maxDepth)fail('JSON 嵌套超过预检限额。');
    if(x&&typeof x==='object')for(const v of Object.values(x))walk(v,d+1);
  }
  walk(data,0);
  return data;
}
function schemaFiles() {
  for(const dir of [path.join(root,'db','migrations'),path.join(root,'..','db','migrations')]) {
    if(existsSync(dir))return readdirSync(dir).filter(s=>/^\d{3}_[a-z0-9_]+\.sql$/.test(s)).sort()
      .map((file,index)=>({version:index+1,name:file.slice(4,-4),sql:readFileSync(path.join(dir,file),'utf8')}));
  }
  return fail('缺少同一版本 DataPilot 的迁移文件。');
}
function safeConfig(config,depth=0) {
  if(depth>15)fail('检测到无法安全检查的配置结构。');
  if(typeof config==='string'&&credentialString.test(config))fail('检测到含凭据形式的项目配置，拒绝导出。');
  if(config&&typeof config==='object') for(const [key,value] of Object.entries(config)) {
    if(credentialField.test(key))fail('检测到凭据配置字段，拒绝导出。');
    safeConfig(value,depth+1);
  }
}
function inspect(file,requireCold=false) {
  noSidecars(file);
  direct(file,false);
  const db=new DatabaseSync(file,{readOnly:true});
  const expected=new DatabaseSync(':memory:');
  try {
    db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF;');
    const applicationId=Number(db.prepare('PRAGMA application_id').get().application_id);
    if((requireCold&&applicationId!==COLD_APPLICATION_ID)||(!requireCold&&applicationId===COLD_APPLICATION_ID))
      fail('SQLite 标识与冷备份用途不一致。');
    const migrations=schemaFiles();
    const rows=db.prepare('SELECT version,name,checksum FROM schema_migrations ORDER BY version').all();
    const schema=Number(db.prepare('PRAGMA user_version').get().user_version);
    if(schema!==migrations.length||rows.length!==schema||rows.some((r,i)=>{
      const spec=migrations[i];
      return r.version!==spec.version||r.name!==spec.name||
        r.checksum!==createHash('sha256').update(spec.sql).digest('hex');
    }))fail('数据库 schema 与当前工具不匹配；原库未升级。');
    expected.exec('CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, checksum TEXT NOT NULL, applied_at TEXT NOT NULL) STRICT');
    for(const m of migrations)expected.exec(m.sql);
    const catalog="SELECT type,name,sql FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*' AND name<>'schema_migrations' ORDER BY type,name";
    if(JSON.stringify(db.prepare(catalog).all())!==JSON.stringify(expected.prepare(catalog).all()))
      fail('数据库结构与本版迁移不完全一致，拒绝将其登记为可核验副本。');
    if(db.prepare('PRAGMA quick_check').get()?.quick_check!=='ok'||db.prepare('PRAGMA foreign_key_check').get())
      fail('SQLite 完整性或外键检查不通过。');
    if(db.prepare("SELECT 1 FROM data_sources WHERE credential_ref IS NOT NULL OR kind NOT IN ('local_file','local_directory') LIMIT 1").get())
      fail('包含连接凭据引用或外部数据源；本地冷备份预览暂不支持。');
    for(const {config,} of db.prepare('SELECT config FROM projects').iterate())safeConfig(JSON.parse(config));
    const projects=new Map();
    for(const {id,directory_name} of db.prepare('SELECT id,directory_name FROM projects').iterate()){
      if(!uuid.test(id)||directory_name!=='project-'+id)fail('项目文件目录不一致。');
      projects.set(id,directory_name);
    }
    const refs=new Map(), rowPins=new Map();
    const scope=(p,relative)=> {
      const base=projects.get(p);
      if(!base)fail('存在项目归属不一致的文件引用。');
      return 'projects/'+base+'/'+relative;
    };
    function remember(path, value) {
      if(refs.size>=maxFiles&&!refs.has(path))fail('对象数超限。');
      const old=refs.get(path);
      if(old&&JSON.stringify(old)!==JSON.stringify(value))fail('一个文件存在不同的对象校验值。');
      refs.set(path,value);
    }
    function original(project, relative, digest, sizeBytes) {
      if(!hash.test(digest)||!number(sizeBytes)||
          (relative!=='original/'+digest+'.csv'&&relative!=='original/'+digest+'.xlsx'))
        fail('原始文件引用不是受管理的本地对象。');
      remember(scope(project,relative),{kind:'original',sha256:digest,sizeBytes});
    }
    for(const r of db.prepare('SELECT project_id,relative_path,sha256,size_bytes FROM project_objects').iterate())
      original(r.project_id,r.relative_path,r.sha256,r.size_bytes);
    for(const r of db.prepare("SELECT p.project_id,p.source_ref,p.sha256,p.size_bytes,v.project_id AS owner FROM physical_parts p JOIN asset_versions v ON v.id=p.asset_version_id WHERE v.status IN ('sealed','archived')").iterate()){
      if(r.owner!==r.project_id)fail('资产分片跨项目。');
      original(r.project_id,r.source_ref,r.sha256,r.size_bytes);
    }
    for(const v of db.prepare("SELECT v.id,v.project_id,v.content_hash,v.coverage,a.project_id AS owner FROM asset_versions v JOIN assets a ON a.id=v.asset_id WHERE v.status IN ('sealed','archived')").iterate()) {
      if(!uuid.test(v.id)||!hash.test(v.content_hash)||v.project_id!==v.owner)fail('派生版本归属或内容摘要无效。');
      const coverage=JSON.parse(v.coverage);
      if(!number(coverage.scannedRows))fail('派生版本行数无效。');
      const prefix=scope(v.project_id,'derived/'+v.id+'/');
      if(!number(coverage.rejectedRows))fail('版本的解析拒绝计数无效。');
      for(const child of rowNames)if(child!=='rejects.ndjson'||coverage.rejectedRows>0)remember(prefix+child,{kind:'derived'});
      rowPins.set(prefix,{contentHash:v.content_hash,count:coverage.scannedRows});
    }
    for(const r of db.prepare('SELECT id,project_id,kind,uri,sha256,size_bytes FROM evidence_records WHERE kind IN (?,?,?,?,?,?,?,?,?,?)').iterate(histEt,histPub,histQuality,histTraining,histWorkflow,histMetric,histRules,histDrafts,histMetricArtifacts,histMetricObject)){
      if(!uuid.test(r.id)||!hash.test(r.sha256)||!number(r.size_bytes)||
        r.uri!==(r.kind===histEt?'backup-etl-lineage-v1.json':r.kind===histQuality?'backup-quality-history-v1.json':r.kind===histTraining?'backup-training-completions-v1.json':r.kind===histWorkflow?'backup-workflow-completions-v1.json':r.kind===histMetric?'backup-metric-verifications-v1.json':r.kind===histRules?'backup-quality-rules-v1.json':r.kind===histDrafts?'backup-etl-drafts-v1.json':r.kind===histMetricArtifacts?'backup-metric-artifacts-v1.json':r.kind===histMetricObject?'backup-metric-artifacts-v1/'+r.sha256+'.json':r.id+'.json'))fail('历史证据文件引用无效。');
      const relative=r.kind===histPub?'backup-publication-history/'+r.uri:r.uri;
      remember(scope(r.project_id,relative),{kind:'evidence',sha256:r.sha256,sizeBytes:r.size_bytes});
    }
    return {schema,refs,rowPins,projectCount:projects.size};
  } finally {db.close();expected.close();}
}
async function verifyRows(dir,rowPins) {
  for(const [prefix,target] of rowPins) {
    const index=readJson(resolve(dir,prefix+'rows.index.json'),maxManifest);
    if(!index||!number(index.interval)||index.interval===0||index.rowCount!==target.count||
       !Array.isArray(index.offsets)||index.offsets.length!==Math.ceil(target.count/index.interval))
      fail('派生行索引与版本记录不一致。');
    const h=createHash('sha256');
    const input=createReadStream(resolve(dir,prefix+'rows.ndjson'),{encoding:'utf8'});
    const lines=createInterface({input,crlfDelay:Infinity});
    let count=0,offset=0;
    try {
      for await (const line of lines) {
        if(count%index.interval===0&&index.offsets[count/index.interval]!==offset)fail('派生索引偏移无效。');
        const row=JSON.parse(line);
        if(row.n!==count+1||!row.r||typeof row.r!=='object'||Array.isArray(row.r))fail('派生行顺序或内容不规范。');
        h.update(JSON.stringify({r:row.r,e:row.e??null})+'\n');
        count++;offset+=Buffer.byteLength(line)+1;
      }
    } finally {lines.close();input.destroy();}
    if(count!==target.count||h.digest('hex')!==target.contentHash||
      offset!==direct(resolve(dir,prefix+'rows.ndjson'),false).size)fail('派生行内容与数据库版本摘要不一致。');
  }
}
function payloadPath(p) {
  if(p===metadata)return true;
  const a=p.split('/');
  return a[0]==='projects'&&a[1]?.startsWith('project-')&&uuid.test(a[1].slice(8))&&(
    (a.length===4&&a[2]==='original'&&/^[a-f0-9]{64}\.(csv|xlsx)$/.test(a[3]))||
    (a.length===5&&a[2]==='derived'&&uuid.test(a[3])&&rowNames.includes(a[4]))||
    (a.length===3&&['backup-etl-lineage-v1.json','backup-quality-history-v1.json','backup-training-completions-v1.json','backup-workflow-completions-v1.json','backup-metric-verifications-v1.json','backup-quality-rules-v1.json','backup-etl-drafts-v1.json','backup-metric-artifacts-v1.json'].includes(a[2]))||
    (a.length===4&&a[2]==='backup-metric-artifacts-v1'&&/^[a-f0-9]{64}\.json$/.test(a[3]))||
    (a.length===4&&a[2]==='backup-publication-history'&&a[3].endsWith('.json')&&uuid.test(a[3].slice(0,-5))));
}
function completeInventory(dir,files) {
  const expected=new Set(['manifest.json',...files.map(f=>f.path)]);
  const allowedDirs=new Set();
  for(const name of expected) {
    const p=name.split('/');
    while(p.length>1){p.pop();allowedDirs.add(p.join('/'));}
  }
  function walk(base,prefix) {
    for(const item of readdirSync(base,{withFileTypes:true})) {
      const rel=prefix+item.name;
      if(item.isDirectory()) {
        if(!allowedDirs.has(rel))fail('备份存在清单外目录。');
        const full=resolve(dir,rel);direct(full,true);walk(full,rel+'/');
      } else {
        if(!expected.delete(rel))fail('备份存在清单外文件：'+rel);
        direct(resolve(dir,rel),false);
      }
    }
  }
  walk(dir,'');
  if(expected.size)fail('备份缺少清单中的文件。');
}
function readManifest(manifestFile) {
  if(direct(manifestFile,false).size>maxManifest)fail('JSON 文件超过预检限额。');
  const bytes=readFileSync(manifestFile);
  if(bytes.length>maxManifest)fail('JSON 文件超过预检限额。');
  return {m:parseJson(bytes),manifestSha256:createHash('sha256').update(bytes).digest('hex')};
}
export async function verifyCold(input) {
  const dir=local(input);
  direct(dir,true);
  const manifestFile=path.join(dir,'manifest.json');
  const {m,manifestSha256}=readManifest(manifestFile);
  if(m?.format!==label||m.activation!==false||!number(m.schema)||!number(m.projectCount)||
      !number(m.bytes)||m.bytes>maxBytes||!hash.test(m.sourceDatabaseSha256)||
      !Array.isArray(m.files)||!m.files.length||m.files.length>maxFiles)fail('不是受支持的冷证据清单。');
  const listed=new Map();
  let bytes=0;
  for(const f of m.files) {
    if(!f||typeof f.path!=='string'||!payloadPath(f.path)||listed.has(f.path)||
        !number(f.sizeBytes)||!hash.test(f.sha256))fail('清单条目无效或重复。');
    listed.set(f.path,f);
    bytes+=f.sizeBytes;
  }
  if(bytes!==m.bytes||!listed.has(metadata))fail('冷证据清单大小或 SQLite 条目不完整。');
  completeInventory(dir,m.files);
  for(const [name,f] of listed) {
    const file=resolve(dir,name);
    if(direct(file,false).size!==f.sizeBytes||await sum(file)!==f.sha256)fail('文件字节校验失败：'+name);
  }
  const expected=inspect(resolve(dir,metadata),true);
  if(expected.schema!==m.schema||expected.projectCount!==m.projectCount||expected.refs.size+1!==listed.size)
    fail('SQLite 引用与备份清单范围不一致。');
  for(const [name,ref] of expected.refs) {
    const f=listed.get(name);
    if(!f||(ref.sha256!==undefined&&(f.sha256!==ref.sha256||f.sizeBytes!==ref.sizeBytes)))
      fail('SQLite 引用不到相应文件，或文件字节不同。');
  }
  await verifyRows(dir,expected.rowPins);
  if(await sum(manifestFile)!==manifestSha256)fail('核验期间备份清单发生变化。');
  return {manifestSha256,status:'verified-read-only',schema:m.schema,projects:m.projectCount,files:m.files.length,bytes:m.bytes,
    versions:expected.rowPins.size,activation:false,includesLocalDocuments:false};
}
function marker(dir,filename,expected) {
  const file=path.join(dir,filename);
  const st=lstatSync(file,{throwIfNoEntry:false});
  return !!st&&direct(file,false).size<300&&readFileSync(file,'utf8')===expected;
}
export async function createCold(input,destination) {
  const source=local(input);direct(source,true);
  const isPortable=!!lstatSync(path.join(source,portableMarker),{throwIfNoEntry:false});
  if(isPortable)planPortable(program,'open',source);
  else if(!marker(source,'.isolated-v1','DataPilot isolated demo workspace / 1\n')&&
      !marker(source,'.ready-v1','DataPilot local workspace v1\n'))fail('只接受已经正常启动过的 DataPilot 管理工作区。');
  const target=prepareTarget(source,isPortable?preparePortableRecovery(program,source,destination):destination);
  const lockFile=path.join(source,'.instance.sqlite');
  direct(lockFile,false);
  const lock=new DatabaseSync(lockFile,{timeout:0});
  try {
    try {lock.exec('BEGIN IMMEDIATE');}
    catch {fail('工作区仍在运行。请正常退出后再备份。');}
    const inputDb=resolve(source,'db/datapilot.db');
    const dbSize=direct(inputDb,false).size;
    coldSource(inputDb);
    if(dbSize>maxBytes)fail('源 SQLite 超过 2 GiB 限额。');
    assertSpace(target,dbSize*2);
    mkdirSync(target);
    const sourceDatabaseSha256=await sum(inputDb);
    const stage=path.join(target,'.sqlite-check-copy');
    copyFileSync(inputDb,stage,constants.COPYFILE_EXCL);
    if(await sum(stage)!==sourceDatabaseSha256)fail('原始数据库在复制过程中变化。');
    const detached=new DatabaseSync(stage);
    try {detached.exec('PRAGMA journal_mode=DELETE');}
    finally {detached.close();}
    const plan=inspect(stage);
    const sourceSizes=new Map();
    let needed=dbSize;
    for(const [relative,ref] of plan.refs) {
      const n=direct(resolve(source,relative),false).size;
      if(ref.sizeBytes!==undefined&&n!==ref.sizeBytes)fail('文件大小与数据库引用不一致。');
      needed+=n;
      sourceSizes.set(relative,n);
      if(needed>maxBytes)fail('备份数据超过 2 GiB 限额。');
    }
    assertSpace(target,needed);
    const sqlite=new DatabaseSync(stage,{readOnly:true});
    try {sqlite.prepare('VACUUM INTO ?').run(resolve(target,metadata));}
    finally {sqlite.close();}
    unlinkSync(stage);
    const files=[];
    async function add(relative,sizeBefore,reference) {
      const from=resolve(source,relative), to=resolve(target,relative);
      if(direct(from,false).size!==sizeBefore)fail('源对象在备份期间变化。');
      mkdirSync(path.dirname(to),{recursive:true});
      copyFileSync(from,to,constants.COPYFILE_EXCL);
      const digest=await sum(to);
      if(direct(to,false).size!==sizeBefore||await sum(from)!==digest||
        (reference!==undefined&&digest!==reference))fail('对象字节与数据库校验值不一致。');
      files.push({path:relative,sizeBytes:sizeBefore,sha256:digest});
    }
    const meta=resolve(target,metadata);
    const cold=new DatabaseSync(meta);
    try {cold.exec('PRAGMA journal_mode=DELETE; PRAGMA application_id = '+COLD_APPLICATION_ID);}
    finally {cold.close();}
    files.push({path:metadata,sizeBytes:direct(meta,false).size,sha256:await sum(meta)});
    for(const [relative,ref] of plan.refs) await add(relative,sourceSizes.get(relative),ref.sha256);
    coldSource(inputDb);
    if(await sum(inputDb)!==sourceDatabaseSha256)fail('原始数据库在备份期间改变。');
    const m={format:label,activation:false,schema:plan.schema,projectCount:plan.projectCount,sourceDatabaseSha256,
      bytes:files.reduce((a,f)=>a+f.sizeBytes,0),files};
    if(m.bytes>maxBytes||files.length>maxFiles)fail('清单范围超限。');
    await verifyRows(target,plan.rowPins);
    writeFileSync(path.join(target,'manifest.json'),JSON.stringify(m,null,2)+'\n',{flag:'wx'});
    try{return await verifyCold(target);}
    catch(err){unlinkSync(path.join(target,'manifest.json'));throw err;}
  } finally {lock.close();}
}
export async function stageCold(input,destination,expectedManifest) {
  const source=local(input),target=prepareTarget(source,destination);
  const report=await verifyCold(source);
  assertSpace(target,report.bytes);
  const manifestFile=path.join(source,'manifest.json');
  const manifestSha=report.manifestSha256;
  if(expectedManifest!==undefined&&expectedManifest!==manifestSha)fail('备份与选定核验清单不一致。');
  const {m,manifestSha256}=readManifest(manifestFile);
  if(manifestSha256!==manifestSha)fail('演练前备份清单发生变化。');
  mkdirSync(target);
  for(const f of m.files) {
    if(!payloadPath(f.path))fail('清单变动，拒绝复制。');
    const to=resolve(target,f.path);
    direct(resolve(source,f.path),false);
    mkdirSync(path.dirname(to),{recursive:true});
    copyFileSync(resolve(source,f.path),to,constants.COPYFILE_EXCL);
  }
  const marker=path.join(target,'manifest.json');
  if(await sum(manifestFile)!==manifestSha)fail('备份清单在演练中变化。');
  copyFileSync(manifestFile,marker,constants.COPYFILE_EXCL);
  try {
    if(await sum(marker)!==manifestSha)fail('演练清单复制不一致。');
    const result=await verifyCold(target);
    if(result.manifestSha256!==manifestSha)fail('演练结果的清单与核验版本不符。');
    return result;
  } catch(err) {unlinkSync(marker);throw err;}
}

function owned(dir) {
  direct(dir,true);
  const {ino,dev}=lstatSync(dir,{bigint:true});
  return {ino,dev};
}
function removeOwned(parent,dir,identity) {
  if(path.relative(parent,path.dirname(dir)) || !contained(parent,dir) || parent===dir) return;
  const now=lstatSync(dir,{throwIfNoEntry:false,bigint:true});
  if(!now?.isDirectory()||now.isSymbolicLink()||now.ino!==identity.ino||now.dev!==identity.dev||
      path.relative(dir,realpathSync.native(dir)))return;
  rmSync(dir,{recursive:true,force:false});
}

async function recovery(input,destination,preview,expectedManifest,portable=false) {
  const source=local(portable?asPortablePath(input):input);
  const target=prepareTarget(source,portable?preparePortableRecovery(program,source,destination):destination);
  const parent=path.dirname(target), proof=await verifyCold(source);
  if(expectedManifest!==undefined&&(!hash.test(expectedManifest)||expectedManifest!==proof.manifestSha256))
    fail('当前备份不是演练时的版本；请重新演练。');
  const requiredFreeBytes=proof.bytes*3+16*1024**2;
  assertSpace(target,proof.bytes*3);
  const scratch=mkdtempSync(path.join(parent,'.datapilot-cold-import-'));
  const scratchIdentity=owned(scratch);
  let targetIdentity;
  try {
    const staged=path.join(scratch,'verified');
    await stageCold(source,staged,proof.manifestSha256);
    const bundled=existsSync(path.join(root,'service.mjs'));
    const servicePath=bundled?path.join(root,'service.mjs'):
      path.join(root,'..','apps','server','dist','modules','projects','cold-recovery.js');
    direct(servicePath,false);
    const {recoverColdData}=await import(pathToFileURL(servicePath).href);
    if(typeof recoverColdData!=='function')fail('缺少同版恢复组件，请完整解压程序包。');
    const migrations=bundled?path.join(root,'db','migrations'):path.join(root,'..','db','migrations');
    const output=preview?path.join(scratch,'trial-workspace'):target;
    // The rehearsal writes only to the same-volume scratch directory and never activates it.
    mkdirSync(output);
    if(!preview)targetIdentity=owned(target);
    const result=recoverColdData(staged,output,migrations,proof.schema);
    const basis={manifestSha256:proof.manifestSha256,backupBytes:proof.bytes,requiredFreeBytes,
      ...(portable?{dataMode:'explicit-data-v1'}:{})};
    if(preview){
      prepareTarget(source,destination);
      return {mode:'recovery-rehearsal',canRestore:true,activation:false,...basis,
        coverage:result.coverage,excluded:result.excluded};
    }
    const committed={...result,...basis};
    writeFileSync(path.join(target,'recovery-summary.json'),JSON.stringify(committed,null,2)+'\n',{flag:'wx'});
    // A usable marker is written only after all validation and commit.
    if(portable){
      const anchor=new DatabaseSync(path.join(target,portableLock),{timeout:0});
      anchor.close();
      establishPortable(target);
    }else{
      writeFileSync(path.join(target,'.started-v1'),'DataPilot isolated demo workspace / 1\n',{flag:'wx'});
      writeFileSync(path.join(target,'.isolated-v1'),'DataPilot isolated demo workspace / 1\n',{flag:'wx'});
    }
    return committed;
  } catch(error) {
    if(targetIdentity)removeOwned(parent,target,targetIdentity);
    throw error;
  } finally {removeOwned(parent,scratch,scratchIdentity);}
}

export function recoverNew(input,destination,expectedManifest) {
  return recovery(input,destination,false,expectedManifest);
}
export function rehearseRecovery(input,destination) {
  return recovery(input,destination,true);
}

if(process.argv[1]&&path.relative(fileURLToPath(import.meta.url),path.resolve(process.argv[1]))==='') {
  const [mode,input,target,approval,...extra]=process.argv.slice(2);
  try {
    const reply=mode==='verify'&&input&&!target ? await verifyCold(input)
      : mode==='create'&&input&&target&&approval==='--local-sensitive'&&!extra.length ? await createCold(input,target)
      : mode==='stage-check'&&input&&target&&!approval ? await stageCold(input,target)
      : mode==='rehearse-new'&&input&&target&&approval==='--data-only'&&!extra.length ? await rehearseRecovery(input,target)
      : mode==='rehearse-portable'&&input&&target&&approval==='--data-only'&&!extra.length ? await recovery(input,target,true,undefined,true)
      : mode==='recover-portable'&&input&&target&&approval==='--data-only'&&extra.length===2&&extra[0]==='--expect-manifest'&&hash.test(extra[1]) ?
        await recovery(input,target,false,extra[1],true)
      : mode==='recover-new'&&input&&target&&approval==='--data-only'&&(!extra.length||
          (extra.length===2&&extra[0]==='--expect-manifest'&&hash.test(extra[1]))) ? await recoverNew(input,target,extra[1])
      : fail('用法：cold-backup.mjs create 源工作空间 新备份目录 --local-sensitive | verify 备份目录 | stage-check 备份目录 新演练目录 | rehearse-new 备份目录 计划恢复目录 --data-only | recover-new 备份目录 新工作空间 --data-only [--expect-manifest SHA256] | rehearse-portable 或 recover-portable：与前述用法相同，独立恢复必须提供 --expect-manifest SHA256。冷备份不可直接启动或外发，不包含本地文档库。');
    console.log(JSON.stringify(reply,null,2));
  } catch(err) {
    console.error('冷备份预检停止：'+err.message);
    process.exitCode=1;
  }
}

