import { randomUUID } from 'node:crypto';
import { lstatSync,mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  isLocalDocumentId,KNOWLEDGE_DOCUMENT_LIMITS as limit,type LocalDocumentHit,type DocumentRangePointer,
  type LocalDocumentRange,type LocalDocumentRangeHit,type LocalDocumentRangeSearch,type LocalDocumentList,type LocalDocumentMutation,
  type LocalDocumentReference,type LocalDocumentRevision,type LocalDocumentScope,type LocalDocumentSearch,type LocalKnowledgeDocument,
  type PortableDocumentIdentity,type PortableDocumentMapping
} from '@datapilot/contracts';
import { withReadTransaction,withTransaction } from '../../db/transaction.js';
import { AppError } from '../../errors.js';
import {
  badStore,documentDigest,documentInvalid,documentNameKey,documentSection,documentTerms,locateLine,locateRanges,parseDocumentRange,
  missingDocument,parseDocument
} from './documents-text.js';
import {
  parsePortableDocumentSelections,portableIdentityKey,validatePortableDocuments,validatePortableRestorePlan,
  type PortableDocument,type PortableDocumentRestorePlan
} from './document-portable.js';

type DocHeader={id:string;revision:number;generation:number;archived:0|1;changed:string};
type RevisionRow={revision:number;filename:string;sha256:string;bytes:number;line_count:number;created:string};
type RevisionWithBytes=RevisionRow & {content:Uint8Array};
const DOC_COLS='id, revision, generation, archived, changed';
const REV_COLS='revision, filename, sha256, bytes, line_count, created';
const IDENTITY=0x44504b44;
const schema=[
  'CREATE TABLE documents (project TEXT NOT NULL, id TEXT NOT NULL, name_key TEXT NOT NULL, '+
  'revision INTEGER NOT NULL CHECK(revision BETWEEN 1 AND '+limit.revisionsPerDocument+'), '+
  'generation INTEGER NOT NULL CHECK(generation >= revision), archived INTEGER NOT NULL CHECK(archived IN (0,1)), '+
  'changed TEXT NOT NULL, PRIMARY KEY(project,id), UNIQUE(project,name_key)) STRICT',
  'CREATE TABLE revisions (project TEXT NOT NULL, doc TEXT NOT NULL, '+
  'revision INTEGER NOT NULL CHECK(revision BETWEEN 1 AND '+limit.revisionsPerDocument+'), '+
  "filename TEXT NOT NULL, sha256 TEXT NOT NULL CHECK(length(sha256)=64 AND sha256 NOT GLOB '*[^0-9a-f]*'), "+
  'content BLOB NOT NULL, bytes INTEGER NOT NULL CHECK(bytes=length(content) AND bytes BETWEEN 1 AND '+limit.bytes+'), '+
  'line_count INTEGER NOT NULL CHECK(line_count BETWEEN 1 AND '+limit.lines+'), created TEXT NOT NULL, '+
  'PRIMARY KEY(project,doc,revision), FOREIGN KEY(project,doc) REFERENCES documents(project,id)) STRICT'
];
// Fixed aliases and table names. No filename becomes a filesystem component or SQL identifier.
function scope(projectId:string):LocalDocumentScope {
  return {projectId,source:'local-document-library',usedForExecution:false,includedInProjectBackup:false,includedInColdBackup:false};
}
const serial=(r:RevisionRow):LocalDocumentRevision=>({revision:r.revision,filename:r.filename,sha256:r.sha256,
  bytes:r.bytes,lineCount:r.line_count,importedAt:r.created});
const conflict=(m:string)=>new AppError(409,'REVISION_CONFLICT',m);
function intact(r:RevisionWithBytes) {
  try {
    if(!(r.content instanceof Uint8Array) || r.content.byteLength!==r.bytes || documentDigest(r.content)!==r.sha256) throw badStore();
    const lines=parseDocument(r.content);
    if(lines.length!==r.line_count) throw badStore();
    return lines;
  } catch {throw badStore();}
}

// Distinct library services of the same in-memory project database see the same
// annex, just as the disk-backed services would. No path/global-project-ID lookup.
type RamAnnex={db:DatabaseSync|null;owners:number};
const ramByOwner=new WeakMap<DatabaseSync,RamAnnex>();

/** Small annex DB. Selected transfers preserve individual versions only, never this DB file. */
export class DocumentLibrary {
  private readonly directory:string;
  private readonly file:string;
  // Match an ephemeral main database: a memory preview must not spill its document bytes.
  private ram:RamAnnex|null=null;
  private readonly memoryOnly:boolean;
  private joinRam(){
    const known=ramByOwner.get(this.projects)??{db:null,owners:0};
    known.owners++;ramByOwner.set(this.projects,known);this.ram=known;
    return known;
  }
  private handle:DatabaseSync|null=null;
  constructor(private readonly projects:DatabaseSync,dataRoot:string) {
    this.memoryOnly=projects.prepare('PRAGMA database_list').all().some(r=>r.name==='main' && r.file==='');
    this.directory=path.join(dataRoot,'knowledge-documents');
    this.file=path.join(this.directory,'library.sqlite');
    if(this.memoryOnly)this.joinRam();
  }
  close() {
    if(this.memoryOnly){
      const shared=this.ram;if(!shared)return;
      this.ram=null;this.handle=null;
      if(--shared.owners===0){
        ramByOwner.delete(this.projects);
        if(shared.db){shared.db.close();shared.db=null;}
      }
      return;
    }
    if(this.handle){this.handle.close();this.handle=null;}
  }
  private storage(write:boolean):DatabaseSync|null {
    if(this.handle) return this.handle;
    let db:DatabaseSync|undefined;
    try {
      let empty=true;
      if(this.memoryOnly){
        const shared=this.ram??this.joinRam();
        if(shared.db)return this.handle=shared.db;
        if(!write)return null;
        db=new DatabaseSync(':memory:');
        db.exec('PRAGMA temp_store=MEMORY;');
      }else{
        const dir=lstatSync(this.directory,{throwIfNoEntry:false});
        if(dir && (!dir.isDirectory() || dir.isSymbolicLink())) throw badStore();
        if(!dir && !write) return null;
        if(!dir) mkdirSync(this.directory,{recursive:true,mode:0o700});
        const file=lstatSync(this.file,{throwIfNoEntry:false});
        if(file && (!file.isFile() || file.isSymbolicLink())) throw badStore();
        if(!file && !write) return null;
        empty=!file?.size;
        db=new DatabaseSync(this.file);
      }
      db.exec('PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=1800;');
      if(!db.prepare('PRAGMA application_id').get()?.application_id && empty && write) {
        const init=db;
        withTransaction(init,()=>{
          if(init.prepare('PRAGMA application_id').get()?.application_id===IDENTITY) return;
          if(init.prepare("SELECT 1 FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*'").get()) throw badStore();
          for(const ddl of schema) init.exec(ddl);
          init.exec('PRAGMA application_id='+IDENTITY+'; PRAGMA user_version=1;');
        });
      }
      if(db.prepare('PRAGMA application_id').get()?.application_id!==IDENTITY ||
          db.prepare('PRAGMA user_version').get()?.user_version!==1) throw badStore();
      const catalog=db.prepare("SELECT sql FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*' ORDER BY name").all();
      if(catalog.length!==schema.length || catalog.some((x,i)=>x.sql!==schema[i])) throw badStore();
      this.handle=db;
      if(this.ram)this.ram.db=db;
      return db;
    } catch {
      if(db) db.close();
      throw badStore();
    }
  }
  private project(id:string,write=false) {
    const row=this.projects.prepare('SELECT status FROM projects WHERE id=?').get(id);
    if(!row) throw new AppError(404,'PROJECT_NOT_FOUND','项目不存在。');
    const readOnly=row.status!=='active';
    if(write && readOnly) throw new AppError(409,'PROJECT_ARCHIVED','项目已归档，暂不能更改文档。');
    return readOnly;
  }
  private read<T>(work:(db:DatabaseSync)=>T,empty:()=>T) {
    try {
      const db=this.storage(false);
      return db?withReadTransaction(db,()=>work(db)):empty();
    } catch(e) {throw e instanceof AppError?e:badStore();}
  }
  private write<T>(work:(db:DatabaseSync)=>T,create=false) {
    try {
      const db=this.storage(create);
      if(!db) throw missingDocument();
      return withTransaction(db,()=>work(db));
    } catch(e) {throw e instanceof AppError?e:badStore();}
  }
  private getHeader(db:DatabaseSync,p:string,id:string) {
    const header=db.prepare('SELECT '+DOC_COLS+' FROM documents WHERE project=? AND id=?').get(p,id) as DocHeader|undefined;
    if(!header) throw missingDocument();
    return header;
  }
  private body(db:DatabaseSync,p:string,id:string,revision:number) {
    const r=db.prepare('SELECT '+REV_COLS+', content FROM revisions WHERE project=? AND doc=? AND revision=?')
      .get(p,id,revision) as RevisionWithBytes|undefined;
    if(!r) throw missingDocument();
    return r;
  }
  private render(db:DatabaseSync,p:string,d:DocHeader):LocalKnowledgeDocument {
    const raw=db.prepare('SELECT '+REV_COLS+' FROM revisions WHERE project=? AND doc=? ORDER BY revision DESC LIMIT ?')
      .all(p,d.id,limit.revisionsPerDocument+1) as unknown as RevisionRow[];
    if(raw.length!==d.revision || raw.some((r,i)=>r.revision!==d.revision-i)) throw badStore();
    const revisions=raw.map(serial);
    return {id:d.id,generation:d.generation,state:d.archived?'archived':'active',updatedAt:d.changed,
      latest:revisions[0]!,revisions};
  }
  private count(db:DatabaseSync,p:string,kind:'documents'|'revisions') {
    const value=db.prepare('SELECT count(*) AS total FROM '+kind+' WHERE project=?').get(p)?.total;
    if(typeof value!=='number' || value>(kind==='documents'?limit.documents:limit.totalRevisions)) throw badStore();
    return value;
  }
  /** Verify precisely the user-selected immutable versions in one annex
   * snapshot. It never scans or copies other project document bodies. */
  capture(p:string,selection:unknown):PortableDocument[] {
    if(!isLocalDocumentId(p))throw documentInvalid('项目标识无效。');
    this.project(p);
    const ids=parsePortableDocumentSelections(selection);
    if(!ids.length)return [];
    return this.read(db=>{
      const selected=ids.map(({id,revision,sha256}):PortableDocument=>{
        const header=this.getHeader(db,p,id),row=this.body(db,p,id,revision);
        intact(row);
        if(revision>header.revision)throw badStore();
        if(row.sha256!==sha256)throw conflict('所选资料与原文 SHA-256 不符，请刷新后重新选择版本。');
        return {id,...serial(row),content:Buffer.from(row.content)};
      });
      return validatePortableDocuments(selected);
    },()=>{throw missingDocument();});
  }

  /** Commit a separately verified set only while the caller is creating a
   * fresh project in the main DB transaction. Restored material stays
   * archived/reference-only until a person explicitly chooses otherwise.
   * The caller must have recorded a durable compensation journal first. */
  restoreNew(p:string,plan:PortableDocumentRestorePlan):PortableDocumentMapping[] {
    if(!isLocalDocumentId(p))throw documentInvalid('项目标识无效。');
    if(!this.projects.isTransaction)throw conflict('仅可在创建新项目的恢复事务中写入已选资料。');
    this.project(p,true);
    const {entries,mappings}=validatePortableRestorePlan(plan);
    if(!entries.length)return [];
    return this.write(db=>{
      const has=(table:'documents'|'revisions')=>db.prepare('SELECT 1 FROM '+table+' WHERE project=? LIMIT 1').get(p);
      if(has('documents')||has('revisions'))throw conflict('目标项目已有附库资料。不会合并或覆盖。');
      const addDoc=db.prepare('INSERT INTO documents (project,id,name_key,revision,generation,archived,changed) VALUES (?,?,?,?,?,1,?)');
      const addRev=db.prepare('INSERT INTO revisions (project,doc,revision,filename,sha256,content,bytes,line_count,created) VALUES (?,?,?,?,?,?,?,?,?)');
      // Revisions are contiguous in annex v1. The predeclared mapping
      // carries the old sparse revision, SHA and new archive coordinates.
      for(const [i,row] of entries.entries()){
        const {id,revision}=mappings[i]!.target;
        if(mappings[i+1]?.target.id!==id)addDoc.run(p,id,documentNameKey(row.filename),revision,revision,row.importedAt);
      }
      for(const [i,row] of entries.entries()){
        const {id,revision}=mappings[i]!.target;
        addRev.run(p,id,revision,row.filename,row.sha256,row.content,row.bytes,row.lineCount,row.importedAt);
      }
      return mappings;
    },true);
  }

  /** Compensate after main-DB rollback or restart. Never sweep a live or
   * archived project, a partial/mismatched set, or any other project.
   * Calling before the annex commit, or repeating completed cleanup, is
   * harmless. Acquire the main DB writer lock before deleting in the annex. */
  purgeRestoredProject(p:string,expected:PortableDocumentIdentity[]):boolean {
    if(!isLocalDocumentId(p))throw documentInvalid('恢复清理项目标识无效。');
    const versions=parsePortableDocumentSelections(expected);
    const wanted=new Set(versions.map(portableIdentityKey));
    return withTransaction(this.projects,()=>{
      if(this.projects.prepare('SELECT 1 FROM projects WHERE id=?').get(p))
        throw conflict('目标项目已存在，不执行附库回滚清理。');
      const db=this.storage(false);
      if(!db)return false;
      return withTransaction(db,()=>{
        const headers=db.prepare('SELECT '+DOC_COLS+' FROM documents WHERE project=? ORDER BY id LIMIT ?')
          .all(p,limit.documents+1) as unknown as DocHeader[];
        const rows=db.prepare('SELECT doc AS id,'+REV_COLS+',content FROM revisions WHERE project=? ORDER BY doc,revision LIMIT ?')
          .all(p,versions.length+1) as unknown as (RevisionWithBytes&{id:string})[];
        if(!headers.length&&!rows.length)return false;
        const perDoc=new Map<string,number>();
        const wrong=()=>conflict('恢复清理范围与暂存资料不完全一致。未删除任何资料。');
        if(rows.length!==wanted.size)throw wrong();
        for(const r of rows){
          if(!wanted.has(portableIdentityKey(r))||r.revision!==(perDoc.get(r.id)??0)+1)throw wrong();
          intact(r);
          perDoc.set(r.id,r.revision);
        }
        if(perDoc.size!==headers.length||
           headers.some(h=>h.archived!==1||h.generation!==h.revision||perDoc.get(h.id)!==h.revision))throw wrong();
        const dropRev=db.prepare('DELETE FROM revisions WHERE project=? AND doc=? AND revision=? AND sha256=?');
        const dropDoc=db.prepare('DELETE FROM documents WHERE project=? AND id=? AND revision=? AND generation=? AND archived=1');
        for(const x of versions)if(dropRev.run(p,x.id,x.revision,x.sha256).changes!==1)throw wrong();
        for(const h of headers)if(dropDoc.run(p,h.id,h.revision,h.generation).changes!==1)throw wrong();
        return true;
      });
    });
  }

  list(p:string):LocalDocumentList {
    const readOnly=this.project(p);
    return this.read(db=>{
      const rows=db.prepare('SELECT '+DOC_COLS+' FROM documents WHERE project=? ORDER BY archived,changed DESC,id LIMIT ?')
        .all(p,limit.documents+1) as unknown as DocHeader[];
      if(rows.length>limit.documents) throw badStore();
      const documents=rows.map(d=>this.render(db,p,d));
      const retainedRevisions=this.count(db,p,'revisions');
      if(retainedRevisions!==documents.reduce((n,d)=>n+d.revisions.length,0)) throw badStore();
      return {...scope(p),readOnly,documents,retainedRevisions};
    },()=>({...scope(p),readOnly,documents:[],retainedRevisions:0}));
  }
  import(p:string,filename:string,raw:Uint8Array,update?:{id:string;generation:number}):LocalDocumentMutation {
    this.project(p,true);
    const lines=parseDocument(raw), digest=documentDigest(raw), name=documentNameKey(filename);
    return this.write(db=>{
      const matching=db.prepare('SELECT id FROM documents WHERE project=? AND name_key=?').get(p,name)?.id;
      const retained=this.count(db,p,'revisions'), at=new Date().toISOString();
      let id:string,revision:number;
      if(update) {
        const d=this.getHeader(db,p,update.id);
        if(d.generation!==update.generation) throw conflict('文档已被其他窗口更新，请刷新后重新选择版本。');
        if(d.archived) throw conflict('该文档已归档。恢复检索后才可添加新版本。');
        if(matching && matching!==d.id) throw conflict('同名文件属于另一份本地文档。');
        if(d.revision>=limit.revisionsPerDocument) throw conflict('此文档已保留 8 个版本。没有覆盖任何历史。');
        if(this.body(db,p,d.id,d.revision).sha256===digest) throw conflict('与当前版本的原始字节一致，没有创建重复版本。');
        id=d.id; revision=d.revision+1;
      } else {
        if(matching) throw conflict('本项目已保留同名文档。请使用对应文档的「上传新版本」。');
        if(this.count(db,p,'documents')>=limit.documents) throw conflict('本项目最多保留 30 份文档（含归档）。');
        id=randomUUID();revision=1;
      }
      if(retained>=limit.totalRevisions) throw conflict('本项目最多保留 96 个文档版本。没有移除任何历史。');
      if(update) db.prepare('UPDATE documents SET name_key=?,revision=?,generation=generation+1,changed=? WHERE project=? AND id=?')
        .run(name,revision,at,p,id);
      else db.prepare('INSERT INTO documents (project,id,name_key,revision,generation,archived,changed) VALUES (?,?,?,1,1,0,?)')
        .run(p,id,name,at);
      db.prepare('INSERT INTO revisions (project,doc,revision,filename,sha256,content,bytes,line_count,created) VALUES (?,?,?,?,?,?,?,?,?)')
        .run(p,id,revision,filename,digest,raw,raw.byteLength,lines.length,at);
      return {...scope(p),document:this.render(db,p,this.getHeader(db,p,id))};
    },!update);
  }
  archive(p:string,id:string,generation:number,archived:boolean):LocalDocumentMutation {
    this.project(p,true);
    return this.write(db=>{
      const d=this.getHeader(db,p,id);
      if(d.generation!==generation) throw conflict('文档状态已改变，请刷新后重新确认。');
      if(Boolean(d.archived)!==archived) db.prepare(
        'UPDATE documents SET archived=?,generation=generation+1,changed=? WHERE project=? AND id=?'
      ).run(archived?1:0,new Date().toISOString(),p,id);
      return {...scope(p),document:this.render(db,p,this.getHeader(db,p,id))};
    });
  }
  search(p:string,rawQuery:unknown):LocalDocumentSearch {
    this.project(p);
    const terms=documentTerms(rawQuery), checkedAt=new Date().toISOString();
    const result=(items:LocalDocumentHit[],inspected:number,unavailable:number):LocalDocumentSearch=>
      ({...scope(p),items:items.slice(0,limit.hits),inspected,unavailable,limited:items.length>limit.hits,checkedAt});
    return this.read(db=>{
      const docs=db.prepare('SELECT '+DOC_COLS+' FROM documents WHERE project=? AND archived=0 ORDER BY changed DESC,id LIMIT ?')
        .all(p,limit.documents+1) as unknown as DocHeader[];
      if(docs.length>limit.documents) throw badStore();
      let unavailable=0;
      const items:LocalDocumentHit[]=[];
      for(const d of docs) {
        try {
          const revision=this.body(db,p,d.id,d.revision), lines=intact(revision), hit=locateLine(lines,terms);
          if(hit) items.push({id:d.id,revision:serial(revision),section:documentSection(revision.filename,lines,hit.line),...hit});
        } catch {unavailable++;}
      }
      return result(items,docs.length,unavailable);
    },()=>result([],0,0));
  }
  /** Legacy /search is single-line, current-only. Project-wide search uses
   * this bounded multi-hit projection and explicitly separates revisions. */
  searchRanges(p:string,rawQuery:unknown,includeHistory=true,historyOnly=false):LocalDocumentRangeSearch {
    this.project(p);
    const terms=documentTerms(rawQuery),checkedAt=new Date().toISOString();
    const result=(items:LocalDocumentRangeHit[],inspected:number,unavailable:number):LocalDocumentRangeSearch=>
      ({...scope(p),items:items.slice(0,limit.hits),inspected,unavailable,limited:items.length>limit.hits,checkedAt});
    return this.read(db=>{
      const docs=db.prepare('SELECT '+DOC_COLS+' FROM documents WHERE project=? ORDER BY archived,changed DESC,id LIMIT ?')
        .all(p,limit.documents+1) as unknown as DocHeader[];
      if(docs.length>limit.documents||docs.reduce((n,d)=>n+d.revision,0)>limit.totalRevisions)throw badStore();
      let inspected=0,unavailable=0;
      const current:LocalDocumentRangeHit[][]=[],history:LocalDocumentRangeHit[][]=[];
      for(const doc of docs) {
        for(let n=doc.revision;n>=1;n--) {
          const active=!doc.archived&&n===doc.revision;
          if(!active&&!includeHistory)break;
          // A history filter must take effect before applying the 12-result
          // cap; otherwise a frequent term can hide every retained version.
          if(active&&historyOnly)continue;
          inspected++;
          try {
            const row=this.body(db,p,doc.id,n),lines=intact(row),revision=serial(row);
            const hits=locateRanges(row.filename,lines,terms);
            if(hits.length)(active?current:history).push(hits.map(hit=>({
              ...hit,id:doc.id,revision,state:active?'current':'history'
            })));
          } catch {unavailable++;}
        }
      }
      // Give every matching current document a chance before adding its
      // second hit; history never displaces a current match.
      const items:LocalDocumentRangeHit[]=[];
      for(const batch of [current,history]) {
        for(let rank=0;rank<=limit.hits;rank++)for(const hits of batch) {
          if(hits[rank])items.push(hits[rank]!);
          if(items.length>limit.hits)return result(items,inspected,unavailable);
        }
      }
      return result(items,inspected,unavailable);
    },()=>result([],0,0));
  }
  range(p:string,pointer:DocumentRangePointer):LocalDocumentRange {
    this.project(p);
    const {id,revision,sha256,fromLine,toLine}=parseDocumentRange(pointer);
    return this.read(db=>{
      const header=this.getHeader(db,p,id),row=this.body(db,p,id,revision),lines=intact(row);
      if(row.sha256!==sha256)throw conflict('引用与原文 SHA-256 不符，已停止读取。');
      if(toLine>lines.length)throw missingDocument();
      return {...scope(p),document:this.render(db,p,header),revision:serial(row),fromLine,toLine,
        section:documentSection(row.filename,lines,fromLine,toLine),
        lines:lines.slice(fromLine-1,toLine).map((text,i)=>({number:fromLine+i,text}))};
    },()=>{throw missingDocument();});
  }
  reference(p:string,id:string,version:number,line:number):LocalDocumentReference {
    this.project(p);
    if(line<1 || line>limit.lines) throw documentInvalid('引用行号无效。');
    return this.read(db=>{
      const header=this.getHeader(db,p,id), revision=this.body(db,p,id,version), lines=intact(revision);
      if(line>lines.length) throw missingDocument();
      const start=Math.max(0,line-4);
      return {...scope(p),document:this.render(db,p,header),revision:serial(revision),line,
        section:documentSection(revision.filename,lines,line),
        lines:lines.slice(start,line+3).map((text,i)=>({number:start+i+1,text}))};
    },()=>{throw missingDocument();});
  }
  download(p:string,id:string,version:number) {
    this.project(p);
    return this.read(db=>{
      this.getHeader(db,p,id);
      const r=this.body(db,p,id,version);
      intact(r);
      return {filename:r.filename,content:Buffer.from(r.content)};
    },()=>{throw missingDocument();});
  }
}
