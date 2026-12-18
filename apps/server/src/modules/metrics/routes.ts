import type { FastifyInstance } from 'fastify';
import { projectScopedParamSchema } from '@datapilot/contracts';
import { success } from '../../http/envelope.js';
import { object } from '../etl/engine.js';
import { registerCatalog } from '../metric-catalog/routes.js';
import { verifyGroupMetric } from './group.js';
import { verifyProjectMetrics } from './bindings.js';
import { verifyPair } from './pair.js';
import type { EtlDeps } from '../etl/service.js';
import { savePair, executePair, pairArchive, pairHistory } from './pair-archive.js';
import { checkPairRatio, parsePairRatioQuery } from '../pair-ratio/bindings.js';
import { executeRatio, listRatio, ratioHistory, saveRatio } from '../pair-ratio/store.js';
import { checkMetricRepair, diagnoseMetricRepair } from './repair.js';

export function registerMetricRoutes(app:FastifyInstance,d:EtlDeps) {
  registerCatalog(app,d);
  const archive='/api/v1/projects/:projectId/metrics/pair-definitions';
  type Project={projectId:string};
  type Definition=Project&{definitionId:string};
  type Receipt=Definition&{receiptId:string};
  const options=(...extra:string[])=>{
    const required=['projectId',...extra];
    return {bodyLimit:8192,schema:{params:{type:'object',required,additionalProperties:false,
      properties:Object.fromEntries(required.map(k=>[k,projectScopedParamSchema.properties.projectId]))}}};
  };
  app.get<{Params:Project}>(archive,options(),async(r,reply)=>{
    reply.header('Cache-Control','no-store');object(r.query,[]);
    return success(pairArchive(d,r.params.projectId),r.id);
  });
  app.post<{Params:Project}>(archive,options(),async(r,reply)=>{
    reply.header('Cache-Control','no-store');object(r.query,[]);
    const data=savePair(d,r.params.projectId,r.body);
    return reply.code(data.created?201:200).send(success(data,r.id));
  });
  app.post<{Params:Definition}>(archive+'/:definitionId/execute',options('definitionId'),async(r,reply)=>{
    reply.header('Cache-Control','no-store');object(r.query,[]);
    const data=executePair(d,r.params.projectId,r.params.definitionId,r.body);
    return reply.code(data.created?201:200).send(success(data,r.id));
  });
  app.get<{Params:Receipt}>(archive+'/:definitionId/receipts/:receiptId',options('definitionId','receiptId'),async(r,reply)=>{
    reply.header('Cache-Control','no-store');object(r.query,[]);
    const {projectId,definitionId,receiptId}=r.params;
    return success(pairHistory(d,projectId,definitionId,receiptId),r.id);
  });
  const ratio='/api/v1/projects/:projectId/metrics/pair-ratio-definitions';
  app.post<{Params:Project}>('/api/v1/projects/:projectId/metrics/pair-ratio-check',options(),async(r,reply)=>{
    reply.header('Cache-Control','no-store');object(r.query,[]);
    return success(checkPairRatio(d,r.params.projectId,parsePairRatioQuery(r.body)).report,r.id);
  });
  app.get<{Params:Project}>(ratio,options(),async(r,reply)=>{
    reply.header('Cache-Control','no-store');object(r.query,[]);
    return success(listRatio(d,r.params.projectId),r.id);
  });
  app.post<{Params:Project}>(ratio,options(),async(r,reply)=>{
    reply.header('Cache-Control','no-store');object(r.query,[]);
    const out=saveRatio(d,r.params.projectId,r.body);
    return reply.code(out.created?201:200).send(success(out,r.id));
  });
  app.post<{Params:Definition}>(ratio+'/:definitionId/execute',options('definitionId'),async(r,reply)=>{
    reply.header('Cache-Control','no-store');object(r.query,[]);
    const out=executeRatio(d,r.params.projectId,r.params.definitionId,r.body);
    return reply.code(out.created?201:200).send(success(out,r.id));
  });
  app.get<{Params:Receipt}>(ratio+'/:definitionId/receipts/:receiptId',options('definitionId','receiptId'),async(r,reply)=>{
    reply.header('Cache-Control','no-store');object(r.query,[]);
    return success(ratioHistory(d,r.params.projectId,r.params.definitionId,r.params.receiptId),r.id);
  });

  app.post<{Params:{projectId:string}}>('/api/v1/projects/:projectId/metrics/pair-check',
    {schema:{params:projectScopedParamSchema},bodyLimit:4096},
    async (request,reply)=>{
      reply.header('Cache-Control','no-store');
      object(request.query,[]);
      return success(verifyPair(d,request.params.projectId,request.body),request.id);
    });
  app.post<{Params:{projectId:string}}>('/api/v1/projects/:projectId/metrics/group-check',
    {schema:{params:projectScopedParamSchema},bodyLimit:4096},
    async (request,reply)=>{
      reply.header('Cache-Control','no-store');
      object(request.query,[]);
      return success(verifyGroupMetric(d,request.params.projectId,request.body),request.id);
    });
  for(const action of ['diagnose','verify'] as const){
    app.post<{Params:{projectId:string}}>('/api/v1/projects/:projectId/metrics/repair/'+action,
      {schema:{params:projectScopedParamSchema},bodyLimit:16*1024},
      async (request,reply)=>{
        reply.header('Cache-Control','no-store');
        object(request.query,[]);
        const work=action==='diagnose'?diagnoseMetricRepair:checkMetricRepair;
        return success(work(d,request.params.projectId,request.body),request.id);
      });
  }
  app.post<{Params:{projectId:string}}>('/api/v1/projects/:projectId/metrics/verify',
    {schema:{params:projectScopedParamSchema},bodyLimit:16*1024},
    async (request,reply)=>{
      reply.header('Cache-Control','no-store');
      object(request.query,[]);
      return success(verifyProjectMetrics(d,request.params.projectId,request.body),request.id);
    });
}
