import { randomUUID } from 'node:crypto';
import type { A05LinkTicket } from '@datapilot/contracts';
import { A05_FIXTURE_SHA256,a05ApprovalFingerprint,describeA05Preflight,evaluateA05Preflight } from '../a05-preflight.js';
import { hash,callMs,completionMax,promptMax } from '../../a05-rehearsal/bridge-protocol.js';
import { DEADLINE, ENDPOINT, LINKED_BODY, linkedWireHash, MAX_REPLY_BYTES, MAX_INPUT, MAX_OUTPUT,
  MAX_MICROS, MODEL, UNTIL, flashQuote, quoteCurrent } from './policy.js';

function fixedSnapshot(t:A05LinkTicket){
  const scope={projectId:t.projectId,runId:t.runId,generation:t.generation,
    basisSha256:hash(t),sources:A05_FIXTURE_SHA256};
  const profile={kind:'deepseek',model:MODEL,profileVersionSha256:hash('linked-cli-v1'),
    wirePolicySha256:hash(['POST',ENDPOINT,linkedWireHash,DEADLINE,MAX_REPLY_BYTES,'no-retry']),
    promptTokenUpper:MAX_INPUT,completionTokenUpper:MAX_OUTPUT,quote:flashQuote};
  return {scope,profile,completedSteps:1};
}
export function linkedOffer(t:A05LinkTicket,now=Date.now()){
  if(!quoteCurrent(now)||now>=t.expiresAt-callMs||MAX_INPUT!==promptMax||MAX_OUTPUT!==completionMax||
    DEADLINE!==callMs||Buffer.byteLength(LINKED_BODY)>MAX_INPUT)throw Error('window');
  const snapshot=fixedSnapshot(t),d=describeA05Preflight(snapshot);
  if(!d.ok||d.review.anonymous.allowedTools.length!==1||d.review.anonymous.allowedTools[0]!=='metric.verify'||
    d.review.worstCase.micros!==MAX_MICROS||d.review.worstCase.tokens!==MAX_INPUT+MAX_OUTPUT)throw Error('scope');
  const approval={id:randomUUID(),scopeSha256:d.review.scopeSha256,notBeforeMs:now,
    expiresAtMs:Math.min(now+3*60_000,UNTIL-DEADLINE,t.expiresAt-DEADLINE),revoked:false,
    maxRequests:1,maxTokens:MAX_INPUT+MAX_OUTPUT,maxMicros:MAX_MICROS};
  const fingerprint=a05ApprovalFingerprint(approval);
  if(!fingerprint)return fail();
  return Object.freeze({snapshot:Object.freeze(snapshot),approval:Object.freeze(approval),fingerprint,
    ack:'CNY 1 '+fingerprint.slice(0,8)});
}
const fail=():never=>{throw Error('admission');};
export type LinkedOffer=ReturnType<typeof linkedOffer>;
/** Caller must have exclusive virgin slot; only then may it assert zero balance. */
export function checkOffer(t:A05LinkTicket,offer:LinkedOffer,now=Date.now()){
  const {snapshot,approval,fingerprint}=offer;
  if(hash(snapshot)!==hash(fixedSnapshot(t))||
    offer.ack!=='CNY 1 '+fingerprint.slice(0,8)||!quoteCurrent(now)||now>=approval.expiresAtMs||
    approval.expiresAtMs>Math.min(approval.notBeforeMs+3*60_000,UNTIL-DEADLINE,t.expiresAt-DEADLINE)||
    approval.maxRequests!==1||approval.maxTokens!==MAX_INPUT+MAX_OUTPUT||approval.maxMicros!==MAX_MICROS)return fail();
  const q=evaluateA05Preflight(snapshot,{checkedAtMs:now,approval,ledger:{approvalSha256:fingerprint,coverage:'bounded',
    spentRequests:0,heldRequests:0,spentTokens:0,heldTokens:0,spentMicros:0,heldMicros:0}});
  if(q.status!=='reviewable'||q.approvalSha256!==fingerprint||
    q.review.anonymous.allowedTools[0]!=='metric.verify'||q.review.worstCase.micros!==MAX_MICROS||
    q.review.worstCase.tokens!==MAX_INPUT+MAX_OUTPUT)return fail();
  return q.review.worstCase;
}
