import type { FastifyInstance } from 'fastify';
import { projectScopedParamSchema } from '@datapilot/contracts';
import { success } from '../../http/envelope.js';
import { object } from './engine.js';
import { execute, history, listTasks, preview, saveTask, type EtlDeps } from './service.js';

const root = '/api/v1/projects/:projectId/etl/tasks';
const task = root+'/:taskId';
const taskParams = {
  type:'object', additionalProperties:false, required:['projectId','taskId'],
  properties:{...projectScopedParamSchema.properties,taskId:projectScopedParamSchema.properties.projectId}
} as const;
type Project = {Params:{projectId:string}};
type Task = {Params:{projectId:string;taskId:string}};

export function registerEtlRoutes(app:FastifyInstance,d:EtlDeps) {
  const projectOpts = {schema:{params:projectScopedParamSchema},bodyLimit:32*1024};
  const taskOpts = {schema:{params:taskParams},bodyLimit:2048};
  app.get<Project>(root,projectOpts,async (r,reply)=>{
    reply.header('Cache-Control','no-store');
    return success(listTasks(d,r.params.projectId,r.query),r.id);
  });
  app.post<Project>(root,projectOpts,async (r,reply)=>{
    reply.header('Cache-Control','no-store');
    object(r.query,[]);
    const saved = saveTask(d,r.params.projectId,r.body);
    return reply.code(saved.replayed?200:201).send(success(saved,r.id));
  });
  app.post<Task>(task+'/preview',taskOpts,async (r,reply)=>{
    reply.header('Cache-Control','no-store');
    object(r.query,[]);
    return success(preview(d,r.params.projectId,r.params.taskId,r.body),r.id);
  });
  app.post<Task>(task+'/execute',taskOpts,async (r,reply)=>{
    reply.header('Cache-Control','no-store');
    object(r.query,[]);
    const outcome = execute(d,r.params.projectId,r.params.taskId,r.body);
    return reply.code(outcome.replayed?200:201).send(success(outcome,r.id));
  });
  app.get<Task>(task+'/attempts',taskOpts,async (r,reply)=>{
    reply.header('Cache-Control','no-store');
    return success(history(d,r.params.projectId,r.params.taskId,r.query),r.id);
  });
}
