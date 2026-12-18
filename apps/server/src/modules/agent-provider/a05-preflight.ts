import { createHash } from 'node:crypto';
import { TOOL_NAMES, type ToolName } from './types.js';

/** Exact original-file SHA-256 from the fixed A03 acceptance case, not the
 * different a03-workbench teaching sample. A server caller must derive these
 * from sealed originals; the presence of client-supplied digests proves nothing. */
export const A05_FIXTURE_SHA256 = Object.freeze({
  subjects: 'a3f776ae1d825fc0ce02af6f12b984409fd6acbc6d76f6e44953204c3594ce75',
  contracts: '3a6148c6d5b855766d3d3734839b0b536b4fc5ea7cb72f90100f144d14a64fc8',
  receipts: 'cdfd507b79c1bc81799f6cfbeacfbbff5dde59a6903223cf13d2fad0e096a77a'
});

export const A05_FIXTURE_FILES = Object.freeze({
  subjects:'a03-hosts.csv', contracts:'a03-contracts.csv', receipts:'a03-receipts.csv'
} as const);
export const A05_FIXTURE_MAX_BYTES = 2_048;
const verifiedFixture = Object.freeze({
  allowedTools:Object.freeze([TOOL_NAMES[0]] as const),
  summary:Object.freeze({assetCount:3,metricCount:1,completedSteps:0} as const)
});
const POLICY = 'datapilot.a05.anonymous.select-tool.v1';
const NO_TRAFFIC = Object.freeze({
  evidence: 'offline-preflight', canDispatch: false, realCalls: 0, reservedTokens: 0, reservedMicros: 0
} as const);
const NEVER = 8_640_000_000_000_000;

// Caps bound the first, A03-only pilot, not any provider's tariff or tokenizer.
const MAX = { calls: 8, runTokens: 100_000, runMicros: 10_000_000,
  input: 32_768, output: 96, rateMicros: 1_000_000_000_000, feeMicros: 1_000_000_000,
  meter: 1_000_000_000_000 } as const;

type Reason = 'input' | 'fixture' | 'approval-required' | 'approval-scope' | 'approval-revoked' |
  'approval-window' | 'pricing-window' | 'ledger-unavailable' | 'request-cap' | 'token-cap' | 'cost-cap';
type Anonymous = Readonly<{
  allowedTools: readonly [ToolName];
  summary: Readonly<{ assetCount: 3; metricCount: 1; completedSteps: 0 | 1 }>;
}>;
type Limits = Readonly<{ requests: number; tokens: number; micros: number }>;
type Review = Readonly<{
  policy: typeof POLICY;
  scopeSha256: string;
  payloadSha256: string;
  anonymous: Anonymous;
  worstCase: Limits & Readonly<{ promptTokens: number; completionTokens: number; currency: 'CNY' }>;
}>;
type Description = { ok: true; review: Review } |
  { ok: false; reason: 'input' | 'fixture' };
type Outcome = typeof NO_TRAFFIC & (
  { status: 'blocked'; reason: Reason; review: Review | null } |
  { status: 'reviewable'; review: Review; approvalSha256: string; remaining: Limits }
);

class Invalid extends Error {}
function exact(raw: unknown, keys: readonly string[]): Record<string, unknown> {
  if (raw === null || typeof raw !== 'object') throw new Invalid();
  const proto: unknown = Object.getPrototypeOf(raw);
  if (proto !== Object.prototype && proto !== null) throw new Invalid();
  // Snapshot only enumerable data properties. Unknown fields (including URL,
  // key, raw prompt, SQL, file paths and accessors) are not accepted.
  const actual = Object.getOwnPropertyDescriptors(raw);
  if (Reflect.ownKeys(actual).length !== keys.length) throw new Invalid();
  const clean: Record<string, unknown> = Object.create(null);
  for (const k of keys) {
    const d = Object.getOwnPropertyDescriptor(actual,k)?.value as PropertyDescriptor | undefined;
    if (!d || !d.enumerable || !('value' in d)) throw new Invalid();
    clean[k] = d.value;
  }
  return clean;
}
function integer(value: unknown, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) throw new Invalid();
  return value === 0 ? 0 : value;
}
function text(value: unknown, pattern: RegExp, max: number): string {
  if (typeof value !== 'string' || value.length > max || pattern.exec(value)?.[0] !== value) throw new Invalid();
  return value;
}
const sha = (value: unknown) => text(value,/^[a-f0-9]{64}$/,64);
const id = (value: unknown) => text(value,/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/,36);
const instant = (value: unknown) => integer(value,0,NEVER);
const digest = (domain: string, fields: readonly unknown[]) =>
  createHash('sha256').update(JSON.stringify([domain,...fields]),'utf8').digest('hex');
const ceilMicros = (tokens: number, rateMicrosPerMillion: number) =>
  (BigInt(tokens)*BigInt(rateMicrosPerMillion)+999_999n)/1_000_000n;

/** Server verifies the actual fixed, size-bounded fixture, not client claims. */
export function inspectA05Fixture(originals: unknown): typeof verifiedFixture | null {
  try {
    const x = exact(originals,['subjects','contracts','receipts']);
    for (const role of ['subjects','contracts','receipts'] as const) {
      const bytes = x[role];
      if (!(bytes instanceof Uint8Array) || bytes.byteLength < 1 || bytes.byteLength > A05_FIXTURE_MAX_BYTES ||
          createHash('sha256').update(bytes).digest('hex') !== A05_FIXTURE_SHA256[role]) return null;
    }
    return verifiedFixture;
  } catch {return null;}
}

function profile(raw: unknown) {
  const p = exact(raw,['kind','model','profileVersionSha256','wirePolicySha256','promptTokenUpper','completionTokenUpper','quote']);
  if (p.kind !== 'deepseek' && p.kind !== 'openai-compatible') throw new Invalid();
  const model = text(p.model,/^[A-Za-z0-9][A-Za-z0-9._:-]*$/,72);
  const prompt = integer(p.promptTokenUpper,1,MAX.input);
  const completion = integer(p.completionTokenUpper,1,MAX.output);
  // The administrative wire policy must cover both permitted envelopes,
  // system messages and all framing; these bounds are NOT an observed usage.
  const q = exact(p.quote,['currency','revisionSha256','validFromMs','expiresAtMs',
    'inputMicrosPerMillion','outputMicrosPerMillion','fixedMicrosPerRequest']);
  if (q.currency !== 'CNY') throw new Invalid();
  const from = instant(q.validFromMs), until = instant(q.expiresAtMs);
  const inputRate = integer(q.inputMicrosPerMillion,0,MAX.rateMicros);
  const outputRate = integer(q.outputMicrosPerMillion,0,MAX.rateMicros);
  const fixed = integer(q.fixedMicrosPerRequest,0,MAX.feeMicros);
  if (from >= until || (!inputRate && !outputRate && !fixed)) throw new Invalid();
  const priceFingerprint = digest(POLICY+'/price',[
    q.currency,sha(q.revisionSha256),from,until,inputRate,outputRate,fixed
  ]);
  const fingerprint = digest(POLICY+'/profile',[
    p.kind,model,sha(p.profileVersionSha256),sha(p.wirePolicySha256),prompt,completion,priceFingerprint
  ]);
  // Use uncached max rates, never assume a discount; round each charged
  // component up separately. No floating-point decimal billing arithmetic.
  const micros = Number(ceilMicros(prompt,inputRate)+ceilMicros(completion,outputRate)+BigInt(fixed));
  return { fingerprint, from, until, worstCase: Object.freeze({
    requests: 1, tokens: prompt+completion, micros, promptTokens: prompt, completionTokens: completion, currency: 'CNY'
  } as const) };
}
function build(raw: unknown) {
  const i = exact(raw,['scope','profile','completedSteps']);
  const s = exact(i.scope,['projectId','runId','generation','basisSha256','sources']);
  const f = exact(s.sources,['subjects','contracts','receipts']);
  const sources = [sha(f.subjects),sha(f.contracts),sha(f.receipts)] as const;
  const known = A05_FIXTURE_SHA256;
  if (sources[0] !== known.subjects || sources[1] !== known.contracts || sources[2] !== known.receipts) return null;
  const p = profile(i.profile);
  const completedSteps = integer(i.completedSteps,0,1) as 0 | 1;
  const anonymous: Anonymous = completedSteps === 0 ? verifiedFixture : Object.freeze({
    allowedTools: Object.freeze([TOOL_NAMES[1]] as const),
    summary: Object.freeze({...verifiedFixture.summary,completedSteps} as const)
  });
  const scopeSha256 = digest(POLICY+'/scope',[
    id(s.projectId),id(s.runId),integer(s.generation,1,256),sha(s.basisSha256),sources,p.fingerprint,
    // Approval covers the bounded two-step sequence; the CURRENT ready name
    // below is narrower. Pin registry order to avoid silent semantic changes.
    TOOL_NAMES[0],TOOL_NAMES[1]
  ]);
  const review: Review = Object.freeze({
    policy: POLICY,scopeSha256,payloadSha256: digest(POLICY+'/anonymous',[anonymous]),anonymous,worstCase:p.worstCase
  });
  return {review,priceFrom:p.from,priceUntil:p.until};
}

/** Produce only the sanitized review surface, including when no approval exists. */
export function describeA05Preflight(snapshot: unknown): Description {
  try {
    const draft = build(snapshot);
    return draft ? {ok:true,review:draft.review} : {ok:false,reason:'fixture'};
  } catch { return {ok:false,reason:'input'}; }
}

function grant(raw: unknown) {
  const g = exact(raw,['id','scopeSha256','notBeforeMs','expiresAtMs','revoked','maxRequests','maxTokens','maxMicros']);
  const scopeSha256 = sha(g.scopeSha256);
  const notBefore = instant(g.notBeforeMs), expires = instant(g.expiresAtMs);
  if (notBefore >= expires || typeof g.revoked !== 'boolean') throw new Invalid();
  const caps = {
    requests: integer(g.maxRequests,0,MAX.calls),tokens:integer(g.maxTokens,0,MAX.runTokens),
    micros:integer(g.maxMicros,0,MAX.runMicros)
  };
  const fingerprint = digest(POLICY+'/approval',[
    id(g.id),scopeSha256,notBefore,expires,g.revoked,caps.requests,caps.tokens,caps.micros
  ]);
  return {scopeSha256,notBefore,expires,revoked:g.revoked,caps,fingerprint};
}

/** Bind a future server ledger to the reviewed immutable approval. A digest
 * is not a signature, confirmation record, or bearer token. */
export function a05ApprovalFingerprint(snapshot: unknown): string | null {
  try { return grant(snapshot).fingerprint; } catch { return null; }
}
function remaining(raw: unknown, a: ReturnType<typeof grant>, perRequest: Limits): Limits | null {
  const d = exact(raw,['approvalSha256','coverage','spentRequests','heldRequests','spentTokens','heldTokens',
    'spentMicros','heldMicros']);
  // 'bounded' means an authoritative aggregate; unknown attempts are included
  // at their full hold. A missing or unbounded record is never treated as zero.
  if (sha(d.approvalSha256) !== a.fingerprint || d.coverage !== 'bounded') return null;
  const spent = {requests:integer(d.spentRequests,0,MAX.meter),
    tokens:integer(d.spentTokens,0,MAX.meter),micros:integer(d.spentMicros,0,MAX.meter)};
  const held = {requests:integer(d.heldRequests,0,MAX.meter),
    tokens:integer(d.heldTokens,0,MAX.meter),micros:integer(d.heldMicros,0,MAX.meter)};
  if ((spent.requests === 0 && (spent.tokens || spent.micros)) ||
      (held.requests === 0 && (held.tokens || held.micros)) ||
      BigInt(held.tokens) < BigInt(held.requests)*BigInt(perRequest.tokens) ||
      BigInt(held.micros) < BigInt(held.requests)*BigInt(perRequest.micros)) return null;
  const room = (k: keyof Limits) => Math.max(0,a.caps[k]-spent[k]-held[k]);
  return {requests:room('requests'),tokens:room('tokens'),micros:room('micros')};
}
const denied = (reason: Reason, review: Review | null = null): Outcome =>
  ({...NO_TRAFFIC,status:'blocked',reason,review});

/** Deterministic OFFLINE decision only. Both arguments are assembled from the
 * trusted server side, not copied from a browser. No transport, DB, credentials
 * or clock access. This does not reserve or grant anything. Future dispatch must
 * independently authorize and atomically recheck/reserve against a current ledger. */
export function evaluateA05Preflight(snapshot: unknown, control: unknown): Outcome {
  let draft: ReturnType<typeof build>;
  let now: number, c: Record<string, unknown>;
  try {
    draft = build(snapshot);
    if (!draft) return denied('fixture');
    c = exact(control,['checkedAtMs','approval','ledger']);
    now = instant(c.checkedAtMs);
  } catch { return denied('input'); }
  const {review} = draft;
  if (c.approval === null) return denied('approval-required',review);
  let a: ReturnType<typeof grant>;
  try { a = grant(c.approval); } catch { return denied('approval-scope',review); }
  if (a.scopeSha256 !== review.scopeSha256) return denied('approval-scope',review);
  if (a.revoked) return denied('approval-revoked',review);
  if (now < a.notBefore || now >= a.expires) return denied('approval-window',review);
  if (now < draft.priceFrom || now >= draft.priceUntil) return denied('pricing-window',review);
  let left: Limits | null;
  try { left = remaining(c.ledger,a,review.worstCase); } catch { left = null; }
  if (!left) return denied('ledger-unavailable',review);
  if (left.requests < review.worstCase.requests) return denied('request-cap',review);
  if (left.tokens < review.worstCase.tokens) return denied('token-cap',review);
  if (left.micros < review.worstCase.micros) return denied('cost-cap',review);
  return {...NO_TRAFFIC,status:'reviewable',review,approvalSha256:a.fingerprint,remaining:Object.freeze(left)};
}
