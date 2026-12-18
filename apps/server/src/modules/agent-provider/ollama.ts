import { request, Server } from 'node:http';
import { invalid } from '../etl/engine.js';
import { TOOL_NAMES, type SimulationRequest, type SimulationTransport, type ToolName } from './types.js';

// Native Ollama wire protocol, independent of the test fixture and of the
// planner. No execution capability, client-supplied URL, proxy, key or prompt.
const loopback='127.0.0.1';
const maxReplyBytes=8192;
const json=(v:unknown):v is Record<string,unknown>=>
  !!v && typeof v==='object' && !Array.isArray(v) && Object.getPrototypeOf(v)===Object.prototype;
const positive=(n:unknown):n is number=>typeof n==='number' && Number.isSafeInteger(n) && n>0;
function count(n:unknown,max:number) {
  if (n!==0 && (!positive(n) || n>max)) invalid('匿名统计无效');
  return n;
}

export function ollamaChatRequest(input:SimulationRequest) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}(:[a-zA-Z0-9][a-zA-Z0-9._-]{0,31})?$/.test(input.model) ||
      /cloud/i.test(input.model)) invalid('仅支持明确的本机模型标签');
  // Reconstruct rather than forwarding any prompt or extras from the common envelope.
  const context:unknown=JSON.parse(input.messages[1].content);
  if (!json(context) || !json(context.summary) || !Array.isArray(context.allowedTools) ||
      !context.allowedTools.length || context.allowedTools.length>TOOL_NAMES.length ||
      new Set(context.allowedTools).size!==context.allowedTools.length ||
      context.allowedTools.some(x=>!TOOL_NAMES.includes(x))) invalid('仅可选取本步允许的工具');
  const tools:ToolName[]=[...context.allowedTools];
  const summary={assetCount:count(context.summary.assetCount,1_000_000),
    metricCount:count(context.summary.metricCount,1_000_000),completedSteps:count(context.summary.completedSteps,100)};
  const format={type:'object',additionalProperties:false,required:['tool'],
    properties:{tool:{type:'string',enum:tools}}};
  const body={model:input.model,stream:false,think:false,format,
    messages:[{role:'system',content:'Select one allowed tool. Return only a JSON object with the tool name, no arguments. Schema: '+JSON.stringify(format)},
      {role:'user',content:JSON.stringify({allowedTools:tools,summary})}],
    options:{temperature:0,num_predict:96}};
  const encoded=Buffer.from(JSON.stringify(body),'utf8');
  if (encoded.length>1024) invalid('选步请求超过模拟上限');
  return encoded;
}

const durations=['total_duration','load_duration','prompt_eval_duration','eval_duration'];
const envelope=new Set(['model','created_at','done','done_reason','message',
  'prompt_eval_count','prompt_eval_cached_count','eval_count',...durations]);

// This bridge translates only a completed Ollama chat reply to the existing
// selector contract. parseSuggestion still owns exact-name, usage and tool gates.
export function normalizeOllamaChat(raw:string,model:string):unknown {
  let b:unknown;
  try { b=JSON.parse(raw); } catch { return null; }
  if (!json(b)) return null;
  const prompt=b.prompt_eval_count,completion=b.eval_count;
  const usage={prompt_tokens:prompt,completion_tokens:completion,
    total_tokens:positive(prompt)&&positive(completion)?prompt+completion:null};
  const m=b.message;
  // Count member names in the original two-level JSON, including escaped
  // identifiers. JSON.parse on its own would silently accept duplicate fields.
  const memberCount=[...raw.matchAll(/"(?:[^"\\]|\\.)*"\s*(:)?/g)].filter(x=>x[1]).length;
  if (!json(m) || memberCount!==Object.keys(b).length+Object.keys(m).length ||
      Object.keys(b).some(k=>!envelope.has(k)) ||
      Object.keys(m).some(k=>k!=='role' && k!=='content') ||
      b.done!==true || b.done_reason!=='stop' || b.model!==model ||
      m.role!=='assistant' || typeof m.content!=='string' || m.content.length>128 ||
      (b.created_at!==undefined && (typeof b.created_at!=='string' || b.created_at.length>64)) ||
      durations.some(key=>b[key]!==undefined && b[key]!==0 && !positive(b[key])) ||
      (b.prompt_eval_cached_count!==undefined && b.prompt_eval_cached_count!==0 &&
        (!positive(b.prompt_eval_cached_count) || !positive(prompt) || b.prompt_eval_cached_count>prompt))) {
    return {choices:[],usage}; // still allow overrun accounting, never accept the proposed tool
  }
  return {model,usage,choices:[{index:0,finish_reason:'stop',message:{role:'assistant',content:m.content}}]};
}

function postChat(port:number,model:string,body:Buffer,signal:AbortSignal):ReturnType<SimulationTransport> {
  return new Promise((resolve,reject)=>{
    const fail=()=>reject(Error('Ollama transport unavailable'));
    const bad=()=>resolve({status:200,body:null});
    const req=request({host:loopback,family:4,port,method:'POST',path:'/api/chat',agent:false,
      signal,maxHeaderSize:4096,headers:{'content-type':'application/json','content-length':body.length,
        accept:'application/json',connection:'close'}},res=>{
      res.on('error',fail);
      res.on('aborted',fail);
      if (res.statusCode!==200) {
        resolve({status:res.statusCode??0,body:null});
        res.destroy(); // no redirect or retry, never retain an error page
        return;
      }
      if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(res.headers['content-type']??'') ||
          res.headers['content-encoding'] || Number(res.headers['content-length']??0)>maxReplyBytes) {
        bad();res.destroy();return;
      }
      let bytes=0;
      const chunks:Buffer[]=[];
      res.on('data',(chunk:Buffer)=>{
        bytes+=chunk.length;
        if(bytes>maxReplyBytes) {bad();res.destroy();return;}
        chunks.push(chunk);
      });
      res.on('end',()=>{
        if(!res.complete || bytes>maxReplyBytes) return bad();
        try {
          const text=new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks));
          resolve({status:200,body:normalizeOllamaChat(text,model)});
        } catch { bad(); }
      });
    });
    req.once('error',fail);
    req.end(body);
  });
}

// The only network capability exported by this release requires possession of
// a currently listening, in-process fixture. No production port is reachable.
export function fixtureTransport(server:Server):SimulationTransport {
  function fixturePort() {
    const a=server instanceof Server && server.listening && server.address();
    if (!a || typeof a==='string' || a.address!==loopback || a.port===11434 || a.port<1024) {
      invalid('仅允许本进程的临时回环测试服务');
    }
    return a.port;
  }
  const port=fixturePort();
  return (input,signal)=>{
    const body=ollamaChatRequest(input);
    if(fixturePort()!==port || signal.aborted) throw Error('Fixture closed');
    return postChat(port,input.model,body,signal);
  };
}
