import type { FastifyInstance, FastifyReply } from 'fastify';
import { projectScopedParamSchema } from '@datapilot/contracts';
import { withReadTransaction } from '../../db/transaction.js';
import { AppError } from '../../errors.js';
import { success } from '../../http/envelope.js';
import { object } from '../etl/engine.js';
import type { EtlDeps } from '../etl/service.js';
import { JOIN_LIMITS } from '../multi-pilot/request.js';
import { attempts, list } from './repository.js';
import { executeJoin, previewJoin } from './service.js';

const root='/api/v1/projects/:projectId/etl/join-tasks';
type Project={Params:{projectId:string}};
type Task={Params:{projectId:string;taskId:string}};
const projectOpts={schema:{params:projectScopedParamSchema},bodyLimit:48*1024};
const taskOpts={schema:{params:{
  type:'object',additionalProperties:false,required:['projectId','taskId'],
  properties:{...projectScopedParamSchema.properties,taskId:projectScopedParamSchema.properties.projectId}
}},bodyLimit:2048};

/** Explicit registration only. This prototype never migrates an application DB. */
export function registerJoinEtlRoutes(app:FastifyInstance,d:EtlDeps) {
  d.db.prepare('SELECT j.task_id FROM etl_join_inputs j JOIN etl_join_lineage_edges e ON e.task_id=j.task_id LIMIT 0').all();
  let running=0;
  async function protect<T>(reply:FastifyReply,fn:(signal:AbortSignal)=>Promise<T>) {
    reply.header('Cache-Control','no-store');
    if (running>=JOIN_LIMITS.concurrent) throw new AppError(429,'VALIDATION_FAILED','双表加工并发已满',{retryable:true});
    const controller=new AbortController();
    const abort=()=>controller.abort();
    reply.raw.once('close',abort);
    running++;
    try {return await fn(controller.signal);}
    finally {running--;reply.raw.removeListener('close',abort);}
  }
  app.get<Project>(root,projectOpts,async(r,reply)=>{
    reply.header('Cache-Control','no-store');
    return success(withReadTransaction(d.db,()=>list(d,r.params.projectId,r.query)),r.id);
  });
  app.post<Project>(root+'/preview',projectOpts,async(r,reply)=>{
    object(r.query,[]);
    const data=await protect(reply,s=>previewJoin(d,r.params.projectId,r.body,s));
    return success(data,r.id);
  });
  app.post<Task>(root+'/:taskId/preview',taskOpts,async(r,reply)=>{
    object(r.query,[]);
    const data=await protect(reply,s=>previewJoin(d,r.params.projectId,r.body,s,r.params.taskId));
    return success(data,r.id);
  });
  app.post<Task>(root+'/:taskId/execute',taskOpts,async(r,reply)=>{
    object(r.query,[]);
    const data=await protect(reply,s=>executeJoin(d,r.params.projectId,r.params.taskId,r.body,s));
    return reply.code(data.replayed?200:201).send(success(data,r.id));
  });
  app.get<Task>(root+'/:taskId/attempts',taskOpts,async(r,reply)=>{
    reply.header('Cache-Control','no-store');
    return success(withReadTransaction(d.db,()=>attempts(d,r.params.projectId,r.params.taskId,r.query)),r.id);
  });
}
