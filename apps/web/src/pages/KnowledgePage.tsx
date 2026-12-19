import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Link,useSearchParams } from 'react-router-dom';
import { Alert } from '../components/ui/Alert';
import { Button } from '../components/ui/Button';
import { EmptyState } from '../components/ui/EmptyState';
import { Modal } from '../components/ui/Modal';
import { Skeleton } from '../components/ui/Skeleton';
import { Icon } from '../components/Icon';
import { useWorkspace, type WorkspaceMode } from '../context/workspace';
import {invalidateKnowledgeSearch,useKnowledgeSearchMemory} from '../context/knowledgeSearchMemory';
import {knowledgeTerms} from '../lib/terminology';
import {unsupportedMaterials} from '../lib/localMaterialsBackup';
import { apiGet, toApiClientError } from '../lib/api';
import { knowledgeTabs, knowledgeTab, knowledgeQuery } from '../lib/navigation';
import { navigateTabs } from '../lib/tabNavigation';
import { StudioReviewCandidates } from './StudioReviewCandidates';
import { KnowledgeDictionary } from './KnowledgeDictionary';
import { KnowledgeRelations } from './KnowledgeRelations';
import { KnowledgeLineage } from './KnowledgeLineage';
import { KnowledgeProvenance } from './KnowledgeProvenance';
import { KnowledgeDocuments } from './KnowledgeDocuments';
import { ProjectSearch } from './ProjectSearch';
import { ProjectWiki } from './ProjectWiki';
import { ProjectImpact } from './ProjectImpact';
import { TrustedAssistant } from './TrustedAssistant';
import { trustedPath } from './TrustedPicker';
import { wikiPageUrl, impactPath } from './wikiUx';
import { tablesOf, type Dictionary, type Relations, type Relation } from './knowledgeTypes';
import '../styles/knowledge.css';

// Preserve the existing relative order, right-arrow entry to legacy search, and End at local documents.
const tabs = knowledgeTabs.map(item => item.label);
const searchTab=3, projectSearchTab=4, documentsTab=5;
type Snapshot = { dictionary: Dictionary; relations: Relations; readAt: string };

export function KnowledgePage(): ReactNode {
  const { currentProjectId, currentProject, currentError, mode } = useWorkspace();
  const [route]=useSearchParams();
  if (!currentProjectId || !currentProject || currentProject.id !== currentProjectId) {
    return <div className="page">{currentError ? <Alert tone="danger" title={currentError.message} /> : <Skeleton lines={4} />}</div>;
  }
  const base='/projects/'+encodeURIComponent(currentProjectId);
  if(route.get('view')==='wiki')return <ProjectWiki key={currentProjectId} base={base} id={currentProjectId}
    archived={currentProject.status==='archived'}/>;
  if(route.get('view')==='trusted')return <TrustedAssistant key={currentProjectId} base={base} id={currentProjectId}
    archived={currentProject.status==='archived'}/>;
  if(route.get('view')==='impact')return <ProjectImpact key={currentProjectId} base={base} id={currentProjectId}/>;
  return <KnowledgeWorkspace key={currentProjectId} projectId={currentProjectId} projectName={currentProject.name}
    mode={mode} archived={currentProject.status === 'archived'} />;
}

function AddMaterial({base,projectName,onClose}:{base:string;projectName:string;onClose:()=>void}){
  return <Modal open title="添加项目资料" description={'只添加到「'+projectName+'」。选择资料类型，不会自动导入。'}
    onClose={onClose} footer={<Button data-initial-focus onClick={onClose}>取消</Button>}>
    <div className="kb-materials">
      <Link className="kb-task card" to={base+'/assets/import'} onClick={onClose}>
        <Icon name="database" size={18}/><span><strong>表格数据</strong><small>CSV 或 XLSX。先预览字段，再明确确认导入。</small></span>
      </Link>
      <Link className="kb-task card" to={base+'/knowledge?view=documents&add=text'} onClick={onClose}>
        <Icon name="file" size={18}/><span><strong>文字资料</strong><small>{unsupportedMaterials}</small></span>
      </Link>
    </div>
  </Modal>;
}

function KnowledgeWorkspace({ projectId, projectName, mode, archived }:
  { projectId: string; projectName:string; mode:WorkspaceMode; archived: boolean }) {
  const base = '/projects/' + encodeURIComponent(projectId);
  const [route,setRoute]=useSearchParams();
  const view=route.get('view');
  const tab = knowledgeTab(view);
  const browsing=tab>=searchTab;
  const lightLanding=tab===projectSearchTab&&mode==='light';
  const [adding,showAdd]=useState(false);
  const memory=useKnowledgeSearchMemory();
  const [lookupVersion,reloadLookup]=useState(0);
  function reread(){
    if(!browsing){refresh();return;}
    if(tab===projectSearchTab)invalidateKnowledgeSearch(memory,projectId);
    reloadLookup(n=>n+1);
  }
  const [version, setVersion] = useState(0);
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [selected, setSelected] = useState('');
  const [seed, setSeed] = useState<Relation>();
  const [download, setDownload] = useState(false);
  const headerRef = useRef<HTMLDivElement>(null);
  const tables = useMemo(() => tablesOf(snapshot?.dictionary.items ?? []), [snapshot]);

  useEffect(() => {
    if(browsing) return;
    const controller = new AbortController();
    setLoading(true);
    setError('');
    void Promise.all([
      apiGet<Dictionary>(base + '/knowledge', { signal: controller.signal, timeoutMs: 30000 }),
      apiGet<Relations>(base + '/relationships', { signal: controller.signal, timeoutMs: 30000 })
    ]).then(([dictionary, relations]) => {
      if (!controller.signal.aborted) setSnapshot({ dictionary: dictionary.data, relations: relations.data, readAt: new Date().toISOString() });
    }).catch(e => {
      if (!controller.signal.aborted) setError(toApiClientError(e).message);
    }).finally(() => {
      if (!controller.signal.aborted) setLoading(false);
    });
    return () => controller.abort();
  }, [base,version,browsing]);

  function refresh(message = '') {
    setNotice(message); setLoading(true); setVersion(v => v + 1);
  }
  function switchTo(index: number, focus = false) {
    // Keep each tab in history, including index zero. Never carry a document
    // revision, search reference or other tab-specific detail into another tab.
    if (index !== tab) setRoute(knowledgeQuery(index));
    if (focus) {
      const button = headerRef.current?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[index];
      button?.focus({ preventScroll: true });
      button?.scrollIntoView({ block: 'nearest' });
    }
  }
  function openLineage(id: string) {
    setSelected(id); switchTo(2, true);
  }
  function exportReport() {
    if (!snapshot || loading || error) return;
    const report = { scope: 'DataPilot 知识与关联 · 当前项目审阅快照（非恢复包）', projectId, ...snapshot };
    const url = URL.createObjectURL(new Blob([JSON.stringify(report, null, 2)], { type: 'application/json' }));
    const a = document.createElement('a');
    a.href = url; a.download = 'DataPilot-知识与关联-' + snapshot.readAt.slice(0, 10) + '.json';
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 3000);
    setDownload(false);
  }

  const locked = archived || loading || !!error;
  return <div className={'page kd-page'+(lightLanding?' kb-landing':'')}>
    <header className="page-header">
      <div>
        <p className="page-eyebrow"><Icon name="book" size={15} />{lightLanding?'当前项目 · 仅本机':'数据工程'}</p>
        <h1>{lightLanding?'知识库':'知识与关联'}</h1>
        <p className="page-description">{lightLanding?
          <><strong dir="auto">{projectName}</strong> · 分清资料怎么写、项目采用哪条规则、某次算出什么。</>:
          '对照来源签认字段口径，再用真实资产核验表间关系。'}</p>
      </div>
      {lightLanding?<div className="page-actions">
        <Button variant="primary" disabled={archived} onClick={()=>showAdd(true)}
          icon={<Icon name="plus" size={16}/>}>添加资料</Button>
        <Link className="btn btn-secondary btn-md" to={base+'/knowledge?view=search'}>高级检索</Link>
      </div>:<div className="page-actions">
        {!archived&&tab===documentsTab&&<Button onClick={()=>showAdd(true)}>添加资料</Button>}
        <Link className="btn btn-secondary btn-md" to={wikiPageUrl(base)}>前往项目 Wiki</Link>
        <Link className="btn btn-secondary btn-md" to={trustedPath(base)}>可信助手</Link>
        <Link className="kd-link" to={impactPath(base)}>影响分析</Link>
        <Button onClick={reread} icon={<Icon name="refresh" />}
          disabled={!browsing && loading}>刷新</Button>
        <Button onClick={() => setDownload(true)} icon={<Icon name="download" />}
          disabled={browsing || loading || !snapshot || !!error}>导出审阅快照</Button>
      </div>}
    </header>
    {!archived&&mode==='professional'&&<StudioReviewCandidates key={projectId} projectId={projectId}/>}
    <div ref={headerRef} hidden={lightLanding} role="tablist" className="tabs" aria-label="知识与关联" onKeyDown={navigateTabs}>
      {tabs.map((label, i) => <button key={label} id={'kd-tab-' + i} role="tab" aria-selected={tab === i}
        tabIndex={i === tab ? 0 : -1} className={'tab' + (tab === i ? ' is-active' : '')}
        aria-controls={'kd-panel-' + i} onClick={() => { setNotice(''); switchTo(i); }}>{label}</button>)}
    </div>
    {archived && <Alert tone="warning" title="当前项目已归档，恢复后才能新增和签认。" />}
    {!browsing && (error ? <Alert tone="danger" title={error} action={<Button onClick={() => refresh()}>重试</Button>}>
      {snapshot && '刷新失败，以下为上次读取的结果。请重新读取后再操作。'}
    </Alert> : notice && !loading && <Alert tone="success" title={notice} />)}
    {!browsing && !snapshot && loading && <Skeleton lines={5} />}
    {tab===projectSearchTab&&<div id={'kd-panel-'+projectSearchTab} role={lightLanding?undefined:'tabpanel'}
      aria-labelledby={lightLanding?undefined:'kd-tab-'+projectSearchTab}>
      <ProjectSearch key={projectId+':'+lookupVersion} base={base} projectId={projectId} archived={archived} light={lightLanding}/>
      {lightLanding&&<nav className="kb-tasks" aria-label="知识库其他任务">
        <Link className="kb-task card" to={base+'/knowledge?view=documents'}><Icon name="file" size={18}/>
          <span><strong>我的资料</strong><small>查阅原文、版本和归档。</small></span></Link>
        <Link className="kb-task card" to={base+'/knowledge?view=fields'}><Icon name="database" size={18}/>
          <span><strong>表格说明</strong><small>字段含义、表间关系和{knowledgeTerms.lineage.light}。</small></span></Link>
        <Link className="kb-task card" to={wikiPageUrl(base)}><Icon name="book" size={18}/>
          <span><strong>项目手册</strong><small>即时事实、个人备注和可回查的引用。</small></span></Link>
      </nav>}
    </div>}
    {tab===searchTab && <div id={'kd-panel-'+searchTab} role="tabpanel" aria-labelledby={'kd-tab-'+searchTab}>
      <KnowledgeProvenance key={projectId+':'+lookupVersion} base={base} projectId={projectId}/>
    </div>}
    {tab===documentsTab && <div id={'kd-panel-'+documentsTab} role="tabpanel" aria-labelledby={'kd-tab-'+documentsTab}>
      <KnowledgeDocuments key={projectId+':'+lookupVersion} base={base} projectId={projectId} projectName={projectName} archived={archived}/>
    </div>}
    {!browsing && snapshot && <div aria-busy={loading}>
      <div id="kd-panel-0" role="tabpanel" aria-labelledby="kd-tab-0" hidden={tab !== 0}>
        {snapshot.dictionary.items.length ?
          <KnowledgeDictionary dictionary={snapshot.dictionary} tables={tables} base={base} locked={locked}
            refresh={refresh} openLineage={openLineage} /> :
          <div className="card"><EmptyState icon="book" title="当前项目还没有可定义的字段"
            description="先导入 CSV 或 Excel 文件。字段会按当前项目和资产版本分别记录。"
            action={<Link className="btn btn-primary btn-md" to={base + '/assets'}>前往数据资产</Link>} /></div>}
      </div>
      <div id="kd-panel-1" role="tabpanel" aria-labelledby="kd-tab-1" hidden={tab !== 1}>
        {tab === 1 && <KnowledgeRelations key={snapshot.readAt} tables={tables} base={base} locked={locked}
          seed={seed} saved={id => {
            setSeed(undefined); openLineage(id); refresh('已保存关系候选，请复核诊断后签认。');
          }} />}
      </div>
      <div id="kd-panel-2" role="tabpanel" aria-labelledby="kd-tab-2" hidden={tab !== 2}>
        {tab === 2 && <KnowledgeLineage data={snapshot.relations} tables={tables} base={base}
          locked={locked} refresh={refresh} selected={selected} select={setSelected}
          rerun={item => { setSeed(item); switchTo(1, true); setNotice(''); }} />}
      </div>
    </div>}
    {adding&&!archived&&<AddMaterial base={base} projectName={projectName} onClose={()=>showAdd(false)}/>}
    {download && <Modal open title="导出审阅快照" onClose={() => setDownload(false)}
      footer={<>
        <Button variant="ghost" onClick={() => setDownload(false)}>取消</Button>
        <Button variant="primary" onClick={exportReport} disabled={loading || !!error}>下载 JSON</Button>
      </>}>
      {snapshot?.relations.hasMore && <Alert title="仅导出当前载入的关系，尚有未载入的历史记录。" tone="warning" />}
      <p>导出此页面上次读取的项目字典、来源、签认记录、关系诊断与血缘。报告可能含有业务键值，请妥善保存。</p>
      <p className="kd-note">仅用于本地审阅，不是项目备份，不能用于恢复。需要最新记录时请先刷新。</p>
    </Modal>}
  </div>;
}
