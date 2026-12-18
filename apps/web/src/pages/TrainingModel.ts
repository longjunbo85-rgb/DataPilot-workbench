import { useEffect, useRef, useState } from 'react';
import { apiGet, apiPost, toApiClientError } from '../lib/api';

export const steps=['grain','june','july','edges'] as const;
export type Step=typeof steps[number];
type Aggregate='subject'|'contract'|'receipt';
export type Answer=
 | {detailAmount:string;preAggregateBy:Aggregate}
 | {contractAmount:string;receiptAmount:string;ratePct:string}
 | {emptyRatePct:string|null;equalContractsAmount:string};
export type Material={
  name:'hosts.csv'|'contracts.csv'|'receipts.csv';sha256:string;text:string;
  columns:string[];rows:string[][];
};
export type Lesson={
  id:'a03';version:1;title:string;lessonHash:string;synthetic:true;source:string;
  files:Material[];rules:string[];steps:{step:Step;title:string;prompt:string;hint:string}[];
};
export type Attempt={
  step:Step;revision:number;requestId:string;cursor:number;at:string;answer:Answer;
  passed:boolean;code:string;feedback:string;reference:Answer|null;receiptHash:string;
};
type Completion={id:string;receiptHash:string;at:string;attemptCount:number;lessonHash:string;localOnly:true};
export type Summary={
  id:string;projectId:string;lessonHash:string;version:1;state:'active'|'completed'|'exhausted';
  revision:number;createdAt:string;updatedAt:string;requestId:string;nextStep:Step|null;
  completedSteps:number;attemptCount:number;maxAttempts:number;
};
export type Session=Summary & {attempts:Attempt[];completion:Completion|null};
export type Receipt=Completion & {
  projectId:string;sessionId:string;version:1;synthetic:true;source:string;files:{name:string;sha256:string}[];
  evidenceHash:string;steps:{step:Step;revision:number;receiptHash:string}[];rechecked:true;
};
type List={items:Summary[];nextOffset:number|null};
type Action={kind:'start';requestId:string;lessonHash:string} |
  {kind:'submit';requestId:string;lessonHash:string;session:Session;step:Step;answer:Answer};

export function isLesson(lesson:Lesson|undefined):lesson is Lesson {
  return !!lesson && lesson.synthetic && lesson.id==='a03' && lesson.version===1 && !!lesson.lessonHash &&
    lesson.source==='fixtures/synthetic/a03-workbench' && lesson.steps.length===4 &&
    steps.every((step,i)=>lesson.steps[i]?.step===step) && lesson.files.length===3 &&
    ['hosts.csv','contracts.csv','receipts.csv'].every((name,i)=>lesson.files[i]?.name===name);
}
export function confirmed(r:Receipt,lesson:Lesson,s:Session) {
  const passed=s.attempts.filter(a=>a.passed);
  return s.state==='completed' && !!s.completion && r.receiptHash===s.completion.receiptHash &&
    r.id===s.completion.id && r.attemptCount===s.attemptCount && r.lessonHash===lesson.lessonHash &&
    r.lessonHash===s.lessonHash && r.projectId===s.projectId && r.sessionId===s.id && r.version===1 &&
    r.synthetic && r.localOnly && r.source===lesson.source && r.rechecked && !!r.evidenceHash &&
    r.steps.length===4 && r.steps.every((x,i)=>x.step===steps[i] && x.receiptHash===passed[i]?.receiptHash &&
      x.revision===passed[i]?.revision) &&
    r.files.length===3 && lesson.files.every(f=>r.files.some(x=>x.name===f.name && x.sha256===f.sha256));
}
function check(s:Session,projectId:string,id?:string,before?:Session) {
  const invalid=()=>{throw Error('练习回执与当前项目或进度不一致。');};
  if(s.projectId!==projectId || (id && id!==s.id) || s.version!==1 || !s.lessonHash ||
      s.attemptCount!==s.attempts.length || (before && (s.revision<before.revision ||
      s.lessonHash!==before.lessonHash || s.id!==before.id))) invalid();
  let passed=0;
  for(const [i,attempt] of s.attempts.entries()) {
    if(attempt.step!==steps[passed] || !!attempt.reference!==attempt.passed ||
      (before?.attempts[i] && before.attempts[i]?.receiptHash!==attempt.receiptHash)) invalid();
    if(attempt.passed) passed++;
  }
  if(passed!==s.completedSteps || (s.state==='active' && s.nextStep!==steps[passed]) ||
    (s.state==='completed')!==(passed===steps.length) || !!s.completion!==(s.state==='completed') ||
    (s.completion && (!s.completion.localOnly || s.completion.lessonHash!==s.lessonHash))) invalid();
  return s;
}

export function usePractice(projectId:string) {
  const base='/projects/'+encodeURIComponent(projectId)+'/training/a03';
  const root=base+'/sessions';
  const [session,setSession]=useState<Session|null>(null);
  const [selected,setSelected]=useState<Step>('grain');
  const [busy,setBusy]=useState(false);
  const [pending,setPending]=useState<Action|null>(null);
  const [notice,setNotice]=useState('');
  const [refresh,setRefresh]=useState(0);
  const active=useRef<AbortController|null>(null);
  useEffect(()=>()=>active.current?.abort(),[]);
  function begin() {
    active.current?.abort();active.current=new AbortController();
    setBusy(true);setNotice('');return active.current.signal;
  }
  async function read(id:string,signal:AbortSignal,before?:Session) {
    const {data}=await apiGet<{session:Session}>(root+'/'+encodeURIComponent(id),{signal});
    return check(data.session,projectId,id,before);
  }
  function display(s:Session,step?:Step) {
    setSession(s);setPending(null);setRefresh(n=>n+1);
    setSelected(step??s.nextStep??s.attempts.at(-1)?.step??'grain');
  }
  async function open(id:string) {
    if(busy || pending) return;
    if(!id) { setSession(null);setNotice('');setSelected('grain');return; }
    const signal=begin();
    try {
      const current=await read(id,signal);
      if(!signal.aborted) display(current);
    } catch {
      if(!signal.aborted) setNotice('无法读取练习记录。请确认项目与题目版本后重试。');
    } finally { if(!signal.aborted) setBusy(false); }
  }
  // Only a read follows a lost reply. Never guess whether a submission passed.
  async function recover(a:Action,signal:AbortSignal) {
    let latest:Session;
    if(a.kind==='start') {
      const {data}=await apiGet<List>(root+'?offset=0',{signal});
      const hit=data.items.find(item=>item.projectId===projectId && item.requestId===a.requestId && item.lessonHash===a.lessonHash);
      if(!hit) return false;
      latest=await read(hit.id,signal);
    } else {
      latest=await read(a.session.id,signal,a.session);
      if(latest.revision<=a.session.revision) return false;
    }
    if(signal.aborted) return true;
    display(latest,a.kind==='submit'?a.step:undefined);
    const matched=a.kind==='start'?latest.requestId===a.requestId:latest.attempts.some(x=>x.requestId===a.requestId);
    setNotice(matched?'已取回本次回执，没有重复提交。':'练习进度已变化，当前提交未写入。已显示服务端记录。');
    return true;
  }
  async function send(a:Action,readOnly=false) {
    if(busy) return;
    const signal=begin();
    try {
      if(readOnly) {
        if(!await recover(a,signal) && !signal.aborted) setNotice('尚未取得回执，可再查询或重试原请求。');
        return;
      }
      const {requestId,lessonHash}=a;
      const isStart=a.kind==='start';
      const url=isStart?root:root+'/'+encodeURIComponent(a.session.id)+'/submit';
      const payload=isStart?{requestId,lessonHash}:{requestId,lessonHash,revision:a.session.revision,step:a.step,answer:a.answer};
      const {data}=await apiPost<{session:Session;replayed:boolean}>(url,payload,{signal,timeoutMs:20000});
      if(signal.aborted) return;
      const previous=isStart?undefined:a.session;
      const s=check(data.session,projectId,previous?.id,previous);
      if(s.lessonHash!==lessonHash || (isStart?s.requestId!==requestId:!s.attempts.some(t=>t.requestId===requestId && t.step===a.step))) {
        throw Error('本次提交未能核对。');
      }
      display(s,isStart?undefined:a.step);
    } catch(error) {
      if(signal.aborted) return;
      const e=toApiClientError(error);
      const uncertain=e.retryable || !e.httpStatus || e.code==='INVALID_RESPONSE';
      if(!readOnly && (uncertain || e.httpStatus===409)) {
        try { if(await recover(a,signal)) return; } catch { if(signal.aborted) return; }
      }
      if(signal.aborted) return;
      if(uncertain || readOnly) {
        setPending(a);setNotice('回执未确认。可先查记录，再按原请求重试。');
      } else {
        setPending(null);
        setNotice(e.httpStatus===409?'题目或进度已变化，请刷新练习。原有提交不会被覆盖。':e.message);
      }
    } finally { if(!signal.aborted) setBusy(false); }
  }
  function create(lesson:Lesson) {
    if(isLesson(lesson) && !pending) void send({kind:'start',requestId:crypto.randomUUID(),lessonHash:lesson.lessonHash});
  }
  function submit(lesson:Lesson,answer:Answer) {
    if(!isLesson(lesson) || !session || session.lessonHash!==lesson.lessonHash ||
        session.state!=='active' || session.nextStep!==selected || pending) return;
    void send({kind:'submit',session,step:selected,answer,requestId:crypto.randomUUID(),lessonHash:lesson.lessonHash});
  }
  return {base,root,session,selected,setSelected,open,create,submit,busy,pending,notice,refresh,
    check:()=>pending && void send(pending,true),retry:()=>pending && void send(pending)};
}
