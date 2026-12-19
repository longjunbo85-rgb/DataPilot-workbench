import {createHash,randomUUID} from 'node:crypto';
import type {DatabaseSync} from 'node:sqlite';
import {withTransaction} from '../db/transaction.js';
import {StudioRepo,isObj,fail} from './repository.js';
export function legacyPreview(input:unknown){
 if(!isObj(input)||!Array.isArray(input.notes)||!Array.isArray(input.boxes)||input.notes.length+input.boxes.length>1200)fail('LEGACY_INVALID','旧文件必须包含 notes、boxes 数组，且总计不超过 1200 项。');
 const notes=input.notes.map((x:unknown)=>{if(!isObj(x)||typeof x.id!=='string'||!/^[A-Za-z0-9_-]{1,96}$/.test(x.id)||typeof x.title!=='string'||x.title.length>290||typeof x.body!=='string'||x.body.length>100000||!Array.isArray(x.links)||x.links.some(l=>typeof l!=='string'))return fail('LEGACY_INVALID','旧笔记标识、文本或链接格式错误。');return {id:x.id,title:x.title||'旧笔记',text:x.body,links:x.links as string[],source:typeof x.source==='string'?x.source:'',view:isObj(x.view)?x.view:undefined}});
 if(new Set(notes.map(n=>n.id)).size!==notes.length)fail('LEGACY_INVALID','旧文件内有重复标识。');
 const boxes=input.boxes.map((b:unknown)=>{if(!isObj(b)||typeof b.id!=='string'||!Number.isFinite(b.x)||!Number.isFinite(b.y)||typeof b.title!=='string')return fail('LEGACY_INVALID','旧画布节点格式错误。');if(b.links!==undefined&&(!Array.isArray(b.links)||b.links.some((v:unknown)=>typeof v!=='string')))return fail('LEGACY_INVALID','旧画布分支格式错误。');return {id:b.id,title:b.title,x:b.x,y:b.y,links:(b.links??[]) as string[],...(typeof b.noteId==='string'?{noteId:b.noteId}:{})}});
 const sha256=createHash('sha256').update(JSON.stringify({notes,boxes})).digest('hex');
 return {notes,boxes,sha256,counts:{notes:notes.length,boxes:boxes.length,unboundViews:notes.filter(n=>n.view).length},warning:'旧 JSON 不是完整项目包，没有历史数据版本；来源仅作未绑定记录，不能据此签认。'};
}
export function importLegacy(db:DatabaseSync,pid:string,input:unknown){
 if(!isObj(input)||typeof input.digest!=='string'||typeof input.operationId!=='string'||!/^[A-Za-z0-9-]{8,80}$/.test(input.operationId))fail('LEGACY_INVALID','先预览文件并提供匹配摘要。');
 const data=legacyPreview(input.document);if(data.sha256!==input.digest)fail('PREVIEW_CHANGED','文件与预览不符，请重新预览。',409);
 const repo=new StudioRepo(db);repo.check(pid,true);const op=input.operationId;
 return withTransaction(db,()=>{
  const existing=db.prepare('SELECT digest,result FROM r3_legacy_imports WHERE project_id=? AND operation_id=?').get(pid,op);
  if(existing){if(existing.digest!==data.sha256)fail('REPLAY_MISMATCH','此操作号已导入别的文件。',409);return JSON.parse(String(existing.result)) as Record<string,unknown>}
  const ids=new Map<string,string>(data.notes.map(n=>[n.id,randomUUID()]));for(const n of data.notes){repo.save(pid,ids.get(n.id)!,{kind:'note',title:n.title,expectedRevision:0,operationId:randomUUID(),body:{text:n.text,source:n.source,legacy:{id:n.id,view:n.view??null},binding:n.view?'unverified-legacy-view':'none'},refs:[]})}
  for(const n of data.notes){const links=[...new Set(n.links)].filter(l=>ids.has(l)).map(l=>({relation:'related',toId:ids.get(l),toRevision:1}));if(links.length){const cur=repo.get(pid,ids.get(n.id)!);repo.save(pid,cur.id,{kind:'note',title:cur.title,expectedRevision:1,operationId:randomUUID(),body:cur.body,refs:links})}}
  let canvasId:string|null=null;if(data.boxes.length){canvasId=randomUUID();const boxes=data.boxes.map(b=>({...b,noteId:b.noteId?ids.get(b.noteId)??null:null}));repo.save(pid,canvasId,{kind:'canvas',title:'导入的旧画布',expectedRevision:0,operationId:randomUUID(),body:{format:'legacy-v22',boxes},refs:[...new Set(boxes.map(b=>b.noteId).filter((x):x is string=>!!x))].map(x=>({relation:'contains-note',toId:x,toRevision:repo.get(pid,x).revision}))})}
  const result={counts:data.counts,mapping:Object.fromEntries(ids),canvasId,unbound:true};db.prepare('INSERT INTO r3_legacy_imports VALUES(?,?,?,?)').run(pid,op,data.sha256,JSON.stringify(result));return result;
 });
}
