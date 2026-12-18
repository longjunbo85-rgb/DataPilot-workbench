import { useEffect,useRef,useState,type FormEvent } from 'react';
import { Link,useSearchParams } from 'react-router-dom';
import {
  isLocalDocumentId,KNOWLEDGE_DOCUMENT_LIMITS as limit,KNOWLEDGE_DOCUMENT_MIME,
  type LocalDocumentHit,type LocalDocumentList,type LocalDocumentMutation,type LocalDocumentReference,
  type LocalDocumentRevision,type LocalDocumentScope,type LocalDocumentSearch,type LocalKnowledgeDocument
} from '@datapilot/contracts';
import { TaskGuide,useRecheckVisible } from '../components/TaskGuide';
import { Alert } from '../components/ui/Alert';
import { Badge } from '../components/ui/Badge';
import { Button } from '../components/ui/Button';
import { EmptyState } from '../components/ui/EmptyState';
import { Modal } from '../components/ui/Modal';
import { Skeleton } from '../components/ui/Skeleton';
import { apiPost,apiUploadBinary,apiUrl,toApiClientError } from '../lib/api';
import { formatDateTime } from '../lib/format';
import { localMaterialsBackup, unsupportedMaterials } from '../lib/localMaterialsBackup';
import { invalidateKnowledgeSearch, useKnowledgeSearchMemory } from '../context/knowledgeSearchMemory';
import { knowledgeTerms } from '../lib/terminology';
import { useRead } from './SqlPilotShared';
import './KnowledgeDocuments.css';

const local=(d:LocalDocumentScope|undefined,id:string)=>!!d && d.projectId===id &&
  d.source==='local-document-library' && d.usedForExecution===false &&
  d.includedInProjectBackup===false && d.includedInColdBackup===false;
const titles={upload:'导入本机文档',revision:'上传新版本',archive:'归档文档',restore:'恢复文档检索'};
type Request={type:'upload'}|{type:'revision'|'archive'|'restore';doc:LocalKnowledgeDocument};
type Pick={doc:string;rev:number;line:number};
function positive(v:string|null,max:number) {
  return v && /^[1-9][0-9]{0,4}$/.test(v) && Number(v)<=max?Number(v):null;
}
const refUrl=(base:string,id:string,rev:number,line:number)=>base+'/knowledge?view=documents&doc='+id+'&revision='+rev+'&line='+line;
const bytes=(value:number)=>value<1024?value+' B':(value/1024).toFixed(1)+' KiB';
function referenceState(doc:LocalKnowledgeDocument,rev:number) {
  return doc.state==='archived'?'已归档 · 仅供追溯':doc.latest.revision===rev?'当前文档版本':'历史版本 · 仅供追溯';
}
const sample = '# 合成口径说明\n本说明只用于教学，不代表已签认规则。\n回款金额的单位是元，同一合同的多笔到账均保留。\n';
function RefSheet({base,projectId,root,pick,close,onCheck}:{
  base:string;projectId:string;root:string;pick:Pick;close:()=>void;onCheck:(id:string)=>void
}) {
  const api=root+'/'+pick.doc+'/revisions/'+pick.rev;
  const res=useRead<LocalDocumentReference>(api+'/lines/'+pick.line,0);
  const d=res?.data;
  const valid=d && local(d,projectId) && d.document.id===pick.doc && d.revision.revision===pick.rev &&
    d.line===pick.line && d.lines.some(l=>l.number===pick.line);
  const proof=valid && d?.document.state==='active' && d.document.latest.revision===pick.rev ?
    [projectId,pick.doc,pick.rev,d.revision.sha256,pick.line].join(':') : '';
  useEffect(()=>{ onCheck(proof); },[proof,onCheck]);
  const first=d?.lines[0]?.number??1, last=d?.lines.at(-1)?.number??pick.line;
  const prev=first>1?Math.max(1,first-4):null;
  const next=d && last<d.revision.lineCount?Math.min(d.revision.lineCount,last+4):null;
  return <Modal open title="文档原文与行号" description="仅供人工查阅，不参与模型或任务执行。"
    onClose={close} footer={<Button data-initial-focus onClick={close}>返回本地文档</Button>}>
    {!res?<Skeleton lines={3}/>:!valid || !d?<Alert tone="warning" title="本项目无法核对这条文档引用。">{res.error}</Alert>:
      <div className="kdocs-reference" data-testid="local-document-reference">
        <div className="kdocs-between"><strong dir="auto">{d.revision.filename}</strong>
          <Badge tone={d.document.state==='active' && d.document.latest.revision===pick.rev?'neutral':'warning'}>
            {referenceState(d.document,pick.rev)}
          </Badge></div>
        <p className="kd-note">版本 {d.revision.revision} · 第 {pick.line} 行 · {formatDateTime(d.revision.importedAt)}</p>
        {d.section && <p className="kd-note" dir="auto">章节：{d.section}</p>}
        <div className="kdocs-lines" aria-label="纯文本引文">
          {d.lines.map(l=><div key={l.number} className={l.number===pick.line?'kdocs-line selected':'kdocs-line'}
            aria-current={l.number===pick.line?'true':undefined}><span aria-label={'第 '+l.number+' 行'}>{l.number}</span>
            <code dir="auto">{l.text || '\u00a0'}</code></div>)}
        </div>
        {(prev || next) && <nav className="kdocs-actions" aria-label="查看相邻原文">
          {prev && <Link className="kdocs-link" to={refUrl(base,pick.doc,pick.rev,prev)}>上一段原文</Link>}
          {next && <Link className="kdocs-link" to={refUrl(base,pick.doc,pick.rev,next)}>下一段原文</Link>}
        </nav>}
        <div className="kdocs-between">
          <a className="kdocs-link" href={apiUrl(api+'/original')} download>下载此版本的原始文件</a>
          {d.document.latest.revision!==pick.rev &&
            <Link className="kdocs-link" to={refUrl(base,pick.doc,d.document.latest.revision,1)}>
              {d.document.state==='archived'?'查看较新的归档版本':'查看当前版本'}</Link>}
        </div>
        <details className="kdocs-proof"><summary>文档指纹</summary><p><code>{d.revision.sha256}</code></p></details>
      </div>}
  </Modal>;
}
function RevisionInfo({value}:{value:LocalDocumentRevision}) {
  return <span className="kd-note">v{value.revision} · {value.lineCount} 行 · {bytes(value.bytes)}</span>;
}
function DocumentCard({doc,base,locked,action}:{doc:LocalKnowledgeDocument;base:string;locked:boolean;action:(a:Request)=>void}) {
  const restore=doc.state==='archived';
  return <li className="card kdocs-card">
    <div className="kdocs-between"><h3 dir="auto">{doc.latest.filename}</h3><Badge tone={restore?'warning':'neutral'}>
      {restore?'已归档':doc.latest.filename.toLowerCase().endsWith('.md')?'MD':'TXT'}</Badge></div>
    <p className="kd-note"><RevisionInfo value={doc.latest}/> · {formatDateTime(doc.latest.importedAt)}</p>
    <div className="kdocs-actions">
      <Link className="kdocs-link" to={refUrl(base,doc.id,doc.latest.revision,1)}>查看原文</Link>
      {!locked && !restore && <Button size="sm" onClick={()=>action({type:'revision',doc})}>上传新版本</Button>}
      {!locked && <Button size="sm" variant="ghost" onClick={()=>action({type:restore?'restore':'archive',doc})}>
        {restore?'恢复检索':'归档'}</Button>}
    </div>
    {doc.revisions.length>1 && <details className="kdocs-proof">
      <summary>历史版本（{doc.revisions.length-1}）</summary>
      {doc.revisions.slice(1).map(r=><div key={r.revision} className="kdocs-between">
        <Link className="kdocs-link" to={refUrl(base,doc.id,r.revision,1)}>查看版本 {r.revision}</Link>
        <span className="kd-note">{formatDateTime(r.importedAt)}</span>
      </div>)}
    </details>}
  </li>;
}

function DocumentAction({draft,root,projectId,projectName,cancel,saved}:{
  draft:Request;root:string;projectId:string;projectName:string;cancel:()=>void;saved:(message:string)=>void
}) {
  const doc='doc' in draft?draft.doc:null;
  const importing=draft.type==='upload' || draft.type==='revision';
  const [file,setFile]=useState<File|null>(null);
  const [issue,setIssue]=useState('');
  const [busy,setBusy]=useState(false);
  const active=useRef<AbortController|null>(null);
  useEffect(()=>()=>active.current?.abort(),[]);
  function choose(file:File|null) {
    setFile(null);setIssue('');
    if(!file) return;
    if(!/\.(txt|md)$/i.test(file.name)) {setIssue(unsupportedMaterials);return;}
    if(!file.size || file.size>limit.bytes) {setIssue('文件不能为空，每个版本最多 64 KiB。');return;}
    setFile(file);
  }
  async function confirm() {
    if(active.current || (importing && !file)) return;
    const ctrl=new AbortController();active.current=ctrl;
    setBusy(true);setIssue('');
    try {
      let result:LocalDocumentMutation;
      if(importing && file) {
        const data=await file.arrayBuffer();
        if(ctrl.signal.aborted) return;
        const {data:payload}=await apiUploadBinary<LocalDocumentMutation>(
          doc?root+'/'+doc.id+'/revisions':root,data,KNOWLEDGE_DOCUMENT_MIME,
          {signal:ctrl.signal,timeoutMs:12000,headers:{
            'x-datapilot-file-name':encodeURIComponent(file.name),...(doc?{'if-match':'"'+doc.generation+'"'}:{})
          }});
        result=payload;
      } else if(doc && !importing) {
        const {data}=await apiPost<LocalDocumentMutation>(root+'/'+doc.id+'/archive',
          {archived:draft.type==='archive',expectedGeneration:doc.generation},{signal:ctrl.signal});
        result=data;
      } else return;
      if(!local(result,projectId) || (doc && result.document.id!==doc.id)) throw Error('响应不属于当前文档。');
      if(!ctrl.signal.aborted) saved(importing?'已保存版本 '+result.document.latest.revision+'。':
        draft.type==='archive'?'已归档，历史引用仍可查看。':'已恢复最新版本的检索。');
    } catch(e) {
      if(!ctrl.signal.aborted) {
        const err=toApiClientError(e);
        setIssue(err.httpStatus===409?err.message+' 可关闭弹窗后刷新文档列表。':err.message);
      }
    } finally {
      if(!ctrl.signal.aborted) {setBusy(false);active.current=null;}
    }
  }
  return <Modal open title={titles[draft.type]} busy={busy} onClose={cancel}
    description={importing?'只保存到项目「'+projectName+'」的本机文档库，不读取目录中的其他文件。':
      '此操作不会影响已有的字段签认、指标、项目资产或任务。'}
    footer={<><Button variant="ghost" data-initial-focus={!importing?true:undefined} disabled={busy} onClick={cancel}>取消</Button>
      <Button variant="primary" disabled={busy || (importing && !file)}
        onClick={()=>void confirm()}>{busy?'保存中…':titles[draft.type]}</Button></>}>
    <div className="kdocs-reference">
      {doc && <p dir="auto">{doc.latest.filename} · v{doc.latest.revision}</p>}
      {importing?<><label className="field">
        <span className="field-label">选择 UTF-8 TXT 或 Markdown</span>
        <input data-initial-focus className="input" type="file" accept=".txt,.md,text/plain,text/markdown"
          disabled={busy} onChange={e=>choose(e.target.files?.[0]??null)}/>
      </label>
      <p className="kd-note">选择后还需点击确认。{doc?'将新增一个版本，不覆盖原件；当前检索只看新版，旧引用仍指原版本。':'仅导入你有权在本机保存的资料。'}</p>
      {file && <p className="kdocs-file" dir="auto">{file.name} · {bytes(file.size)}</p>}
      <p className="kd-note">不要导入密钥或未经允许的个人资料。{localMaterialsBackup}</p></>:
        <p>{draft.type==='archive'?'归档后不参加当前检索。可显式查历史，也可按已保存的版本和行号回查原文。':
          '恢复后只检索最新版本；旧版本仍只供追溯。'}</p>}
      {issue && <Alert tone="warning" title={issue}/>}
    </div>
  </Modal>;
}

export function KnowledgeDocuments({base,projectId,projectName,archived}:
  {base:string;projectId:string;projectName:string;archived:boolean}) {
  const root=base+'/knowledge/documents';
  const memory=useKnowledgeSearchMemory();
  const [route,setRoute]=useSearchParams();
  const doc=route.get('doc'),rev=positive(route.get('revision'),limit.revisionsPerDocument);
  const line=positive(route.get('line'),limit.lines);
  const pick=isLocalDocumentId(doc) && rev && line?{doc,rev,line}:null;
  const [reload,setReload]=useState(0), [draft,setDraft]=useState<Request|null>(null);
  const [notice,setNotice]=useState(''), [error,setError]=useState(''), [busy,setBusy]=useState(false);
  const [query,setQuery]=useState(''), [found,setFound]=useState<LocalDocumentSearch|null>(null);
  const active=useRef<AbortController|null>(null);
  useEffect(()=>()=>active.current?.abort(),[]);
  const [proof,setProof]=useState('');
  useRecheckVisible(()=>{
    if (busy || draft) return;
    setProof('');
    setReload(n=>n+1);
  });
  const res=useRead<LocalDocumentList>(root,reload);
  const list=res?.data && local(res.data,projectId)?res.data:null;
  const lock=archived || !list || list.readOnly;
  const requested=route.get('add')==='text';
  // A deep link can show the chooser only. File selection and confirmation are explicit.
  const current=!lock&&(draft??(!pick&&requested?{type:'upload'} as const:null));
  function closeAction(){
    setDraft(null);
    if(requested)setRoute({view:'documents'},{replace:true});
  }
  function clear() {
    active.current?.abort();active.current=null;
    setBusy(false);setFound(null);setError('');setProof('');
  }
  async function search(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if(!query.trim() || active.current) return;
    const ctrl=new AbortController();active.current=ctrl;
    setBusy(true);setFound(null);setError('');setNotice('');setProof('');
    try {
      const {data}=await apiPost<LocalDocumentSearch>(root+'/search',{query:query.trim()},{signal:ctrl.signal});
      if(!local(data,projectId) || !data.items.every((h:LocalDocumentHit)=>isLocalDocumentId(h.id))) {
        throw Error('响应不属于当前项目。');
      }
      if(!ctrl.signal.aborted) setFound(data);
    } catch(e) {
      if(!ctrl.signal.aborted) setError(toApiClientError(e).message);
    } finally {
      if(active.current===ctrl) {active.current=null;setBusy(false);}
    }
  }
  const activeDocs=list?.documents.filter(d=>d.state==='active')??[];
  const archivedDocs=list?.documents.filter(d=>d.state==='archived')??[];
  const matches=found?.items.filter(h=>activeDocs.some(d=>d.id===h.id &&
    d.latest.revision===h.revision.revision && d.latest.sha256===h.revision.sha256))??[];
  const checked=matches.find(h=>proof===[projectId,h.id,h.revision.revision,h.revision.sha256,h.line].join(':'));
  return <section className="kdocs" aria-label="本地文档" data-testid="knowledge-documents">
    {!lock && <TaskGuide goal="knowledge" projectId={projectId} complete={!!checked}
      step={matches.length?4:activeDocs.length?3:2}
      title={checked?'已核对原文版本和行号。':matches.length?'打开命中的原文。':
        activeDocs.length?'在已导入的文档里查一个关键词。':'先用一份合成说明练习。'}
      note={checked?'第 '+checked.line+' 行 · v'+checked.revision.revision+'。可在项目 Wiki 手动记录出处，保存前不会写入备注。':
        matches.length?'点「查阅原文行」，对照版本和高亮行。引用不等于业务确认。':
        activeDocs.length?'填入原文中的词，再点「检索文档」。示例文档可以搜“回款”。':
        '下载后点「导入本机文档」，选中 TXT 并确认保存。下载不会自动导入。'}>
      <a href={'data:text/plain;charset=utf-8,'+encodeURIComponent(sample)} download="合成口径说明.txt">下载合成说明</a>
    </TaskGuide>}
    <div className="card kdocs-intro">
      <div className="kdocs-between"><div>
        <p className="kdocs-kicker">项目资料 / 仅本机</p>
        <h2>留住业务说明的原始出处</h2>
        <p className="kd-note">导入 UTF-8 TXT 或 Markdown。按原文查关键词，回到具体版本、章节和行号。</p>
      </div>
      <Button variant="primary" disabled={lock} onClick={()=>{setNotice('');setDraft({type:'upload'});}}>导入本机文档</Button></div>
      <form className="kdocs-search" onSubmit={e=>void search(e)} aria-label="搜索本地文档">
        <label className="field">
          <span className="field-label">文档关键词</span>
          <input type="search" className="input" autoComplete="off" maxLength={limit.query}
            placeholder="如：回款 单位" value={query} onChange={e=>{clear();setQuery(e.target.value);}}/>
        </label>
        <Button type="submit" disabled={busy || !query.trim()}>{busy?'正在检索…':'检索文档'}</Button>
      </form>
      <div className="kdocs-between"><p className="kd-note">这里按同一行查最新版本，每份显示首个命中。</p>
        <Link className="kdocs-link" to={base+'/knowledge?view=project-search'}>到“查本项目”查跨行段落</Link></div>
    </div>
    <p className="kdocs-boundary">文档仅按纯文本展示，不是项目{knowledgeTerms.sign.professional}，不会联网、调用模型或用于执行。{localMaterialsBackup}</p>
    {notice && <Alert tone="success" title={notice}/>}
    {error && <Alert tone="warning" title={error}/>}
    {busy && <Skeleton lines={3}/>}
    {found && <section aria-label="文档检索结果" className="kdocs-view" data-testid="local-document-hits">
      <div className="kdocs-between">
        <strong role="status">{found.limited?'显示前 ':''}{found.items.length} 条引用</strong>
        <span className="kd-note">已检查 {found.inspected} 份未归档文档</span>
      </div>
      {!!found.unavailable && <Alert tone="warning" title={found.unavailable+' 份文档的原文无法核对，未作为匹配返回。'}/>}
      {found.items.length?<ul className="kdocs-grid">{found.items.map(h=><li className="card kdocs-card" key={h.id}>
        <div className="kdocs-between"><h3 dir="auto">{h.revision.filename}</h3>
          <span className="kd-note">v{h.revision.revision} · 第 {h.line} 行</span></div>
        {h.section && <p className="kd-note" dir="auto">{h.section}</p>}
        <p className="kdocs-excerpt" dir="auto">{h.excerpt}</p>
        <Link className="kdocs-link" to={refUrl(base,h.id,h.revision.revision,h.line)}>查阅原文行</Link>
      </li>)}</ul>:<EmptyState icon="search" title="没有匹配的文档原文" description="换一个关键词，或到下面查看已归档的版本。"/>}
    </section>}
    {!res?<Skeleton lines={3}/>:!list?<Alert tone="warning" title="当前项目的本地文档列表无法读取。"
      action={<Button onClick={()=>setReload(n=>n+1)}>重试</Button>}>{res.error}</Alert>:
      <section className="kdocs-view" aria-label="项目文档列表">
        <div className="kdocs-between"><h3>项目文档</h3><span className="kd-note">
          {list.documents.length}/{limit.documents} 份 · 保留 {list.retainedRevisions}/{limit.totalRevisions} 个版本</span></div>
        {activeDocs.length?<ul className="kdocs-grid">{activeDocs.map(d=>
          <DocumentCard doc={d} base={base} locked={lock} action={x=>{setNotice('');setDraft(x);}} key={d.id}/>)}</ul>:
          <EmptyState icon="book" title="没有未归档文档" description="可以先导入一份自有说明，例如字段口径笔记或项目手册。"/>}
        {!!archivedDocs.length && <details className="card kdocs-archived">
          <summary>已归档文档（{archivedDocs.length}）</summary>
          <ul className="kdocs-grid">{archivedDocs.map(d=><DocumentCard doc={d} base={base} locked={lock}
            action={x=>{setNotice('');setDraft(x);}} key={d.id}/>)}</ul>
        </details>}
      </section>}
    {pick && <RefSheet key={pick.doc+':'+pick.rev+':'+pick.line+':'+reload} onCheck={setProof} base={base} projectId={projectId} root={root}
      pick={pick} close={()=>setRoute({view:'documents'},{replace:true})}/>}
    {current && <DocumentAction draft={current} projectId={projectId} projectName={projectName} root={root}
      cancel={closeAction} saved={message=>{
        closeAction();invalidateKnowledgeSearch(memory,projectId);clear();setReload(n=>n+1);setNotice(message);
      }}/>} 
  </section>;
}
