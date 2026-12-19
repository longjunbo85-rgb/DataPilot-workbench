import { randomUUID,createHash } from 'node:crypto';
import { existsSync,mkdtempSync,readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import AdmZip from 'adm-zip';
import { afterEach,beforeEach,describe,expect,it } from 'vitest';
import { repoRoot } from '../src/paths.js';
import { createTestRuntime,type TestRuntime } from './helpers.js';

const fromScript=(n:string)=>import(pathToFileURL(path.join(repoRoot,'scripts',n)).href);
const w=await fromScript('check-project-wiki-isolated.mjs');
const ev=await fromScript('check-project-knowledge-isolated.mjs');
const sha=(b:Buffer)=>createHash('sha256').update(b).digest('hex');
const json=(x:unknown)=>Buffer.from(JSON.stringify(x));
const projects='/api/v1/projects';

describe('preview.10 项目 Wiki、精确影响和 Opt-in 便携资料',()=>{
  let root:string,rt:TestRuntime;
  beforeEach(async()=>{
    root=mkdtempSync(path.join(repoRoot,'evidence','codex','checks','wiki-stage10-'));
    rt=await createTestRuntime({},{dataRoot:root,cleanup:false});
  });
  afterEach(async()=>{if(rt)await rt.close();});

  function packet(url:string,payload?:object,extra:Record<string,string>={},key:string=randomUUID()){
    return rt.app.inject({url,method:payload===undefined?'GET':'POST',payload,headers:{'idempotency-key':key,
      ...(Buffer.isBuffer(payload)?{'content-type':url.startsWith(projects+'/restores')?'application/zip':'application/octet-stream'}:{}),...extra}});
  }
  const api=async(url:string,payload?:object,status?:number)=>{
    const r=await packet(url,payload);
    return response(url,r,status);
  };
  function response(url:string,r:Awaited<ReturnType<typeof packet>>,status?:number){
    if(status!==undefined)expect(r.statusCode,url+' '+r.body.slice(0,450)).toBe(status);
    else expect(r.statusCode,url+' '+r.body.slice(0,450)).toBeLessThan(300);
    return r.statusCode<400?r.json().data:r.json().error;
  }
  const raw=async(url:string,payload?:object,status=200)=>{
    const r=await packet(url,payload);
    expect(r.statusCode,url+' '+(r.statusCode>=400?r.body.slice(0,400):'')).toBe(status);
    return r.rawPayload;
  };
  async function upload(url:string,filename:string,body:Buffer,extra:Record<string,string>={},status=201){
    return response(url,await packet(url,body,{'content-type':ev.docMime,'x-datapilot-file-name':encodeURIComponent(filename),...extra}),status);
  }
  const seed=()=>w.seedWiki(api,repoRoot);
  const changes=()=>rt.db.db.prepare('SELECT total_changes() AS n').get()?.n;
  async function reopen() {
    await rt.close();
    rt=await createTestRuntime({}, {dataRoot:root,cleanup:false});
  }
  const total=(sql:string)=>Number(rt.db.db.prepare(sql).get()?.n);
  function state(){
    const annex=path.join(root,'knowledge-documents','library.sqlite');
    let noteBodies:unknown[]=[];
    if(existsSync(annex)){
      const db=new DatabaseSync(annex,{readOnly:true});
      try{noteBodies=db.prepare('SELECT project,doc,revision,sha256,content FROM revisions ORDER BY project,doc,revision').all();}
      finally{db.close();}
    }
    return {roots:readdirSync(path.join(root,'projects')).sort(),db:[
      'projects','assets','asset_versions','audit_events','project_events','metric_document_links',
      'project_wiki_revisions','project_wiki_portable_history','permission_grants','tasks'
    ].map(t=>total('SELECT count(*) AS n FROM '+t)),noteBodies};
  }
  async function backup(s:{project:string},scope:string,body?:object) {
    const task=await api(s.project+'/backups?scope='+scope,body??{},201);
    const bytes=await raw(s.project+'/backups/'+task.id+'/download');
    expect(sha(bytes)).toBe(task.sha256);
    return bytes;
  }

  it('五页实时事实与准确回执、定义及逐行原文；只读生成与历史检索不重新运行',async()=>{
    const s=await seed(),before=changes();
    const wiki=await api(s.wiki);
    expect(wiki.pages.map((p:{section:string})=>p.section)).toEqual(w.sections);
    expect(wiki.readOnly).toBe(false);
    expect(wiki.usedForExecution).toBe(false);
    expect(wiki.pages.every((p:{revision:number})=>p.revision===0)).toBe(true);
    for(const key of ['overview','assets','relationships','metrics'])expect(w.pick(wiki,key).facts.length).toBeGreaterThan(0);
    const verified=await w.wikiValue(api,s);
    expect(verified.fact.reference.receiptId).toBe(s.target.receiptId);
    const evidence=await api(s.knowledge+'evidence/resolve',{target:s.target});
    expect(evidence.metric).toEqual(s.metric);
    const origin={kind:'ratio',origin:'definition',definitionId:s.metric.definitionId,definitionHash:s.metric.definitionHash,revision:null};
    const definition=await api(s.knowledge+'evidence/resolve',{target:origin});
    expect(definition.coordinates).toEqual([]);
    expect(definition.metric).toEqual(s.metric);
    const selected=evidence.coordinates.find((x:{label:string})=>x.label==='P001');
    const proof=await api(s.knowledge+'evidence/rows',{target:s.target,selection:[selected]});
    expect(proof.items[0].values).toContainEqual({field:'col_amount',raw:'20.00',truncated:false});
    expect(changes()).toBe(before);
  });

  it('备注重放和修订冲突、记录本页事实、导入新资料和刷新、重启与归档均不覆盖人工文本',async()=>{
    const s=await seed();
    const pins=await w.seedWikiDocuments(api,upload,s);
    const saved=await w.writeWikiNotes(api,s,pins);
    const previous=await api(s.wiki);
    expect(w.pick(previous,'metrics').note.text).toBe(w.authoredNote);
    const stale={...saved.created,requestId:randomUUID(),text:'不得覆盖已有备注'};
    await api(s.wiki+'/notes',stale,409);
    await api(s.wiki+'/notes',{...saved.created,text:'不得用同一请求换文本'},409);
    const render=await api(s.wiki+'/history?section=metrics');
    expect(render.items).toHaveLength(2);
    expect(render.items.every((x:{state:string})=>x.state==='history')).toBe(true);
    expect(render.items.some((x:{note:{text:string}})=>x.note.text==='不得覆盖已有备注')).toBe(false);
    await s.reSign();
    const pending=w.pick(await api(s.wiki),'metrics');
    expect(pending.note.text).toBe(w.authoredNote);
    expect(pending.needsRefresh).toBe(true);
    expect(pending.fingerprint).not.toBe(previous.pages[3].fingerprint);
    const next=await api(s.wiki+'/refresh',{section:'metrics',expectedRevision:2,requestId:randomUUID()});
    expect(next.page.revision).toBe(3);
    expect(next.page.note.text).toBe(w.authoredNote);
    expect(next.page.savedFingerprint).toBe(next.page.fingerprint);
    expect(next.page.needsRefresh).toBe(false);
    await reopen();
    expect(w.pick(await api(s.wiki),'metrics').note).toEqual(next.page.note);
    expect((await api(s.wiki+'/history?section=metrics')).items.map((x:{revision:number})=>x.revision)).toEqual([3,2,1]);
    const project=await api(s.project),archiving=await rt.app.inject({method:'PATCH',url:s.project+'/status',
      payload:{status:'archived',expectedRevision:project.revision}});
    expect(archiving.statusCode).toBe(200);
    const archived=await api(s.wiki);
    expect(archived.readOnly).toBe(true);
    expect(w.pick(archived,'metrics').note.text).toBe(w.authoredNote);
    expect(w.pick(archived,'metrics').facts.every((f:{value:unknown})=>f.value===null)).toBe(true);
    await api(s.wiki+'/notes',{...saved.created,expectedRevision:3,requestId:randomUUID()},409);
  });

  it('标题改动仅提示查证，不更改合同计算；元改万元只影响双表、双表比率及三表，与单表无关',async()=>{
    const s=await seed(),before=await w.wikiValue(api,s);
    const pins=await w.seedWikiDocuments(api,upload,s);
    const after=await w.wikiValue(api,s);
    expect(after.fact.reference).toEqual(before.fact.reference);
    const executed=await api(s.run,{definitionHash:s.definition.definitionHash,requestId:randomUUID()},201);
    expect(executed.receipt.report).toEqual(s.trial);
    const result=await w.verifyExactImpact(api,s,pins);
    expect(result.affected.filter((x:{action:string})=>x.action==='recompute')).toHaveLength(3);
    const paths=[
      [s.run,{definitionHash:s.definition.definitionHash,requestId:randomUUID()}],
      [s.metrics+'pair-definitions/'+s.pair.id+'/execute',{definitionHash:s.pair.definitionHash,requestId:randomUUID()}],
      [s.metrics+'definitions/'+s.triple.id+'/execute',{definitionHash:s.triple.definitionHash,revision:s.triple.revision,requestId:randomUUID()}]
    ] as const;
    for(const [url,input] of paths)await api(url,input,409);
    const group=await api(s.metrics+'group-definitions/'+s.group.id+'/execute',
      {definitionHash:s.group.definitionHash,revision:s.group.revision,requestId:randomUUID()},200);
    expect(group.receipt.report.verified).toBe(true);
    const archived=await api(s.archive+'/'+s.definition.id+'/receipts/'+s.target.receiptId);
    expect(archived.receipt).toEqual(s.receipt);
    const same=await api(s.oldTriple);
    expect(same.receipt.current).toBe(false);
  });

  it('精确单选旧项目 v2 资料、指标页备注和原文链接；仅资料包与完整 ZIP 同时可用，默认 ZIP 无附加便携资料',async()=>{
    const s=await seed(),pins=await w.seedWikiDocuments(api,upload,s);
    await w.writeWikiNotes(api,s,pins);
    const plain=await backup(s,'project');
    expect(JSON.parse(new AdmZip(plain).readAsText('manifest.json')).wikiPortable).toBeUndefined();
    for(const member of new AdmZip(plain).getEntries())expect(member.entryName).not.toContain(w.wikiPath);
    const mainProjectsBefore=total('SELECT count(*) AS n FROM projects');
    const scopes=['wiki-portable','project'];
    const results=[];
    for(const scope of scopes){
      const zipped=await backup(s,scope,{wiki:pins.selection}),holder=w.verifyPortableZip(zipped,s,pins,scope);
      expect(holder.payload.notes.notes).toHaveLength(1);
      const preview=await api(projects+'/restores/preview',zipped,200);
      expect(preview.wikiPortable).toMatchObject({documents:1,docVersions:1,notePages:1,metricLinks:2,missingDocumentLinks:1});
      const key=randomUUID();
      const initial=response(projects+'/restores',await packet(projects+'/restores',zipped,{},key),201);
      const replay=response(projects+'/restores',await packet(projects+'/restores',zipped,{},key),201);
      expect(replay.project.id).toBe(initial.project.id);
      const target=projects+'/'+initial.project.id;
      const verified=await w.verifyPortableRestore(api,raw,target,s,pins,scope==='project');
      results.push({id:initial.project.id,target,verified,scope});
    }
    expect(total('SELECT count(*) AS n FROM projects')).toBe(mainProjectsBefore+2);
    expect(results[0]!.verified.history.documents[0].target.id).not.toBe(results[1]!.verified.history.documents[0].target.id);
    for(const x of results){
      expect(rt.db.db.prepare('SELECT count(*) AS n FROM metric_document_links WHERE project_id=?').get(x.id)?.n).toBe(0);
      expect(rt.db.db.prepare('SELECT count(*) AS n FROM permission_grants WHERE project_id=?').get(x.id)?.n).toBe(0);
    }
    expect((await api(s.knowledge+'documents')).documents.find((x:{id:string})=>x.id===pins.current.id).revisions).toHaveLength(2);
    await reopen();
    for(const x of results)expect(await w.verifyPortableRestore(api,raw,x.target,s,pins,x.scope==='project')).toEqual(x.verified);
  });

  it('明确选择拒绝重复、版本摘要错、外项目、配置包便携混用和敏感路径；伪造正文及 ZIP 清单不可恢复',async()=>{
    const s=await seed(),pins=await w.seedWikiDocuments(api,upload,s);
    await w.writeWikiNotes(api,s,pins);
    const foreign=projects+'/'+(await api(projects,{name:'其他合成知识库'},201)).id;
    const local=(await upload(foreign+'/knowledge/documents','仅测试本地谱.txt',Buffer.from('合成附件范围\n'))).document;
    const redacted=(await upload(s.knowledge+'documents','本机路径不便携.txt',Buffer.from('归档位置：C:\\Synthetic\\record.txt\n'))).document;
    const identity=(doc:{id:string;latest:{sha256:string;revision:number}})=>({id:doc.id,revision:doc.latest.revision,sha256:doc.latest.sha256});
    const entry=s.project+'/backups?scope=wiki-portable',one=pins.selection.documents[0];
    const before=state();
    const start=changes();
    for(const wiki of [
      {...pins.selection,documents:[one,one]},
      {...pins.selection,documents:[one,{...one,sha256:'0'.repeat(64)}]},
      {...pins.selection,documents:[{...one,sha256:'f'.repeat(64)}]},
      {...pins.selection,documents:[identity(local)]},
      {...pins.selection,documents:[identity(redacted)]},
      {...pins.selection,notePages:['metrics','metrics']}, {...pins.selection,includeMetricLinks:'true'},
      {documents:[],notePages:[],includeMetricLinks:false},
      {documents:[one],notePages:['bad-section'],includeMetricLinks:true}
    ]) {
      const r=await packet(entry,{wiki});
      expect([400,404,409,413],r.body).toContain(r.statusCode);
    }
    const mixed=await packet(s.project+'/backups?scope=configuration',{wiki:pins.selection});
    expect([400,409],mixed.body).toContain(mixed.statusCode);
    expect((await api(s.project+'/backups')).items).toHaveLength(0);
    expect(state()).toEqual(before);
    expect(changes()).toBe(start);

    const actual=await backup(s,'wiki-portable',{wiki:pins.selection});
    const snapshot=state();
    const manifest='manifest.json';
    for(const change of [
      (z:AdmZip,d:any,m:any)=>{z.deleteFile(w.wikiPath);m.wikiPortable.sizeBytes=d.bodyBase64?.length??m.wikiPortable.sizeBytes;},
      (_:AdmZip,d:any)=>{d.originProjectId=randomUUID();},
      (_:AdmZip,d:any)=>{d.documents[0].bodyBase64=Buffer.from('正文错误').toString('base64');},
      (_:AdmZip,d:any)=>{d.documents.push(d.documents[0]);},
      (_:AdmZip,d:any)=>{d.links.push(d.links[0]);},
      (_:AdmZip,d:any)=>{d.notes.projectId=randomUUID();},
      (_:AdmZip,_d:any,m:any)=>{m.wikiPortable.counts.missingDocumentLinks=0;},
      (_:AdmZip,_d:any,m:any)=>{m.schemaVersion=17;}
    ]) {
      const zip=new AdmZip(actual),m=JSON.parse(zip.readAsText(manifest)),body=JSON.parse(zip.readAsText(w.wikiPath));
      change(zip,body,m);
      if(zip.getEntry(w.wikiPath)){
        const repl=json(body);zip.updateFile(w.wikiPath,repl);
        m.wikiPortable.sizeBytes=repl.length;m.wikiPortable.sha256=sha(repl);
      }
      zip.updateFile(manifest,json(m));const bad=zip.toBuffer();
      for(const endpoint of ['restores/preview','restores']){
        const r=await packet(projects+'/'+endpoint,bad);
        expect(r.statusCode,r.body).toBe(400);
        expect(r.json().error.code).toBe('BACKUP_INVALID');
      }
      expect(state()).toEqual(snapshot);
    }
  });

  it('主库恢复中断不留下可见项目、半备注或孤儿原文；相同幂等键可安全重试',async()=>{
    const s=await seed(),pins=await w.seedWikiDocuments(api,upload,s);
    await w.writeWikiNotes(api,s,pins);
    const bytes=await backup(s,'wiki-portable',{wiki:pins.selection}),before=state(),key=randomUUID();
    const preview=await api(projects+'/restores/preview',bytes,200);
    expect(preview.wikiPortable.docVersions).toBe(1);
    rt.db.db.exec("CREATE TEMP TRIGGER abort_wiki_import BEFORE INSERT ON main.project_wiki_portable_history BEGIN SELECT RAISE(ABORT,'isolated import failure'); END;");
    try{
      const failed=await packet(projects+'/restores',bytes,{},key);
      expect(failed.statusCode).toBeGreaterThanOrEqual(400);
      expect(state()).toEqual(before);
    }finally{rt.db.db.exec('DROP TRIGGER temp.abort_wiki_import');}
    await reopen();
    expect(state()).toEqual(before);
    const r=response(projects+'/restores',await packet(projects+'/restores',bytes,{},key),201);
    const outcome=await w.verifyPortableRestore(api,raw,projects+'/'+r.project.id,s,pins,false);
    expect(outcome.history.documents).toHaveLength(1);
  });
  it('重启清理只认已核对的暂存 UUID；模拟主库回滚后附库提交仍存，下一启动清理孤儿',async()=>{
    const s=await seed(),pins=await w.seedWikiDocuments(api,upload,s);
    await w.writeWikiNotes(api,s,pins);
    const zip=new AdmZip(await backup(s,'wiki-portable',{wiki:pins.selection})),m=JSON.parse(zip.readAsText('manifest.json'));
    const before=state(),p=randomUUID(),stamp=new Date().toISOString();
    const marker=path.join(root,'tmp','wiki-portable-staging',p+'.json');
    const db=rt.db.db;
    const {DocumentLibrary}=await import('../src/modules/knowledge/documents-store.js');
    const {WikiPortablePort}=await import('../src/modules/projects/wiki-portable-journal.js');
    const {decodeWikiPortable}=await import('../src/modules/projects/wiki-portable.js');
    const library=new DocumentLibrary(db,root);
    const port=new WikiPortablePort(db,library,rt.ctx.paths.workspaceDirs.tmp);
    const portable=decodeWikiPortable(zip.readFile(w.wikiPath)!,m.wikiPortable,s.p);
    db.exec('BEGIN IMMEDIATE');
    try{
      db.prepare("INSERT INTO projects(id,name,workspace_id,status,directory_name,idempotency_key,created_at,updated_at) VALUES (?,?,?,'active',?,?,?,?)")
        .run(p,'合成的未提交项目','local-workspace','project-'+p,'synthetic-'+p,stamp,stamp);
      port.restore(p,portable);
      expect(existsSync(marker)).toBe(true);
      expect(db.prepare('SELECT count(*) AS n FROM project_wiki_portable_history WHERE project_id=?').get(p)?.n).toBe(1);
    }finally{
      if(db.isTransaction)db.exec('ROLLBACK');
      library.close();
    }
    const orphan=state();
    expect(orphan.db).toEqual(before.db);
    expect(orphan.noteBodies).toHaveLength(before.noteBodies.length+1);
    expect(existsSync(marker)).toBe(true);
    await reopen();
    expect(existsSync(marker)).toBe(false);
    expect(state()).toEqual(before);
  });
});
