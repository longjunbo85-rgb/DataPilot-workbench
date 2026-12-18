import {useEffect,useRef,useState} from 'react';
import {Link} from 'react-router-dom';
import type {DocumentRangePointer,LocalDocumentList,MetricArtifactPreflight,ProjectBackup,ProjectRestorePreview,WikiPage} from '@datapilot/contracts';
import {Alert} from '../components/ui/Alert';
import {Badge} from '../components/ui/Badge';
import {Button} from '../components/ui/Button';
import {Icon} from '../components/Icon';
import {Modal} from '../components/ui/Modal';
import {Skeleton} from '../components/ui/Skeleton';
import {apiPost,apiUrl,toApiClientError} from '../lib/api';
import {formatBytes,formatDateTime} from '../lib/format';
import {ExactExcerpt,lineRange} from './EvidenceDocument';
import {useRead} from './SqlPilotShared';
import {h64,uuid,wikiLabels,wikiPageUrl,wikiSections,wikiUrl,type UiWikiSection} from './wikiUx';
import './ProjectWiki.css';
import {selectedMaterialsRestore} from '../lib/localMaterialsBackup';

type Version={id:string;revision:number;sha256:string};
type Chosen=Version&{filename:string;bytes:number};
type Payload={documents:Version[];notePages:UiWikiSection[];includeMetricLinks:boolean};
type Restored={
  originProjectId:string;importedAt:string;documents:Array<{source:Version;target:Version}>;
  links:Array<{id:string;metric:{kind:'group'|'pair'|'ratio'|'triple';definitionId:string;definitionHash:string;revision:number|null};
    document:DocumentRangePointer;reason:string;status:'restored'|'missing';target?:DocumentRangePointer}>;
};
const limit={versions:32,bytes:2*1024*1024};
const versionKey=(x:Version)=>[x.id,x.revision,x.sha256].join(':');
const valid=(x:Version)=>uuid.test(x.id)&&h64.test(x.sha256)&&Number.isSafeInteger(x.revision)&&x.revision>0;
const metricNames={group:'单表分组',pair:'双表主从',ratio:'双表回款率',triple:'三表回款'};

function PickPortable({base,id,pages,close,done}:{base:string;id:string;pages?:WikiPage[];close:()=>void;done?:(b:ProjectBackup)=>void}){
  const [scope,choose]=useState<'wiki-portable'|'project'>('wiki-portable');
  const [versions,pick]=useState<Record<string,Chosen>>({});
  const [notes,select]=useState<UiWikiSection[]>([]);
  const [links,include]=useState(false),[consent,agree]=useState(false);
  const [busy,save]=useState(false),[error,warn]=useState(''),[outcome,show]=useState<ProjectBackup|null>(null);
  const flight=useRef<AbortController|null>(null);
  useEffect(()=>()=>flight.current?.abort(),[]);
  const docs=useRead<LocalDocumentList>(base+'/knowledge/documents',0);
  const wc=useRead<{projectId:string;pages:WikiPage[];usedForExecution:false}>(!pages?wikiUrl(base):null,0);
  const list=docs?.data?.projectId===id&&docs.data.usedForExecution===false?docs.data:null;
  const sections=pages??(wc?.data?.projectId===id&&wc.data.usedForExecution===false?wc.data.pages:undefined);
  const pre=useRead<MetricArtifactPreflight>(scope==='project'?base+'/backups/preflight':null,0);
  const selected=Object.values(versions),bytes=selected.reduce((n,x)=>n+x.bytes,0);
  const tooMuch=selected.length>limit.versions||bytes>limit.bytes;
  const canFull=pre?.data?.completeAllowed&&pre.data.estimatedTotalBytes+bytes<=pre.data.limits.totalBytes;
  const ready=!!((selected.length||notes.length)&&!tooMuch&&consent&&!busy&&(scope==='wiki-portable'||canFull));
  function change(v:Chosen){
    const k=versionKey(v);
    pick(old=>{const next={...old};if(next[k])delete next[k];else next[k]=v;return next;});
    agree(false);warn('');
  }
  function note(s:UiWikiSection){
    select(old=>old.includes(s)?old.filter(v=>v!==s):[...old,s]);
    agree(false);warn('');
  }
  async function submit(){
    if(!ready||flight.current)return;
    const c=new AbortController();flight.current=c;save(true);warn('');
    const wiki:Payload={documents:selected.map(({id,revision,sha256})=>({id,revision,sha256})),
      notePages:wikiSections.filter(s=>notes.includes(s)),includeMetricLinks:!!selected.length&&links};
    try{
      const {data}=await apiPost<ProjectBackup>(base+'/backups?scope='+scope,{wiki},{signal:c.signal,timeoutMs:90000});
      if(data.projectId!==id||!uuid.test(data.id)||!h64.test(data.sha256))throw Error('生成的备份不属于当前项目。');
      if(!c.signal.aborted){show(data);done?.(data);}
    }catch(e){if(!c.signal.aborted)warn(toApiClientError(e).message);}
    finally{if(flight.current===c){flight.current=null;save(false);}}
  }
  return <Modal open busy={busy} title="导出所选项目资料" onClose={close}
    description="只带走明确选择的版本与已保存备注，不包含草稿，不复制附库。"
    footer={<>
      <Button disabled={busy} onClick={close}>{outcome?'关闭':'取消'}</Button>
      {outcome?<a className="btn btn-primary btn-md" href={apiUrl(base+'/backups/'+outcome.id+'/download')} download={outcome.fileName}>下载 ZIP</a>:
        <Button variant="primary" disabled={!ready} onClick={()=>void submit()}>{busy?'正在校验并打包…':'确认创建备份'}</Button>}
    </>}>
    <div className="ev-body wk-stack" data-testid="wiki-portable-picker">
      {outcome?<Alert tone="success" title="资料备份已创建">
        <p>{outcome.fileName} · {formatBytes(outcome.sizeBytes)}</p><p>SHA-256 <code>{outcome.sha256}</code></p>
        <p>打开“备份与恢复”选择新 ZIP 并确认预览，恢复到独立项目。</p>
      </Alert>:<>
        <fieldset className="wk-portable-scope" disabled={busy}>
          <legend>备份范围</legend>
          <label><input name="wiki-scope" type="radio" checked={scope==='wiki-portable'}
            onChange={()=>{choose('wiki-portable');agree(false);warn('');}}/>
            <span><strong>仅所选资料</strong><small>便携 ZIP。只含所选版本、备注与明确选择的只读引用，不包含源项目的资产或配置。</small></span>
          </label>
          <label><input name="wiki-scope" type="radio" checked={scope==='project'}
            onChange={()=>{choose('project');agree(false);warn('');}}/>
            <span><strong>合入完整项目备份</strong><small>在资产、字典和只读历史之外，另加明确选择的资料，不更改默认备份选项。</small></span>
          </label>
        </fieldset>
        {scope==='project'&&(!pre?<Skeleton lines={2}/>:!canFull?<Alert tone="warning" title="完整项目包暂不可用">
          {pre.data?.reason??pre.error??'含本次资料的估算超出解压容量。可以主动改为仅所选资料，不会自动切换。'}
        </Alert>:<p className="wk-note">资产与指标证据预计解压 {formatBytes(pre.data?.estimatedTotalBytes)}，另加所选文档 {formatBytes(bytes)}。最终大小由创建时校验。</p>)}
        <fieldset className="wk-stack wk-no-border" disabled={busy}>
          <legend>选择文档版本</legend>
          {!docs?<Skeleton lines={2}/>:!list?<Alert tone="warning" title="无法读取本项目文档">{docs.error}</Alert>:
            list.documents.length?list.documents.map(d=><details key={d.id} className="wk-pin wk-detail">
              <summary>{d.latest.filename} · {d.revisions.length} 个版本{d.state==='archived'?' · 已归档':''}</summary>
              <div className="wk-stack wk-inner">
                {d.revisions.map(v=>{
                  const pickable:Chosen={id:d.id,revision:v.revision,sha256:v.sha256,filename:v.filename,bytes:v.bytes};
                  return <label className="wk-check" key={versionKey(pickable)}>
                    <input type="checkbox" aria-label={'选择 '+v.filename+' v'+v.revision} checked={!!versions[versionKey(pickable)]}
                      disabled={!valid(pickable)} onChange={()=>change(pickable)}/>
                    <span>v{v.revision} · {formatBytes(v.bytes)} · {d.latest.revision===v.revision?'最新版本':'历史版本'}<br/>
                      <code className="wk-note" title={v.sha256}>SHA-256 {v.sha256.slice(0,12)}</code></span>
                  </label>;
                })}
              </div>
            </details>):<p className="wk-note">当前项目没有本地文档。</p>}
        </fieldset>
        <fieldset className="wk-stack wk-no-border" disabled={busy}>
          <legend>选择 Wiki 备注</legend>
          {!sections?<p className="wk-note">{wc?.error??'正在读取可选备注。'}</p>:
            sections.filter(s=>s.note.text||s.note.references.length).length?sections.filter(s=>s.note.text||s.note.references.length)
            .map(s=><label className="wk-check" key={s.section}>
              <input type="checkbox" checked={notes.includes(s.section)} onChange={()=>note(s.section)}/>
              <span>{wikiLabels[s.section]}备注 · v{s.revision}<br/><small>{s.note.text.trim().slice(0,56)||'只含引用'}{s.note.text.length>56?'…':''}</small></span>
            </label>):<p className="wk-note">当前没有已保存的人工备注。</p>}
        </fieldset>
        <label className="wk-check"><input type="checkbox" checked={links&&!!selected.length}
          disabled={busy||!selected.length} onChange={e=>{include(e.target.checked);agree(false);}}/>
          <span>同时保留所选文档的指标段落引用<br/><small>只作历史查证；若原版本没有带走，标作缺失，不替换成同名或最新文件。</small></span>
        </label>
        <div className="wk-pin"><strong>本次选择：{selected.length} 个文档版本、{notes.length} 份备注</strong>
          <p className="wk-note">{formatBytes(bytes)} 文档正文 · 最多 32 个版本 / 2 MiB。受限冷恢复不迁移本机文档库或手册备注。</p>
          {selected.length>0&&<details className="wk-detail"><summary>核对已选版本</summary>
            <ul className="wk-selected">{selected.map(x=><li key={versionKey(x)}>{x.filename} · v{x.revision} · <code>{x.sha256.slice(0,12)}</code></li>)}</ul>
          </details>}
        </div>
        {tooMuch&&<Alert tone="warning" title="所选文档超过本次包容量">请取消部分文档版本；系统不会自动略过它们。</Alert>}
        {error&&<Alert tone="danger" title="没有创建资料备份">{error}</Alert>}
        <label className="wk-check"><input type="checkbox" checked={consent}
          disabled={busy||!selected.length&&!notes.length||tooMuch} onChange={e=>agree(e.target.checked)}/>
          <span>我确认只打包以上范围，恢复时创建新项目。</span>
        </label>
      </>}
    </div>
  </Modal>;
}

export function WikiPortableButton({base,id,pages,disabled=false,done}:{base:string;id:string;pages?:WikiPage[];
  disabled?:boolean;done?:(b:ProjectBackup)=>void}){
  const [open,show]=useState(false);
  const button=useRef<HTMLButtonElement|null>(null);
  return <>
    <Button disabled={disabled} icon={<Icon name="archive" size={14}/>} onClick={e=>{button.current=e.currentTarget;show(true);}}>
      导出所选资料
    </Button>
    {open&&<PickPortable base={base} id={id} pages={pages} done={done} close={()=>{
      show(false);requestAnimationFrame(()=>{if(button.current?.isConnected)button.current.focus({preventScroll:true});});
    }}/>}
  </>;
}

export function WikiRestoreSummary({base,preview}:{base:string;preview:ProjectRestorePreview}){
  const s=preview.wikiPortable;
  if(!s)return null;
  return <div className="wk-pin wk-restore-summary" data-testid="wiki-portable-preview">
    <strong>所选资料：{s.documents} 份文档（{s.docVersions} 个版本）、{s.notePages} 份 Wiki 备注</strong>
    <p className="wk-note">历史引用 {s.metricLinks} 条，其中 {s.missingDocumentLinks} 条原文缺失。{selectedMaterialsRestore}</p>
    <Link className="ev-link" to={wikiPageUrl(base,'history')}>了解 Wiki 资料历史</Link>
  </div>;
}

export function WikiPortableHistory({base,id}:{base:string;id:string}){
  const result=useRead<Restored|null>(base+'/knowledge/wiki-portable/history',0);
  const [picked,set]=useState<DocumentRangePointer|null>(null);
  const r=result?.data;
  if(result?.error)return <Alert tone="warning" title="不能读取资料迁入记录">{result.error}</Alert>;
  if(!r)return null;
  if(!uuid.test(r.originProjectId)||r.originProjectId===id||!r.documents.every(x=>valid(x.source)&&valid(x.target)&&x.source.sha256===x.target.sha256))
    return <Alert tone="warning" title="资料来源映射无法核对。"/>;
  return <section className="card wk-card wk-stack wk-imported" aria-label="迁入的项目资料" data-testid="wiki-portable-history">
    <div className="wk-between"><h2>迁入的项目资料</h2><Badge tone="neutral">原始凭据</Badge></div>
    <p className="wk-note">恢复于 {formatDateTime(r.importedAt)} · 来源项目 <code>{r.originProjectId}</code>。只读映射，不复活旧授权。</p>
    {!!r.documents.length&&<details className="wk-detail" open>
      <summary>版本映射 · {r.documents.length} 个</summary>
      <ul className="wk-ref-list">{r.documents.map(x=><li key={versionKey(x.source)}>
        <strong>原 v{x.source.revision} → 迁入 v{x.target.revision}</strong>
        <p className="wk-note"><code title={x.source.id}>{x.source.id.slice(0,8)}</code> → <code title={x.target.id}>{x.target.id.slice(0,8)}</code></p>
        <p className="wk-note">SHA-256 <code>{x.source.sha256}</code></p>
        <Button size="sm" className="wk-fit" onClick={()=>set({...x.target,fromLine:1,toLine:1})}>查看迁入原文</Button>
      </li>)}</ul>
    </details>}
    {!!r.links.length&&<details className="wk-detail" open>
      <summary>原文档引用 · {r.links.length} 条</summary>
      <ul className="wk-ref-list">{r.links.map(x=><li key={x.id}>
        <div className="wk-between"><strong>{metricNames[x.metric.kind]} · 文档 v{x.document.revision} · {lineRange(x.document)}</strong>
          <Badge tone={x.status==='missing'?'warning':'neutral'}>{x.status==='missing'?'原文缺失':'原文已带入'}</Badge></div>
        <p className="wk-note">{x.reason}</p>
        <p className="wk-note">原口径 <code>{x.metric.definitionHash}</code></p>
        {x.status==='restored'&&x.target?<Button className="wk-fit" size="sm" onClick={()=>set(x.target!)}>查看原段落</Button>:
          <p className="wk-note">未找到被引用的准确文档版本，不能用同名其他版本补齐。</p>}
      </li>)}</ul>
    </details>}
    {picked&&<Modal open title="查看迁入原文" onClose={()=>set(null)} footer={<Button onClick={()=>set(null)}>返回资料记录</Button>}>
      <div className="ev-body"><ExactExcerpt base={base} pointer={picked}/></div>
    </Modal>}
  </section>;
}
