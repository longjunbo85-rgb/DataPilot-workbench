// Synthetic API-only fixtures for the analysis slice; no use of an original workspace.
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {seedRatio,verifyRatioMath} from './ratio-seed.mjs';

export function analysisRef({definition:d,summary:s}) {
  return {kind:'ratio',revision:null,definitionId:d.id,definitionHash:d.definitionHash,
    receiptId:s.id,receiptHash:s.receiptHash,fingerprint:s.fingerprint};
}
export async function saveAnalysisPeriod(api,s,asOf,name,query={},run=true) {
  const trialQuery={...s.query,...query,asOf};
  const trial=await api(s.check,trialQuery,200);
  const saved=await api(s.archive,{name,query:trialQuery,expectedFingerprint:trial.fingerprint,requestId:randomUUID()},201);
  assert.equal(saved.definition.expectedFingerprint,trial.fingerprint);
  const receipt=run?(await api(s.archive+'/'+saved.definition.id+'/execute',
    {definitionHash:saved.definition.definitionHash,requestId:randomUUID()},201)).receipt:null;
  if(receipt)assert.deepEqual(receipt.report,trial);
  return {trial,definition:saved.definition,receipt,ref:receipt?analysisRef(receipt):null};
}
export async function seedRepaymentAnalysis(api,root,options={}){
  const s=await seedRatio(api,root,options);
  const june=await saveAnalysisPeriod(api,s,'2026-06-30','六月累计');
  const july=await saveAnalysisPeriod(api,s,'2026-07-31','七月累计');
  verifyRatioMath(june.trial);verifyRatioMath(july.trial,true);
  return {...s,june,july,analysis:s.metrics+'analysis/repayment',series:{receipts:[june.ref,july.ref],group:null}};
}
