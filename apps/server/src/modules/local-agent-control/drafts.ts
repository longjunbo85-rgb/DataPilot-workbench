import { randomUUID } from 'node:crypto';
import { withReadTransaction } from '../../db/transaction.js';
import { AppError } from '../../errors.js';
import { identifier, invalid, object, requireProject, sha, stale } from '../etl/engine.js';
import { inventoryVersion, parsePin, planFor, positive, type AgentDeps, type MetricPin } from '../local-agent/model.js';
import { createDraftRun } from './service.js';
import { draftBasis } from './draft-scope.js';
import { policies as toolDescriptions } from './tool-policy.js';

const lifetime=15*60*1000;
const validHash=/^[a-f0-9]{64}$/;


function intent(input:unknown) {
  if(typeof input!=='string' || !input.trim() || input.length>180 || Buffer.from(input).toString()!==input ||
    /[\p{Cc}\p{Cf}]/u.test(input)) invalid('请输入 1 至 180 字的单句，不要输入密钥、SQL 或业务明细');
  const s=input.normalize('NFKC').toLowerCase().trim().replace(/\s+/g,'')
    .replace(/^(?:请)?(?:你)?(?:帮我|给我)?/,'').replace(/[。.!?？]+$/,'');
  if(/^(?:盘点(?:一下)?(?:(?:当前|本)?项目(?:中|里|内)?的?)?(?:所有)?(?:数据表|资产)?|(?:看看|查看|列出|理解)(?:(?:当前|本)?项目(?:中|里的?|内的?)?(?:的)?)?(?:所有)?(?:数据表|资产|表))$/.test(s)) return 'inventory';
  if(/^(?:(?:复算|复核|核对|核验|验证)(?:一下)?(?:当前|已保存的?)?(?:的)?(?:回款率|回款指标|指标(?:结果)?)|(?:检查|看看)(?:一下)?(?:当前|已保存的?)?(?:的)?(?:回款率|回款指标|指标(?:结果)?)(?:是否)?(?:可信|正确|准确)|回款率(?:是否)?(?:可信|正确|准确))$/.test(s)) return 'verify';
  invalid('这个说法暂未覆盖。试试“盘点当前项目的数据表”或“检查当前指标结果是否可信”。不会执行其他请求');
}
type PublicDraft=ReturnType<typeof makeDraft>;
type Stored={draft:PublicDraft; metric:MetricPin|null; confirmed:boolean};

function makeDraft(d:AgentDeps,p:string,mode:ReturnType<typeof intent>,metric:MetricPin|null,callLimit:number,countsVersion:1|2) {
  const basis=draftBasis(d,p,metric,countsVersion);
  const id=randomUUID(),expiresAt=Date.now()+lifetime,tools=planFor(metric);
  if(callLimit<tools.length) invalid('这份草案需要两次建议，请先调高建议次数上限');
  const planHash=sha(JSON.stringify({v:1,id,projectId:p,mode,tools,metric,scopeHash:basis.scopeHash,callLimit,expiresAt}));
  return {id,projectId:p,mode,source:'local-rules' as const,planHash,expiresAt,callLimit,
    goal:mode==='inventory'?'盘点当前项目可用资产':'检查已保存回款指标是否可信',
    risks:mode==='inventory'?['只统计资产与指标，不判断表的业务含义或主键。']:
      ['不自行改变日期、金额单位和统计粒度；输入或签认变动时需要重做草案。'],
    steps:tools.map((tool,index)=>({step:index+1,tool,...toolDescriptions[tool],requiresConfirmation:true as const})),...basis};
}

export function localPlanDrafts(d:AgentDeps) {
  // Unconfirmed drafts never enter SQLite, backups, request logs or browser
  // storage. The only durable result is an explicitly confirmed T8 run.
  const drafts=new Map<string,Stored>();
  function find(p:string,body:Record<string,unknown>) {
    requireProject(d,p);
    const id=identifier(body.draftId);
    const row=drafts.get(id);
    if(!row || row.draft.projectId!==p) throw new AppError(404,'ROUTE_NOT_FOUND','当前项目没有此草案，请重新生成');
    if(row.draft.expiresAt<=Date.now()) {
      drafts.delete(id);stale('草案已过期，请重新生成');
    }
    if(typeof body.planHash!=='string' || !validHash.test(body.planHash) || row.draft.planHash!==body.planHash) {
      stale('草案内容不匹配，请重新生成');
    }
    return row;
  }
  function preview(p:string,body:unknown) {
    const b=object(body,['prompt','metric','callLimit','countsVersion']);
    const mode=intent(b.prompt),pin=parsePin(b.metric);
    if(mode==='verify' && !pin) invalid('请先在核对范围中选择要复算的已保存指标，再生成草案');
    if(mode==='inventory' && pin) invalid('盘点草案不复算指标，请把核对范围切换为“仅盘点项目”');
    const metric=mode==='verify'?pin:null;
    const limit=b.callLimit===undefined?4:positive(b.callLimit,8);
    for(const [id,row] of drafts) if(row.draft.expiresAt<=Date.now()) drafts.delete(id);
    // Never replace a still valid confirmation ticket silently.
    if(drafts.size>=128) throw new AppError(429,'VALIDATION_FAILED','草案达到上限，请先取消旧草案或等待过期');
    const draft=withReadTransaction(d.db,()=>makeDraft(d,p,mode,metric,limit,inventoryVersion(b.countsVersion)));
    drafts.set(draft.id,{draft,metric,confirmed:false});
    return {draft};
  }
  function cancel(p:string,body:unknown) {
    const row=find(p,object(body,['draftId','planHash']));
    if(row.confirmed) stale('草案已进入任务记录，如需取消请停止该受控任务');
    drafts.delete(row.draft.id);
    return {cancelled:true};
  }
  function confirm(p:string,body:unknown) {
    const b=object(body,['draftId','planHash','confirmRead']);
    if(b.confirmRead!==true) invalid('请先明确授权本次计划在当前项目内只读核对');
    const row=find(p,b);
    const result=createDraftRun(d,p,row.draft.id,row.metric,row.draft.callLimit,row.draft.scopeHash,row.draft.countsVersion);
    row.confirmed=true;
    return result;
  }
  return {preview,cancel,confirm};
}
