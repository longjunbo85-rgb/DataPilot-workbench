import type { FastifyInstance,FastifyReply,FastifyRequest } from 'fastify';
import { projectScopedParamSchema } from '@datapilot/contracts';
import { AppError } from '../../errors.js';
import { success } from '../../http/envelope.js';
import { invalid,object } from '../etl/engine.js';
import type { AgentDeps } from '../local-agent/model.js';
import { claimBridge,issueBridge,readBridge,returnBridge } from './bridge-service.js';
import { change,preview,read } from './service.js';

type Project={Params:{projectId:string}};
const base='/api/v1/projects/:projectId/agent/a05-rehearsal';
const config={schema:{params:projectScopedParamSchema},bodyLimit:2048};
function guard(req:FastifyRequest,reply:FastifyReply) {
  reply.header('Cache-Control','no-store').header('Cross-Origin-Resource-Policy','same-origin');
  const site=req.headers['sec-fetch-site'];
  if(site!==undefined&&site!=='same-origin')throw new AppError(403,'FORBIDDEN','仅限同源工作台。');
  if(req.method==='POST'){
    object(req.query,[]);
    if(req.headers['content-type']?.split(';')[0]?.trim()!=='application/json')invalid('仅接受 JSON 命令。');
  }else if(req.body!==undefined||req.headers['transfer-encoding']||
    (req.headers['content-length']&&req.headers['content-length']!=='0'))invalid('查看演练不接受请求正文。');
}
export function registerA05Rehearsal(app:FastifyInstance,d:AgentDeps,root:string,server:{host:string;port:number}){
  // The rest of DataPilot may opt into a LAN bind; this admission never does.
  // Use the socket, not proxy headers, and the actual port when listening.
  function local(r:FastifyRequest,reply:FastifyReply){
    reply.header('Cache-Control','no-store').header('Cross-Origin-Resource-Policy','same-origin');
    const peer=r.raw.socket.remoteAddress,port=r.raw.socket.localPort??server.port;
    const authority='127.0.0.1:'+port,origin=r.headers.origin;
    if(server.host!=='127.0.0.1'||!peer||!['127.0.0.1','::1','::ffff:127.0.0.1'].includes(peer)||
      !Number.isInteger(port)||port<1024||port>65535||r.headers.host!==authority||
      (origin!==undefined&&origin!=='http://'+authority)||
      Object.keys(r.headers).some(k=>k==='forwarded'||k.startsWith('x-forwarded-')||k==='via')||
      r.method==='OPTIONS')throw new AppError(403,'FORBIDDEN','独立交接只接受同源数字回环工作台，不经代理。');
  }
  for(const endpoint of ['/bridge','/bridge/ticket','/bridge/claim','/bridge/return']){
    app.options<Project>(base+endpoint,config,async(r,reply)=>local(r,reply));
  }
  app.get<Project>(base+'/bridge',config,async(r,reply)=>{
    local(r,reply);guard(r,reply);return success(readBridge(d,r.params.projectId,r.query),r.id);
  });
  app.post<Project>(base+'/bridge/ticket',config,async(r,reply)=>{
    local(r,reply);guard(r,reply);return reply.code(201).send(success(issueBridge(d,r.params.projectId,root,r.body),r.id));
  });
  app.post<Project>(base+'/bridge/claim',config,async(r,reply)=>{
    local(r,reply);guard(r,reply);return reply.code(201).send(success(claimBridge(d,r.params.projectId,root,r.body),r.id));
  });
  app.post<Project>(base+'/bridge/return',config,async(r,reply)=>{
    local(r,reply);guard(r,reply);const data=returnBridge(d,r.params.projectId,r.body,root);
    return reply.code(data.replayed?200:201).send(success(data,r.id));
  });
  app.get<Project>(base,config,async(r,reply)=>{
    guard(r,reply);
    return success(read(d,r.params.projectId,root,r.query),r.id);
  });
  app.post<Project>(base+'/impact',config,async(r,reply)=>{
    guard(r,reply);
    return success(preview(d,r.params.projectId,root,r.body),r.id);
  });
  app.post<Project>(base,config,async(r,reply)=>{
    guard(r,reply);
    const data=change(d,r.params.projectId,root,r.body);
    return reply.code(data.replayed?200:201).send(success(data,r.id));
  });
}
