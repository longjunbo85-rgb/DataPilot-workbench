import {useEffect,useRef,useState,type Ref} from 'react';
import {Link,useSearchParams} from 'react-router-dom';
import {
  CONNECTOR_REHEARSAL_CASES,type ConnectorCatalogue,type ConnectorProbe,type ConnectorRehearsalCase,
  type ConnectorRehearsalFailure,type ConnectorSnapshot,type ConnectorSnapshotResult
} from '@datapilot/contracts';
import {apiGet,apiPost,apiUrl,toApiClientError} from '../lib/api';
import {formatDateTime,formatDurationMs} from '../lib/format';
import {Icon} from '../components/Icon';
import {Alert} from '../components/ui/Alert';
import {Badge} from '../components/ui/Badge';
import {Button} from '../components/ui/Button';
import {Skeleton} from '../components/ui/Skeleton';
import './ConnectorLab.css';

const route='/connector-lab',uuid=/^[a-f0-9-]{36}$/;
const scenarios:Record<ConnectorRehearsalCase,string>={
  ready:'完整读取',denied:'权限拒绝',timeout:'读取超时','schema-drift':'字段变化','short-read':'只收到部分行'
};
const failures:Record<ConnectorRehearsalFailure,[string,string]>={
  denied:['权限拒绝','模拟源没有给出只读许可，未读取任何行。'],
  timeout:['读取超时','模拟源未在限定时间内返回。没有快照可保存。'],
  'schema-drift':['字段变化','观测到的字段与预设结构不同，未读取业务行。'],
  'short-read':['数据不完整','已拒绝只保存到达的部分行。请重新选择完整读取。'],
  'fixture-unavailable':['合成源不可用','内置样例不完整或摘要已变化。请保留旧目录，把正确压缩包解压到新目录。']
};
const labels={saved:'已封存',interrupted:'保存中断',failed:'未封存',inconsistent:'证据不一致'} as const;
function amount(fen:string){return fen.length>2?fen.slice(0,-2)+'.'+fen.slice(-2):'0.'+fen.padStart(2,'0');}
function headline(id:string){return '连接预演 · '+id.slice(0,12);}

function Receipt({saved,focus}:{saved:ConnectorSnapshot;focus:Ref<HTMLHeadingElement>}){
  const r=saved.receipt;
  return <section className="card cl-card cl-receipt" data-testid="connector-receipt" aria-labelledby="cl-sealed">
    <div className="cl-inline"><div><p className="cl-kicker">03 / 本机快照</p><h2 id="cl-sealed" ref={focus} tabIndex={-1}>{headline(saved.id)}</h2></div>
      <Badge tone={r?'success':'warning'} dot>{labels[saved.status]}</Badge></div>
    {r?<>
      <dl className="cl-facts cl-results">
        <div><dt>实际封存</dt><dd>{r.rows} 行</dd></div>
        <div><dt>回款合计</dt><dd>{amount(r.totalFen)} 元</dd></div>
        <div><dt>来源模式</dt><dd>离线模拟</dd></div>
      </dl>
      <div className="cl-route"><code>{r.fixture.table}</code><Icon name="arrowRight" size={14}/>
        <span>原始 CSV · 已验摘要</span><Icon name="arrowRight" size={14}/><span>本机资产 · 版本 1</span></div>
      <p className="cl-note">{formatDateTime(r.snapshotAt)}。封存版本固定，不随资产后续版本变化。</p>
      <details className="cl-detail"><summary>核对来源与本机版本指纹</summary>
        <dl className="cl-hashes">
          <div><dt>来源版本 / 原始文件 SHA-256</dt><dd><code>{r.fixture.revision} / {r.fixture.bytesSha256}</code></dd></div>
          <div><dt>本机版本编号</dt><dd><code>{r.versionId}</code></dd></div>
          <div><dt>业务内容 / 回执摘要</dt><dd><code>{r.contentHash}</code><code>{r.receiptSha256}</code></dd></div>
        </dl>
      </details>
      <div className="cl-actions">
        <Link className="btn btn-primary btn-md" to={'/projects/'+r.projectId+'/assets/'+r.assetId}
          data-testid="connector-open-asset"><Icon name="database" size={15}/>打开本地资产</Link>
        <a className="btn btn-secondary btn-md" href={apiUrl(route+'/snapshots/'+r.id+'/receipt')}
          download data-testid="connector-download"><Icon name="download" size={15}/>下载快照回执</a>
      </div>
    </>:<Alert tone="warning" title="该保存点没有已验证快照">
      保留隔离项目供检查，不重复也不覆盖导入。可重新预演，明确确认后新建另一份快照。
    </Alert>}
  </section>;
}

export function ConnectorLabPage(){
  const [params,setParams]=useSearchParams(),key=params.get('snapshot');
  const [cat,setCat]=useState<ConnectorCatalogue|null>(null),[catalogueError,setCatalogueError]=useState('');
  const [recent,setRecent]=useState<ConnectorSnapshot[]>([]),[recentError,setRecentError]=useState('');
  const [saved,setSaved]=useState<ConnectorSnapshot|null>(null),[viewError,setViewError]=useState('');
  const [scenario,pick]=useState<ConnectorRehearsalCase>('ready'),[probe,setProbe]=useState<ConnectorProbe|null>(null);
  const [confirmed,check]=useState(false),[expired,expire]=useState(false),[busy,setBusy]=useState<'probe'|'save'|'lookup'|null>(null);
  const [error,setError]=useState(''),[needsLookup,lookup]=useState<string|null>(null),[tick,refresh]=useState(0);
  const lock=useRef(false),focusReceipt=useRef<HTMLHeadingElement>(null),wantFocus=useRef<string|null>(null);
  useEffect(()=>{
    if(!saved||key!==saved.id||wantFocus.current!==saved.id)return;
    // Router may commit the query change after the snapshot state. Wait for the stable receipt.
    const frame=requestAnimationFrame(()=>{
      if(focusReceipt.current){wantFocus.current=null;focusReceipt.current.focus();}
    });
    return ()=>cancelAnimationFrame(frame);
  },[saved,key]);
  
  useEffect(()=>{
    const c=new AbortController();
    setCatalogueError('');
    void apiGet<ConnectorCatalogue>(route,{signal:c.signal}).then(x=>setCat(x.data),e=>{
      if(!c.signal.aborted)setCatalogueError(toApiClientError(e).message);
    });
    return ()=>c.abort();
  },[tick]);

  useEffect(()=>{
    const c=new AbortController();setRecentError('');setViewError('');
    void apiGet<{items:ConnectorSnapshot[]}>(route+'/snapshots',{signal:c.signal}).then(x=>setRecent(x.data.items),e=>{
      if(!c.signal.aborted)setRecentError(toApiClientError(e).message);
    });
    if(key&&uuid.test(key)){
      void apiGet<ConnectorSnapshot>(route+'/snapshots/'+key,{signal:c.signal}).then(x=>setSaved(x.data),e=>{
        if(!c.signal.aborted){setSaved(null);setViewError(toApiClientError(e).message);}
      });
    }else setSaved(null);
    return ()=>c.abort();
  },[key,tick]);

  useEffect(()=>{
    if(!probe||probe.status!=='ready')return;
    const timer=setTimeout(()=>{expire(true);check(false);},Math.max(0,Date.parse(probe.confirmation.expiresAt)-Date.now()));
    return ()=>clearTimeout(timer);
  },[probe]);

  const start=(what:typeof busy)=>{if(lock.current)return false;lock.current=true;setBusy(what);setError('');return true;};
  const finish=()=>{lock.current=false;setBusy(null);};
  function switchCase(value:ConnectorRehearsalCase){pick(value);setProbe(null);check(false);expire(false);setError('');}
  async function run(){
    if(!cat||!start('probe'))return;
    setProbe(null);check(false);expire(false);
    try{setProbe((await apiPost<ConnectorProbe>(route+'/probe',{sourceId:cat.fixture.sourceId,case:scenario})).data);}
    catch(e){setError(toApiClientError(e).message);}
    finally{finish();}
  }
  function reveal(s:ConnectorSnapshot){
    wantFocus.current=s.id;setSaved(s);setParams({snapshot:s.id},{replace:true});lookup(null);check(false);setProbe(null);
    refresh(n=>n+1);
  }
  async function verifySave(){
    if(!probe||probe.status!=='ready'||expired||!confirmed||needsLookup||!start('save'))return;
    const {id,fingerprint}=probe.confirmation;
    try{
      const out=await apiPost<ConnectorSnapshotResult>(route+'/snapshots',{id,fingerprint,confirm:true});
      reveal(out.data.snapshot);
    }catch(e){
      const fail=toApiClientError(e);
      if(fail.httpStatus===undefined||fail.httpStatus>=500){
        lookup(id);check(false);setError('还未收到保存回执。先读取保存点，不自动再发导入命令。');
      }else {setError(fail.message);check(false);expire(true);}
    }finally{finish();}
  }
  async function recover(){
    if(!needsLookup||!start('lookup'))return;
    try{reveal((await apiGet<ConnectorSnapshot>(route+'/snapshots/'+needsLookup)).data);}
    catch(e){
      const fail=toApiClientError(e);
      if(fail.httpStatus===404){setError('未找到保存点。请重新只读预演，再确认是否生成新快照。');lookup(null);setProbe(null);}
      else setError(fail.message);
    }finally{finish();}
  }
  const meta=cat?.fixture;
  const failed=probe&&probe.status!=='ready'?failures[probe.status]:null;
  const canSeal=probe?.status==='ready'&&!expired&&!needsLookup;
  return <div className="page cl-page">
    <header className="page-header">
      <div><p className="page-eyebrow"><Icon name="database" size={14}/> 数据资产 / 连接能力</p>
        <h1 className="page-title">连接预演</h1>
        <p className="page-description">用固定样例验证读取、失败拦截和来源封存。不会连接真实数据库。</p>
      </div>
      <Link to="/" className="btn btn-secondary btn-sm">返回工作台</Link>
    </header>
    <div className="card cl-banner">
      <div><div className="cl-inline cl-badges"><Badge tone="accent" dot>离线模拟</Badge><Badge tone="neutral">源只读</Badge></div>
        <h2>从样例源，到可追溯快照</h2>
        <p className="cl-note">验证通过后，由你决定是否把结果保存到独立合成项目。真实读取尚未验收，外部写入未开放。</p></div>
      <ol className="cl-path" aria-label="预演步骤">
        {['检查范围','核对结果','封存新项目'].map((t,i)=><li key={t} data-passed={i===0?!!cat:i===1?(probe?probe.status==='ready':saved?.status==='saved'):saved?.status==='saved'}>
          <span>{String(i+1).padStart(2,'0')}</span><strong>{t}</strong>
        </li>)}
      </ol>
    </div>
    <div className="cl-grid">
      <section className="card cl-card" aria-labelledby="cl-source">
        <div><p className="cl-kicker">01 / 预设源</p><h2 id="cl-source">MySQL 形状合成样例</h2></div>
        {catalogueError?<Alert tone="danger" title="预设读取失败" action={<Button size="sm" onClick={()=>refresh(n=>n+1)}>重试</Button>}>{catalogueError}</Alert>:
          meta?<><dl className="cl-facts">
            <div><dt>读取对象</dt><dd><code>{meta.table}</code></dd></div>
            <div><dt>来源版本</dt><dd><code>{meta.revision}</code></dd></div>
            <div><dt>固定排序键</dt><dd><code>{meta.orderKey}</code></dd></div>
          </dl>
          <p className="cl-note">仅此一表，至多 {cat.limits.rows} 行、{Math.round(cat.limits.bytes/1024)} KiB，不能填写主机或自定义查询。</p>
          <details className="cl-detail">
            <summary>查看表结构与来源摘要</summary>
            <dl className="cl-hashes">
              {meta.columns.map(c=><div key={c.key}><dt>{c.key}</dt><dd><code>{c.sqlType}</code></dd></div>)}
              <div><dt>源文件 SHA-256</dt><dd><code>{meta.bytesSha256}</code></dd></div>
              <div><dt>结构 SHA-256</dt><dd><code>{meta.schemaSha256}</code></dd></div>
            </dl>
          </details></>:<Skeleton lines={3}/>}
        <fieldset className="cl-field" disabled={!cat||!!busy||!!needsLookup}>
          <legend>选择模拟情景</legend>
          <div className="cl-options">
            {CONNECTOR_REHEARSAL_CASES.map(x=><label key={x}><input type="radio" name="connector-case"
              value={x} data-testid={'connector-case-'+x} checked={scenario===x} onChange={()=>switchCase(x)}/>{scenarios[x]}</label>)}
          </div>
        </fieldset>
        <div className="cl-actions"><Button data-testid="connector-run" disabled={!cat||!!busy||!!needsLookup}
          variant="primary" onClick={()=>void run()}>{busy==='probe'?'正在只读预演…':'运行只读预演'}</Button></div>
      </section>
      <section className="card cl-card" aria-labelledby="cl-result" aria-busy={busy==='probe'} data-testid="connector-result">
        <div><p className="cl-kicker">02 / 本次读取</p><h2 id="cl-result">预演结果</h2></div>
        {error&&<Alert tone="danger" title="操作未完成">{error}</Alert>}
        {needsLookup&&<div className="cl-actions"><Button data-testid="connector-recover" disabled={!!busy} onClick={()=>void recover()}>读取保存点</Button></div>}
        {busy==='probe'?<div role="status" className="cl-empty"><Skeleton lines={3}/><p>正在核对固定来源。</p></div>:
          failed?<Alert tone="warning" title={failed[0]}>
            <p>{failed[1]}</p>
            <p data-testid="connector-fail">合成情景，实读 {probe?.readRows??0} 行 · {formatDurationMs(probe?.elapsedMs)} · 未新建项目</p>
          </Alert>:probe?.status==='ready'?<>
            <div className="cl-inline cl-read-status" role="status"><Badge tone="success" dot>完整读取</Badge><span>实读 {probe.readRows} 行 · {amount(probe.totalFen)} 元</span></div>
            <div className="cl-scroll" role="region" aria-label="合成样例记录，可横向滚动" tabIndex={0}>
              <table className="cl-table">
                <thead><tr><th scope="col">源行</th>{probe.fixture.columns.map(c=><th key={c.key} scope="col">{c.key}</th>)}</tr></thead>
                <tbody>{probe.rows.map(r=><tr key={r.line}><th scope="row">{r.line}</th>{r.cells.map((c,i)=><td key={i}>{c}</td>)}</tr>)}</tbody>
              </table>
            </div>
            <p className="cl-note cl-swipe">小屏可在表内左右滑动查看所有列。</p>
            <p className="cl-note">保留精确原值和行坐标。预演不会创建资产，保存不授予外部连接权限。</p>
            {expired?<Alert tone="warning" title="请重新预演">保存确认已过期或未被接受。</Alert>:
              <label className="cl-confirm"><input data-testid="connector-confirm" type="checkbox" checked={confirmed}
                disabled={!!busy||!canSeal} onChange={e=>check(e.target.checked)}/>我确认只新建合成项目并保存这份样例快照</label>}
            <div className="cl-actions"><Button data-testid="connector-seal" variant="primary"
              disabled={!canSeal||!confirmed||!!busy} onClick={()=>void verifySave()}>{busy==='save'?'正在封存…':'封存为本地快照'}</Button></div>
          </>:saved?<div className="cl-empty"><Icon name="check" size={26}/><strong>查看已保存记录</strong><p>下方显示该快照。运行新的预演不会覆盖它。</p></div>:<div className="cl-empty"><Icon name="shield" size={26}/><strong>尚未读取</strong>
            <p>从预设源选择一个情景，查看被读取的行，或系统拒绝封存的原因。</p></div>}
      </section>
    </div>
    <div className="cl-stack">
      {viewError&&<Alert tone="warning" title="不能读取指定快照">{viewError}</Alert>}
      {saved&&<Receipt saved={saved} focus={focusReceipt}/>}
    </div>
    <section className="card cl-card cl-history" aria-labelledby="cl-history">
      <div className="cl-inline"><div><p className="cl-kicker">历史 / 只读</p><h2 id="cl-history">近期快照</h2></div>
        <span className="cl-note">回看不重复导入</span></div>
      {recentError?<Alert tone="warning" title="历史暂不可用" action={<Button size="sm" onClick={()=>refresh(n=>n+1)}>重试</Button>}>{recentError}</Alert>:
        recent.length?<ul className="cl-history-list">{recent.map(r=><li key={r.id}>
          <Link to={'?snapshot='+r.id} onClick={()=>{if(r.id===key)focusReceipt.current?.focus();else wantFocus.current=r.id;}} aria-current={r.id===key?'true':undefined} data-testid={'connector-history-'+r.id}>
            <span>{headline(r.id)}</span><Badge tone={r.status==='saved'?'success':'warning'}>{labels[r.status]}</Badge>
          </Link></li>)}</ul>:<p className="cl-note">还没有封存记录。成功预演后可选择保存。</p>}
    </section>
  </div>;
}
