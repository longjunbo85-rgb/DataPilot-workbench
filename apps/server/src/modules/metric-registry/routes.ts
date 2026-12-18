import type { FastifyInstance, FastifyReply } from 'fastify';
import { projectScopedParamSchema } from '@datapilot/contracts';
import { success } from '../../http/envelope.js';
import { object } from '../etl/engine.js';
import { executeDefinition, openReceipt, readDefinitions, reviewReceipt, saveDefinition, type RegistryDeps } from './service.js';

const root='/api/v1/projects/:projectId/metrics/definitions';
type Project={projectId:string};
type Definition=Project & {definitionId:string};
type Receipt=Definition & {receiptId:string};
const id=projectScopedParamSchema.properties.projectId;
const scope=(more:string[])=>({
  schema:{params:{
    type:'object',additionalProperties:false,required:['projectId',...more],
    properties:Object.fromEntries(['projectId',...more].map(key=>[key,id]))
  }},bodyLimit:16*1024
});
const project=scope([]), definition=scope(['definitionId']), receipt=scope(['definitionId','receiptId']);
function sent<T extends {created:boolean}>(reply:FastifyReply,requestId:string,result:T) {
  return reply.code(result.created?201:200).send(success(result,requestId));
}

/** Explicit registration, separate from the read-only verification endpoint. No migration side effects. */
export function registerMetricRegistryRoutes(app:FastifyInstance,d:RegistryDeps) {
  app.post<{Params:Project}>(root,project,async(r,reply)=>{
    reply.header('Cache-Control','no-store'); object(r.query,[]);
    return sent(reply,r.id,saveDefinition(d,r.params.projectId,r.body));
  });
  app.get<{Params:Project}>(root,project,async(r,reply)=>{
    reply.header('Cache-Control','no-store');
    return success(readDefinitions(d,r.params.projectId,r.query),r.id);
  });
  app.get<{Params:Definition}>(root+'/:definitionId',definition,async(r,reply)=>{
    reply.header('Cache-Control','no-store');
    return success(readDefinitions(d,r.params.projectId,r.query,r.params.definitionId),r.id);
  });
  app.post<{Params:Definition}>(root+'/:definitionId/execute',definition,async(r,reply)=>{
    reply.header('Cache-Control','no-store'); object(r.query,[]);
    return sent(reply,r.id,executeDefinition(d,r.params.projectId,r.params.definitionId,r.body));
  });
  const detail=root+'/:definitionId/receipts/:receiptId';
  app.get<{Params:Receipt}>(detail,receipt,async(r,reply)=>{
    reply.header('Cache-Control','no-store'); object(r.query,[]);
    return success(openReceipt(d,r.params.projectId,r.params.definitionId,r.params.receiptId),r.id);
  });
  app.post<{Params:Receipt}>(detail+'/review',receipt,async(r,reply)=>{
    reply.header('Cache-Control','no-store'); object(r.query,[]);
    return sent(reply,r.id,reviewReceipt(d,r.params.projectId,r.params.definitionId,r.params.receiptId,r.body));
  });
}
