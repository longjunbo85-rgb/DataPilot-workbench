import { createHash, randomUUID } from 'node:crypto';
import { A05_FIXTURE_SHA256, a05ApprovalFingerprint, describeA05Preflight, evaluateA05Preflight } from '../a05-preflight.js';
import { readA05Readiness } from '../a05-readiness.js';

// An optional CLI-only companion. The offline workbench does not import this
// module, discover providers, grant permission or supply a project identifier.
export type Mode = 'rehearsal' | 'live';
export const ENDPOINT = 'https://api.deepseek.com/chat/completions';
export const MODEL = 'deepseek-flash';
export const MAX_INPUT = 512, MAX_OUTPUT = 48;
export const DEADLINE = 15_000, MAX_REPLY_BYTES = 16 * 1024;
export const BODY = JSON.stringify({
  model: MODEL, messages: [
    {role:'system', content:'Return JSON only. Select one tool from the allowlist. Never execute anything.'},
    {role:'user', content:'Synthetic DataPilot A05: 3 synthetic tables, 1 metric. First step is project inventory. The allowlist is project.counts only. Return exactly the JSON object with key tool and the allowed tool as its value.'}
  ], max_tokens: MAX_OUTPUT, thinking:{type:'disabled'}, stream:false, response_format:{type:'json_object'}
});
export const digest = (s: string) => createHash('sha256').update(s,'utf8').digest('hex');
export const wireHash = digest(BODY);
// Separate companion only. No user data, command, ticket or identifier enters this envelope.
export const LINKED_BODY=JSON.stringify({model:MODEL,messages:[
  {role:'system',content:'Return JSON only. Suggest exactly one allowed tool. Never execute it.'},
  {role:'user',content:'Fixed synthetic A03: 3 tables, 1 metric, 1 completed inventory step. Only metric.verify is allowed. Return JSON with key tool and value metric.verify.'}
],max_tokens:MAX_OUTPUT,thinking:{type:'disabled'},stream:false,response_format:{type:'json_object'}});
export const linkedWireHash=digest(LINKED_BODY);
export const QUOTE_URL = 'https://api-docs.deepseek.com/zh-cn/quick_start/pricing/';
export const FROM = Date.parse('2026-12-17T10:40:00+08:00');
export const UNTIL = Date.parse('2026-12-24T00:00:00+08:00');
const WINDOW = 3 * 60 * 1000;
const PROJECT = 'ba47c52e-b68b-4111-a503-77707bef05cc'; // synthetic namespace, never used to look up a DB
// Pinned peak, uncached CNY rates per million. This short review validity is a
// LOCAL policy, not a tariff guarantee. 512 bounds our input reservation; the
// provider supports an output cap, not an enforceable yuan charge cap.
const quote = Object.freeze({
  currency:'CNY',revisionSha256:digest(JSON.stringify([QUOTE_URL,FROM,UNTIL,MODEL,2,8])),
  validFromMs:FROM, expiresAtMs:UNTIL, inputMicrosPerMillion:2_000_000,
  outputMicrosPerMillion:8_000_000, fixedMicrosPerRequest:0
});
export {quote as flashQuote};
export const ceilingMicros = (input:number,output:number) => input*2 + output*8;
export const MAX_MICROS = ceilingMicros(MAX_INPUT,MAX_OUTPUT);
export const quoteCurrent = (ms:number) => Number.isSafeInteger(ms) && ms >= FROM && ms + DEADLINE < UNTIL;
export const uuid4 = (s:unknown):s is string => typeof s==='string' &&
  /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(s);

export function verifyFixture(root:string) {
  const f = readA05Readiness(root,PROJECT).fixture;
  if(f.state!=='verified' || f.caseId!=='A03' || f.anonymous?.summary.assetCount!==3 ||
    f.anonymous.summary.metricCount!==1 || f.anonymous.summary.completedSteps!==0 ||
    f.anonymous.allowedTools.length!==1 || f.anonymous.allowedTools[0]!=='project.counts') throw Error('fixture');
}

// Rehearsals are replayable even after tariff expiry. The example clock is
// pinned to the quoted day and cannot be selected on the live path.
export function at(mode: Mode) {return mode==='rehearsal' ? FROM + 1000 : Date.now();}

export function offer(mode: Mode, reviewedAt=at(mode), runId:string=randomUUID(), id:string=randomUUID()) {
  if ((mode!=='live' && mode!=='rehearsal') || !quoteCurrent(reviewedAt) || !uuid4(runId) || !uuid4(id) ||
    Buffer.byteLength(BODY)>MAX_INPUT) throw Error('policy');
  const snapshot = {
    completedSteps:0,
    scope:{projectId:PROJECT,runId,generation:1,basisSha256:digest('A05/A03/anonymous-first-step/'+mode),
      sources:A05_FIXTURE_SHA256},
    profile:{kind:'deepseek',model:MODEL,profileVersionSha256:digest('DataPilot A05 Flash r1/'+mode),
      wirePolicySha256:digest(JSON.stringify(['POST',ENDPOINT,wireHash,DEADLINE,MAX_REPLY_BYTES,'no-retry'])),
      promptTokenUpper:MAX_INPUT,completionTokenUpper:MAX_OUTPUT,quote}
  };
  const d=describeA05Preflight(snapshot);
  if(!d.ok || d.review.worstCase.micros!==MAX_MICROS || d.review.worstCase.tokens!==MAX_INPUT+MAX_OUTPUT)
    throw Error('review');
  const approval={id,scopeSha256:d.review.scopeSha256,notBeforeMs:reviewedAt,
    expiresAtMs:Math.min(reviewedAt+WINDOW,UNTIL),revoked:false,maxRequests:1,
    maxTokens:MAX_INPUT+MAX_OUTPUT,maxMicros:MAX_MICROS};
  const fingerprint=a05ApprovalFingerprint(approval);
  if(!fingerprint) throw Error('review');
  const ack=mode==='live' ? 'CNY 1 '+fingerprint.slice(0,8) : 'REHEARSAL';
  return {snapshot,approval,fingerprint,ack};
}
export type Offer = ReturnType<typeof offer>;

// Only after the caller has exclusively created a virgin account slot can a
// zero prior balance be asserted. Missing/unreadable/older slots are terminal.
export function authorize(mode:Mode, draft:Offer, typed:string, now=at(mode)) {
  const {approval, snapshot, fingerprint,ack}=offer(mode,draft.approval.notBeforeMs,draft.snapshot.scope.runId,draft.approval.id);
  if(!quoteCurrent(now) || typed!==ack || draft.fingerprint!==fingerprint ||
      JSON.stringify(draft)!==JSON.stringify({snapshot,approval,fingerprint,ack})) throw Error('scope');
  const result=evaluateA05Preflight(snapshot,{
    checkedAtMs:now,approval,ledger:{approvalSha256:fingerprint,coverage:'bounded',
      spentRequests:0,heldRequests:0,spentTokens:0,heldTokens:0,spentMicros:0,heldMicros:0}
  });
  if(result.status!=='reviewable' || result.approvalSha256!==fingerprint ||
     result.remaining.requests!==1 || result.review.anonymous.allowedTools[0]!=='project.counts') throw Error('denied');
  return {schema:'datapilot.a05.flash.hold.v1',mode,state:'reserved',runId:snapshot.scope.runId,model:MODEL,
    wireHash, sources:A05_FIXTURE_SHA256, quote, approval, approvalSha256:fingerprint,
    reservedAtMs:now,hold:result.review.worstCase,remainingRequests:0};
}
