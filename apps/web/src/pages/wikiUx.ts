import type {ProjectSearchRef} from '@datapilot/contracts';

export const wikiSections=['overview','assets','relationships','metrics','history'] as const;
export type UiWikiSection=typeof wikiSections[number];
export const wikiLabels:Record<UiWikiSection,string>={overview:'项目概览',assets:'资产字典',relationships:'表间关系',metrics:'指标说明',history:'问题与历史'};
export function wikiSection(v:string|null):UiWikiSection {
  return wikiSections.find(x=>x===v)??'overview';
}
export const wikiUrl=(base:string)=>base+'/knowledge/wiki';
export const wikiPageUrl=(base:string,section:UiWikiSection='overview')=>base+'/knowledge?view=wiki&section='+section;
export const h64=/^[0-9a-f]{64}$/;
export const uuid=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
export const refKey=(r:ProjectSearchRef):string=>{
  if(r.type==='metric')return [r.type,r.kind,r.definitionId,r.revision,r.definitionHash,r.receiptId,r.fingerprint].join(':');
  if(r.type==='document')return [r.type,r.id,r.revision,r.sha256,r.fromLine,r.toLine].join(':');
  if(r.type==='history')return [r.type,r.projectId,r.id,r.definitionHash,r.receiptId,r.fingerprint].join(':');
  return [r.type,r.id,r.fingerprint].join(':');
};
export function refLabel(r:ProjectSearchRef):string{
  if(r.type==='document')return '文档 v'+r.revision+' · 第 '+r.fromLine+(r.toLine!==r.fromLine?'–'+r.toLine:'')+' 行';
  if(r.type==='metric')return (r.kind==='group'?'单表分组':r.kind==='pair'?'双表主从':r.kind==='ratio'?'双表回款率':'三表回款')+
    (r.receiptId?' · 回执 '+r.receiptId.slice(0,8):' · 口径 '+r.definitionId.slice(0,8));
  if(r.type==='history')return '迁入历史 · '+r.id.slice(0,8);
  return (r.type==='field'?'字段签认':'表间关系')+' · '+r.id.slice(0,8);
}
export function impactPath(base:string,ref?:ProjectSearchRef){
  const params=new URLSearchParams({view:'impact'});
  if(ref?.type==='metric'){
    params.set('kind',ref.kind);params.set('definitionId',ref.definitionId);params.set('definitionHash',ref.definitionHash);
    params.set('revision',ref.revision===null?'fixed':String(ref.revision));
    if(ref.receiptId&&ref.fingerprint){params.set('receiptId',ref.receiptId);params.set('fingerprint',ref.fingerprint);}
  }
  if(ref?.type==='history'){
    if(!base.endsWith('/'+ref.projectId))return base+'/knowledge?view=impact';
    params.set('kind','history');params.set('historyId',ref.id);params.set('definitionHash',ref.definitionHash);
    if(ref.receiptId&&ref.fingerprint){params.set('receiptId',ref.receiptId);params.set('fingerprint',ref.fingerprint);}
  }
  return base+'/knowledge?'+params;
}
