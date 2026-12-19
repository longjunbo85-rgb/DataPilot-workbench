import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';

/** Same synthetic setup in browser regression and the extracted release. No production roots. */
export async function seedCatalog(api,root) {
  const p=(await api('/api/v1/projects',{name:'合成 · 六月回款核验 '+randomUUID().slice(0,5)},201)).id;
  const project='/api/v1/projects/'+p,met=project+'/metrics/',catalog=met+'catalog';
  const empty=await api(catalog);
  assert.equal(empty.counts.definitions,0);
  const sourceId=(await api(project+'/data-sources',{name:'A03 合成账本'})).id;
  async function asset(file){
    const pathName=path.join(root,'fixtures','synthetic','a03-workbench',file+'.csv');
    const batch=project+'/ingest/batches/'+(await api(project+'/ingest/batches',{sourceId})).id;
    await api(batch+'/files?name='+file+'.csv',readFileSync(pathName),201);
    return (await api(batch+'/commit',{})).assets[0];
  }
  const h=await asset('hosts'),c=await asset('contracts'),r=await asset('receipts');
  async function sign(a,key,rev=0){
    const field={assetId:a.assetId,assetVersionId:a.versionId,fieldKey:key};
    const proposal=await api(project+'/knowledge/candidates',{...field,expectedRevision:rev,definition:'合成口径 '+key,
      unit:key==='col_amount'?'元':'',sourceRef:'合成依据 '+rev});
    const knowledgeId=proposal.candidates.at(-1).id;
    await api(project+'/knowledge/decisions',{...field,candidateId:knowledgeId,expectedRevision:rev+1,reason:'合成台账比对'});
    return {key,revision:rev+2,knowledgeId};
  }
  const master=await sign(h,'col_subject_id'),detail=await sign(c,'col_subject_id'),amount=await sign(c,'col_amount');
  for(const name of ['col_contract_id','col_start_day'])await sign(c,name);
  for(const name of ['col_receipt_id','col_amount','col_contract_id','col_paid_day'])await sign(r,name);
  async function link(a,b,key){
    const rel=await api(project+'/relationships',{leftAssetId:a.assetId,leftVersionId:a.versionId,leftKeys:[key],
      rightAssetId:b.assetId,rightVersionId:b.versionId,rightKeys:[key],cardinality:'1:N'});
    await api(project+'/relationships/'+rel.id+'/confirm',{reason:'按合成业务编号关联'});
    return rel.id;
  }
  const l1=await link(h,c,'col_subject_id'),l2=await link(c,r,'col_contract_id');
  const groupQuery={assetId:h.assetId,versionId:h.versionId,group:{key:master.key,revision:master.revision},amount:null};
  const g=met+'group-definitions',groupTrial=await api(met+'group-check',groupQuery);
  const gSave={query:groupQuery,expectedFingerprint:groupTrial.fingerprint,meaning:'按主体核对主体名册行数',
    name:'主体覆盖笔数 · 合成',requestId:randomUUID(),definitionId:null,expectedRevision:0,expectedDefinitionHash:null};
  const {definition:v1}=await api(g,gSave,201);
  const gRev={...gSave,meaning:'按企业编号核对主体名册中的有效记录',requestId:randomUUID(),
    definitionId:v1.id,expectedRevision:1,expectedDefinitionHash:v1.definitionHash};
  const {definition:group}=await api(g,gRev,201);
  assert.deepEqual((await api(g,gRev,200)).definition,group);
  await api(g+'/'+group.id+'/execute',{requestId:randomUUID(),revision:2,definitionHash:group.definitionHash},201);
  const pairQuery={relationId:l1,leftVersionId:h.versionId,rightVersionId:c.versionId,master,detail,amount};
  const pp=met+'pair-definitions',pairTrial=await api(met+'pair-check',pairQuery);
  assert.equal(pairTrial.rows.find(x=>x.key==='001').sumYuan,'150.00');
  const {definition:pair}=await api(pp,{name:'合成 · 主体合同额',requestId:randomUUID(),query:pairQuery,
    originAuditId:pairTrial.auditId,expectedFingerprint:pairTrial.fingerprint},201);
  const action={requestId:randomUUID(),definitionHash:pair.definitionHash};
  const {receipt}=await api(pp+'/'+pair.id+'/execute',action,201);
  assert.deepEqual((await api(pp+'/'+pair.id+'/execute',action,200)).receipt,receipt);
  const two=(await api(catalog)).counts;
  assert.deepEqual(two,{definitions:2,group:1,pair:1,triple:0,versions:3,receipts:2,history:0,assistant:0});
  const query={relationshipIds:[l1,l2],from:'2026-06-01',asOf:'2026-06-30',status:'all-effective',mode:'contract-grain',
    contractAmount:'col_amount',contractDate:'col_start_day',receiptAmount:'col_amount',receiptDate:'col_paid_day',receiptId:'col_receipt_id'};
  const trial=await api(met+'verify',query);
  const {definition:triple}=await api(met+'definitions',{name:'六月回款率 · 合同粒度',query,expectedFingerprint:trial.fingerprint,
    expectedRevision:0,requestId:randomUUID()},201);
  const tripleResult=await api(met+'definitions/'+triple.id+'/execute',{revision:1,definitionHash:triple.definitionHash,requestId:randomUUID()},201);
  assert.equal(tripleResult.receipt.report.rows.find(x=>x.subjectId==='001').ratePct,'33.33');
  const result=await api(catalog);
  assert.deepEqual(result.counts,{definitions:3,group:1,pair:1,triple:1,versions:4,receipts:3,history:0,assistant:1});
  assert(result.items.every(x=>x.source==='valid'&&x.verification==='matched'));
  return {p,project,catalog,group,pair,triple,c,two,result,change:()=>sign(c,'col_amount',2)};
}
