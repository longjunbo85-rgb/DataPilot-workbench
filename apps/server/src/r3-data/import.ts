import {createHash,randomUUID} from 'node:crypto';
import {lstatSync,readFileSync,realpathSync} from 'node:fs';
import {relative,isAbsolute} from 'node:path';
import {decodeText,inferFieldType,parseCsv,readXlsxSheet,sniffDelimiter,stableKeyFor,xlsxSheets} from '@datapilot/ingest';
import type {IngestGroup,FieldLogicalType} from '@datapilot/contracts';
import type {AssetService} from '../modules/assets/service.js';
import type {AssetRepository} from '../modules/assets/repository.js';
import type {AssetStorage} from '../modules/assets/storage.js';
import {AppError} from '../errors.js';
import {LOCAL_ACTOR_ID} from '../constants.js';
export const fail=(m:string,s=422):never=>{throw new AppError(s,'VALIDATION_FAILED',m);};
const bytes=3*1024*1024,ttl=15*60*1000;
export const hash=(s:string|Buffer)=>createHash('sha256').update(s).digest('hex');
type FileIn={name:string,data:string};
type FileInMem={name:string,b:Buffer,h:string,ext:'csv'|'xlsx'};
type Sheet={fid:number;sheet:string|null;name:string;header:string[];count:number;sample:string[][];types:string[];hash:string;duplicate:boolean};
type Select={fid:number;sheet:string|null;mapping:string[]};
type Draft={pid:string;id:string;until:number;files:FileInMem[];sheets:Sheet[]};
export type Confirmation={id:string;title:string;chosen:Select[];assetId?:string;baseVersion?:string;allowDuplicate?:boolean};
export function importer(a:AssetService,repo:AssetRepository,storage:AssetStorage){
 const drafts=new Map<string,Draft>();
 const prune=()=>{for(const [id,d] of drafts)if(d.until<=Date.now())drafts.delete(id);};
 function preview(pid:string,raw:FileIn[]){prune();if(drafts.size>=12)fail('暂存预览已满，请取消其他预览或稍后重试。',429);
 if(!Array.isArray(raw)||!raw.length||raw.length>12)fail('请选择 1 至 12 份本地文件');
 const files:FileInMem[]=[],sheets:Sheet[]=[];let total=0;
 for(const [fid,it] of raw.entries()){if(!it||typeof it.name!=='string'||it.name.length>140||!it.name.trim()||/[\\/:*?"<>|\x00-\x1f]/.test(it.name)||!/\.(csv|xlsx)$/i.test(it.name)||typeof it.data!=='string'||!it.data||it.data.length>4*bytes/3+4||!/^[A-Za-z0-9+/]*={0,2}$/.test(it.data))fail('只接受本地 CSV、XLSX 或粘贴的表格；每个文件最大 3 MiB');
 const b=Buffer.from(it.data,'base64');total+=b.length;if(!b.length||b.length>bytes||total>8*bytes)fail('超出学习模式大小范围，请在专业版导入。',413);
 if(files.some(f=>f.name===it.name))fail('文件名重复，请重命名后合并');const ext=/\.csv$/i.test(it.name)?'csv':'xlsx',h=hash(b);files.push({name:it.name,b,h,ext});
 const add=(sheet:string|null,head:string[],body:string[][],physical:number[],truncated:boolean)=>{const header=head.map(h=>h.trim());if(!header.length||header.length>60||header.some(k=>!k||k.length>120)||new Set(header).size!==header.length)fail('表头须唯一且完整（最多 60 列），请更正或转专业版。');
 const data=body.filter(r=>r.some(c=>c.trim()));if(truncated||data.length>5000)fail('学习模式每表最多 5000 行，不会截取前一部分。',413);
 const bad=body.findIndex(r=>r.some(c=>c.trim())&&r.length!==header.length);if(bad>=0)fail(it.name+(sheet?' / '+sheet:'')+'：物理行 '+physical[bad]+' 有 '+body[bad]!.length+' 列，表头有 '+header.length+' 列，未导入。');const sample=data.slice(0,10);const duplicate=!!repo.findObject(pid,h)||files.slice(0,-1).some(x=>x.h===h);
 sheets.push({fid,sheet,name:it.name,header,count:data.length,sample,types:header.map((_,i)=>inferFieldType(data.slice(0,100).map(r=>r[i]??'')).type),hash:h,duplicate});};
 try{if(ext==='csv'){const t=decodeText(b).text,p=parseCsv(t,{delimiter:sniffDelimiter(t),maxRecords:5001,skipBlankDataRecords:true});if(p.structuralError)fail('CSV 格式错误：'+p.structuralError);add(null,p.records[0]?.cells??[],p.records.slice(1).map(r=>r.cells),p.records.slice(1).map(r=>r.line),p.truncated);}
 else{const visible=xlsxSheets(b).filter(s=>!s.hidden);if(!visible.length)fail('工作簿没有可见工作表');for(const s of visible){const sh=readXlsxSheet(b,s.name,undefined,5000),heads=sh.rows[0]?.cells??[];add(s.name,heads,sh.rows.slice(1).map(r=>{const cells=r.cells.slice();while(cells.length<heads.length)cells.push('');return cells;}),sh.rows.slice(1).map(r=>r.rowNumber),sh.truncated);}}}catch(e){if(e instanceof AppError)throw e;fail(it.name+'：无法解析原文件，请检查编码、文件格式及工作簿内容；未创建资产。',422);}}
 const d={pid,id:randomUUID(),until:Date.now()+ttl,files,sheets};drafts.set(d.id,d);return {id:d.id,expiresAt:new Date(d.until).toISOString(),sheets};}
 function cancel(pid:string,id:string){if(drafts.get(id)?.pid===pid)drafts.delete(id);return {cancelled:true};}
 function confirm(pid:string,q:Confirmation){if(!q||typeof q.id!=='string'||!Array.isArray(q.chosen))fail('确认参数不完整');const sig=hash(JSON.stringify([q.title,q.assetId??null,q.baseVersion??null,q.chosen,!!q.allowDuplicate]));
 const old=repo.findBatch(pid,q.id);if(old){if(JSON.parse(old.request).r3Signature!==sig)fail('同一预览已用其他条件提交，请重新预览。',409);return a.completedReceipt(pid,q.id);}
 prune();const d=drafts.get(q.id);if(!d||d.pid!==pid)return fail('预览已取消、过期或服务已重启，请重新选择文件。',410);
 if(typeof q.title!=='string'||!q.title.trim()||q.title.length>75||/[\u0000-\u001f]/.test(q.title))fail('请输入有效表名');if(!q.chosen.length)fail('至少选择一个可见工作表');
 const sources:{f:FileInMem;sheet:string|null;header:string[];mapping:string[];count:number}[]=[];
 for(const c of q.chosen){const s=d.sheets.find(x=>x.fid===c.fid&&x.sheet===c.sheet);if(!s||!Array.isArray(c.mapping)||c.mapping.length!==s.header.length||c.mapping.some(k=>typeof k!=='string'||!k.trim()||k.length>120)||new Set(c.mapping).size!==c.mapping.length)return fail('映射须覆盖全部列，且不能重名。');
 if(s.duplicate&&!q.allowDuplicate)fail('已发现同内容文件，请明确确认另存或取消。',409);
 sources.push({f:d.files[c.fid]!,sheet:s.sheet,header:s.header,mapping:c.mapping,count:s.count});}
 const names=sources[0]!.mapping;const same=(arr:string[])=>arr.length===names.length&&names.every(n=>arr.includes(n));
 if(!sources.every(s=>same(s.mapping))||new Set(names.map(stableKeyFor)).size!==names.length)fail('多表映射须一一对应；规范化后不能重名。');
 if(q.assetId){const target=a.getAsset(pid,q.assetId);if(!target.activeVersion||q.baseVersion!==target.activeVersionId||!same(target.fields.map(f=>f.name)))fail('目标版本或字段已变化，重新选择目标并确认映射。',409);
 const v=target.activeVersion!;if(!v.version.sourceBatchId||v.parts.some(p=>p.rejectedRows)||!v.profileCoverage.fullScan)fail('该版本不是可完整重放的原始导入版本，请另存新表，防止恢复已清理行。');
 const batch=repo.findBatch(pid,v.version.sourceBatchId!);const priorByPart=batch?JSON.parse(batch.request).r3Mappings??{}:{};
 for(const p of [...v.parts].sort((x,y)=>y.ordinal-x.ordinal)){const ext=p.format;if(ext!=='csv'&&ext!=='xlsx')fail('原始文件格式不支持');if(p.sizeBytes>bytes)fail('历史输入超出学习模式上限，请转专业版。');
 const dir=a.assetDirectory(pid),path=storage.resolve(dir,storage.originalRelativePath(p.sha256,ext)),delta=relative(realpathSync(storage.projectRoot(dir)),realpathSync(path));
 if(!delta||delta.startsWith('..')||isAbsolute(delta)||lstatSync(path).isSymbolicLink())fail('历史原件路径不安全');
 const b=readFileSync(path);if(hash(b)!==p.sha256)fail('原始文件校验失败，未修改版本');const original=p.sourceName.replace(p.sheetName?' · '+p.sheetName:'\0',''),header=a.quickCheckHeader(pid,p.sha256,ext,p.sheetName);
 if(!header)fail('无法核实历史表头');const mapping=priorByPart[p.sha256+'#'+(p.sheetName??'')] as string[]|undefined;
 const m=mapping??header!;if(!same(m))fail('历史字段映射无法复原，不自动猜测。');sources.unshift({f:{name:original,b,h:p.sha256,ext},sheet:p.sheetName,header:header!,mapping:m,count:p.acceptedRows});}}
 const detectedUnit=(name:string)=>{const token=name.match(/[（(]\s*(?:单位\s*[:：]?\s*)?(万元|亿元|千元|人民币元|元|分|美元|USD|CNY|分钟|小时|秒|天|千克|公斤|kg|吨|%|％)\s*[)）]/i)?.[1]??name.match(/(?:[\/／_]\s*)(万元|亿元|千元|元|美元|分钟|小时|千克|吨|%)$/)?.[1];if(!token)return '';return ({CNY:'元','人民币元':'元',USD:'美元','公斤':'千克',kg:'千克','％':'%'} as Record<string,string>)[token]??token;};
 for(const name of names){const found=new Set([detectedUnit(name),...sources.map(s=>detectedUnit(s.header[s.mapping.indexOf(name)]??''))].filter(Boolean));if(found.size>1)fail('字段「'+name+'」的输入单位冲突（'+[...found].join(' / ')+'），请显式换算后再新建版本，不能仅改名。');}
 const partKey=(s:typeof sources[number])=>s.f.h+'#'+(s.sheet??'');
 if(new Set(sources.map(partKey)).size!==sources.length)fail('合并包含同一原文件和工作表两次，不能重复累计。',409);
 if(sources.reduce((n,s)=>n+s.count,0)>5000||sources.length>40)fail('合并后超过学习模式上限，请转专业版。',413);
 const srcName='R3 学习空间 · 用户导入';const src=q.assetId?a.getAsset(pid,q.assetId).sourceId:(a.listDataSources(pid).find(s=>s.name===srcName)?.id??a.createDataSource(pid,{name:srcName},LOCAL_ACTOR_ID).id);
 const batch=a.startBatch(pid,src,{id:d.id,request:{r3Signature:sig,r3Mappings:Object.fromEntries(sources.map(s=>[partKey(s),s.mapping]))}});
 try{const seen=new Set<string>();for(const s of sources){if(seen.has(s.f.h))continue;seen.add(s.f.h);a.uploadFile(pid,batch.id,{name:s.f.name,relativePath:s.f.h.slice(0,10)+'/'+s.f.name,buffer:s.f.b});}
 const ready=a.getBatch(pid,batch.id);const pairs=sources.map(s=>({s,f:ready.files.find(f=>f.sha256===s.f.h&&f.sheetName===s.sheet)!}));if(pairs.some(x=>!x.f))fail('原件与选定工作表不一致');
 const group=ready.groups[0];if(!group)fail('无法构造表格');const fields=names.map(name=>{const key=stableKeyFor(name);const sample=pairs.flatMap(({s})=>{const idx=s.mapping.indexOf(name);return d.sheets.find(x=>x.hash===s.f.h&&x.sheet===s.sheet)?.sample.map(r=>r[idx]??'')??[]});
 const t=inferFieldType(sample);return {stableKey:key,name,sourceColumns:Object.fromEntries(pairs.map(({s,f})=>[f.id,s.header[s.mapping.indexOf(name)]!])),logicalType:t.type as FieldLogicalType,nullable:true,evidence:t.evidence};});
 const g:IngestGroup={...group!,fields,header:names,tableName:q.title.trim(),fileIds:pairs.map(x=>x.f.id),mode:'row_parts',confidence:'high',completeness:'complete',declaredParts:null,missingParts:[],issues:[],duplicateFileIds:[],conflictFileIds:[],targetAssetId:q.assetId??null,supported:true};
 repo.replaceGroups(batch.id,pid,[g]);const result=a.commitBatch(pid,batch.id,[],LOCAL_ACTOR_ID,[g.id]);drafts.delete(d.id);return result;
 }catch(e){try{a.cancelBatch(pid,batch.id,LOCAL_ACTOR_ID)}catch{}throw e;}}
 return {preview,cancel,confirm};}
