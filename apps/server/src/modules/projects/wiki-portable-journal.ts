import {
  closeSync,fsyncSync,lstatSync,mkdirSync,openSync,readFileSync,readdirSync,unlinkSync,writeFileSync
} from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { PortableDocumentIdentity, WikiPortableSelection } from '@datapilot/contracts';
import { AppError } from '../../errors.js';
import { withTransaction } from '../../db/transaction.js';
import type { DocumentLibrary } from '../knowledge/documents-store.js';
import { parsePortableDocumentSelections, planPortableRestore } from '../knowledge/document-portable.js';
import { captureWikiPortable, persistWikiPortable, type WikiPortable } from './wiki-portable.js';

const ID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const MAX_MARKER_BYTES=12*1024;
const MAX_SWEEP=128;
interface Marker {formatVersion:1;projectId:string;documents:PortableDocumentIdentity[]}
export interface WikiPortableSweep {completed:number;cleaned:number;pending:number}

function journalError(message:string,cause?:unknown):AppError {
  return new AppError(500,'STORAGE_UNAVAILABLE',message,{cause});
}
const plain=(v:unknown):v is Record<string,unknown>=>v!==null&&typeof v==='object'&&!Array.isArray(v);

/**
 * The primary SQLite writer lock is the coordinator.
 * A marker is fsynced before the second (annex) SQLite transaction may commit.
 * A new project becomes visible only following the outer commit; boot recovery
 * takes the same main writer lock, and can only clean the verified orphan IDs.
 * No note text, file bytes, machine paths or source credentials are in markers.
 */
export class WikiPortablePort {
  private readonly root:string;
  constructor(private readonly db:DatabaseSync, private readonly documents:DocumentLibrary, tmpRoot:string) {
    this.root=path.resolve(tmpRoot,'wiki-portable-staging');
  }

  capture(p:string,s:WikiPortableSelection) {
    return captureWikiPortable(this.db,this.documents,p,s);
  }
  private checkRoot(create:boolean):boolean {
    const parent=path.dirname(this.root);
    const parentStat=lstatSync(parent,{throwIfNoEntry:false});
    if(!parentStat?.isDirectory()||parentStat.isSymbolicLink())throw journalError('Wiki 便携暂存父目录不可用。');
    let stat=lstatSync(this.root,{throwIfNoEntry:false});
    if(!stat&&create){
      try{mkdirSync(this.root,{mode:0o700});}catch(e){
        if((e as NodeJS.ErrnoException).code!=='EEXIST')throw journalError('无法创建 Wiki 便携暂存。',e);
      }
      stat=lstatSync(this.root,{throwIfNoEntry:false});
    }
    if(!stat)return false;
    if(!stat.isDirectory()||stat.isSymbolicLink())throw journalError('Wiki 便携暂存必须是普通本地目录。');
    return true;
  }
  private filename(p:string):string {
    if(!ID.test(p))throw journalError('Wiki 便携暂存标识无效。');
    const child=path.join(this.root,p+'.json');
    if(path.dirname(child)!==this.root)throw journalError('Wiki 便携暂存路径越界。');
    return child;
  }
  private save(p:string,target:PortableDocumentIdentity[]):void {
    if(!this.db.isTransaction||!target.length)throw journalError('缺少主库恢复事务或新文档标识。');
    this.checkRoot(true);
    const documents=parsePortableDocumentSelections(target);
    const marker:Marker={formatVersion:1,projectId:p,documents};
    const serialized=Buffer.from(JSON.stringify(marker),'utf8');
    if(serialized.byteLength>MAX_MARKER_BYTES)throw journalError('Wiki 便携暂存超过限制。');
    let fd:number|undefined;
    try{
      fd=openSync(this.filename(p),'wx',0o600);
      writeFileSync(fd,serialized);
      fsyncSync(fd);
      // Linux filesystems also need a directory flush for a durable new name.
      // Windows fsync on the open file is supported; directory handles differ.
      if(process.platform!=='win32'){
        const dirfd=openSync(this.root,'r');
        try{fsyncSync(dirfd);}finally{closeSync(dirfd);}
      }
    }catch(e){throw journalError('无法写入便携预恢复记录，未装载文档。',e);}
    finally{if(fd!==undefined)closeSync(fd);}
  }
  private read(p:string):Marker|undefined {
    const f=this.filename(p);
    const s=lstatSync(f,{throwIfNoEntry:false});
    if(!s)return undefined;
    if(!s.isFile()||s.isSymbolicLink()||s.size<2||s.size>MAX_MARKER_BYTES)
      throw journalError('Wiki 便携暂存记录不是可核对的普通文件。');
    let raw:unknown;
    try{raw=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(readFileSync(f)));}
    catch(e){throw journalError('Wiki 便携暂存记录已损坏，留档等待检查。',e);}
    if(!plain(raw)||Object.keys(raw).length!==3||raw.formatVersion!==1||raw.projectId!==p)
      throw journalError('Wiki 便携暂存与新项目标识不一致。');
    const documents=parsePortableDocumentSelections(raw.documents);
    if(!documents.length)throw journalError('Wiki 便携暂存无目标文档。');
    return {formatVersion:1,projectId:p,documents};
  }
  restore(p:string,w:WikiPortable):void {
    if(!this.db.isTransaction||!ID.test(p)||p===w.originProjectId)throw journalError('仅支持恢复新项目的 Wiki 便携资料。');
    const planned=planPortableRestore(w.documents);
    if(planned.mappings.length){
      this.save(p,planned.mappings.map(x=>x.target));
      this.documents.restoreNew(p,planned);
    }
    persistWikiPortable(this.db,p,w,planned.mappings,new Date().toISOString());
  }
  /** Run only after the outer workspace recovery transaction resolves. */
  settle(p:string):'missing'|'completed'|'cleaned' {
    if(this.db.isTransaction)throw journalError('等待主库提交或回滚后清理 Wiki 便携暂存。');
    return withTransaction(this.db,()=>{
      if(!this.checkRoot(false))return 'missing';
      const record=this.read(p);
      if(!record)return 'missing';
      if(this.db.prepare('SELECT 1 FROM projects WHERE id=?').get(p)){
        if(!this.db.prepare('SELECT 1 FROM project_wiki_portable_history WHERE project_id=?').get(p))
          throw journalError('项目已存在但没有关联的便携历史，未删除资料或标记。');
        unlinkSync(this.filename(p));
        return 'completed';
      }
      this.documents.purgeRestoredProject(p,record.documents);
      unlinkSync(this.filename(p));
      return 'cleaned';
    });
  }
  sweep():WikiPortableSweep {
    const result={completed:0,cleaned:0,pending:0};
    if(!this.checkRoot(false))return result;
    const candidates=readdirSync(this.root,{withFileTypes:true})
      .filter(s=>s.name.endsWith('.json')&&ID.test(s.name.slice(0,-5))).map(s=>s.name.slice(0,-5)).sort();
    result.pending=Math.max(0,candidates.length-MAX_SWEEP);
    for(const p of candidates.slice(0,MAX_SWEEP)){
      try{const state=this.settle(p);if(state!=='missing')result[state]++;}
      catch{result.pending++;}
    }
    return result;
  }
}
