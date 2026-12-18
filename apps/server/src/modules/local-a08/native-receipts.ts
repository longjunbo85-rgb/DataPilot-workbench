import type {A08Metric,A08MetricReceipt,A08Next} from '@datapilot/contracts';
import {sha} from '../etl/engine.js';
import type {A08GroupVerification,A08Prepared} from './pipeline.js';
import {bad,code,digest,isDigest} from './receipt-view.js';

export function goldenA08Metric(group:number,kind:A08Metric){
  const value=kind==='count'?'1000':String(50_050_000+1000*group);
  return {value,byCategory:[1,2,3,4].map(j=>({key:'C'+j,value:kind==='count'?'250':String(12_450_000+25_000*j+250*group)}))};
}

/** One proof gate and byte format for legacy A08 and the fixed workflow. The
 * expectation is not a calculation backend and cannot source the result. */
export function sealNativeA08Receipts(step:A08Next,pin:A08Prepared,checked:A08GroupVerification,scanId:string){
  if(checked.group!==step.group||checked.fixtureDigest!==pin.fixtureDigest||!isDigest(checked.fingerprint)||!isDigest(checked.traceDigest)||
    checked.native.scannedRows!==1000||checked.trace.detailCount!==1000||checked.trace.masterCount!==4||checked.trace.matchedPositions!==1004||
    !checked.native.independentlyMatched||checked.native.versionPins.left.versionId!==pin.dimension.versionId||
    checked.native.versionPins.right.versionId!==pin.fact.versionId||checked.metrics.length!==step.metrics.length)return bad();
  return step.metrics.map(metric=>{
    const answer=checked.metrics.find(x=>x.kind===metric),out=goldenA08Metric(step.group,metric),label=code(step.group,metric);
    if(!answer||answer.id!==label||answer.value!==out.value||answer.unit!==(metric==='count'?'行':'分')||
      JSON.stringify(answer.byCategory)!==JSON.stringify(out.byCategory))return bad();
    const {fingerprint,...body}=answer;
    if(fingerprint!==digest({body,nativeFingerprint:checked.fingerprint,traceDigest:checked.traceDigest,fixtureDigest:pin.fixtureDigest}))return bad();
    const core:Omit<A08MetricReceipt,'receiptHash'>={result:answer,expected:out,algorithm:'sqlite-and-ledger-and-fixture-oracle',
      scanId,scanFingerprint:checked.fingerprint,traceDigest:checked.traceDigest,fixtureDigest:pin.fixtureDigest,native:checked.native,trace:checked.trace,
      elapsedMs:checked.elapsedMs};
    const json=JSON.stringify(core),hash=sha(json);
    return {metric,label,json,hash,receipt:{...core,receiptHash:hash}};
  });
}
