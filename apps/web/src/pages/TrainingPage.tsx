import { lazy, Suspense, useState, type ReactNode } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { useWorkspace } from '../context/workspace';
import { Icon } from '../components/Icon';
import { Button } from '../components/ui/Button';
import { Badge } from '../components/ui/Badge';
import { Alert } from '../components/ui/Alert';
import { Skeleton } from '../components/ui/Skeleton';
import { formatDateTime } from '../lib/format';
import { useRead } from './SqlPilotShared';
import { isLesson, steps, usePractice, type Lesson, type Summary } from './TrainingModel';
import { AnswerSheet, Feedback } from './TrainingAnswers';
import { Evidence, Completion } from './TrainingEvidence';
import './TrainingPage.css';

const A08Page=lazy(()=>import('./A08Page').then(m=>({default:m.A08Page})));

type Practice=ReturnType<typeof usePractice>;
const summaryState={active:'进行中',completed:'已完成',exhausted:'次数已用完'};

export function TrainingPage():ReactNode {
  const {currentProject:project,currentProjectId,currentError}=useWorkspace();
  const [search]=useSearchParams();
  if(!project || project.id!==currentProjectId) return <div className="page">
    {currentError?<Alert title={currentError.message} tone="danger"/>:<Skeleton lines={4}/>}
  </div>;
  if(search.get('view')==='a08') return <Suspense fallback={<div className="page" role="status" aria-label="正在加载 A08"><Skeleton lines={4}/></div>}>
    <A08Page key={project.id} projectId={project.id} readOnly={project.status==='archived'}/>
  </Suspense>;
  if(project.status==='archived') return <div className="page"><Alert title="请先恢复已归档的项目再练习。" tone="warning"/></div>;
  return <PracticePage key={project.id} projectId={project.id}/>;
}

function PracticePage({projectId}:{projectId:string}) {
  const task=usePractice(projectId);
  const {session,base,root,notice,pending,busy}=task;
  const [retry,refresh]=useState(0);
  const live=useRead<{lesson:Lesson}>(base,retry);
  const fresh=live?.data?.lesson;
  const current=isLesson(fresh) && (!session || fresh.lessonHash===session.lessonHash);
  const historical=useRead<{lesson:Lesson}>(session && !!live && !current?
    root+'/'+encodeURIComponent(session.id)+'/lesson':null,retry);
  const lesson=current?fresh:historical?.data?.lesson;
  const allowed=isLesson(lesson) && (!session || session.lessonHash===lesson.lessonHash);
  return <div className="page tr">
    <header className="page-header"><div>
      <p className="page-eyebrow"><Icon name="book" size={15}/> A03 · 合成实训</p>
      <h1>{allowed?lesson.title:'合同与回款实训'}</h1>
      <p className="page-description">从三张原始表核对四道题。不读取项目业务数据，不向外发送。</p>
    </div>
      <div className="tr-wrap">
      {isLesson(fresh) && <Button onClick={()=>task.create(fresh)} disabled={busy || !!pending}
        variant={session?'secondary':'primary'} icon={<Icon name="plus" size={15}/>}>
        {session?'新开练习':'开始练习'}</Button>}
      <Link className="btn btn-secondary btn-md tr-feature-link" to="?view=a08" aria-label="A08 工程验收"><Icon name="layers" size={15}/>A08 工程验收</Link>
    </div>
    </header>
    <History task={task} projectId={projectId}/>
    {notice && <Alert tone={pending?'warning':'info'} title={notice}>
      {pending && <div className="tr-wrap"><Button size="sm" disabled={busy} onClick={task.check}>查询提交状态</Button>
        <Button size="sm" disabled={busy} onClick={task.retry}>重试原请求</Button></div>}
    </Alert>}
    {!!live && !current && <Alert tone="warning" title={session?'材料版本已变化或不可用，当前练习仅供回看。':'无法核对内置材料，未开放新练习。'}
      action={<Button size="sm" onClick={()=>refresh(n=>n+1)}>刷新材料</Button>}/>}
    {allowed?<div className="tr-layout">
      <div className="tr-stack">
        <Exercise key={session?.id??'preview'} task={task} lesson={lesson} readOnly={!current}/>
        {session?.completion && <Completion key={session.id} session={session} lesson={lesson} root={root}/>}
      </div>
      <Evidence key={lesson.lessonHash} lesson={lesson}/>
    </div>:!live || (session && !historical)?<Skeleton lines={5}/>:historical?
      <Alert tone="warning" title="历史材料无法与本次练习的版本对应，未展示答案。"/>:null}
  </div>;
}

function History({task,projectId}:{task:Practice;projectId:string}) {
  const {session,root,refresh}=task;
  const [offset,setOffset]=useState(0);
  const [token,update]=useState(0);
  const list=useRead<{items:Summary[];nextOffset:number|null}>(root+'?offset='+offset,token+refresh);
  const options=(list?.data?.items??[]).filter(x=>x.projectId===projectId);
  if(session && !options.some(x=>x.id===session.id)) options.unshift(session);
  const next=list?.data?.nextOffset;
  const disabled=task.busy || !!task.pending;
  return <div className="card tr-row tr-history">
    <div className="tr-wrap">
      <select aria-label="选择练习记录" value={session?.id??''} disabled={disabled || !options.length}
        onChange={e=>void task.open(e.target.value)}>
        <option value="">{!options.length?'练习记录':'选择练习记录继续'}</option>
        {options.map(x=><option key={x.id} value={x.id}>
          {summaryState[x.state]} · {x.completedSteps}/4 · {formatDateTime(x.createdAt)} · {x.id.slice(0,6)}
        </option>)}
      </select>
      <Button size="sm" variant="ghost" aria-label="刷新练习记录" icon={<Icon name="refresh" size={14}/>}
        disabled={disabled} onClick={()=>{update(x=>x+1);if(session)void task.open(session.id);}}/>
      {(!!offset || next!=null) && <>
        <Button size="sm" disabled={disabled || !offset} onClick={()=>setOffset(Math.max(0,offset-10))}>上一页</Button>
        <Button size="sm" disabled={disabled || next==null} onClick={()=>setOffset(next??0)}>下一页</Button>
      </>}
    </div>
    {list?.error?<p role="alert">记录列表读取失败，请刷新。</p>:
      <p>{session?'提交 '+session.attemptCount+' / '+session.maxAttempts+' 次 · 已过 '+session.completedSteps+' / 4 关':
        '每次独立记录，开始新练习不会覆盖历史。'}</p>}
  </div>;
}

function Exercise({task,lesson,readOnly}:{task:Practice;lesson:Lesson;readOnly:boolean}) {
  const {selected,session}=task;
  const done=session?.completedSteps??0;
  const index=steps.indexOf(selected);
  const q=lesson.steps[index]!;
  const attempts=session?.attempts.filter(item=>item.step===selected)??[];
  const last=attempts.at(-1);
  const disabled=task.busy || !!task.pending;
  const active=session?.state==='active' && session.nextStep===selected && !readOnly;
  const next=steps[index+1];
  return <section className="card tr-card tr-exercise" data-testid="tr-exercise">
    <div className="tr-row"><h2>实训任务单</h2>
      <Badge dot tone={session?.state==='completed'?'success':'accent'}>
        {session?summaryState[session.state]:'预览'}</Badge>
    </div>
    <ol className="tr-steps" aria-label="实训关卡">
      {lesson.steps.map((item,i)=><li key={item.step}>
        <button type="button" aria-current={item.step===selected?'step':undefined}
          aria-label={'第 '+(i+1)+' 关 '+item.title} disabled={disabled || i>done}
          onClick={()=>task.setSelected(item.step)}>
          <span>{i<done?<Icon name="check" size={14}/>:'0'+(i+1)}</span>{item.title}
        </button>
      </li>)}
    </ol>
    <article key={q.step} className="tr-prompt">
      <h3>{'第 '+(index+1)+' 关 · '+q.title}</h3>
      <p>{q.prompt}</p>
      <details><summary>查看解题提示</summary><p>{q.hint}</p></details>
    </article>
    {!session && <p className="tr-intro">先看原始 CSV，再开始作答。你可以单独打开提示；本关答对后才会展示参考结果。</p>}
    {last && <Feedback attempts={attempts} selected={selected}/>}
    {active && <AnswerSheet key={selected} step={selected} previous={last?.answer}
      busy={task.busy} pending={!!task.pending} send={answer=>task.submit(lesson,answer)}/>}
    {last?.passed && next && (
      <div className="tr-row"><p>只展示本关的参考结果。</p>
        <Button variant="primary" disabled={disabled} icon={<Icon name="arrowRight" size={14}/>}
          onClick={()=>task.setSelected(next)}>{index+1===done?'继续下一关':'查看下一关'}</Button>
      </div>
    )}
    {session?.state==='exhausted' && <Alert tone="warning" title="本次提交次数已用完。记录会保留，可以新开练习。"/>}
  </section>;
}
