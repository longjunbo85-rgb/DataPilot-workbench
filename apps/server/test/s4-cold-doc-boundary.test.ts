// Candidate S4 cold-boundary regression. Not run or bundled during S4 preparation.
import { randomUUID, createHash } from 'node:crypto';
import { mkdtempSync, existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import { expect, it } from 'vitest';
import { repoRoot } from '../src/paths.js';
import { createTestRuntime } from './helpers.js';

const run=promisify(execFile), hash=(p:string)=>createHash('sha256').update(readFileSync(p)).digest('hex');
const projects='/api/v1/projects', cli=path.join(repoRoot,'scripts','cold-backup.mjs');
const command=async(...args:string[])=>JSON.parse((await run(process.execPath,[cli,...args],{
  windowsHide:true,timeout:22000,env:Object.fromEntries(Object.entries(process.env)
    .filter(([k])=>/^(?:SystemRoot|PATH|WINDIR|TEMP|TMP|PATHEXT|COMSPEC)$/i.test(k)))
})).stdout);

it('S4 K02 冷边界：资料库正文不复制，冷元数据库仍可能有旧备注，受限恢复不迁入备注或执行权',async()=>{
  const root=mkdtempSync(path.join(realpathSync.native(tmpdir()),'datapilot-s4-cold-synthetic-'));
  const source=path.join(root,'source'),capsule=path.join(root,'capsule'),destination=path.join(root,'new');
  const rt=await createTestRuntime({},{dataRoot:source,cleanup:false});
  const annex=path.join(source,'knowledge-documents','library.sqlite');
  let id:string;
  try {
    const created=await rt.app.inject({
      method:'POST',url:projects,payload:{name:'S4冷恢复合成样本'},headers:{'idempotency-key':randomUUID()}
    });
    expect(created.statusCode).toBe(201);id=String(created.json().data.id);
    const p=projects+'/'+id+'/knowledge';
    const doc=await rt.app.inject({method:'POST',url:p+'/documents',headers:{
      'content-type':'application/x-datapilot-knowledge-text','x-datapilot-file-name':encodeURIComponent('冷热边界合成.md')
    },payload:Buffer.from('# 合成冷备见证\n正文与主数据库独立。\n')});
    expect(doc.statusCode).toBe(201);
    const d=doc.json().data.document;
    const note=await rt.app.inject({method:'POST',url:p+'/wiki/notes',payload:{
      section:'overview',expectedRevision:0,requestId:randomUUID(),text:'合成主库备注仅在冷元数据内见证',
      references:[{type:'document',id:d.id,revision:1,sha256:d.latest.sha256,fromLine:2,toLine:2}]
    }});
    expect(note.statusCode).toBe(200);
  } finally {await rt.close();}
  // Mirrors cold-backup.test.ts markings, for this new synthetic fixture
  // only. Never re-mark any real workspace, or claim packaged-launch proof.
  const lock=new DatabaseSync(path.join(source,'.instance.sqlite'));lock.close();
  writeFileSync(path.join(source,'.isolated-v1'),'DataPilot isolated demo workspace / 1\n',{flag:'wx'});
  expect(existsSync(annex)).toBe(true);
  const original=hash(rt.db.file),originalAnnex=hash(annex);
  const verified=await command('create',source,capsule,'--local-sensitive');
  expect(verified).toMatchObject({status:'verified-read-only',schema:23,includesLocalDocuments:false,activation:false});
  const manifest=JSON.parse(readFileSync(path.join(capsule,'manifest.json'),'utf8'));
  expect(manifest.files.map((f:{path:string})=>f.path)).not.toContain('knowledge-documents/library.sqlite');
  expect(existsSync(path.join(capsule,'knowledge-documents'))).toBe(false);
  const detached=path.join(capsule,'metadata.sqlite'),detachedHash=hash(detached);
  const copy=new DatabaseSync(detached,{readOnly:true});
  let coldWikiRevisions=0;
  try {
    coldWikiRevisions=Number(copy.prepare('SELECT count(*) AS n FROM project_wiki_revisions WHERE project_id=?').get(id!)?.n);
    expect(coldWikiRevisions).toBe(1);
    expect(copy.prepare("SELECT name FROM sqlite_schema WHERE name='documents'").get()).toBeUndefined();
  }finally{copy.close();}
  const result=await command('recover-new',capsule,destination,'--data-only','--expect-manifest',verified.manifestSha256);
  expect(result).toMatchObject({authorizationsRestored:false,tasksRestored:false,activeApprovalsRestored:false});
  const target=new DatabaseSync(path.join(destination,'db','datapilot.db'),{readOnly:true});
  const restored:Record<string,number>={};
  try{
    expect(target.prepare('SELECT count(*) AS n FROM projects').get()?.n).toBe(1);
    expect(target.prepare('SELECT id FROM projects').get()?.id).not.toBe(id!);
    for(const t of ['project_wiki_revisions','project_wiki_portable_history','metric_document_links','permission_grants']){
      const count=Number(target.prepare('SELECT count(*) AS n FROM '+t).get()?.n);
      expect(count).toBe(0);restored[t]=count;
    }
  }finally{target.close();}
  expect(existsSync(path.join(destination,'knowledge-documents'))).toBe(false);
  expect(hash(detached)).toBe(detachedHash);expect(hash(rt.db.file)).toBe(original);expect(hash(annex)).toBe(originalAnnex);
  // Fixture and logs intentionally retained in this unique directory for stage evidence.
  const witness={scope:'fresh synthetic-only runtime + real offline cold CLI',verified,
    coldWikiRevisions,restored,sourceUnchanged:true,annexUnchanged:true,detachedUnchanged:true,
    sourceSHA:original,annexSHA:originalAnnex,detachedSHA:detachedHash,
    documentsInCold:false,documentsInFreshRestore:false,authorizationRestored:false};
  writeFileSync(path.join(root,'s4-cold-proof.json'),JSON.stringify(witness,null,2)+'\n',{flag:'wx'});
  console.log('S4 cold synthetic evidence',root);
},45000);
