import type {AssetPreviewPage,PhysicalPartSummary} from '@datapilot/contracts';
export interface SourceCoord {file:string;sheet:string|null;physicalRow:number}
type Part=Pick<PhysicalPartSummary,'ordinal'|'sourceName'|'sheetName'|'acceptedRows'>;
export function choosePart(parts:Part[],c:SourceCoord){
 if(typeof c.file!=='string'||!c.file||!(c.sheet===null||typeof c.sheet==='string')||!Number.isSafeInteger(c.physicalRow)||c.physicalRow<1)return null;
 const candidates=parts.filter(p=>{if((p.sheetName??null)!==c.sheet)return false;
 const suffix=c.sheet?' · '+c.sheet:null;const source=suffix&&p.sourceName.endsWith(suffix)?p.sourceName.slice(0,-suffix.length):p.sourceName;
 return source===c.file||p.sourceName===c.file});
 if(candidates.length!==1)return null;const p=candidates[0]!;
 const prior=parts.filter(v=>v.ordinal<p.ordinal).reduce((n,x)=>n+x.acceptedRows,0);
 return {ordinal:p.ordinal,guess:prior+Math.min(Math.max(0,p.acceptedRows-1),Math.max(0,c.physicalRow-2))}
}
const width=20,limit=5000;
type Position=Pick<AssetPreviewPage['items'][number],'partOrdinal'|'sourceRow'>;
const compare=(a:Position,b:Position)=>a.partOrdinal-b.partOrdinal||a.sourceRow-b.sourceRow;
export async function locatePage(fetchAt:(offset:number)=>Promise<AssetPreviewPage>,part:number,row:number,guess:number,signal:AbortSignal){
 const target={partOrdinal:part,sourceRow:row};let total:number|null=null;
 const seen=new Map<number,AssetPreviewPage>();let first:AssetPreviewPage|null=null;
 async function get(ix:number){signal.throwIfAborted();let got=seen.get(ix);if(got)return got;
 if(seen.size>=9)throw Error('已达到回查页数上限，不推测原始行。');
 got=await fetchAt(ix*width);signal.throwIfAborted();
 if(!Number.isSafeInteger(got.total)||got.total<0||got.offset!==ix*width||got.limit!==width||got.items.length!==Math.min(width,Math.max(0,got.total-got.offset))||total!==null&&got.total!==total)throw Error('锁定版本的分页边界不一致，不推测来源。');
 for(const [i,x] of got.items.entries()){if(!Number.isSafeInteger(x.sourceRow)||!Number.isSafeInteger(x.partOrdinal)||x.sourceRow<1||x.partOrdinal<0||(i>0&&compare(got.items[i-1]!,x)>=0))throw Error('来源坐标不递增或不唯一，不能验证行号。')}
 for(const [k,prior] of seen)if(prior.items.length&&got.items.length&&(k<ix?compare(prior.items.at(-1)!,got.items[0]!)>=0:compare(got.items.at(-1)!,prior.items[0]!)>=0))throw Error('跨页来源顺序不一致，不能验证行号。');
 total=got.total;seen.set(ix,got);return got}
 let index=Math.min(249,Math.max(0,Math.floor(guess/width))),page=await get(index);first=page;
 if(page.total>limit)return {page,found:false,note:'此定位器上限为 5,000 条记录，未做全量定位；仍可浏览所选版本。'};
 let lo=0,hi=Math.ceil(page.total/width)-1;
 while(lo<=hi){
  if(page.items.some(x=>compare(x,target)===0))return {page,found:true,note:''};
  if(!page.items.length||compare(target,page.items[0]!)<0)hi=Math.min(hi,index-1);
  else if(compare(target,page.items.at(-1)!)>0)lo=Math.max(lo,index+1);
  else break;
  if(lo>hi)break;index=Math.floor((lo+hi)/2);page=await get(index)
 }
 return {page:first,found:false,note:'已在定位上限内检查对应范围，未找到完全相同的物理行坐标。'}
}
