import {useEffect,useRef,useState} from 'react';
import {Link,useSearchParams} from 'react-router-dom';
import {A07_ORDER,type A07Action,type A07ComparePoint,type A07Comparison,type A07Evidence,type A07Material,type A07Phase,
  type A07State,type A07Table} from '@datapilot/contracts';
import {Icon} from '../components/Icon';
import {Alert} from '../components/ui/Alert';
import {Badge} from '../components/ui/Badge';
import {Button} from '../components/ui/Button';
import {Skeleton} from '../components/ui/Skeleton';
import {apiGet,apiPost,apiUrl,toApiClientError} from '../lib/api';
import {formatDateTime} from '../lib/format';
import {A07LearnerStep} from './A07LearnerStep';
import './A07Training.css';

const route='/training/a07',id=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const tnames:Record<A07Table,string>={units:'科研单位',funding:'资助合同',receipts:'资助到账'};
const titles:Record<A07Phase,string>={
  start:'导入原始资料',importing:'核对上次导入',imported:'预览精确去重',previewed:'仅删除完全重复行',cleaning:'核对上次清洗',
  cleaned:'确认字典与 1:N 关系',signed:'比较明细 JOIN 与合同粒度',completed:'核验已留存',blocked:'保存点需要人工核对'
};
const phaseNumber:Record<A07Phase,number>={start:0,importing:0,imported:1,previewed:1,cleaning:1,cleaned:2,signed:3,completed:4,blocked:-1};
const where=(p:string)=>route+'/sessions/'+p;
const displayId=(p:string)=>p.slice(0,8);
type Home={material:A07Material;recent:Array<{projectId:string;phase:A07Phase;at:string}>};

function TablePoint({point}:{point:A07ComparePoint}){
  return <div className="a7-table-wrap" role="region" aria-label={'截至 '+point.asOf+' 的两路结果，可横向滚动'} tabIndex={0}>
    <table className="a7-table"><thead><tr><th scope="col">单位</th><th scope="col">合同份数</th><th scope="col">SQL 合同额</th>
      <th scope="col">独立台账合同额</th><th scope="col">累计到账</th><th scope="col">SQL 到账率</th><th scope="col">独立到账率</th></tr></thead>
      <tbody>{point.sqlRows.map((r,i)=>{
        const l=point.ledgerRows[i];return <tr key={r.subjectId}><th scope="row">{r.subjectId}</th><td>{r.contractCount}</td><td>{r.contractAmount}</td>
          <td>{l?.contractAmount??'—'}</td><td>{r.receiptAmount}</td><td>{r.ratePct===null?'无值':r.ratePct+'%'}</td>
          <td>{!l||l.ratePct===null?'无值':l.ratePct+'%'}</td></tr>;
      })}</tbody>
    </table></div>;
}
function Compare({c,history}:{c:A07Comparison;history:boolean}){
  const w=c.wrong.sqlRows[0]!,j=c.june.sqlRows[0]!,y=c.july.sqlRows[0]!;
  return <section className="card a7-card" data-testid="a07-comparison">
    <div className="a7-inline"><div><p className="a7-eyebrow">ADS · 本机指标核验</p><h2>按合同聚合，避免重复计入</h2></div>
      <Badge tone={history?'neutral':'success'} dot>{history?'封存历史 · 不重算':'SQLite / 独立台账'}</Badge>
    </div>
    <dl className="a7-metrics">
      <div data-risk="true"><dt>六月 · 明细错例</dt><dd>{w.contractAmount} 元</dd><small>{w.contractCount} 份 · {w.ratePct}% · 不可作为成果</small></div>
      <div><dt>六月 · 合同粒度</dt><dd>{j.ratePct}%</dd><small>{j.receiptAmount} / {j.contractAmount} 元</small></div>
      <div><dt>七月 · 合同粒度</dt><dd>{y.ratePct}%</dd><small>{y.receiptAmount} / {y.contractAmount} 元</small></div>
    </dl>
    <p className="a7-note"><strong>{c.duplicateContract.contractId}</strong> 对应两笔不同到账，直接连接后合同金额多计 {c.duplicateContract.overcount} 元。应先按合同编号汇总流水，不按金额去重。</p>
    <p className="a7-note" data-testid="a07-zero">U002 有一份 0 元合同，两期分母为零，到账率为空，不是 0%。</p>
    <details className="a7-details"><summary>查看错例与来源行</summary><TablePoint point={c.wrong}/>
      <p className="a7-note">{c.duplicateContract.sources.map(s=>(({contracts:'资助合同',receipts:'资助到账',subjects:'科研单位'} as Record<string,string>)[s.table]??s.table)
        +' 分片 '+s.part+' / 行 '+s.row).join('；')}</p></details>
    <details className="a7-details"><summary>查看六月 / 七月实际对账</summary>
      <p className="a7-note">上海自然日含首尾。金额单位元；表中两路来自原计算，不用手工预期代填。</p>
      <h3>2026-06-30</h3><TablePoint point={c.june}/><h3>2026-07-31</h3><TablePoint point={c.july}/></details>
  </section>;
}
function Evidence({p,e}:{p:string;e:A07Evidence}){
  return <section className="card a7-card a7-evidence" data-testid="a07-evidence" aria-label="匿名实训凭据">
    <div className="a7-inline"><div><p className="a7-eyebrow">留存 / 匿名 JSON</p><h2>核验已封存</h2></div><Badge tone="success" dot>本机回执 · 非评分</Badge></div>
    <div className="a7-line"><strong>ODS 原始分片</strong><span>→</span><strong>DWD 仅精确去重</strong><span>→</span><strong>ADS 两份核验回执</strong></div>
    <p className="a7-note">保留原件和坐标。报告不含身份、工作区路径、原始数据行或 SQL，不会发送到任何平台。</p>
    <details className="a7-details"><summary>查看凭据与计算指纹</summary>
      <p>凭据 SHA-256 <code>{e.evidenceSha256}</code></p>
      <p>原生指标回执指纹 {e.nativeReceiptHashes.map(s=><code key={s}>{s}</code>)}</p>
    </details>
    <div className="a7-actions"><a className="btn btn-primary btn-md" href={apiUrl(where(p)+'/receipt')} download data-testid="a07-download">
      <Icon name="download" size={15}/>下载匿名实训凭据</a><Link to={'/projects/'+p} className="btn btn-secondary btn-md">打开合成项目</Link></div>
  </section>;
}

export function A07TrainingPage(){
  const [params,setParams]=useSearchParams(),key=params.get('run'),valid=key!==null&&id.test(key);
  const [home,setHome]=useState<Home|null>(null),[run,setRun]=useState<A07State|null>(null),[trial,setTrial]=useState<A07Comparison|null>(null);
  const [check,tick]=useState(false),[agree,accept]=useState(false),[unit,pick]=useState('');
  const [issue,fail]=useState(''),[reading,setReading]=useState(false),[busy,setBusy]=useState(''),[t,refresh]=useState(0);
  const [mustRead,setMustRead]=useState<string|null>(null),lock=useRef(false),focus=useRef<HTMLHeadingElement>(null),want=useRef<string|null>(null);
  const phase=run?.phase;
  useEffect(()=>{
    const c=new AbortController();
    void apiGet<Home>(route,{signal:c.signal}).then(r=>setHome(r.data),e=>{if(!c.signal.aborted)fail(toApiClientError(e).message);});
    return ()=>c.abort();
  },[t]);
  useEffect(()=>{
    const c=new AbortController();
    if(valid&&key){
      if(!run||run.projectId!==key)setReading(true);
      void apiGet<A07State>(where(key),{signal:c.signal}).then(r=>{
        if(!c.signal.aborted){
          setRun(r.data);setReading(false);
          if(want.current===key)setMustRead(null);
        }
      },e=>{if(!c.signal.aborted){setReading(false);setRun(null);fail(toApiClientError(e).message);}});
    }else if(key){setReading(false);fail('实训编号无效。没有切换到其他项目。');}
    else setReading(false);
    return ()=>c.abort();
    // Reading only; compare/confirmation state are reset on explicit navigation below.
  },[key,t,valid]); 
  useEffect(()=>{
    if(!run||run.projectId!==key||want.current!==key||reading)return;
    const f=requestAnimationFrame(()=>{if(focus.current){want.current=null;focus.current.focus();}});
    return ()=>cancelAnimationFrame(f);
  },[key,run,reading]);

  const take=(s:string)=>{if(lock.current)return false;lock.current=true;setBusy(s);fail('');return true;};
  const done=()=>{setBusy('');lock.current=false;};
  function reveal(s:A07State){
    want.current=s.projectId;setRun(s);setReading(false);setParams({run:s.projectId},{replace:true});
    tick(false);accept(false);setTrial(null);setMustRead(null);pick('');refresh(n=>n+1);
  }
  async function create(learner=false){
    if(!agree||!take('create'))return;
    try{reveal((await apiPost<{state:A07State}>(route+'/sessions',{requestId:crypto.randomUUID(),confirm:true,...(learner?{mode:'learner'}:{})})).data.state);}
    catch(e){fail(toApiClientError(e).message);}finally{done();}
  }
  async function step(action:A07Action|'recover'){
    if(!run||run.projectId!==key||mustRead||!take(action))return;
    try{
      const r=await apiPost<{state:A07State}>(where(run.projectId)+'/steps',{action,revision:run.revision,requestId:crypto.randomUUID(),confirm:true,
        ...(action==='sign'?{unit}:action==='seal'?{comparisonHash:trial?.comparisonHash}:{} )});
      reveal(r.data.state);
    }catch(e){
      const error=toApiClientError(e);
      if(error.httpStatus===undefined||error.httpStatus>=500){setMustRead(run.projectId);fail('没有收到步骤回执。请先读取保存点，不会自动重发。');}
      else fail(error.message);
      tick(false);
    }finally{done();}
  }
  async function compare(){
    if(!run||run.projectId!==key||!take('compare'))return;
    try{setTrial((await apiGet<A07Comparison>(where(run.projectId)+'/comparison')).data);tick(false);}
    catch(e){setTrial(null);fail(toApiClientError(e).message);}finally{done();}
  }
  async function lookup(){
    if(!mustRead||!take('lookup'))return;
    try{reveal((await apiGet<A07State>(where(mustRead))).data);}
    catch(e){fail(toApiClientError(e).message);}finally{done();}
  }
  const live=run&&run.projectId===key?run:null;
  const blocked=!!busy||reading||!!mustRead;
  const control=(a:A07Action|'recover',text:string,enabled=true)=>
    <Button variant="primary" disabled={blocked||!enabled} data-testid={'a07-'+a} onClick={()=>void step(a)}>{busy===a?'正在处理…':text}</Button>;
  const confirm=(text:string)=><label className="a7-check"><input type="checkbox" data-testid="a07-step-confirm"
    disabled={blocked} checked={check} onChange={e=>tick(e.target.checked)}/>{text}</label>;
  const reset=()=>{setRun(null);setParams({});setTrial(null);tick(false);accept(false);setMustRead(null);pick('');fail('');};
  return <div className="page a7-page">
    <header className="page-header"><div><p className="page-eyebrow"><Icon name="layers" size={14}/> 专业实训 / A07</p>
      <h1 className="page-title">A07 科研资助实训</h1>
      <p className="page-description">用原始分片、治理版本和指标回执，完成一次可追溯的资助到账核验。</p>
    </div><Link to="/" className="btn btn-secondary btn-sm">返回工作台</Link></header>
    <section className="card a7-hero"><div><div className="a7-actions"><Badge tone="accent" dot>固定合成资料</Badge><Badge tone="neutral">独立本机项目</Badge></div>
      <h2>从原件，到一份能对账的凭据</h2>
      <p className="a7-note">每一步使用工作台的真实接入、治理和复算能力。不是答题或自动评分，也不连接业务系统。</p></div>
      <ol className="a7-stages" aria-label="实训步骤">
        {['原件入库','精确去重','口径签认','独立复算'].map((label,i)=><li key={label} data-current={phase?phaseNumber[phase]===i:i===0}
          data-done={!!phase&&phaseNumber[phase]>i}><small>{String(i+1).padStart(2,'0')}</small><strong>{label}</strong></li>)}
      </ol>
    </section>
    <div className="a7-grid">
      <section className="card a7-card" data-testid="a07-current">
        <div className="a7-inline"><div><p className="a7-eyebrow">当前操作</p>
          <h2 ref={focus} tabIndex={-1}>{live?live.learner&&live.phase==='signed'?(live.learner.canReveal?'核对学员提交':'提交自己的查询与预测'):titles[live.phase]:'新建合成实训'}</h2></div>
          {live&&<Badge tone={live.phase==='blocked'?'warning':'neutral'}>{displayId(live.projectId)} · 保存点 {live.revision}</Badge>}
        </div>
        {issue&&<Alert tone="warning" title="本次未推进">{issue}</Alert>}
        {mustRead&&<div className="a7-actions"><Button data-testid="a07-lookup" disabled={!!busy} onClick={()=>void lookup()}>读取保存点</Button></div>}
        {reading?<Skeleton lines={4}/>:!live?<><p className="a7-note">创建自己的一份 A07 合成项目。不会读取、改写或覆盖任何已有项目。</p>
          <label className="a7-check"><input type="checkbox" data-testid="a07-create-confirm" checked={agree} disabled={blocked} onChange={e=>accept(e.target.checked)}/>
            我同意新建仅含固定合成资料的本机项目</label>
          <div className="a7-actions"><Button variant="primary" data-testid="a07-create" disabled={blocked||!agree||!home} onClick={()=>void create()}>
            {busy==='create'?'正在创建…':'开始 A07 实训'}</Button>
            <Button variant="secondary" data-testid="a07-create-learner" disabled={blocked||!agree||!home} onClick={()=>void create(true)}>先提交，再对照</Button></div>
        </>:<>
          {live.phase==='start'&&<><p className="a7-note">保存科研单位 2 行、资助合同 3 行和到账 2 片 4 行。先保留完整原件，不在导入时删去疑似重复。</p>
            {confirm('确认导入内置资料，保留每个原始分片')}
            <div className="a7-actions">{control('import','导入三张原始表',check)}</div></>}
          {live.phase==='imported'&&<><p className="a7-note">到账原始层已封存 4 行。先按到账编号检查重复。只允许清除完全相同的重复记录，不能按金额合并。</p>
            <div className="a7-actions">{control('preview','预览仅精确去重')}</div></>}
          {live.phase==='previewed'&&live.preview&&<><p className="a7-note" data-testid="a07-clean-preview">到账 {live.preview.inputRows} → {live.preview.outputRows} 行，本次只删 {live.preview.removed} 行。重复位于第 {live.preview.drop?.part} 片第 {live.preview.drop?.row} 行；冲突 {live.preview.conflicts}。</p>
            {confirm('只删除精确重复的一行，保留原件和首条记录，另存治理版本')}
            <div className="a7-actions">{control('clean','清洗并保留原版',check)}</div></>}
          {live.phase==='cleaned'&&<><p className="a7-note">✓ 治理到账 3 行，仍带原文件与行坐标。请核对参与指标的字段、单位和关联方向。</p>
            <dl className="a7-dict"><div><dt>科研单位</dt><dd>单位编号</dd></div><div><dt>资助合同</dt><dd>单位编号、合同编号、金额、生效日</dd></div><div><dt>治理到账</dt><dd>合同编号、到账编号、金额、到账自然日</dd></div></dl>
            <div className="a7-line" data-testid="a07-relationships"><strong>单位</strong><span>1:N</span><strong>合同</strong><span>1:N</span><strong>到账</strong></div>
            <p className="a7-note">内置资料注明金额为元、所有合同生效，按上海自然日累计。</p>
            <label className="a7-picker">金额单位<select className="input" value={unit} disabled={blocked} data-testid="a07-unit" onChange={e=>{pick(e.target.value);tick(false);}}>
              <option value="">请选择</option><option value="元">元</option><option value="万元">万元</option>
            </select></label>
            {confirm('确认 9 个字段和清洗后版本，以及这两条单键关系')}
            <div className="a7-actions">{control('sign','确认字典与关系',check&&!!unit)}</div></>}
          {live.learner&&(live.phase==='signed'||live.phase==='completed')&&<A07LearnerStep key={live.projectId}
            projectId={live.projectId} revision={live.revision} status={live.learner} blocked={blocked} finished={live.phase==='completed'}
            onSaved={learner=>{setRun(value=>value?.projectId===live.projectId?{...value,learner}:value);tick(false);}}/>}
          {live.phase==='signed'&&<>
            {!live.learner&&<p className="a7-note">试算日期固定为 2026-06-30、2026-07-31。先对照六月明细错例，再用合同粒度统计六月和七月。</p>}
            {(!live.learner||live.learner.canReveal)&&<div className="a7-actions"><Button variant={trial?'secondary':'primary'}
              disabled={blocked} data-testid="a07-compare" onClick={()=>void compare()}>
              {busy==='compare'?'正在实际复算…':live.learner?'查看两期参考对照':'运行两期独立复算'}</Button></div>}
            {trial&&(!live.learner||live.learner.canSeal)&&<>{confirm('已核对错误明细与两期独立台账，只留存已一致的结果')}
              <div className="a7-actions">{control('seal','留存两份核验回执',check)}</div></>}</>}
          {(live.phase==='importing'||live.phase==='cleaning')&&<Alert tone="warning" title="有未完成保存点">
            <p>只回查已有原件和完成回执，不重复导入或清洗。</p><div className="a7-actions">{control('recover','核对中断保存点')}</div>
          </Alert>}
          {live.phase==='blocked'&&<Alert tone="warning" title="没有完整完成证据">{live.problem}</Alert>}
          {live.phase==='completed'&&<p className="a7-note">此处只显示原指标回执，不重算或重新写入。可下载匿名凭据或继续查看合成项目。</p>}
          <div className="a7-actions"><Button size="sm" variant="ghost" disabled={!!busy} data-testid="a07-start-over" onClick={reset}>另建练习</Button></div>
        </>}
      </section>
      <section className="card a7-card a7-source" aria-label="固定素材与已存项目">
        <div><p className="a7-eyebrow">来源 / 证据</p><h2>四份原始文件</h2></div>
        {home?<><p className="a7-note">{home.material.encoding} · 上海自然日 · {home.material.version}</p>
          <ul className="a7-files">{home.material.files.map(f=><li key={f.name}>
            <div><strong>{tnames[f.table]}{f.table==='receipts'?' · 片 '+f.ordinal:''}</strong><small>{f.rows} 行 · SHA {f.sha256.slice(0,12)}</small></div>
            <a href={apiUrl(route+'/files/'+f.name)} download aria-label={'下载 '+f.name} className="btn btn-secondary btn-sm">下载</a>
          </li>)}</ul></>:<Skeleton lines={3}/>}
        <details className="a7-details"><summary>查看素材清单摘要</summary><code>{home?.material.manifestSha256??'—'}</code></details>
        <div><p className="a7-eyebrow">历史 / 续作</p><h3>打开保存点</h3></div>
        {home?.recent.length?<ul className="a7-history">{home.recent.map(r=><li key={r.projectId}><Link to={'?run='+r.projectId}
          data-testid={'a07-history-'+r.projectId} aria-current={r.projectId===key?'true':undefined}
          onClick={()=>{want.current=r.projectId;setTrial(null);tick(false);setMustRead(null);pick('');fail('');}}>
          <span>{displayId(r.projectId)}<small>{formatDateTime(r.at)}</small></span><Badge tone="neutral">{titles[r.phase]}</Badge>
        </Link></li>)}</ul>:<p className="a7-note">暂无保存点。练习途中关闭，回来可按项目继续。</p>}
      </section>
    </div>
    {live?.raw&&<section className="card a7-card" data-testid="a07-lineage"><div><p className="a7-eyebrow">来源 / 资产版本</p><h2>原始层与治理层</h2></div>
      <div className="a7-cards">{A07_ORDER.map(table=>{
        const r=live.raw![table];
        return <div key={table}><strong>{tnames[table]} · 版本 1</strong><span>{r.rows} 行 · {r.originalParts.length} 片 · 未覆盖</span>
          <Link to={'/projects/'+live.projectId+'/assets/'+r.assetId}>打开资产详情</Link></div>;
      })}{live.clean&&<div data-dwd="true"><strong>到账治理层 · 版本 2</strong><span>{live.clean.asset.rows} 行 · 仅去重 {live.clean.removed} 行</span>
        <span>当前版本可追到同一组原件</span></div>}</div>
    </section>}
    {live&&(live.evidence?.comparison??trial)&&<Compare c={(live.evidence?.comparison??trial)!} history={!!live.evidence}/>}
    {live?.evidence&&<Evidence p={live.projectId} e={live.evidence}/>}
  </div>;
}
