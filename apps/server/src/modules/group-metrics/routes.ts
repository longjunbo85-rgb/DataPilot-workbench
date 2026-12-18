import type { FastifyInstance } from 'fastify';
import { projectScopedParamSchema } from '@datapilot/contracts';
import { success } from '../../http/envelope.js';
import { object } from '../etl/engine.js';
import type { EtlDeps } from '../etl/service.js';
import { execute, listOrOpen, receipt, save } from './service.js';

const root='/api/v1/projects/:projectId/metrics/group-definitions';
type Project={projectId:string};
type Definition=Project&{definitionId:string};
type Receipt=Definition&{receiptId:string};
const id=projectScopedParamSchema.properties.projectId;
const options=(...keys:string[])=>({
  bodyLimit:4096,schema:{params:{type:'object',additionalProperties:false,required:['projectId',...keys],
    properties:Object.fromEntries(['projectId',...keys].map(k=>[k,id]))}}
});
export function registerGroupMetricRegistryRoutes(app:FastifyInstance,d:EtlDeps) {
  app.get<{Params:Project}>(root,options(),async(r,reply)=>{
    reply.header('Cache-Control','no-store');
    return success(listOrOpen(d,r.params.projectId,r.query),r.id);
  });
  app.post<{Params:Project}>(root,options(),async(r,reply)=>{
    reply.header('Cache-Control','no-store');object(r.query,[]);
    const data=save(d,r.params.projectId,r.body);
    return reply.code(data.created?201:200).send(success(data,r.id));
  });
  app.get<{Params:Definition}>(root+'/:definitionId',options('definitionId'),async(r,reply)=>{
    reply.header('Cache-Control','no-store');
    return success(listOrOpen(d,r.params.projectId,r.query,r.params.definitionId),r.id);
  });
  app.post<{Params:Definition}>(root+'/:definitionId/execute',options('definitionId'),async(r,reply)=>{
    reply.header('Cache-Control','no-store');object(r.query,[]);
    const data=execute(d,r.params.projectId,r.params.definitionId,r.body);
    return reply.code(data.created?201:200).send(success(data,r.id));
  });
  app.get<{Params:Receipt}>(root+'/:definitionId/receipts/:receiptId',options('definitionId','receiptId'),async(r,reply)=>{
    reply.header('Cache-Control','no-store');object(r.query,[]);
    return success(receipt(d,r.params.projectId,r.params.definitionId,r.params.receiptId),r.id);
  });
}
