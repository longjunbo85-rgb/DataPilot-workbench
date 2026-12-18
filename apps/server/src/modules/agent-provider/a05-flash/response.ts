import { ceilingMicros, MAX_INPUT, MAX_OUTPUT, MAX_REPLY_BYTES, MODEL } from './policy.js';

export type Reply = {status:number; bytes:Uint8Array};
export type Transport = () => Promise<Reply>;
export type Failure = 'transport'|'http'|'envelope'|'usage'|'overrun'|'advice';
type Advice='project.counts'|'metric.verify';
type Held={state:'held';reason:Failure;advice:null};
export type Verdict<T extends Advice='project.counts'> = Held | {
  state:'review-only';advice:T;usage:{
    prompt:number;completion:number;total:number;cached:number;peakUncachedMicros:number
  }
};
export const held=(reason:Failure):Held=>({state:'held',reason,advice:null});
function record(x:unknown): x is Record<string,unknown> {
  return x!==null && typeof x==='object' && !Array.isArray(x);
}
function count(x:unknown):x is number {return typeof x==='number' && Number.isSafeInteger(x) && x>=0;}
export function measured(prompt:unknown,completion:unknown,total:unknown,cached:unknown):Verdict {
  return metering(prompt,completion,total,cached,'project.counts');
}
function metering<T extends Advice>(prompt:unknown,completion:unknown,total:unknown,cached:unknown,advice:T):Verdict<T> {
  if(!count(prompt) || !count(completion) || !count(total) || !count(cached) || !prompt || !completion ||
     prompt+completion!==total || cached>prompt) return held('usage');
  if(prompt>MAX_INPUT || completion>MAX_OUTPUT) return held('overrun');
  return {state:'review-only',advice,
    usage:{prompt,completion,total,cached,peakUncachedMicros:ceilingMicros(prompt,completion)}};
}

// JSON.parse accepts duplicate keys (including escaped spellings). Walk only
// string/brace tokens of the already-valid, size-bounded envelope and fail shut
// on duplicates. Untrusted free text never goes to disk, SQL, UI or a tool.
function decode(bytes:Uint8Array):unknown {
  if(!bytes.length || bytes.length>MAX_REPLY_BYTES) throw Error('size');
  const text=new TextDecoder('utf8',{fatal:true}).decode(bytes);
  const root:unknown=JSON.parse(text);
  const scopes:Set<string>[]=[];
  for(const match of text.matchAll(/"(?:[^"\\]|\\.)*"|[{}[\]]/g)) {
    const item=match[0];
    if(item==='{' || item==='[') {
      if(scopes.length>=16) throw Error('depth');
      scopes.push(new Set());
    } else if(item==='}' || item===']') scopes.pop();
    else if(/^[ \t\r\n]*:/.test(text.slice(match.index+item.length))) {
      const key=JSON.parse(item) as string;
      const scope=scopes.at(-1);
      if(!scope || scope.has(key) || key==='__proto__') throw Error('duplicate');
      scope.add(key);
    }
  }
  return root;
}
export const assess=(reply:Reply)=>assessFor(reply,'project.counts');
export const assessLinked=(reply:Reply)=>assessFor(reply,'metric.verify');
function assessFor<T extends Advice>(reply:Reply,tool:T):Verdict<T> {
  if(reply.status!==200) return held('http');
  try {
    const root=decode(reply.bytes);
    if(!record(root) || root.object!=='chat.completion' ||
       (root.model!==MODEL && root.model!=='DeepSeek-V4.1-Flash-1214') ||
       'error' in root || !Array.isArray(root.choices) || root.choices.length!==1) return held('envelope');
    const choice:unknown=root.choices[0];
    if(!record(choice) || choice.index!==0 || choice.finish_reason!=='stop' ||
       !record(choice.message)) return held('envelope');
    const m=choice.message;
    const shape=tool==='project.counts'?/^[ \t\n\r]*\{[ \t\n\r]*"tool"[ \t\n\r]*:[ \t\n\r]*"project\.counts"[ \t\n\r]*\}[ \t\n\r]*$/:
      /^[ \t\n\r]*\{[ \t\n\r]*"tool"[ \t\n\r]*:[ \t\n\r]*"metric\.verify"[ \t\n\r]*\}[ \t\n\r]*$/;
    if(m.role!=='assistant' || Object.keys(m).some(k=>!['role','content'].includes(k)) ||
       typeof m.content!=='string' || m.content.length>160 ||
       !shape.test(m.content))
      return held('advice');
    const u=root.usage;
    if(!record(u) || !count(u.prompt_cache_hit_tokens) || !count(u.prompt_cache_miss_tokens) ||
       u.prompt_cache_hit_tokens+u.prompt_cache_miss_tokens!==u.prompt_tokens ||
       'server_tool_use' in u ||
       ('prompt_tokens_details' in u && (!record(u.prompt_tokens_details) ||
        u.prompt_tokens_details.cached_tokens!==u.prompt_cache_hit_tokens)) ||
       ('completion_tokens_details' in u && (!record(u.completion_tokens_details) ||
         (u.completion_tokens_details.reasoning_tokens??0)!==0))) return held('usage');
    return metering(u.prompt_tokens,u.completion_tokens,u.total_tokens,u.prompt_cache_hit_tokens,tool);
  } catch { return held('envelope'); }
}

// Deliberately different from any separately reported live sample.
export function simulated(): Reply {
  return {status:200,bytes:Buffer.from(JSON.stringify({
    object:'chat.completion',model:MODEL,
    choices:[{index:0,finish_reason:'stop',message:{role:'assistant',content:'{"tool":"project.counts"}'}}],
    usage:{prompt_tokens:64,completion_tokens:8,total_tokens:72,prompt_cache_hit_tokens:0,
      prompt_cache_miss_tokens:64,prompt_tokens_details:{cached_tokens:0}}
  }))};
}
