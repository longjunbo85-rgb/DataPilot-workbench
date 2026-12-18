import type {FastifyInstance} from 'fastify';
import {success} from '../../http/envelope.js';
import {AppError} from '../../errors.js';
import type {ConnectorLab} from './service.js';
import {sha} from './fixture.js';

const route='/api/v1/connector-lab';
export function registerConnectorLab(app:FastifyInstance,lab:ConnectorLab){
  app.get(route,async(request,reply)=>{reply.header('cache-control','no-store');return success(lab.catalogue(),request.id);});
  app.post(route+'/probe',{bodyLimit:1024},async(request,reply)=>{
    reply.header('cache-control','no-store');return success(await lab.probe(request.body),request.id);
  });
  app.get(route+'/snapshots',async(request,reply)=>{
    reply.header('cache-control','no-store');return success({items:lab.recent()},request.id);
  });
  app.get(route+'/snapshots/:id',async(request,reply)=>{
    reply.header('cache-control','no-store');return success(lab.snapshot((request.params as {id:string}).id),request.id);
  });
  app.post(route+'/snapshots',{bodyLimit:1024},async(request,reply)=>{
    const out=lab.save(request.body);
    reply.header('cache-control','no-store');return reply.code(out.replayed?200:201).send(success(out,request.id));
  });
  app.get(route+'/snapshots/:id/receipt',async(request,reply)=>{
    const out=lab.snapshot((request.params as {id:string}).id);
    if(out.status!=='saved')throw new AppError(409,'CONFLICT','没有可下载的已验证快照。');
    const bytes=JSON.stringify(out.receipt)+'\n';
    return reply.type('application/json; charset=utf-8').header('cache-control','no-store')
      .header('content-disposition','attachment; filename="DataPilot-connector-'+out.id+'.json"')
      .header('x-content-sha256',sha(bytes)).send(bytes);
  });
}
