// New synthetic workspaces only. This creates native three-table registry receipts, not mock analysis data.
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFileSync} from 'node:fs';
import path from 'node:path';

const fields={hosts:['col_subject_id'],contracts:['col_contract_id','col_subject_id','col_amount','col_start_day'],
  receipts:['col_receipt_id','col_contract_id','col_amount','col_paid_day']};
export async function tripleSeed(api,root,{omit=null}={}){
  const p=(await api('/api/v1/projects',{name:'合成 · 三表累计回款 '+randomUUID().slice(0,8)},201)).id;
  const project='/api/v1/projects/'+p,metrics=project+'/metrics/',verify=metrics+'verify',registry=metrics+'definitions';
  const src=await api(project+'/data-sources',{name:'合成 A03 签认样例'});
  const assets={};
  async function sign(asset,key,unit=(key==='col_amount'?'元':''),rev=0){
    const ref={assetId:asset.assetId,assetVersionId:asset.versionId,fieldKey:key};
    const out=await api(project+'/knowledge/candidates',{...ref,expectedRevision:rev,definition:'合成回款口径 '+key,
      unit,sourceRef:'合成课堂依据 '+rev});
    return api(project+'/knowledge/decisions',{...ref,expectedRevision:rev+1,candidateId:out.candidates.at(-1).id,reason:'独立样例确认'});
  }
  for(const [table,keys] of Object.entries(fields)){
    const batch=project+'/ingest/batches/'+(await api(project+'/ingest/batches',{sourceId:src.id})).id;
    const bytes=readFileSync(path.join(root,'fixtures','synthetic','a03-workbench',table+'.csv'));
    await api(batch+'/files?name='+table+'.csv',bytes,201);
    assets[table]=(await api(batch+'/commit',{})).assets[0];
    for(const key of keys)if(omit!==table+'.'+key)await sign(assets[table],key);
  }
  async function relate(a,b,key) {
    const one=assets[a],many=assets[b];
    const rel=await api(project+'/relationships',{leftAssetId:one.assetId,leftVersionId:one.versionId,leftKeys:[key],
      rightAssetId:many.assetId,rightVersionId:many.versionId,rightKeys:[key],cardinality:'1:N'});
    await api(project+'/relationships/'+rel.id+'/confirm',{reason:'独立样例按主键关联'});
    return rel.id;
  }
  const rel=[await relate('hosts','contracts','col_subject_id'),await relate('contracts','receipts','col_contract_id')];
  const query={relationshipIds:rel,contractAmount:'col_amount',contractDate:'col_start_day',receiptId:'col_receipt_id',
    receiptAmount:'col_amount',receiptDate:'col_paid_day',status:'all-effective',from:'2026-06-01',asOf:'2026-06-30',mode:'contract-grain'};
  return {p,project,metrics,verify,registry,query,assets,sign,analysis:metrics+'analysis/triple-repayment'};
}
export async function triplePeriod(api,t,changes={},previous=null,name='三表累计',run=true){
  const query={...t.query,...changes},trial=await api(t.verify,query,200);
  const {definition}=await api(t.registry,{requestId:randomUUID(),query,expectedFingerprint:trial.fingerprint,
    expectedRevision:previous?.revision??0,...(previous?{definitionId:previous.id}:{}),name},201);
  const {receipt}=run?await api(t.registry+'/'+definition.id+'/execute',
    {requestId:randomUUID(),definitionHash:definition.definitionHash,revision:definition.revision},201):{receipt:null};
  if(receipt)assert.deepEqual(receipt.report,trial);
  return {trial,definition,receipt};
}
export function assertA03Triple(x,july=false){
  const from=r=>r.rows.map(v=>[v.subjectId,v.contractCount,v.contractAmount,v.receiptCount,v.receiptAmount,v.ratePct]);
  const expected=[
    ['001',2,'150.00',july?3:2,july?'60.00':'50.00',july?'40.00':'33.33'],
    ['002',0,'0.00',0,'0.00',null],
    ['003',2,'30.00',1,'2.00','6.67']
  ];
  assert.equal(x.status,'matched');assert(x.verified&&x.eligibleForReview);assert.deepEqual(from(x),expected);
  assert.deepEqual(x.rows,x.reference);assert.deepEqual(x.trace,[]);
}
export async function seedTripleAnalysis(api,root,current=true){
  const s=await tripleSeed(api,root);
  const june=await triplePeriod(api,s,{},null,'合成三表累计回款');
  const july=await triplePeriod(api,s,{asOf:'2026-07-31'},june.definition,'合成三表累计回款');
  assert.equal(june.definition.id,july.definition.id);assert.equal(june.definition.revision,1);assert.equal(july.definition.revision,2);
  assertA03Triple(june.trial);assertA03Triple(july.trial,true);
  const points=current?(await api(s.analysis)).items.map(x=>x.receipt.ref):null;
  return {...s,june,july,series:points?{receipts:points,subjectId:'001'}:null};
}
