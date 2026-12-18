import type { FastifyInstance, FastifyReply } from 'fastify';
import { projectScopedParamSchema } from '@datapilot/contracts';
import { withReadTransaction, withTransaction } from '../../db/transaction.js';
import { AppError } from '../../errors.js';
import { success } from '../../http/envelope.js';
import { identifier, invalid, object, stale } from '../etl/engine.js';
import { grade, parseAnswer } from '../training-judge/index.js';
import { MAX, changed, digest, lessonHash, material, parseStep } from './lesson.js';
import { append, create, list, load, prior, verifyReceipt, type Deps } from './store.js';

function project(d:Deps,p:string) {
  const current=d.projects.findById(identifier(p));
  if (!current || current.id!==p) throw new AppError(404,'PROJECT_NOT_FOUND','项目不存在');
  if (current.status!=='active') throw new AppError(409,'PROJECT_ARCHIVED','归档项目不能读写实训会话');
}
function read<T>(d:Deps,p:string,fn:()=>T) {
  return withReadTransaction(d.db,()=>{project(d,p);return fn();});
}
function openSession(d:Deps,p:string,body:unknown) {
  const b=object(body,['requestId','lessonHash']);
  const hash=lessonHash(b.lessonHash);
  const command={requestId:identifier(b.requestId),hash:digest(['open',p,hash])};
  return withTransaction(d.db,()=>{
    project(d,p);
    const old=prior(d,p,command);
    if (old) return {session:load(d,p,old).session,replayed:true};
    const {lesson,snapshot}=material();
    if (lesson.lessonHash!==hash) changed();
    return {session:create(d,p,command,lesson,snapshot),replayed:false};
  });
}
function submit(d:Deps,p:string,id:string,body:unknown) {
  const b=object(body,['requestId','revision','lessonHash','step','answer']);
  const hash=lessonHash(b.lessonHash),step=parseStep(b.step),revision=b.revision;
  if (typeof revision!=='number' || !Number.isInteger(revision) || revision<1 || revision>MAX+1) {
    invalid('请提供当前实训版本');
  }
  const answer=Object.freeze(parseAnswer(step,b.answer));
  const command={requestId:identifier(b.requestId),hash:digest(['submit',p,identifier(id),revision,hash,step,answer])};
  return withTransaction(d.db,()=>{
    project(d,p);
    const old=prior(d,p,command);
    if (old) return {session:load(d,p,old).session,replayed:true};
    const previous=load(d,p,id),{session,lesson}=previous;
    if (session.revision!==revision || session.nextStep!==step || session.state!=='active' || lesson.lessonHash!==hash) changed();
    if (material().lesson.lessonHash!==hash) stale('教学材料已换版，请重新练习；原有提交仅供回查');
    // The server chooses which step to mark. An invalid, stale or foreign
    // submission cannot query the judge. Expose feedback only after commit.
    const verdict=grade(step,answer);
    return {session:append(d,p,id,command,lesson,previous,{step,answer,verdict}),replayed:false};
  });
}

const base='/api/v1/projects/:projectId/training/a03';
const sessions=base+'/sessions',item=sessions+'/:sessionId';
type Project={Params:{projectId:string}};
type Params={Params:{projectId:string;sessionId:string}};
const scope={schema:{params:projectScopedParamSchema},bodyLimit:4096};
const one={schema:{params:{type:'object',additionalProperties:false,required:['projectId','sessionId'],
  properties:{...projectScopedParamSchema.properties,sessionId:projectScopedParamSchema.properties.projectId}}},bodyLimit:4096};
function protect(reply:FastifyReply,query:unknown) {
  reply.header('Cache-Control','no-store');
  object(query,[]);
}
function sent<T extends {replayed:boolean}>(reply:FastifyReply,trace:string,result:T) {
  return reply.code(result.replayed?200:201).send(success(result,trace));
}

export function registerLocalTrainingRoutes(app:FastifyInstance,d:Deps) {
  app.get<Project>(base,scope,async(r,reply)=>{
    protect(reply,r.query);
    return success(read(d,r.params.projectId,()=>({lesson:material().lesson})),r.id);
  });
  app.get<Project>(sessions,scope,async(r,reply)=>{
    reply.header('Cache-Control','no-store');
    return success(read(d,r.params.projectId,()=>list(d,r.params.projectId,r.query)),r.id);
  });
  app.post<Project>(sessions,scope,async(r,reply)=>{
    protect(reply,r.query);
    return sent(reply,r.id,openSession(d,r.params.projectId,r.body));
  });
  for (const suffix of ['','/lesson','/receipt'] as const) {
    app.get<Params>(item+suffix,one,async(r,reply)=>{
      protect(reply,r.query);
      return success(read(d,r.params.projectId,()=>{
        const current=load(d,r.params.projectId,r.params.sessionId);
        if (suffix==='/lesson') return {lesson:current.lesson};
        if (suffix==='/receipt') return {receipt:verifyReceipt(current)};
        return {session:current.session};
      }),r.id);
    });
  }
  app.post<Params>(item+'/submit',one,async(r,reply)=>{
    protect(reply,r.query);
    return sent(reply,r.id,submit(d,r.params.projectId,r.params.sessionId,r.body));
  });
}
