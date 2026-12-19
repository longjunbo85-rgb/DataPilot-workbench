// Portable v1 is an explicit local filesystem binding, never an environment or config fallback.
import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export const portableMarker='.portable-data-v1';
export const portableLayout='explicit-data-v1';
export const portableLock='.instance.sqlite';
const knownMarkers=[portableMarker,'.isolated-v1','.ready-v1'];
const id=/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const stop=message=>{throw new Error(message);};

export function directPortable(file,isDirectory){
  const found=lstatSync(file);
  if(found.isSymbolicLink()||(isDirectory?!found.isDirectory():!found.isFile()||found.nlink!==1)||
    path.relative(file,realpathSync.native(file))!=='')stop('只接受普通本地文件夹和文件；不接受链接、设备或非规范路径。');
  return found;
}
const exists=file=>lstatSync(file,{throwIfNoEntry:false})!==undefined;
export function below(parent,child){
  const rel=path.relative(parent,child);
  return rel===''||(!path.isAbsolute(rel)&&rel!=='..'&&!rel.startsWith('..'+path.sep));
}
function requireSplit(a,b){
  if(below(a,b)||below(b,a))stop('程序目录、独立数据目录和其他输入/输出必须分开，不能相同或互相包含。');
}
export function asPortablePath(raw){
  if(typeof raw!=='string'||raw.length>230)stop('请输入一个短一些的本机绝对路径。');
  const text=raw.replace(/^"([^"]+)"$/u,'$1');
  if(!/^[A-Za-z]:[\\/]/.test(text))stop('请输入带盘符的本机绝对路径，不接受相对路径、盘符相对路径或共享目录。');
  const pieces=text.slice(3).split(/[\\/]/);
  if(!pieces.length||pieces.some(x=>!x||x.trim()!==x||/[.:]$/u.test(x)||
    /[<>:"|?*\x00-\x1f]/u.test(x)||/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(x)))
    stop('请使用独立的普通文件夹，不接受磁盘根目录、保留名称、末尾句点或多余的路径分隔。');
  return path.resolve(text);
}
export function portableMark(root){
  const marker=path.join(root,portableMarker);
  if(!exists(marker))stop('不是打开过的独立数据目录；不会接管现有文件夹、旧工作区或单独的数据库。');
  if(directPortable(marker,false).size>512)stop('独立数据目录的标记不完整。');
  let meta;
  try{meta=JSON.parse(readFileSync(marker,'utf8'));}catch{stop('独立数据目录的标记损坏。');}
  if(!meta||meta.format!==portableLayout||!id.test(meta.id)||Object.keys(meta).length!==2)
    stop('独立数据目录标记不匹配。');
  return meta;
}
function ensureNotNestedInData(root){
  let dir=path.dirname(root);
  while(dir!==path.dirname(dir)){
    if(knownMarkers.some(f=>exists(path.join(dir,f)))||exists(path.join(dir,'db','datapilot.db')))
      stop('不能在已有工作区内部再建或打开独立数据目录。');
    dir=path.dirname(dir);
  }
}
export function planPortable(program,mode,raw){
  const dir=asPortablePath(raw);
  if(process.platform!=='win32')stop('独立数据目录启动只支持 Windows。');
  directPortable(program,true);
  requireSplit(program,dir);
  directPortable(path.dirname(dir),true);
  ensureNotNestedInData(dir);
  if(mode==='new'){
    if(exists(dir))stop('新建目标必须是尚不存在的文件夹，不会写入已有目录。');
    return {dir,id:null};
  }
  if(mode!=='open')stop('请选择新建或打开独立数据目录。');
  if(!exists(dir))stop('选定目录不存在；不会自动创建或改用默认目录。');
  directPortable(dir,true);
  const meta=portableMark(dir);
  const dbDir=path.join(dir,'db');
  directPortable(dbDir,true);
  if(directPortable(path.join(dbDir,'datapilot.db'),false).size===0)stop('独立数据目录的数据库缺失或为空。');
  directPortable(path.join(dir,portableLock),false);
  return {dir,id:meta.id};
}
export function preparePortableRecovery(program,source,destination){
  const {dir}=planPortable(program,'new',destination);
  requireSplit(program,source);
  requireSplit(source,dir);
  return dir;
}
export function makePortableDir(program,dir){
  const fresh=planPortable(program,'new',dir);
  mkdirSync(fresh.dir);
  directPortable(fresh.dir,true);
}
/** Called only after a known-new workspace has been initialized successfully. */
export function establishPortable(root){
  directPortable(root,true);
  directPortable(path.join(root,portableLock),false);
  const store=path.join(root,'db');
  directPortable(store,true);
  if(!directPortable(path.join(store,'datapilot.db'),false).size)stop('未完成初始化，不写入就绪标记。');
  const status={format:portableLayout,id:randomUUID()};
  writeFileSync(path.join(root,portableMarker),JSON.stringify(status)+'\n',{flag:'wx'});
  return status;
}

