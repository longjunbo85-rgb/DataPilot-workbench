// Bundler entry for the isolated Windows demo only. It never starts on import.
// Imports refer to the existing dist files; the build never writes into dist.
import { buildApp } from '../apps/server/dist/app.js';
export { recoverColdData } from '../apps/server/dist/modules/projects/cold-recovery.js';
import { openDatabase } from '../apps/server/dist/db/connection.js';
import { assertStartupMigrationSafe, migrate } from '../apps/server/dist/db/migrate.js';
import { createPathLayout, ensureRuntimeDirectories, repoRoot } from '../apps/server/dist/paths.js';
import { SERVER_VERSION } from '../apps/server/dist/constants.js';
import { APP_STAGE, CONTRACT_VERSION } from '@datapilot/contracts';
import pino from 'pino';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export async function serve(root,spec,selection=null) {
  if (repoRoot!==root || spec.version!==SERVER_VERSION || selection&&spec.portableDataMode!=='explicit-data-v1') throw Error('package mismatch');
  const dataRoot=selection?.root??path.join(root,'workspace'),file=path.join(dataRoot,'db','datapilot.db');
  const visibleData=selection?'[已选择的独立数据目录]':'./workspace';
  const paths=createPathLayout({repoRoot:root,dataRoot,databaseFile:file});
  const host='127.0.0.1';
  // No environment-config loader, no fallback to config/datapilot.json.
  const config={config:{
    app:{environment:'production'},server:{host,port:0},storage:{dataRoot},database:{file},
    logging:{level:'silent',toFile:false},security:{allowNonLoopback:false}
  },source:'default',sourcePath:null,overrides:[]};
  if(selection?.reopen){
    const probe=new DatabaseSync(file,{readOnly:true});
    try{
      if(Number(probe.prepare('PRAGMA user_version').get()?.user_version)!==spec.schemaVersion){
        const e=new Error('portable schema mismatch');e.code='MIGRATION_FAILED';throw e;
      }
    }finally{probe.close();}
  }
  assertStartupMigrationSafe(paths.databaseFile, paths.migrationsDir);
  ensureRuntimeDirectories(paths);
  const db=openDatabase(file);
  let app;
  try {
    // The isolated launcher discards inherited TEMP/TMP. Keep transient SQLite work (including
    // large statement journals) in memory; the persistent database and WAL remain in workspace.
    db.db.exec('PRAGMA temp_store=MEMORY;');
    if(db.db.prepare('PRAGMA temp_store').get()?.temp_store!==2)throw Error('temporary storage unavailable');
    const migration=migrate(db.db,paths.migrationsDir,{allowUpgrade:false});
    if (migration.schemaVersion!==spec.schemaVersion) throw Error('migration mismatch');
    app=await buildApp({config,db,paths,logger:pino({level:'silent'}),startedAt:new Date().toISOString(),
      version:SERVER_VERSION,stage:APP_STAGE,contractVersion:CONTRACT_VERSION});
    // Deny foreign Host/Origin requests even over a loopback interface.
    app.addHook('onRequest',async(req,reply)=>{
      const authority=host+':'+req.raw.socket.localPort;
      const origin=req.headers.origin;
      if (req.headers.host!==authority || (origin!==undefined && origin!=='http://'+authority) ||
          req.headers['sec-fetch-site']==='cross-site') {
        return reply.code(403).send({error:{code:'FORBIDDEN',message:'仅限从本机工作台访问'}});
      }
    });
    // Preserve health information, not a host fingerprint or a personal path.
    app.addHook('preSerialization',async(req,reply,payload)=>{
      if (!payload?.data) return payload;
      const data=payload.data;
      if (req.routeOptions.url==='/api/v1/health' && data.checks) {
        data.checks.database.file=visibleData+'/db/datapilot.db';
        data.checks.storage.dataRoot=visibleData;
        if (data.checks.database.status!=='ok') data.checks.database.detail='数据库检查未通过';
        if (data.checks.storage.status!=='ok') data.checks.storage.detail='工作区检查未通过';
      } else if (req.routeOptions.url==='/api/v1/system/info') {
        data.paths={repoRoot:'.',dataRoot:visibleData,databaseFile:visibleData+'/db/datapilot.db',
          logDir:visibleData+'/logs',webDist:'./apps/web/dist',migrationsDir:'./db/migrations'};
      }
      return payload;
    });
    await app.listen({host,port:0});
    const address=app.server.address();
    if (!address || address.address!==host || !address.port) throw Error('not loopback');
    config.config.server.port=address.port;
    return {url:'http://'+host+':'+address.port+'/',close:async()=>{try{await app.close();}finally{db.close();}}};
  } catch(error) {
    try{await app?.close();}finally{db.close();}
    throw error;
  }
}
