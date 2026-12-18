// Explicit opt-in. Only the user's question and aggregate counts are sent.
import type {FastifyInstance} from 'fastify';
import {AppError} from '../../errors.js';
const actions=['june','july','inspect','repair','verify'] as const;
type Action=typeof actions[number];
type Meta={month:number;subjects:number;contracts:number;payments:number};
export {localPlan} from '@datapilot/contracts';
export async function plan(question:string,meta:Meta,provider:{url:string;model:string;key?:string},send=fetch){
  const url=new URL(provider.url);
  if(!['127.0.0.1','localhost','[::1]'].includes(url.hostname)&&url.protocol!=='https:')throw Error('远程模型必须使用 HTTPS');
  const res=await send(url,{method:'POST',redirect:'error',headers:{'Content-Type':'application/json',...(provider.key?{Authorization:'Bearer '+provider.key}:{})},
    signal:AbortSignal.timeout(18000),body:JSON.stringify({model:provider.model,temperature:0,max_tokens:96,
    ...(url.hostname==='api.deepseek.com'?{thinking:{type:'disabled'},response_format:{type:'json_object'}}:{}),messages:[
     {role:'system',content:'只选择一项操作并返回 JSON {"action":"inspect"}。inspect 定位差额，repair 先按合同汇总，june 六月，july 七月，verify 核验。不可输出数据或计算值。'},
     {role:'user',content:JSON.stringify({question,meta})}
    ]})});
  if(!res.ok)throw Error('模型服务不可用');
  const data=await res.json() as {choices?:{message:{content:string}}[]};
  const output=JSON.parse(data.choices?.[0]?.message.content??'{}') as {action:Action};
  if(!actions.includes(output.action)||Object.keys(output).length!==1)throw Error('模型未返回允许的操作');
  return output.action;
}
export function registerAssistant(app:FastifyInstance){
 const url=process.env.DATAPILOT_LLM_URL,model=process.env.DATAPILOT_LLM_MODEL;
 let remaining=Math.max(0,Math.min(100,Math.floor(Number(process.env.DATAPILOT_LLM_CALLS)||0)));
 let busy=false;
 app.get('/api/v1/ledger/assistant',async()=>({enabled:!!(url&&model&&remaining),model:model??'',remaining}));
 app.post<{Body:{question:string;meta:Meta}}>('/api/v1/ledger/assistant',{bodyLimit:4096},async req=>{
   const q=req.body?.question,meta=req.body?.meta;
   if(typeof q!=='string'||q.length>200||!q.trim()||!meta||![meta.month,meta.subjects,meta.contracts,meta.payments].every(n=>Number.isSafeInteger(n)&&n>=0&&n<=5000))throw new AppError(400,'VALIDATION_FAILED','问题或数据概况无效');
   if(!url||!model||busy||remaining<=0||req.headers['x-datapilot-confirm']!=='once')throw new AppError(409,'VALIDATION_FAILED','未启用模型、请求进行中或未授权');
   busy=true;remaining--;
   try {
     const {month,subjects,contracts,payments}=meta;
     const action=await plan(q,{month,subjects,contracts,payments},{url,model,key:process.env.DATAPILOT_LLM_KEY});
     return {model,remaining,action,id:req.id};
   }catch{throw new AppError(409,'VALIDATION_FAILED','模型超时、不可用或返回无效指令，可切换到本地规则')}
   finally{busy=false}
 });
}
