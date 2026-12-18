import { randomUUID } from 'node:crypto';
import { LOCAL_ACTOR_ID } from '../../constants.js';
import { AppError } from '../../errors.js';
import { identifier, invalid, object, stale } from '../etl/engine.js';
import type { EtlDeps } from '../etl/service.js';
import { parseAnswer, type Answer, type Step, type Verdict } from '../training-judge/index.js';
import { MAX, ORDER, TASK, VERSION, broken, changed, digest, evidence, fromSnapshot, parseStep, type Lesson } from './lesson.js';

export type Deps=Pick<EtlDeps,'db'|'projects'|'audit'|'events'>;
export type Command={requestId:string;hash:string};
export type Attempt={
  revision:number;step:Step;answer:Answer;requestId:string;cursor:number;at:string;
  passed:boolean;code:string;feedback:string;reference:Answer|null;receiptHash:string
};
export type Completion={id:string;at:string;receiptHash:string;attemptCount:number;lessonHash:string;localOnly:true};
type State='active'|'completed'|'exhausted';
const states:Record<State,string>={active:'draft',completed:'verified',exhausted:'blocked'};
export type Session={
  id:string;projectId:string;version:1;lessonHash:string;state:State;revision:number;createdAt:string;updatedAt:string;
  requestId:string;completedSteps:number;nextStep:Step|null;attemptCount:number;maxAttempts:number;
  attempts:Attempt[];completion:Completion|null
};
type Entry={
  requestId:string;requestHash:string;revision:number;step:Step|null;answerJson:string|null;
  passed:number|null;code:string|null;feedback:string|null;referenceJson:string|null;
  previousHash:string|null;cursor:number;at:string
};
type CompletedRow={id:string;at:string;attemptCount:number;finalHash:string;evidenceHash:string;receiptHash:string};
type Submission={step:Step;answer:Answer;verdict:Verdict};
function state(steps:number,n:number):State {
  return steps===ORDER.length?'completed':n>=MAX?'exhausted':'active';
}

export function prior(d:Deps,p:string,c:Command) {
  const old=d.db.prepare(`SELECT session_id AS id,request_hash AS hash FROM local_training_entries
    WHERE project_id=? AND request_id=?`).get(p,c.requestId);
  if (!old) return null;
  if (old.hash!==c.hash) stale('此请求标识已用于另一份提交');
  return String(old.id);
}
function entrySeal(p:string,id:string,hash:string,e:Entry) {
  return digest([TASK,p,id,hash,e.requestId,e.requestHash,e.revision,e.step,e.answerJson,e.passed,
    e.code,e.feedback,e.referenceJson,e.previousHash,e.cursor,e.at]);
}
function completionSeal(p:string,id:string,hash:string,c:Omit<CompletedRow,'receiptHash'>) {
  return digest(['a03-completed-v1',p,id,hash,c.id,c.at,c.attemptCount,c.finalHash,c.evidenceHash]);
}

function decodeAttempt(row:Entry & {receiptHash:string}):Attempt {
  if (!row.answerJson || !row.code || !row.feedback || row.passed===null) broken();
  const step=parseStep(row.step),answer=parseAnswer(step,JSON.parse(row.answerJson));
  // The stored answer retains the student's numeric spelling. An incorrect
  // response cannot contain a reference, even on a later history read.
  const passed=row.passed===1;
  if (passed!==(row.referenceJson!==null) || passed!==(row.code==='correct')) broken();
  const reference=passed?parseAnswer(step,JSON.parse(row.referenceJson!)):null;
  return {revision:row.revision,requestId:row.requestId,step,answer,passed,code:row.code,
    feedback:row.feedback,reference,cursor:row.cursor,at:row.at,receiptHash:row.receiptHash};
}

export function load(d:Pick<Deps,'db'>,p:string,id:string) {
  const task=d.db.prepare(`SELECT t.state,t.expected_version AS revision,t.created_at AS createdAt,t.updated_at AS updatedAt,
    s.lesson_json AS snapshot,s.lesson_hash AS lessonHash FROM tasks t
    JOIN local_training_sessions s ON s.project_id=t.project_id AND t.id=s.session_id
    WHERE t.project_id=? AND t.id=? AND t.type=?`).get(p,identifier(id),TASK);
  if (!task) throw new AppError(404,'ROUTE_NOT_FOUND','本项目没有该练习');
  const lesson=fromSnapshot(String(task.snapshot),String(task.lessonHash));
  const rows=d.db.prepare(`SELECT request_id AS requestId,request_hash AS requestHash,revision,step,answer_json AS answerJson,
    passed,code,feedback,reference_json AS referenceJson,previous_hash AS previousHash,receipt_hash AS receiptHash,
    event_cursor AS cursor,occurred_at AS at FROM local_training_entries
    WHERE project_id=? AND session_id=? ORDER BY revision`).all(p,id) as unknown as (Entry & {receiptHash:string})[];
  const attempts:Attempt[]=[];
  let completedSteps=0;
  const lessonHash=lesson.lessonHash;
  for (let i=0;i<rows.length;i++) {
    const row=rows[i]!;
    if (row.revision!==i+1 || row.previousHash!==(rows[i-1]?.receiptHash??null) ||
        entrySeal(p,id,lessonHash,row)!==row.receiptHash) broken();
    if (i===0) {if (row.step!==null) broken();continue;}
    if (row.step!==ORDER[completedSteps]) broken();
    const attempt=decodeAttempt(row);
    attempts.push(attempt);
    if (attempt.passed) completedSteps++;
  }
  const status=state(completedSteps,attempts.length),last=rows.at(-1);
  if (!last || rows.length!==task.revision || states[status]!==task.state || last.at!==task.updatedAt) broken();
  const saved=d.db.prepare(`SELECT id,completed_at AS at,attempt_count AS attemptCount,final_hash AS finalHash,
    evidence_hash AS evidenceHash,receipt_hash AS receiptHash FROM local_training_completions WHERE project_id=? AND session_id=?`)
    .get(p,id) as unknown as CompletedRow|undefined;
  if (!!saved!==(status==='completed')) broken();
  let completion:Completion|null=null;
  if (saved) {
    if (saved.at!==last.at || saved.attemptCount!==attempts.length || saved.finalHash!==last.receiptHash ||
        saved.receiptHash!==completionSeal(p,id,lessonHash,saved)) broken();
    completion={id:saved.id,at:last.at,receiptHash:saved.receiptHash,attemptCount:attempts.length,lessonHash,localOnly:true};
  }
  const session:Session={id,projectId:p,version:VERSION,lessonHash,state:status,revision:rows.length,
    createdAt:String(task.createdAt),updatedAt:last.at,requestId:rows[0]!.requestId,
    nextStep:status==='active'?ORDER[completedSteps]!:null,completedSteps,attemptCount:attempts.length,
    maxAttempts:MAX,attempts,completion};
  return {session,lesson,lastHash:last.receiptHash,evidenceHash:saved?.evidenceHash??null};
}
type Loaded=ReturnType<typeof load>;

/** A list is deliberately not an answer sheet. Open one specific session to
 * see that session's attempts. No project-wide route returns a reference. */
export function list(d:Deps,p:string,query:unknown) {
  const {offset='0'}=object(query,['offset']);
  if (typeof offset!=='string' || !/^\d{1,8}$/.test(offset)) invalid('分页位置无效');
  const rows=d.db.prepare('SELECT id FROM tasks WHERE project_id=? AND type=? ORDER BY updated_at DESC,id LIMIT 11 OFFSET ?')
    .all(p,TASK,Number(offset));
  return {items:rows.slice(0,10).map(r=>{
    const {attempts:_,completion:__,...metadata}=load(d,p,String(r.id)).session;
    return metadata;
  }),nextOffset:rows.length>10?Number(offset)+10:null};
}

export function verifyReceipt(current:Loaded) {
  const {session,lesson,evidenceHash}=current;
  if (!session.completion || !evidenceHash) stale('全部步骤通过后可复核本地实训回执');
  const passed=session.attempts.filter(a=>a.passed);
  if (evidence(lesson,passed)!==evidenceHash) broken();
  return {...session.completion,projectId:session.projectId,sessionId:session.id,version:lesson.version,
    synthetic:true as const,source:lesson.source,judgeVersion:lesson.judgeVersion,
    files:lesson.files.map(({name,sha256})=>({name,sha256})),evidenceHash,
    steps:passed.map(({step,revision,receiptHash})=>({step,revision,receiptHash})),rechecked:true as const};
}

export function create(d:Deps,p:string,c:Command,lesson:Lesson,snapshot:string) {
  const id=randomUUID(),at=new Date().toISOString();
  d.db.prepare(`INSERT INTO tasks(id,project_id,type,state,idempotency_key,created_at,updated_at)
    VALUES(?,?,?,'draft',?,?,?)`).run(id,p,TASK,'training-a03:'+c.requestId,at,at);
  d.db.prepare(`INSERT INTO local_training_sessions(project_id,session_id,lesson_id,lesson_version,lesson_hash,lesson_json)
    VALUES(?,?,?,?,?,?)`).run(p,id,lesson.id,lesson.version,lesson.lessonHash,snapshot);
  return append(d,p,id,c,lesson,null,null);
}

/** The attempt, audit, progress and optional corroborated completion are one
 * atomic write. No answer or feedback is sent to the common task event stream. */
export function append(d:Deps,p:string,id:string,c:Command,lesson:Lesson,previous:Loaded|null,sub:Submission|null) {
  const revision=(previous?.session.revision??0)+1,verdict=sub?.verdict;
  const completedSteps=(previous?.session.completedSteps??0)+(verdict?.passed?1:0);
  const status=state(completedSteps,revision-1);
  const action='training.a03.'+(status==='completed'?'completed':sub?'submitted':'opened');
  const safe={sessionId:id,lessonHash:lesson.lessonHash,requestId:c.requestId,revision,step:sub?.step??null};
  const event=d.events.append({projectId:p,taskId:id,type:action,safePayload:safe});
  const audit=d.audit.append({projectId:p,actorId:LOCAL_ACTOR_ID,subject:'training:'+id,action,outcome:'success',safeMetadata:safe});
  const row:Entry={requestId:c.requestId,requestHash:c.hash,revision,step:sub?.step??null,
    answerJson:sub?JSON.stringify(sub.answer):null,passed:verdict?Number(verdict.passed):null,
    code:verdict?.code??null,feedback:verdict?.feedback??null,
    referenceJson:verdict?.passed?JSON.stringify(verdict.reference):null,
    previousHash:previous?.lastHash??null,cursor:event.cursor,at:event.occurredAt};
  const receiptHash=entrySeal(p,id,lesson.lessonHash,row);
  d.db.prepare(`INSERT INTO local_training_entries(project_id,session_id,request_id,request_hash,revision,step,
    answer_json,passed,code,feedback,reference_json,previous_hash,receipt_hash,event_cursor,audit_id,occurred_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(p,id,row.requestId,row.requestHash,revision,row.step,row.answerJson,
      row.passed,row.code,row.feedback,row.referenceJson,row.previousHash,receiptHash,row.cursor,audit.id,row.at);
  if (status==='completed') {
    if (!previous || !sub || !sub.verdict.passed) broken();
    const passed=previous.session.attempts.filter(a=>a.passed);
    const proof=evidence(lesson,[...passed,{step:sub.step,reference:sub.verdict.reference}]);
    const data={id:randomUUID(),at:row.at,attemptCount:revision-1,finalHash:receiptHash,evidenceHash:proof};
    const hash=completionSeal(p,id,lesson.lessonHash,data);
    d.db.prepare(`INSERT INTO local_training_completions(project_id,session_id,id,lesson_hash,final_hash,
      evidence_hash,receipt_hash,attempt_count,completed_at) VALUES(?,?,?,?,?,?,?,?,?)`)
      .run(p,id,data.id,lesson.lessonHash,receiptHash,proof,hash,data.attemptCount,row.at);
  }
  const updated=d.db.prepare(`UPDATE tasks SET state=?,expected_version=expected_version+1,updated_at=?
    WHERE project_id=? AND id=? AND type=? AND expected_version=?`).run(states[status],row.at,p,id,TASK,revision-1);
  if (updated.changes!==1) changed();
  return load(d,p,id).session;
}
