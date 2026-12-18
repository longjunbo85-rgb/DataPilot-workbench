import type {FastifyInstance} from 'fastify';
import {AppError} from '../../errors.js';
import {success} from '../../http/envelope.js';
import {object} from '../etl/engine.js';
import {sha} from '../connector-lab/fixture.js';
import type {A07Training} from './service.js';
const route='/api/v1/training/a07';
type Project={Params:{projectId:string}};
export function registerA07Routes(app:FastifyInstance,a:A07Training){
  app.get(route,async(r,reply)=>{
    reply.header('cache-control','no-store');object(r.query,[]);
    return success({material:a.material(),recent:a.recent()},r.id);
  });
  app.get<{Params:{name:string}}>(route+'/files/:name',async(r,reply)=>{
    object(r.query,[]);const f=a.fixture(r.params.name);
    return reply.header('cache-control','no-store')
      .header('content-disposition','attachment; filename="'+f.meta.name+'"')
      .header('x-content-sha256',f.meta.sha256).type('text/csv; charset=utf-8').send(f.bytes);
  });
  app.post(route+'/sessions',{bodyLimit:2048},async(r,reply)=>{
    reply.header('cache-control','no-store');object(r.query,[]);const out=a.create(r.body);
    return reply.code(out.replayed?200:201).send(success(out,r.id));
  });
  const view=route+'/sessions/:projectId';
  app.get<Project>(view,async(r,reply)=>{
    reply.header('cache-control','no-store');object(r.query,[]);
    return success(a.view(r.params.projectId),r.id);
  });
  app.post<Project>(view+'/steps',{bodyLimit:2048},async(r,reply)=>{
    reply.header('cache-control','no-store');object(r.query,[]);
    return success(a.run(r.params.projectId,r.body),r.id);
  });
  app.get<Project>(view+'/attempts',async(r,reply)=>{
    reply.header('cache-control','no-store');object(r.query,[]);
    return success(a.learnerView(r.params.projectId),r.id);
  });
  let running=0;
  app.post<Project>(view+'/attempts',{bodyLimit:12*1024},async(r,reply)=>{
    object(r.query,[]);reply.header('cache-control','no-store');
    if(running>=2)throw new AppError(429,'VALIDATION_FAILED','本机试算繁忙，请稍后再提交。',{retryable:true});
    const signal=new AbortController(),closed=()=>signal.abort();
    running++;reply.raw.once('close',closed);
    try{
      const result=await a.submitLearner(r.params.projectId,r.body,signal.signal);
      return reply.code(result.replayed?200:201).send(success(result,r.id));
    }finally{running--;reply.raw.removeListener('close',closed);}
  });
  app.get<Project>(view+'/learner-summary',async(r,reply)=>{
    object(r.query,[]);const summary=a.learnerSummary(r.params.projectId),json=JSON.stringify(summary)+'\n';
    return reply.header('cache-control','no-store').header('x-content-sha256',sha(json))
      .header('content-disposition','attachment; filename="DataPilot-A07-Learner-'+summary.summarySha256.slice(0,12)+'.json"')
      .type('application/json; charset=utf-8').send(json);
  });
  app.get<Project>(view+'/comparison',async(r,reply)=>{
    reply.header('cache-control','no-store');object(r.query,[]);
    return success(a.compare(r.params.projectId),r.id);
  });
  app.get<Project>(view+'/receipt',async(r,reply)=>{
    object(r.query,[]);const state=a.view(r.params.projectId);
    if(!state.evidence)throw new AppError(409,'CONFLICT','还没有可以下载的原生核验凭据。');
    const json=JSON.stringify(state.evidence)+'\n';
    return reply.header('cache-control','no-store').header('x-content-sha256',sha(json))
      .header('content-disposition','attachment; filename="DataPilot-A07-'+state.evidence.evidenceSha256.slice(0,12)+'.json"')
      .type('application/json; charset=utf-8').send(json);
  });
}
