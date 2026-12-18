import type {FastifyInstance,FastifyRequest,FastifyReply} from 'fastify';
import {AppError} from '../../errors.js';
import {success} from '../../http/envelope.js';
import {withReadTransaction,withTransaction} from '../../db/transaction.js';
import {identifier,object,requireProject,sha,stale,type EngineDeps} from '../etl/engine.js';
import {computeStats,parseStatsRule} from './engine.js';
import {recomputeStats} from './independent.js';
import {sourceRows,access,type Perm} from './source.js';
import {KIND,stage,draftId,put,undoOwned,get,scopeCurrent,verification,verifyStamp,present,type Saved} from './store.js';
import {download} from './export.js';
const base='/api/v1/projects/:projectId/summary-stats/';
type P={projectId:string,id:string};
const invalid=(msg:string):never=>{throw new AppError(422,'VALIDATION_FAILED',msg);};
function choice(raw:unknown,save=false){
  const o=object(raw,['assetId','versionId','rule','confirm',...(save?['stamp','requestId']:[])]);
  if(o.confirm!==true)return invalid('请先确认统计期间、单位、范围和缺失处理。');
  return {assetId:identifier(o.assetId),versionId:identifier(o.versionId),rule:parseStatsRule(o.rule)};
}
async function guard(req:FastifyRequest,reply:FastifyReply){
  reply.header('Cache-Control','no-store').header('Cross-Origin-Resource-Policy','same-origin');
  const origin=req.headers.origin;
  if((req.headers['sec-fetch-site']!==undefined&&req.headers['sec-fetch-site']!=='same-origin')||(origin!==undefined&&origin!=='http://'+req.headers.host&&origin!=='https://'+req.headers.host))throw new AppError(403,'FORBIDDEN','仅限同源本地工作台。');
  object(req.query,[]);if(req.method==='POST'&&req.headers['content-type']?.split(';')[0]?.trim()!=='application/json')return invalid('仅接受明确的 JSON 命令。');
}
export function registerStatsRoutes(app:FastifyInstance,d:EngineDeps,quality:Perm['quality'],repo:Perm['repo']){
  const perm={quality,repo},opts={preValidation:guard,bodyLimit:24*1024},reads={preValidation:guard};
  const summary=(p:string,b:ReturnType<typeof choice>)=>{
    const {rule,...pin}=b,data=sourceRows(d,perm,p,pin,rule),scopeHash=sha(JSON.stringify([pin,...data.upstream].map(x=>access(d,p,x).auth)));
    const result=computeStats(rule,data.rows),stamp=sha(JSON.stringify([KIND,p,b,data.bindings,result,sha(JSON.stringify(data.evidence))]));
    return {projectId:p,source:data.source,scopeHash,rule,result,evidence:data.evidence,upstream:data.upstream,stamp};
  };
  const open=(p:string,id:string)=>{const s=get(d,p,id),current=scopeCurrent(d,p,s);return present(s,current,verification(d,p,s));};
  app.post<{Params:P}>(base+'preview',opts,async req=>success(withReadTransaction(d.db,()=>present({...summary(req.params.projectId,choice(req.body)),id:null,createdAt:null},true,null)),req.id));
  app.post<{Params:P}>(base+'save',opts,async req=>{
    const p=req.params.projectId,b=choice(req.body,true),r=req.body as Record<string,unknown>,id=draftId(p,identifier(r.requestId));
    if(typeof r.stamp!=='string'||!/^[0-9a-f]{64}$/.test(r.stamp))return invalid('请先完成预览并核对范围，再保存草稿。');
    const stamp=r.stamp,owned:{path?:string,data?:string}={};
    try{
      const result=withTransaction(d.db,()=>{
        requireProject(d,p);
        if(d.db.prepare('SELECT 1 FROM evidence_records WHERE project_id=? AND id=? AND kind=? AND stage=?').get(p,id,KIND,stage)){
          const prior=open(p,id);
          if(prior.stamp!==stamp||prior.source.assetId!==b.assetId||prior.source.versionId!==b.versionId||JSON.stringify(prior.rule)!==JSON.stringify(b.rule))return stale('同一请求编号已用于其他范围，未重复保存。');
          return prior;
        }
        const calculated=summary(p,b);if(stamp!==calculated.stamp)return stale('源表、授权或规则发生变化，请重新预览。');
        const saved:Saved={...calculated,id,createdAt:new Date().toISOString()};put(d,p,saved,owned);return present(saved,true,null);
      });
      return success(result,req.id);
    }catch(e){if(owned.path)undoOwned(owned);throw e;}
  });
  app.get<{Params:P}>(base+'history',reads,async req=>{
    const p=req.params.projectId;return success(withReadTransaction(d.db,()=>{
      requireProject(d,p);const ids=d.db.prepare('SELECT id FROM evidence_records WHERE project_id=? AND kind=? AND stage=? ORDER BY created_at DESC,id DESC LIMIT 101').all(p,KIND,stage);
      if(ids.length>100)return stale('历史清单超出完整读取范围，未返回部分结果。');
      let restricted=0;
      const items=ids.flatMap(i=>{
        try{const r=open(p,String(i.id));return [{id:r.id,assetName:r.source.assetName,versionId:r.source.versionId,createdAt:r.createdAt,status:r.status,mode:r.rule.mode,current:r.current}];}
        catch(e){if(e instanceof AppError&&e.message==='源表或上游来源已停用、缺失或不属于此项目。'){restricted++;return [];}throw e;}
      });return {projectId:p,items,restricted};
    }),req.id);
  });
  app.get<{Params:P}>(base+'results/:id',reads,async req=>success(withReadTransaction(d.db,()=>open(req.params.projectId,req.params.id)),req.id));
  app.post<{Params:P}>(base+':id/verify',opts,async req=>{
    if(object(req.body,['confirm']).confirm!==true)return invalid('独立复算需要明确确认。');
    const p=req.params.projectId,id=identifier(req.params.id);return success(withTransaction(d.db,()=>{
      const s=get(d,p,id);if(!scopeCurrent(d,p,s))return stale('历史输入不再是当前版本；不能将旧报告核为当前。');
      const existing=verification(d,p,s);if(existing)return present(s,true,existing);
      const data=sourceRows(d,perm,p,{assetId:s.source.assetId,versionId:s.source.versionId},s.rule);
      const fingerprint=sha(JSON.stringify([KIND,p,{assetId:s.source.assetId,versionId:s.source.versionId,rule:s.rule},data.bindings,s.result,sha(JSON.stringify(data.evidence))]));
      if(fingerprint!==s.stamp||JSON.stringify(data.evidence)!==JSON.stringify(s.evidence))return stale('来源版本、原始行或上游授权已变化；未签发复算回执。');
      const check=recomputeStats(s.rule,data.rows,s.result);
      if(!check.verified)return stale('独立复算不同：'+check.differences.slice(0,8).join('；')+'。未签发复算回执。');
      verifyStamp(d,p,s);return present(s,true,verification(d,p,s));
    }),req.id);
  });
  app.post<{Params:P}>(base+'results/:id/export',opts,async(req,rep)=>{
    const r=object(req.body,['format','confirm']);if(r.confirm!==true||!['details','summary','csv'].includes(String(r.format)))return invalid('请先确认下载范围；若包含分组标识或原始行位置，请在分享前核对。');
    const x=withReadTransaction(d.db,()=>{const s=open(req.params.projectId,req.params.id);if(!s.current)return stale('来源已更新，本次只可查看历史，不能按当前口径导出。');return download(s,r.format as 'details'|'summary'|'csv');});
    return rep.header('Content-Type',x.type).header('Content-Disposition','attachment; filename="DataPilot-statistics-'+String(r.format)+'.'+x.ext+'"').header('X-Content-Type-Options','nosniff').send(x.body);
  });
}
