import type { Server } from 'node:http';
import { fixtureTransport } from './ollama.js';
import { invalid } from '../etl/engine.js';
import { TOOL_NAMES, type Outcome, type Provider, type ProviderInput, type Reason,
  type SimulationOptions, type SimulationRequest, type ToolName } from './types.js';

/** Synthetic limits, NOT an estimate of any live provider's tokenizer or pricing.
 * Real integration requires a separately authorized transport and validated input bound. */
export const SIMULATED_LIMITS=Object.freeze({
  promptTokens:1024,completionTokens:96,reservation:1120,defaultTimeoutMs:2000,maxTimeoutMs:10000,maxFailures:3
});
export const LOCAL_PROVIDER:Provider=Object.freeze({kind:'local'} as const);
const injected=new WeakSet<object>();
type Simulated=Exclude<Provider,{kind:'local'}>;

function plain(value:unknown):value is Record<string,unknown> {
  return !!value && typeof value==='object' && !Array.isArray(value) &&
    (Object.getPrototypeOf(value)===Object.prototype || Object.getPrototypeOf(value)===null);
}
function keys(data:Record<string,unknown>,allowed:string[]) {
  return Object.keys(data).every(k=>allowed.includes(k));
}
export function simulatedProvider(options:SimulationOptions):Simulated {
  if (!plain(options) || !keys(options,['kind','model','transport','timeoutMs']) ||
      (options.kind!=='openai-compatible' && options.kind!=='deepseek') ||
      typeof options.model!=='string' || !/^[A-Za-z0-9._-]{1,64}$/.test(options.model) ||
      typeof options.transport!=='function') invalid('仅可注册无凭据的模拟传输');
  const timeoutMs=options.timeoutMs??SIMULATED_LIMITS.defaultTimeoutMs;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs<1 || timeoutMs>SIMULATED_LIMITS.maxTimeoutMs) invalid('模拟超时设置无效');
  const provider=Object.freeze({...options,timeoutMs});
  injected.add(provider);
  return provider;
}

export function ollamaTestProvider(server:Server,options:{enabled:true;model:string;timeoutMs?:number}):Simulated {
  if (!plain(options) || !keys(options,['enabled','model','timeoutMs']) || options.enabled!==true ||
      typeof options.model!=='string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}(:[a-zA-Z0-9][a-zA-Z0-9._-]{0,31})?$/.test(options.model) ||
      /cloud/i.test(options.model)) invalid('未启用本地协议演练或模型名无效');
  const timeoutMs=options.timeoutMs??SIMULATED_LIMITS.defaultTimeoutMs;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs<1 || timeoutMs>SIMULATED_LIMITS.maxTimeoutMs) invalid('模拟超时设置无效');
  const provider=Object.freeze({kind:'ollama' as const,model:options.model,timeoutMs,transport:fixtureTransport(server)});
  injected.add(provider);
  return provider;
}

export function validateProvider(provider:Provider) {
  if (!provider || (provider!==LOCAL_PROVIDER && !injected.has(provider))) invalid('该选步接口只允许本地规则或内部模拟传输');
}
export function simulatedRequest(input:ProviderInput,provider:Simulated):SimulationRequest {
  // Reconstruct the allowlisted summary explicitly. No request/run/project ID, raw text,
  // credentials, source values, paths, SQL, tool parameters, or user messages cross the boundary.
  const {assetCount,metricCount,completedSteps=0}=input.summary;
  const body:SimulationRequest={
    model:provider.model,temperature:0,max_tokens:96,stream:false,response_format:{type:'json_object'},
    ...(provider.kind==='deepseek'?{thinking:{type:'disabled' as const}}:{}),
    messages:[
      {role:'system',content:'Choose one tool from allowedTools. Reply only with JSON {"tool":"NAME"}. No arguments or other text.'},
      {role:'user',content:JSON.stringify({allowedTools:input.allowedTools,summary:{assetCount,metricCount,completedSteps}})}
    ]
  };
  if (Buffer.byteLength(JSON.stringify(body),'utf8')>SIMULATED_LIMITS.promptTokens) invalid('模拟上下文超出合成上限');
  return body;
}

export function conservative(reason:Reason):Outcome {
  return {tool:null,reason,chargedTokens:SIMULATED_LIMITS.reservation,reportedTokens:null,accounting:'conservative'};
}
function usage(raw:unknown) {
  if (!plain(raw)) return null;
  const counts=[raw.prompt_tokens,raw.completion_tokens,raw.total_tokens];
  if (counts.some(n=>typeof n==='number' && n>Number.MAX_SAFE_INTEGER)) {
    return {overrun:true,reported:Number.POSITIVE_INFINITY};
  }
  const safe=counts.map(n=>typeof n==='number' && Number.isSafeInteger(n) && n>=0?n:0);
  const [prompt,completion,total]=safe as [number,number,number];
  // If any reported component exceeds its cap, freeze the run. Extra claimed usage is
  // conservatively recorded, never silently clipped to the original reservation.
  if (prompt>SIMULATED_LIMITS.promptTokens || completion>SIMULATED_LIMITS.completionTokens ||
      total>SIMULATED_LIMITS.reservation) {
    return {overrun:true,reported:Math.max(total,prompt+completion)};
  }
  if (!prompt || !completion || total!==prompt+completion || !keys(raw,[
    'prompt_tokens','completion_tokens','total_tokens','prompt_tokens_details','completion_tokens_details',
    'prompt_cache_hit_tokens','prompt_cache_miss_tokens'
  ])) return null;
  for (const k of ['prompt_cache_hit_tokens','prompt_cache_miss_tokens']) {
    const n=raw[k];
    if (n!==undefined && (typeof n!=='number' || !Number.isSafeInteger(n) || n<0 || n>prompt)) return null;
  }
  if (raw.prompt_cache_hit_tokens!==undefined && raw.prompt_cache_miss_tokens!==undefined &&
      Number(raw.prompt_cache_hit_tokens)+Number(raw.prompt_cache_miss_tokens)!==prompt) return null;
  for (const [key,max] of [['prompt_tokens_details',prompt],['completion_tokens_details',completion]] as const) {
    const detail=raw[key];
    if (detail!==undefined && detail!==null && (!plain(detail) || Object.keys(detail).length>12 ||
        Object.entries(detail).some(([k,v])=>!/^[a-z_]{1,64}$/.test(k) ||
          typeof v!=='number' || !Number.isSafeInteger(v) || v<0 || v>max))) return null;
  }
  return {overrun:false,reported:total};
}

/** A response is a proposed name only. This layer cannot execute a tool. */
export function parseSuggestion(reply:unknown,allowed:readonly ToolName[],model:string):Outcome {
  if (!plain(reply) || !keys(reply,['status','body'])) return conservative('http');
  const b=reply.body;
  if (!plain(b)) return conservative(reply.status===200?'invalid-response':'http');
  const amount=usage(b.usage);
  if (amount?.overrun) {
    // A hostile number too large for exact accounting is never accepted as a measured value.
    const representable=Number.isSafeInteger(amount.reported) && amount.reported<=1_000_000_000;
    return {reason:'overrun',tool:null,accounting:'overrun',
      reportedTokens:representable?amount.reported:null,
      chargedTokens:representable?Math.max(SIMULATED_LIMITS.reservation,amount.reported):1_000_000_000};
  }
  if (reply.status!==200) return conservative('http');
  const shortText=(value:unknown)=>typeof value==='string' && value.length<=256 && !value.includes('\0');
  if ((b.id!==undefined && !shortText(b.id)) ||
      (b.created!==undefined && (typeof b.created!=='number' || !Number.isSafeInteger(b.created) || b.created<0)) ||
      (b.system_fingerprint!=null && !shortText(b.system_fingerprint)) ||
      (b.service_tier!=null && !shortText(b.service_tier)) ||
      !keys(b,['id','object','created','model','choices','usage','system_fingerprint','service_tier']) ||
      (b.model!==undefined && b.model!==model) || (b.object!==undefined && b.object!=='chat.completion') ||
      !Array.isArray(b.choices) || b.choices.length!==1) return conservative('invalid-response');
  const c=b.choices[0];
  if (!plain(c) || !keys(c,['index','finish_reason','message','logprobs']) ||
      c.index!==0 || c.finish_reason!=='stop' || (c.logprobs!==undefined && c.logprobs!==null)) {
    return conservative('invalid-response');
  }
  const m=c.message;
  if (!plain(m) || !keys(m,['role','content','refusal','reasoning_content','annotations']) || m.role!=='assistant' ||
      (m.refusal!==undefined && m.refusal!==null) ||
      (m.reasoning_content!==undefined && m.reasoning_content!==null && m.reasoning_content!=='') ||
      (m.annotations!==undefined && (!Array.isArray(m.annotations) || m.annotations.length)) ||
      typeof m.content!=='string' || m.content.length>128) return conservative('invalid-response');
  // Reject code fences, repeated keys, escaped identifiers, free-form args and extra JSON.
  const match=/^[ \r\n\t]*\{[ \r\n\t]*"tool"[ \r\n\t]*:[ \r\n\t]*"([a-z0-9._-]{1,64})"[ \r\n\t]*\}[ \r\n\t]*$/.exec(m.content);
  if (!match) return conservative('invalid-response');
  const tool=TOOL_NAMES.find(name=>name===match[1]);
  if (!tool || !allowed.includes(tool)) return conservative('illegal-tool');
  if (!amount) return conservative('usage');
  return {tool,reason:null,chargedTokens:amount.reported,reportedTokens:amount.reported,accounting:'measured'};
}

export function invoke(provider:Simulated,body:SimulationRequest,allowed:readonly ToolName[],
                       deadline:number,signal?:AbortSignal):Promise<Outcome> {
  return new Promise(resolve=>{
    const controller=new AbortController();
    let finished=false;
    const finish=(result:Outcome)=>{
      if (finished) return;
      finished=true;
      clearTimeout(timer);
      signal?.removeEventListener('abort',abort);
      resolve(result);
      if (result.reason==='timeout' || result.reason==='aborted') controller.abort();
    };
    const abort=()=>finish(conservative('aborted'));
    const timeout=()=>finish(conservative('timeout'));
    const timer=setTimeout(timeout,Math.max(0,deadline-Date.now()));
    if (signal?.aborted) return abort();
    if (Date.now()>=deadline) return timeout();
    signal?.addEventListener('abort',abort,{once:true});
    try {
      // Deliberately exactly one call. No live provider, environment fallback or hidden retry.
      Promise.resolve(provider.transport(body,controller.signal)).then(reply=>{
        if (finished) return;
        if (Date.now()>=deadline) return timeout();
        finish(parseSuggestion(reply,allowed,provider.model));
      }).catch(()=>finish(conservative('transport')));
    } catch { finish(conservative('transport')); }
  });
}
