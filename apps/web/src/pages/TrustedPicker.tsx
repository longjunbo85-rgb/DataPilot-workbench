import {useState} from 'react';
import type {CatalogItem,CatalogList,MetricDocumentTarget,ProjectImpactSource,ProjectImpactTarget} from '@datapilot/contracts';
import {Button} from '../components/ui/Button';
import {Alert} from '../components/ui/Alert';
import {Skeleton} from '../components/ui/Skeleton';
import {formatDateTime} from '../lib/format';
import {useRead} from './SqlPilotShared';

export const names={group:'单表分组',pair:'双表主从',ratio:'双表回款率',triple:'三表回款',history:'迁入历史'};
const hex=/^[a-f0-9]{64}$/;
const identity=(x:CatalogItem)=>[x.kind,x.id,x.definitionHash].join(':');
export function docTarget(x:CatalogItem):MetricDocumentTarget|null{
  if(x.kind==='history')return null;
  return {kind:x.kind,definitionId:x.id,definitionHash:x.definitionHash,revision:x.revision};
}
export function catalogTarget(x:CatalogItem,forReceipt:boolean):ProjectImpactTarget|null{
  const r=x.latest;
  if(x.kind==='history'){
    const h={kind:'history',origin:'history',historyId:x.id,definitionHash:x.definitionHash} as const;
    return forReceipt&&r?{...h,receiptId:r.id,fingerprint:r.fingerprint}:h;
  }
  if(forReceipt){
    if(!r)return null;
    return {kind:x.kind,origin:'receipt',definitionId:x.id,receiptId:r.id,fingerprint:r.fingerprint};
  }
  return {kind:x.kind,origin:'definition',definitionId:x.id,definitionHash:x.definitionHash,revision:x.revision};
}
export function trustedPath(base:string,pane?:'tools',run?:string){
  return base+'/knowledge?view=trusted'+(pane?'&pane='+pane:'')+(run?'&run='+encodeURIComponent(run):'');
}
export function impactSourcePath(base:string,s:ProjectImpactSource){
  const params=new URLSearchParams({view:'impact',sourceKind:s.kind});
  if(s.kind==='field'){
    params.set('assetId',s.assetId);params.set('versionId',s.versionId);params.set('fieldKey',s.fieldKey);
    if(s.revision)params.set('fieldRevision',String(s.revision));
  }else{
    params.set('sourceId',s.id);
    if(s.kind==='document'){params.set('sourceRevision',String(s.revision));params.set('sourceSha256',s.sha256);}
  }
  return base+'/knowledge?'+params.toString();
}

export function TrustedPicker({base,id,value,change,receipts=false,includeHistory=false,only,disabled=false,label='选择已存口径'}:{
  base:string;id:string;value:CatalogItem|null;change:(p:CatalogItem|null)=>void;receipts?:boolean;includeHistory?:boolean;
  only?:'group'|'pair'|'ratio';disabled?:boolean;label?:string;
}){
  const [cursors,move]=useState<string[]>(['']);
  const [epoch,reload]=useState(0);
  const cursor=cursors.at(-1);
  const url=base+'/metrics/catalog?limit=35'+(only?'&kind='+only:'')+(cursor?'&cursor='+encodeURIComponent(cursor):'');
  const list=useRead<CatalogList>(url,epoch);
  const r=list?.data?.projectId===id?list.data:null;
  const items=r?.items.filter(x=>x.projectId===id&&hex.test(x.definitionHash)&&
    (x.kind!=='history'||includeHistory)&&(!only||x.kind===only&&x.source==='valid')&&(!receipts||!!x.latest))??[];
  function page(next:string[]){change(null);move(next);}
  return <div className="ta-stack ta-picker">
    {!list?<Skeleton lines={2}/>:!r?<Alert tone="warning" title="指标目录暂无可用结果"
      action={<Button size="sm" onClick={()=>{change(null);reload(v=>v+1);}}>重试</Button>}>{list.error}</Alert>:
      <>
        <label className="field"><span className="field-label">{label}</span>
          <select className="input" aria-label={label} disabled={disabled} value={value?identity(value):''}
            onChange={e=>change(items.find(x=>identity(x)===e.target.value)??null)}>
            <option value="">{items.length?'请明确选择一个项目记录':'本批没有合适记录'}</option>
            {items.map(x=><option value={identity(x)} key={identity(x)}>{names[x.kind]} · {x.name}
              {' · '+(receipts&&x.latest?formatDateTime(x.latest.createdAt):'指纹 '+x.definitionHash.slice(0,8))}
            </option>)}
          </select>
        </label>
        {value&&<p className="ta-note">{receipts&&value.latest?
          '最近原回执 '+value.latest.id.slice(0,8)+' · 核验指纹 '+value.latest.fingerprint.slice(0,12):
          '定义指纹 '+value.definitionHash.slice(0,12)}{value.source!=='valid'?' · 当前来源尚待核对':''}</p>}
        {(cursors.length>1||r.nextCursor)&&<div className="ta-row">
          <Button size="sm" disabled={disabled||cursors.length<=1} onClick={()=>page(cursors.slice(0,-1))}>上一批指标</Button>
          <Button size="sm" disabled={disabled||!r.nextCursor} onClick={()=>{if(r.nextCursor)page([...cursors,r.nextCursor]);}}>下一批指标</Button>
        </div>}
      </>}
  </div>;
}
