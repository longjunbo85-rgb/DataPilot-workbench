import {fail,type Ref} from '../r3-store/repository.js';
type D=Record<string,unknown>;type Target={kind:string,title:string,revision:number,body:D};
const only=(o:D,keys:string[])=>Object.keys(o).every(k=>keys.includes(k));
const reject=(why:string):never=>fail('BAD_LEARNING_BODY',why,422);
const obj=(v:unknown):D=>v!==null&&typeof v==='object'&&!Array.isArray(v)?v as D:reject('编辑内容结构无效。');
const arr=(v:unknown,max:number):unknown[]=>Array.isArray(v)&&v.length<=max?v:reject('内容列表无效或超过上限。');
const text=(v:unknown,max:number)=>typeof v==='string'&&v.length<=max;
const okId=(v:unknown)=>typeof v==='string'&&/^[A-Za-z0-9_.:-]{1,96}$/.test(v);
const finite=(n:unknown)=>typeof n==='number'&&Number.isFinite(n)&&n>=0&&n<=5000;
const num=(v:unknown)=>typeof v==='number'&&Number.isFinite(v)?String(v):typeof v==='string'&&/^-?\d+(?:\.\d+)?%?$/.test(v.trim())?v.trim():'—';
const key=(r:D)=>JSON.stringify([r.relation,r.toId,r.toRevision,r.assetId,r.versionId,r.fieldId,r.partId,r.sourceRow]);
export function validateLearning(kind:string,b:D,checked:Ref[],getObject:(id:string,revision:number)=>Target){
 if(kind==='note'||kind==='material'){
  if(!('chapters' in b)){const base=['text','source','legacy','binding','folder','tags','status','candidate'];const legacyVerified=b.binding==='verified-version'&&b.legacy&&typeof b.legacy==='object';if(legacyVerified){if(!okId(b.assetId)||!okId(b.versionId)||!checked.some(r=>'assetId' in r&&r.assetId===b.assetId&&r.versionId===b.versionId&&r.relation==='derived-from')||!text(b.groupFieldId,256)||!text(b.valueFieldId,256)||b.filterFieldId!=null&&!text(b.filterFieldId,256))reject('历史分析未能绑定到经核对的源表版本。');base.push('assetId','versionId','groupFieldId','valueFieldId','filterFieldId')}if(b.tags!==undefined&&(!Array.isArray(b.tags)||b.tags.length>128||b.tags.some(t=>!text(t,256)))||b.folder!==undefined&&!text(b.folder,512)||b.status!==undefined&&!['archived','active'].includes(String(b.status))||b.candidate!==undefined&&typeof b.candidate!=='boolean')reject('纯文本笔记元数据无效。');if(!text(b.text,1000000)||!only(b,base))reject('纯文本笔记结构不受支持。');return;}const chapters=arr(b.chapters,1000).map(obj);
  if(!chapters.length||new Set(chapters.map(x=>x.id)).size!==chapters.length||chapters.some(x=>!okId(x.id)||!text(x.heading,1024)||!text(x.text,1000000))||!text(b.folder,512)||arr(b.tags,128).some(t=>!text(t,256))||!['archived','active'].includes(String(b.status))||('candidate'in b&&typeof b.candidate!=='boolean'))reject('章节、目录、标签或归档状态无效。');return
 }
 if(kind!=='report'&&kind!=='canvas')return;
 const supplied=new Set(checked.map(r=>key(r as D))),used=new Set<string>();function use(v:unknown){const r=obj(v),k=key(r);if(!supplied.has(k))reject('内嵌来源与项目版本引用不匹配。');used.add(k);return r}
 if(kind==='canvas'){
  if(!('nodes'in b)&&!('edges'in b)){if(b.format!=='legacy-v22'||!only(b,['format','boxes']))reject('画布需要节点和分支。');const ids=new Set<string>();for(const raw of arr(b.boxes,1200)){const n=obj(raw);if(!okId(n.id)||ids.has(String(n.id))||!text(n.title,1024)||!finite(n.x)||!finite(n.y))reject('旧画布节点无效。');ids.add(String(n.id));if(n.noteId&&!checked.some(r=>'toId' in r&&r.toId===n.noteId))reject('旧画布资料链接缺失。')}return;}
  const ns=arr(b.nodes,1000).map(obj),es=arr(b.edges,4096).map(obj),ids=new Set(ns.map(n=>n.id));
  if(ids.size!==ns.length||new Set(es.map(e=>e.id)).size!==es.length)reject('节点或分支标识重复。');
  for(const n of ns){if(!okId(n.id)||!text(n.title,1024)||!['start','step','decision','source','conclusion','end'].includes(String(n.kind))||!finite(n.x)||!finite(n.y))reject('节点类型、标题或坐标无效。');arr(n.refs,128).forEach(use)}
  for(const e of es){if(!okId(e.id)||!ids.has(e.from)||!ids.has(e.to)||!text(e.label,512))reject('分支端点或名称无效。')}
 }else{
  if(!('blocks'in b))reject('报告必须包含版本化的段落。');
  const blocks=arr(b.blocks,512).map(obj);if(new Set(blocks.map(x=>x.id)).size!==blocks.length||!['class','survey','activity','audit'].includes(String(b.template))||!['draft','final'].includes(String(b.status)))reject('报告模板、修订状态或段落标识无效。');
  if(b.createdFrom){const r=use(b.createdFrom);if(!r.toId||getObject(String(r.toId),Number(r.toRevision)).kind!=='report')reject('修订起点必须是同项目中的报告版本。')}
  for(const x of blocks){
   if(!okId(x.id)||!['text','chart','table','note','flow','image','annotation'].includes(String(x.type))||!text(x.heading,1024)||!text(x.text,500000))reject('段落类型或文字无效。');
   if(x.image!==undefined&&(typeof x.image!=='string'||x.image.length>200000||!/^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(x.image)))reject('只允许已转换的本机 PNG 插图。');
   if(!x.source&&!x.snapshot)continue;if(!x.source||!x.snapshot)reject('来源和冻结快照必须成对。');
   const r=use(x.source),s=obj(x.snapshot);if(!r.toId)reject('报告引用必须指向已保存的项目成果。');
   const t=getObject(String(r.toId),Number(r.toRevision));const shared=['kind','revision','title'];const allowed=t.kind==='run'?[...shared,'aggregate','scope','valid','unit','groups','definitionId','assetId','versionId','metric']:t.kind==='canvas'?[...shared,'steps']:[...shared,'excerpt'];if(!only(s,allowed))reject('快照包含不属于该来源的字段。');if(s.revision!==t.revision||s.title!==t.title||s.kind!==t.kind)reject('快照与引用的对象、标题或修订不一致。');
   if(t.kind==='run'){const res=obj(t.body.result),total=obj(res.total),want=arr(res.groups??[],5000).map(obj),actual=arr(s.groups,5000).map(obj);
    if(s.aggregate!==num(total.value)||s.scope!==res.filteredRows||s.valid!==(total.valid??res.usedRows)||String(s.metric??'')!==String(res.metric??'')||String(s.unit??'')!==String(res.unit??'')||s.assetId!==String(t.body.assetId??'')||s.versionId!==String(t.body.versionId??'')||s.definitionId!==String(t.body.definitionId??'')||actual.length!==want.length||actual.some((g,i)=>g.name!==String(want[i]!.label??'')||g.value!==num(want[i]!.value)))reject('报告汇总与固定运行不一致。');
   }else if(t.kind==='note'||t.kind==='material'){const excerpt=(Array.isArray(t.body.chapters)?arr(t.body.chapters,1000).map(obj).map(c=>String(c.heading??'')+'\n'+String(c.text??'')).join('\n\n'):String(t.body.text??t.body.body??'')).slice(0,12000);if(s.excerpt!==excerpt)reject('资料摘录与冻结版本不一致。')}
   else if(t.kind==='canvas'){const expected=arr(t.body.nodes??(t.body.format==='legacy-v22'?t.body.boxes:[])??[],1200).map(obj).map(n=>String(n.title??''));if(JSON.stringify(s.steps)!==JSON.stringify(expected))reject('流程步骤与冻结版本不一致。')}else reject('不能作为报告冻结来源的对象类型。')
  }
 }
 if([...supplied].some(k=>!used.has(k)))reject('保存引用中包含正文没有使用的来源。')
}
