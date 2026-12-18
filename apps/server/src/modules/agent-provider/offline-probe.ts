import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { MODEL_LAB_MODELS, type ModelLabCase, type ModelLabProvider, type ModelLabReceipt, type ModelLabSpec,
  type ModelLabStep } from '@datapilot/contracts';
import { repoRoot } from '../../paths.js';
import { createBudget, listProviderCalls, LOCAL_PROVIDER, ollamaTestProvider, SIMULATED_LIMITS, suggest,
  simulatedProvider,type Decision,type Provider,type ProviderInput,type ToolName } from './index.js';

const model=MODEL_LAB_MODELS.ollama;
const tool:ToolName='metric.verify';
const reservation=SIMULATED_LIMITS.reservation;
const cases=['suggestion','illegal-tool','timeout','budget'] as const;
type Case=typeof cases[number]|'local';

// A private copy of the selector schema, NOT the workspace schema or a migration.
// Only a synthetic identity exists here. No business rows, commands or tool routes.
export function openProbeLedger() {
  const src=path.join(repoRoot,'apps/server/src/modules/agent-provider/schema.sql');
  const schema=readFileSync(existsSync(src)?src:path.join(repoRoot,'db/simulation/agent-provider.sql'),'utf8');
  const db=new DatabaseSync(':memory:',{enableForeignKeyConstraints:true,allowExtension:false});
  try {
    db.exec('CREATE TABLE projects(id TEXT PRIMARY KEY,status TEXT NOT NULL) STRICT;'+schema);
    const projectId=randomUUID();
    db.prepare("INSERT INTO projects VALUES(?, 'active')").run(projectId);
    return {db,projectId};
  } catch(error) { db.close();throw error; }
}

function fixture(scenario:Case,counter:{requests:number}) {
  const server=createServer({maxHeaderSize:4096,headersTimeout:1500,requestTimeout:3000},(req,res)=>{
    counter.requests++;
    req.on('error',()=>res.destroy());
    res.on('error',()=>res.destroy());
    if (req.method!=='POST' || req.url!=='/api/chat' || req.headers.authorization ||
        !req.headers['content-length'] || Number(req.headers['content-length'])>1024) {
      req.resume();res.writeHead(400).end();return;
    }
    let raw='';
    req.setEncoding('utf8');
    req.on('data',(data:string)=>{ raw+=data; });
    req.on('end',()=>{
      try {
        const input=JSON.parse(raw);
        const options=input.format?.properties?.tool?.enum;
        if(input.model!==model || input.stream!==false || input.think!==false ||
            input.options?.temperature!==0 || input.options?.num_predict!==96 ||
            input.format?.additionalProperties!==false || !Array.isArray(options) ||
            options.length!==1 || options[0]!==tool) {
          res.writeHead(422).end();return;
        }
        if(scenario==='timeout') return; // client abort must actually tear the socket down
        res.writeHead(200,{'content-type':'application/json'});
        res.end(JSON.stringify({model,done:true,done_reason:'stop',prompt_eval_count:9,eval_count:8,
          message:{role:'assistant',content:JSON.stringify({tool:scenario==='illegal-tool'?'metric.publish':tool})}}));
      } catch { res.writeHead(400).end(); }
    });
  });
  server.maxConnections=2;
  return server;
}

async function bind(server:Server) {
  await new Promise<void>((resolve,reject)=>{
    server.once('error',reject);
    server.listen({port:0,host:'127.0.0.1',exclusive:true},()=>resolve());
  });
}

async function runCase(db:DatabaseSync,projectId:string,scenario:Case) {
  const data:ProviderInput={projectId,runId:randomUUID(),requestId:randomUUID(),allowedTools:[tool],
    summary:{assetCount:3,metricCount:1,completedSteps:1}};
  const local=scenario==='local';
  const tokenLimit=local?0:scenario==='budget'?reservation-1:reservation;
  createBudget(db,{projectId,runId:data.runId,callLimit:1,tokenLimit});
  const counter={requests:0};
  const server=local?null:fixture(scenario,counter);
  try {
    if(server) await bind(server);
    const provider=server?ollamaTestProvider(server,{enabled:true,model,timeoutMs:scenario==='timeout'?350:2000}):LOCAL_PROVIDER;
    const result=await suggest(db,data,provider);
    const replay=await suggest(db,data,provider);
    const entries=listProviderCalls(db,projectId,data.runId);
    const expectedReason=local || scenario==='suggestion'?null:scenario;
    const expectedCharge=local || scenario==='budget'?0:scenario==='suggestion'?17:reservation;
    const passed=!result.replayed && replay.replayed && replay.state===result.state && entries.length===1 &&
      result.evidence===(local?'local':'simulated') && result.provider===(local?'local':'ollama') &&
      result.reason===expectedReason && result.tool===(expectedReason===null?tool:null) &&
      result.chargedTokens===expectedCharge && result.budget.spentTokens===expectedCharge &&
      result.budget.reservedTokens===0 && result.budget.calls===(scenario==='budget'?0:1) &&
      counter.requests===(local || scenario==='budget'?0:1);
    return {scenario,passed,provider:result.provider,evidence:result.evidence,state:result.state,
      tool:result.tool,reason:result.reason,chargedTokens:result.chargedTokens,accounting:result.accounting,
      httpRequests:counter.requests,replayed:replay.replayed};
  } finally {
    if(server) {
      server.closeAllConnections();
      await new Promise<void>(resolve=>server.close(()=>resolve()));
    }
  }
}

/** Deliberately separate choices; an adapter failure can never dispatch a local action. */
export async function runProviderProbe(mode:'ollama'|'local') {
  const {db,projectId}=openProbeLedger();
  try {
    const checks=[];
    const selected:readonly Case[]=mode==='local'?['local']:cases;
    for(const scenario of selected) checks.push(await runCase(db,projectId,scenario));
    return {mode,synthetic:true,liveModel:false,executedTools:0,checks};
  } finally { db.close(); }
}

type LabTrial=Omit<ModelLabReceipt,'at'|'profileVersion'>;
function fakeCompatible(kind:Exclude<ModelLabProvider,'ollama'>,mode:ModelLabCase,counter:{requests:number},timeoutMs:number):Provider {
  const alias=MODEL_LAB_MODELS[kind];
  return simulatedProvider({kind,model:alias,timeoutMs,transport:async (input,signal)=>{
    counter.requests++;
    const valid=JSON.stringify(input.messages[1])===JSON.stringify({role:'user',content:JSON.stringify({
      allowedTools:[tool],summary:{assetCount:3,metricCount:1,completedSteps:1}
    })});
    if (!valid || input.model!==alias || input.stream!==false || input.max_tokens!==96 ||
      input.temperature!==0 || input.response_format.type!=='json_object' ||
      (kind==='deepseek'?input.thinking?.type!=='disabled':input.thinking!==undefined)) {
      return {status:422,body:null};
    }
    if(mode==='timeout') return new Promise((_resolve,reject)=>{
      if(signal.aborted) reject(Error('Simulation closed'));
      else signal.addEventListener('abort',()=>reject(Error('Simulation closed')),{once:true});
    });
    return {status:200,body:{model:alias,object:'chat.completion',choices:[{index:0,finish_reason:'stop',
      message:{role:'assistant',content:JSON.stringify({tool:mode==='illegal-tool'?'metric.publish':tool})}}],
      usage:{prompt_tokens:9,completion_tokens:8,total_tokens:17}}};
  }});
}
function stepFrom(r:Decision,attempt:number):ModelLabStep {
  const reason=r.reason===null || r.reason==='budget' || r.reason==='timeout' ||
    r.reason==='illegal-tool'?r.reason:'protocol';
  return {attempt,result:r.ok?'accepted':r.attempted?'rejected':'blocked',reason,
    accounting:r.accounting==='measured'?'measured':r.accounting==='none'?'none':'reserved',
    tokens:r.chargedTokens,attempted:r.attempted};
}

/** Every trial starts with synthetic data and a new private memory ledger.
 * For the normal case, deliberately make one extra selection attempt to verify
 * the configured budget gate; excluded from any live/business usage. */
export async function runModelLab(spec:ModelLabSpec,mode:ModelLabCase):Promise<LabTrial> {
  const {db,projectId}=openProbeLedger();
  const runId=randomUUID(),counter={requests:0};
  const server=spec.kind==='ollama'?fixture(mode==='normal'?'suggestion':mode,counter):null;
  try {
    if(server) await bind(server);
    const provider=spec.kind==='ollama'?
      ollamaTestProvider(server!,{enabled:true,model,timeoutMs:spec.timeoutMs}):
      fakeCompatible(spec.kind,mode,counter,spec.timeoutMs);
    createBudget(db,{projectId,runId,callLimit:spec.callLimit,tokenLimit:spec.tokenLimit});
    let result:Decision;
    const steps:ModelLabStep[]=[];
    do {
      const data:ProviderInput={projectId,runId,requestId:randomUUID(),allowedTools:[tool],
        summary:{assetCount:3,metricCount:1,completedSteps:1}};
      result=await suggest(db,data,provider);
      const sent=counter.requests;
      const repeat=await suggest(db,data,provider);
      if(!repeat.replayed || repeat.state!==result.state || repeat.chargedTokens!==result.chargedTokens ||
        repeat.budget.calls!==result.budget.calls || repeat.budget.spentTokens!==result.budget.spentTokens ||
        sent!==counter.requests || result.evidence!=='simulated' || result.provider!==spec.kind) {
        throw Error('Simulation receipt mismatch');
      }
      steps.push(stepFrom(result,steps.length+1));
    } while(result.ok && mode==='normal' && steps.length<=spec.callLimit);
    const success=steps.some(s=>s.result==='accepted');
    const last=steps.at(-1)!;
    const status=last.reason===null || (last.reason==='budget' && success)?'passed':last.reason;
    if(result.budget.reservedTokens!==0 || result.budget.calls!==steps.filter(s=>s.attempted).length ||
      result.budget.spentTokens!==steps.reduce((n,s)=>n+s.tokens,0)) throw Error('Trial budget did not settle');
    return {case:mode,kind:spec.kind,status,evidence:'simulated',transport:server?'loopback-fixture':'in-process-fixture',
      executedTools:0,realCalls:0,usedTokens:result.budget.spentTokens,usedCalls:result.budget.calls,
      transportCalls:counter.requests,steps};
  } finally {
    if(server) {
      server.closeAllConnections();
      await new Promise<void>(resolve=>server.close(()=>resolve()));
    }
    db.close();
  }
}
