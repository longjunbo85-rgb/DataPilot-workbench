// Synthetic-only source setup shared by API and extracted-Windows regressions.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const fixtures='fixtures/synthetic/a03-workbench';
export function ratioCsv(root,name){
  assert(['contracts','receipts'].includes(name));
  return readFileSync(path.join(root,fixtures,name+'.csv'));
}
export async function seedRatio(api,root,options={}){
  const {contracts=ratioCsv(root,'contracts'),receipts=ratioCsv(root,'receipts'),
    leftUnit='元',rightUnit='元',window=null,confirm=true}=options;
  const p=(await api('/api/v1/projects',{name:'合成 · 合同到流水 '+randomUUID().slice(0,8)},201)).id;
  const project='/api/v1/projects/'+p,metrics=project+'/metrics/';
  const catalog=metrics+'catalog',check=metrics+'pair-ratio-check',archive=metrics+'pair-ratio-definitions';
  const owner=(await api(project+'/data-sources',{name:'A03 合成合同与流水'})).id;
  async function asset(name,content,previous){
    const b=project+'/ingest/batches/'+(await api(project+'/ingest/batches',{sourceId:owner})).id;
    const staged=await api(b+'/files?name='+name+'.csv',Buffer.from(content),201);
    const after=await api(b+'/commit',previous?{groups:[{groupId:staged.groups[0].id,targetAssetId:previous.assetId}]}:{});
    return after.assets[0];
  }
  const left=await asset('ratio-contracts',contracts),right=await asset('ratio-receipts',receipts);
  async function sign(input,key,unit='',previous=0){
    const field={assetId:input.assetId,assetVersionId:input.versionId,fieldKey:key};
    const proposed=await api(project+'/knowledge/candidates',{...field,expectedRevision:previous,
      definition:'合成与只读验收字段 '+key,unit,sourceRef:'合成依据版 '+previous});
    const knowledgeId=proposed.candidates.at(-1).id;
    await api(project+'/knowledge/decisions',{...field,expectedRevision:previous+1,candidateId:knowledgeId,reason:'核对合成规则及单位'});
    return {key,revision:previous+2,knowledgeId};
  }
  const contractKey=await sign(left,'col_contract_id'),contractAmount=await sign(left,'col_amount',leftUnit),
    contractDate=await sign(left,'col_start_day'),group=await sign(left,'col_subject_id'),
    receiptKey=await sign(right,'col_contract_id'),receiptId=await sign(right,'col_receipt_id'),
    receiptAmount=await sign(right,'col_amount',rightUnit),receiptDate=await sign(right,'col_paid_day');
  const relation=await api(project+'/relationships',{
    leftAssetId:left.assetId,leftVersionId:left.versionId,leftKeys:[contractKey.key],
    rightAssetId:right.assetId,rightVersionId:right.versionId,rightKeys:[receiptKey.key],
    cardinality:'1:N',...(window?{window}:{})
  });
  const confirmed=confirm?await api(project+'/relationships/'+relation.id+'/confirm',{reason:'同一项目按合同编号 1:N 签认'}):null;
  const query={rule:'pair-ratio-v1',relationId:relation.id,leftVersionId:left.versionId,rightVersionId:right.versionId,
    contractKey,contractAmount,contractDate,group,receiptKey,receiptId,receiptAmount,receiptDate,
    from:'2026-06-01',asOf:'2026-06-30',noReceipts:'confirmed-zero'};
  return {p,project,metrics,catalog,check,archive,query,left,right,relation:confirmed??relation,asset,sign};
}

export function verifyRatioMath(report,july=false){
  assert.equal(report.rule,'pair-ratio-v1');
  assert.equal(report.zone,'Asia/Shanghai');
  assert.equal(report.published,false);
  assert.equal(report.verified,true);
  const summary=x=>[x.key,x.contractYuan,x.receiptYuan,x.percent,x.contracts,x.receipts];
  assert.deepEqual(report.rows.map(summary),[
    ['C001','100.00','50.00','50.00',1,2],['C002','50.00',july?'10.00':'0.00',july?'20.00':'0.00',1,july?1:0],
    ['C003','15.00','2.00','13.33',1,1],['C004','15.00','0.00','0.00',1,0]
  ]);
  assert.deepEqual(report.groups.map(summary),[
    ['001','150.00',july?'60.00':'50.00',july?'40.00':'33.33',2,july?3:2],
    ['003','30.00','2.00','6.67',2,1]
  ]);
  assert.deepEqual(summary(report.total),['合计','180.00',july?'62.00':'52.00',july?'34.44':'28.89',4,july?4:3]);
  assert.deepEqual(report.reference,{rows:report.rows,groups:report.groups,total:report.total});
  assert.equal(report.coverageComplete,true);
  const where=(id,row)=>({id,coordinate:{part:1,row}});
  assert.deepEqual(report.trace,[
    {key:'C001',group:'001',contract:{part:1,row:2},receipts:[where('P001',2),where('P002',3)]},
    {key:'C002',group:'001',contract:{part:1,row:3},receipts:july?[where('P003',4)]:[]},
    {key:'C003',group:'003',contract:{part:1,row:4},receipts:[where('P004',5)]},
    {key:'C004',group:'003',contract:{part:1,row:5},receipts:[]}
  ]);
  assert.deepEqual(report.excluded,{contracts:0,receiptsOutOfPeriod:july?0:1,receiptsOutsideCohort:0});
  return report;
}

export async function archiveRatio(api,seed,name='合成 · 合同回款率'){
  const trial=verifyRatioMath(await api(seed.check,seed.query));
  const input={name,query:seed.query,expectedFingerprint:trial.fingerprint,requestId:randomUUID()};
  const {definition}=await api(seed.archive,input,201);
  assert.equal(definition.expectedFingerprint,trial.fingerprint);
  assert.equal(definition.rule,seed.query.rule);
  assert.equal(definition.query.noReceipts,'confirmed-zero');
  const execute={requestId:randomUUID(),definitionHash:definition.definitionHash};
  const receipts=[];
  for(let i=0;i<2;i++){
    const {receipt}=await api(seed.archive+'/'+definition.id+'/execute',{...execute,requestId:randomUUID()},201);
    verifyRatioMath(receipt.report);
    assert.equal(receipt.summary.fingerprint,trial.fingerprint);
    receipts.push(receipt);
  }
  assert.notEqual(receipts[0].summary.id,receipts[1].summary.id);
  assert.notEqual(receipts[0].summary.auditId,receipts[1].summary.auditId);
  assert.notEqual(receipts[0].summary.receiptHash,receipts[1].summary.receiptHash);
  return {trial,definition,receipts};
}
