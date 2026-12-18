import { useCallback, useEffect, useRef, useState, type ChangeEvent, type ReactNode } from 'react';
import { readSingleFile, forgetSingleFile } from '../lib/singleFileHandoff';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import type {
  DataSourceSummary,
  FieldLogicalType,
  IngestBatch,
  IngestGroup
} from '@datapilot/contracts';
import { ASSET_TYPE_LABELS } from '@datapilot/contracts';
import { useWorkspace } from '../context/workspace';
import {
  apiGet,
  apiPatch,
  apiPost,
  apiUploadBinary,
  toApiClientError,
  type ApiResult,
  type ApiClientError
} from '../lib/api';
import { formatBytes } from '../lib/format';
import { Alert } from '../components/ui/Alert';
import { Badge } from '../components/ui/Badge';
import { Button } from '../components/ui/Button';
import { EmptyState } from '../components/ui/EmptyState';
import { TaskGuide, useRecheckVisible } from '../components/TaskGuide';
import { Icon } from '../components/Icon';

function singleScopeOK(batch: IngestBatch): boolean {
  const group = batch.groups[0];
  const file = batch.files[0];
  return batch.files.length===1 && !!file && file.status==='parsed' && !file.contentConflict && file.sheets.length<=1 && batch.groups.length===1 && !!group && (group.declaredParts===null || group.declaredParts===1) &&
    group.fileIds.length===1 && group.fileIds[0]===file.id && group.supported && group.completeness!=='incomplete' &&
    group.missingParts.length===0 && !group.conflictFileIds.length;
}
interface UploadState {
  name: string;
  sizeBytes: number;
  status: 'pending' | 'uploading' | 'done' | 'error';
  message?: string;
}

const TYPE_TONE: Record<FieldLogicalType, 'neutral' | 'info' | 'warning'> = {
  string: 'neutral',
  text: 'neutral',
  integer: 'info',
  bigint: 'info',
  decimal: 'info',
  float: 'info',
  boolean: 'info',
  date: 'info',
  time: 'info',
  timestamp: 'info',
  unknown: 'warning'
};

export function IngestPage(): ReactNode {
  const { currentProjectId }=useWorkspace(); const loc=useLocation();
  const raw=loc.state?.singleFileTicket;
  const ticket=typeof raw==='string'?raw:null;
  return <IngestForProject key={(currentProjectId??'none')+':'+(ticket??'regular')} homeTicket={ticket}/>;
}
function IngestForProject({homeTicket}:{homeTicket:string|null}): ReactNode {
  const { currentProjectId, currentProject, currentError } = useWorkspace();
  const navigate = useNavigate();
  const [selectedFile,setSelectedFile]=useState(()=>readSingleFile(currentProjectId,homeTicket));
  const [stagedHome,setStagedHome]=useState(false);
  const [lostReceipt,setLostReceipt]=useState(false);
  const live=useRef(true);
  useEffect(()=>{live.current=true;return ()=>{live.current=false;};},[]);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const folderInputRef = useRef<HTMLInputElement>(null);
  const [sources, setSources] = useState<DataSourceSummary[]>([]);
  const gate = useRef(false);
  const sourceRequest = useRef(0);
  const [sourceStatus, setSourceStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const [sourceId, setSourceId] = useState('');
  const [batch, setBatch] = useState<IngestBatch | null>(null);
  const [uploads, setUploads] = useState<UploadState[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiClientError | null>(null);
  const [groupNames, setGroupNames] = useState<Record<string, string>>({});
  const [declaredParts, setDeclaredParts] = useState<Record<string, string>>({});
  const [success, setSuccess] = useState<{ assetId: string; rowCount: number }[] | null>(null);
  const [newSourceName, setNewSourceName] = useState('');

  const loadSources = useCallback(async () => {
    if (!currentProjectId) {
      return;
    }
    const token = ++sourceRequest.current;
    setSourceStatus('loading');
    try {
      const result = await apiGet<{ items: DataSourceSummary[] }>(
        `/projects/${currentProjectId}/data-sources`
      );
      if (sourceRequest.current !== token) return;
      if (!Array.isArray(result.data.items) || result.data.items.some(s => s.projectId !== currentProjectId)) {
        throw new Error('来源列表与当前项目不一致，请重试。');
      }
      const available = result.data.items.filter(s => s.status === 'enabled');
      setSources(available);
      // Never silently select the newest source when several are available.
      setSourceId(current => available.some(s => s.id === current) ? current :
        available.length === 1 ? available[0]!.id : '');
      setSourceStatus('ready');
    } catch (loadError) {
      if (sourceRequest.current !== token) return;
      setSourceStatus('error');
      setError(toApiClientError(loadError));
    }
  }, [currentProjectId]);

  useEffect(() => {
    void loadSources();
    return () => { sourceRequest.current++; };
  }, [loadSources]);
  useRecheckVisible(() => {
    if (!gate.current && (!batch || batch.status === 'cancelled' || batch.status === 'failed')) void loadSources();
  });

  function applyBatch(next: IngestBatch): void {
    setBatch(next);
    const names: Record<string, string> = {};
    const parts: Record<string, string> = {};
    for (const group of next.groups) {
      names[group.id] = group.tableName;
      parts[group.id] = group.declaredParts === null ? (homeTicket && singleScopeOK(next)?'1':'') : String(group.declaredParts);
    }
    setGroupNames(names);
    setDeclaredParts(parts);
  }

  async function handleCreateSource(): Promise<void> {
    if (gate.current || sourceStatus !== 'ready' || activeBatch || !currentProjectId || newSourceName.trim().length === 0) {
      return;
    }
    gate.current = true;
    setBusy(true);
    setError(null);
    try {
      const created = await apiPost<DataSourceSummary>(
        `/projects/${currentProjectId}/data-sources`,
        { name: newSourceName.trim() }
      );
      setNewSourceName('');
      await loadSources();
      setSourceId(created.data.id);
    } catch (createError) {
      setError(toApiClientError(createError));
    } finally {
      gate.current = false;
      setBusy(false);
    }
  }

  async function ensureBatch(): Promise<string | null> {
    if (batch && (batch.status === 'staging' || batch.status === 'ready')) {
      return batch.id;
    }
    if (!currentProjectId || !sources.some(s => s.id === sourceId)) {
      setError(
        toApiClientError(new Error('请先选择或新建数据源，再上传文件'))
      );
      return null;
    }
    const created = await apiPost<IngestBatch>(`/projects/${currentProjectId}/ingest/batches`, {
      sourceId
    });
    if (created.data.projectId !== currentProjectId || created.data.sourceId !== sourceId) {
      throw new Error('未能确认批次归属，没有上传文件。');
    }
    applyBatch(created.data);
    return created.data.id;
  }

  async function handleFiles(files: FileList | readonly File[] | null, homeSelection=false): Promise<void> {
    if (!live.current || gate.current || sourceStatus !== 'ready' || !files?.length || !currentProjectId ||
        (homeTicket !== null && (!homeSelection || files.length !== 1 || files[0] !== selectedFile)) ||
        (activeBatch && activeBatch.status !== 'ready' && activeBatch.status !== 'staging')) {
      return;
    }
    gate.current = true;
    setBusy(true);
    setError(null);
    setSuccess(null);
    const selection = Array.from(files);
    setUploads(
      selection.map((file) => ({ name: file.name, sizeBytes: file.size, status: 'pending' }))
    );
    let batchId: string | null = null;
    try {
      batchId = await ensureBatch();
      if (!batchId) {
        return;
      }
      if (!live.current) return;
      for (const [index, file] of selection.entries()) {
        if (!live.current) return;
        setUploads((current) =>
          current.map((item, itemIndex) =>
            itemIndex === index ? { ...item, status: 'uploading' } : item
          )
        );
        try {
          const buffer = await file.arrayBuffer();
          if (!live.current) return;
          const relativePath = (file as File & { webkitRelativePath?: string }).webkitRelativePath;
          const params = new URLSearchParams();
          params.set('name', file.name);
          if (relativePath && relativePath.length > 0) {
            params.set('path', relativePath);
          }
          const result:ApiResult<IngestBatch> = await apiUploadBinary<IngestBatch>(
            `/projects/${currentProjectId}/ingest/batches/${batchId}/files?${params.toString()}`,
            buffer,
            file.name.toLowerCase().endsWith('.xlsx')
              ? 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
              : 'text/csv'
          );
          if (!live.current) return;
          if(result.data.id!==batchId || result.data.projectId!==currentProjectId || result.data.sourceId!==sourceId) throw new Error('暂存回执与目标不一致，不能确认。');
          applyBatch(result.data);
          setUploads((current) =>
            current.map((item, itemIndex) =>
              itemIndex === index ? { ...item, status: 'done' } : item
            )
          );
        } catch (uploadError) {
          const clientError = toApiClientError(uploadError);
          setUploads((current) =>
            current.map((item, itemIndex) =>
              itemIndex === index
                ? { ...item, status: 'error', message: clientError.message }
                : item
            )
          );
        }
      }
      if (!live.current) return;
      const refreshed = await apiGet<IngestBatch>(
        `/projects/${currentProjectId}/ingest/batches/${batchId}`
      );
      if (!live.current) return;
      if(refreshed.data.id!==batchId || refreshed.data.projectId!==currentProjectId || refreshed.data.sourceId!==sourceId) throw new Error('未取得匹配的暂存记录。');
      applyBatch(refreshed.data);
      if(homeTicket && homeSelection && refreshed.data.files.length>0) setStagedHome(true);
    } catch (uploadFailure) {
      setError(toApiClientError(uploadFailure));
    } finally {
      gate.current = false;
      setBusy(false);
      if (fileInputRef.current) {
        fileInputRef.current.value = '';
      }
      if (folderInputRef.current) {
        folderInputRef.current.value = '';
      }
    }
  }

  async function saveGroups(forCommit = false): Promise<boolean> {
    if ((!forCommit && gate.current) || !currentProjectId || !batch || batch.projectId !== currentProjectId || batch.sourceId !== sourceId) {
      return false;
    }
    gate.current = true;
    setBusy(true);
    setError(null);
    try {
      const result = await apiPatch<IngestBatch>(
        `/projects/${currentProjectId}/ingest/batches/${batch.id}/groups`,
        {
          groups: batch.groups.map((group) => ({
            groupId: group.id,
            tableName: (groupNames[group.id] ?? group.tableName).trim(),
            fileIds: group.fileIds,
            declaredParts:
              declaredParts[group.id] && declaredParts[group.id]!.trim().length > 0
                ? Number(declaredParts[group.id])
                : null
          }))
        }
      );
      if (result.data.id !== batch.id || result.data.projectId !== currentProjectId || result.data.sourceId !== sourceId) {
        throw new Error('无法确认批次归属，请回到表格列表重新核对。');
      }
      applyBatch(result.data);
      if (forCommit && (result.data.status !== 'ready' || !result.data.groups.length || !result.data.groups.every(g => g.supported) ||
        (homeTicket!==null && (!singleScopeOK(result.data) || result.data.groups[0]?.declaredParts!==1 || result.data.groups[0]?.completeness!=='complete')))) {
        throw new Error('分组状态已更新，请先检查文件和分组提示。');
      }
      return true;
    } catch (saveError) {
      setError(toApiClientError(saveError));
      return false;
    } finally {
      if (!forCommit) { gate.current = false; setBusy(false); }
    }
  }

  async function recheckReceipt(): Promise<void> {
    if (!live.current || !batch || !currentProjectId) return;
    try {
      const r = await apiGet<IngestBatch>('/projects/'+currentProjectId+'/ingest/batches/'+batch.id);
      if (!live.current) return;
      if(r.data.id!==batch.id || r.data.projectId!==currentProjectId || r.data.sourceId!==sourceId) throw Error('回执不属于当前表格。');
      applyBatch(r.data);
      if (r.data.status === 'completed') {
        const result = await apiGet<{batch:IngestBatch;assets:{assetId:string;versionId:string;rowCount:number;rejectedRows:number}[];replayed:boolean}>(
          '/projects/'+currentProjectId+'/ingest/batches/'+batch.id+'/receipt');
        if (!live.current) return;
        const {batch:verified,assets,replayed}=result.data;
        if (verified.status!=='completed' || verified.id!==r.data.id || verified.projectId!==currentProjectId || verified.sourceId!==sourceId ||
            !replayed || !Array.isArray(assets) || !assets.length || assets.length!==verified.summary.importedAssets ||
            assets.some(a=>!a.assetId||!a.versionId||!Number.isSafeInteger(a.rowCount)||a.rowCount<0||!Number.isSafeInteger(a.rejectedRows)||a.rejectedRows<0) ||
            assets.reduce((n,a)=>n+a.rowCount,0)!==verified.summary.importedRows ||
            assets.reduce((n,a)=>n+a.rejectedRows,0)!==verified.summary.rejectedRows) throw Error('回执资料不完整，不会再次提交。');
        setSuccess(assets); setError(null);
        if(homeTicket){forgetSingleFile(currentProjectId,homeTicket);setSelectedFile(null);}
      }
      setLostReceipt(r.data.status==='committing');
    } catch(err) { if(live.current) {setLostReceipt(true);setError(toApiClientError(err));} }
  }
  async function commit(): Promise<void> {
    if (gate.current || !canCommit || !currentProjectId || !batch) return;
    gate.current = true;
    setBusy(true);
    setError(null);
    try {
      if (!(await saveGroups(true)) || !live.current) return;
      const result = await apiPost<{
        assets: Array<{ assetId: string; rowCount: number }>;
        batch: IngestBatch;
      }>(`/projects/${currentProjectId}/ingest/batches/${batch.id}/commit`, {});
      const { batch: receipt, assets } = result.data;
      if (receipt?.status !== 'completed' || receipt.projectId !== currentProjectId ||
          receipt.id !== batch.id || receipt.sourceId !== sourceId || !Array.isArray(assets) ||
          !assets.length || receipt.summary?.importedAssets !== assets.length ||
          assets.some(a => !a.assetId || !Number.isSafeInteger(a.rowCount) || a.rowCount < 0)) {
        throw new Error('没有收到可核实的导入记录。请先查看表格列表，不要重复提交。');
      }
      if (!live.current) return;
      applyBatch(receipt);
      setSuccess(assets);
      if(homeTicket){forgetSingleFile(currentProjectId,homeTicket);setSelectedFile(null);}
    } catch (commitError) {
      if (!live.current) return;
      setError(toApiClientError(commitError));
      setLostReceipt(true); await recheckReceipt();
    } finally {
      gate.current = false;
      setBusy(false);
    }
  }

  async function cancel(): Promise<void> {
    if (gate.current || !currentProjectId || !batch || batch.status === 'completed') {
      return;
    }
    gate.current = true;
    setBusy(true);
    setError(null);
    try {
      const result = await apiPost<IngestBatch>(
        `/projects/${currentProjectId}/ingest/batches/${batch.id}/cancel`,
        {}
      );
      applyBatch(result.data);
      setUploads([]);
      if(homeTicket) setStagedHome(false);
    } catch (cancelError) {
      setError(toApiClientError(cancelError));
    } finally {
      gate.current = false;
      setBusy(false);
    }
  }

  function toggleGroupFile(group: IngestGroup, fileId: string): void {
    if (!batch) {
      return;
    }
    const nextGroups = batch.groups.map((candidate) => {
      if (candidate.id !== group.id) {
        return candidate;
      }
      const has = candidate.fileIds.includes(fileId);
      return {
        ...candidate,
        fileIds: has
          ? candidate.fileIds.filter((id) => id !== fileId)
          : [...candidate.fileIds, fileId]
      };
    });
    setBatch({ ...batch, groups: nextGroups });
  }

  if (!currentProjectId) {
    return (
      <div className="page">
        <EmptyState title="请先选择项目" description="数据导入隶属于具体项目。" />
      </div>
    );
  }

  // No file/drop handlers until the URL project and its status are known.
  if (currentProject?.id !== currentProjectId || currentProject.status !== 'active') {
    return <div className="page ingest-page">
      <h1 className="page-title">导入数据文件</h1>
      {currentError ? <Alert tone="danger" title={currentError.message} /> :
        currentProject?.status === 'archived' ?
          <Alert tone="warning" title="项目已归档">归档项目不能导入新数据，请先在项目设置中恢复。</Alert> :
          <p role="status">正在核对项目状态…</p>}
      <Link className="back-link" to={'/projects/' + currentProjectId + '/assets'}>返回数据资产</Link>
    </div>;
  }

  const activeBatch = batch && batch.status !== 'cancelled' && batch.status !== 'failed' ? batch : null;
  const uploadFailure = uploads.some(u => u.status === 'error');
  const canCommit =
    activeBatch !== null && !lostReceipt && !uploadFailure &&
    activeBatch.status === 'ready' &&
    activeBatch.groups.length > 0 &&
    activeBatch.groups.every((group) => group.supported) &&
    (!homeTicket || singleScopeOK(activeBatch));

  const wrongScope=!!(homeTicket && activeBatch && stagedHome && activeBatch.status==='ready' && !singleScopeOK(activeBatch));
  const stopped = batch?.status === 'cancelled' || batch?.status === 'failed';
  const uncertain = !success && (lostReceipt || activeBatch?.status === 'completed' || activeBatch?.status === 'committing');
  const ready = sourceStatus === 'ready' && sources.some(src => src.id === sourceId);
  const locked = lostReceipt || busy || activeBatch?.status === 'completed' || activeBatch?.status === 'committing';
  return (
    <div className="page ingest-page">
      <header className="page-header">
        <div>
          <p className="page-eyebrow">
            <Link to={`/projects/${currentProjectId}/assets`} className="back-link">
              <Icon name="chevronLeft" size={14} /> 数据资产
            </Link>
          </p>
          <h1 className="page-title">导入数据文件</h1>
          <p className="page-description">
            {homeTicket ? '先核对项目和来源；暂存只提供预览，确认导入才会生成项目表格。' : '先选来源，再暂存 CSV 或 XLSX。核对预览后，只有点「确认并导入」才会生成项目表格。'}
          </p>
        </div>
      </header>

      {homeTicket && <section className="panel" aria-label="单表导入状态" data-testid="p02-file-boundary">
        <h2 className="panel-title" aria-live="polite" aria-atomic="true">{success?'已正式保存到项目':batch?.status==='failed'||uploadFailure?'本次暂存未就绪':uncertain?'保存回执待核实':stagedHome && !stopped?'已本机暂存，尚未生成项目表格':selectedFile?'仅已选文件，尚未保存':'浏览器未保留选中文件'}</h2>
        <p>{'目标项目：'+currentProject.name+'；来源：'+(sources.find(s=>s.id===sourceId)?.name??'尚未选择')+'。'}
        {selectedFile && '文件：'+selectedFile.name+'。'}</p>
        {homeTicket && !selectedFile && !success && <p><Link to="/">重新选择文件</Link>。刷新或离开不会自动上传或续交。</p>}
        {selectedFile && !uncertain && (!activeBatch || (!stagedHome && !uploadFailure && !activeBatch.files.length)) && <div className="inline-actions">
          <Button variant="primary" disabled={busy || !ready} data-testid="p02-stage-file" onClick={()=>void handleFiles([selectedFile],true)}>暂存这一张表并预览</Button>
          <Button disabled={busy || !!activeBatch} variant="ghost" onClick={()=>{forgetSingleFile(currentProjectId,homeTicket); setSelectedFile(null); navigate('/');}}>取消选文件</Button>
        </div>}
        {lostReceipt && <Button variant="ghost" data-testid="p02-recheck-batch" onClick={()=>void recheckReceipt()}>只读核对批次状态</Button>}
        {canCommit && <p>本次仅导入这一张表。点击「确认并导入」表示它是完整的一份，不是多份分片中的一份。</p>}
        {wrongScope && <p role="alert">单表任务只接受一个完整的 CSV 或一个工作表的 XLSX。未保存到项目。请取消本批次，另存所需工作表或补齐分片后重试。</p>}
      </section>}
      {!homeTicket && lostReceipt && <Button variant="ghost" data-testid="p07-recheck-batch" onClick={()=>void recheckReceipt()}>只读核对导入回执</Button>}
      <TaskGuide goal="check" projectId={currentProjectId} step={success ? 5 : canCommit ? 4 : ready ? 3 : 2}
        title={success ? '已收到导入记录。' : uncertain ? '请先回到表格列表核实。' :
          busy ? '正在处理本次请求…' : sourceStatus === 'error' ? '未能确认可用的数据源。' : sourceStatus === 'loading' ? '正在核对可用的数据源。' :
          uploadFailure || error || batch?.status === 'failed' ? '导入尚未确认。' :
          stopped ? '批次已取消。' : canCommit ? '检查分组、字段和分片。' :
          ready ? (homeTicket?'核对项目和来源后，点「暂存这一张表并预览」。':'先核对来源名称，再选择文件。') : '选择已有来源，或填写名称并点「新建」。'}
        note={success ? '到数据检查页选择刚导入的表格，配置规则后检测。导入本身不等于检查通过。' :
          uncertain ? '批次显示已结束，尚未核实表格清单。请勿再次提交。' :
          busy ? '无需重复点击。' : sourceStatus === 'error' ? '来源列表读取失败，请重试。' :
          sourceStatus === 'loading' ? '' : uploadFailure ? '有文件未上传。先取消本批次，再重新选择完整文件。' :
          canCommit ? '核对表名和文件，点「确认并导入」才会生成项目表格。' :
          ready ? (homeTicket?'选中文件不等于保存。暂存只供预览。核对后再决定是否生成项目表格。':'选文件或拖入后会暂存到本机，看到预览后再决定是否导入。') : '新建只保存来源信息，不会扫描文件。'}
        warning={success && batch?.summary.rejectedRows ? '本批次有解析拒绝行，请查看表格详情。' : undefined}>
        {success && (homeTicket && success.length===1 ? <Link data-testid="p02-check-imported" to={'/projects/'+currentProjectId+'/assets/'+success[0]!.assetId+'/check'}>检查刚导入的表</Link> : <Link to={'/projects/' + currentProjectId + '/quality'}>去检查表格</Link>)}
        {uncertain && <Link to={'/projects/' + currentProjectId + '/assets'}>查看表格列表</Link>}
      </TaskGuide>

      {sourceStatus === 'error' && <Button size="sm" onClick={() => {setError(null); void loadSources();}}>重试读取来源</Button>}
      {error ? (
        <Alert tone="danger" title={uncertain?"尚未核实导入回执":"导入未完成"} action={<Button size="sm" variant="ghost" onClick={() => setError(null)}>关闭</Button>}>
          {error.message}
          {error.details && error.details.length > 0 ? (
            <ul className="error-details">
              {error.details.map((detail) => (
                <li key={`${detail.path}-${detail.message}`}>
                  <span className="mono">{detail.path}</span>：{detail.message}
                </li>
              ))}
            </ul>
          ) : null}
        </Alert>
      ) : null}

      {success ? (
        <Alert tone="success" title={`已发布 ${success.length} 个数据资产`}>
          <ul className="success-list">
            {success.map((asset) => (
              <li key={asset.assetId}>
                <Link to={`/projects/${currentProjectId}/assets/${asset.assetId}`}>
                  查看资产 · {asset.rowCount} 行
                </Link>
              </li>
            ))}
          </ul>
          <div className="inline-actions">
            <Button size="sm" onClick={() => navigate(`/projects/${currentProjectId}/assets`)}>
              返回资产中心
            </Button>
            <Button
              size="sm"
              variant="ghost"
              onClick={() => {
                setSuccess(null);
                setBatch(null);
                setUploads([]);
              }}
            >
              继续导入
            </Button>
          </div>
        </Alert>
      ) : null}

      <section className="panel import-source-panel">
        <div className="panel-header">
          <h2 className="panel-title">1. 选择数据源</h2>
          <span className="panel-hint">所选来源仅属当前项目。</span>
        </div>
        <div className="import-source-row">
          <select
            className="input"
            value={sourceId}
            onChange={(event) => setSourceId(event.target.value)}
            aria-label="选择数据源"
            data-testid="ingest-source-select"
            disabled={busy || activeBatch !== null || sourceStatus !== 'ready'}
          >
            <option value="">选择数据源</option>
            {sources.map((source) => (
              <option key={source.id} value={source.id}>
                {source.name}
              </option>
            ))}
          </select>
          <div className="inline-create">
            <input
              className="input"
              disabled={busy || !!activeBatch || sourceStatus !== 'ready'}
              aria-label="新数据源名称"
              placeholder="或新建数据源"
              value={newSourceName}
              onChange={(event) => setNewSourceName(event.target.value)}
              maxLength={120}
            />
            <Button
              size="sm"
              disabled={busy || !!activeBatch || sourceStatus !== 'ready' || newSourceName.trim().length === 0}
              onClick={() => void handleCreateSource()}
            >
              新建
            </Button>
          </div>
        </div>
      </section>

      <section className="panel" hidden={!!homeTicket && !uploads.length}>
        <div className="panel-header">
          <h2 className="panel-title">{homeTicket?'本次暂存记录':'2. 选择文件'}</h2>
          <span className="panel-hint">CSV / XLSX</span>
        </div>
        <div
          className="dropzone" hidden={!!homeTicket}
          onDragOver={(event) => event.preventDefault()}
          onDrop={(event) => {
            event.preventDefault();
            void handleFiles(event.dataTransfer.files);
          }}
        >
          <div className="inline-actions">
            <input
              ref={fileInputRef}
              type="file"
              disabled={locked || !ready}
              multiple
              accept=".csv,.xlsx"
              className="visually-hidden"
              data-testid="ingest-file-input"
              onChange={(event: ChangeEvent<HTMLInputElement>) => void handleFiles(event.target.files)}
            />
            <input
              ref={folderInputRef}
              type="file"
              disabled={locked || !ready}
              multiple
              className="visually-hidden"
              data-testid="ingest-folder-input"
              // webkitdirectory 在 React 类型中不存在，用展开属性声明。
              {...{ webkitdirectory: '', directory: '' }}
              onChange={(event: ChangeEvent<HTMLInputElement>) => void handleFiles(event.target.files)}
            />
            <Button
              variant="primary"
              disabled={locked || !ready}
              onClick={() => fileInputRef.current?.click()}
              icon={<Icon name="file" size={15} />}
            >
              选择文件
            </Button>
            <Button
              disabled={locked || !ready}
              onClick={() => folderInputRef.current?.click()}
              icon={<Icon name="projects" size={15} />}
            >
              选择文件夹
            </Button>
          </div>
          <p className="dropzone-title">也可以把文件拖到这里</p>
          <p className="dropzone-hint">单文件 ≤ 10 MiB，单批次 ≤ 200 个文件、≤ 64 MiB。</p>
          <p className="dropzone-hint">选中或拖入的文件将暂存到本机。同一张表的分片可一次选中；支持多工作表 XLSX，不支持 XLS、JSON、JSONL 或 Parquet。</p>
        </div>

        {uploads.length > 0 ? (
          <ul className="upload-list" data-testid="upload-list">
            {uploads.map((upload) => (
              <li key={`${upload.name}-${upload.sizeBytes}`} className={`upload-item is-${upload.status}`}>
                <Icon name="file" size={14} />
                <span className="upload-name">{upload.name}</span>
                <span className="upload-size">{formatBytes(upload.sizeBytes)}</span>
                <span className="upload-status">
                  {upload.status === 'pending'
                    ? '等待上传'
                    : upload.status === 'uploading'
                      ? '上传中…'
                      : upload.status === 'done'
                        ? '已上传'
                        : upload.message ?? '上传失败'}
                </span>
              </li>
            ))}
          </ul>
        ) : null}
      </section>

      {activeBatch ? (
        <section className="panel">
          <div className="panel-header">
            <h2 className="panel-title">3. 确认分组与字段</h2>
            <span className="panel-hint">
              批次状态：<Badge tone={activeBatch.status === 'completed' ? 'success' : 'info'}>
                {activeBatch.status}
              </Badge>
            </span>
          </div>

          {activeBatch.groups.length === 0 ? (
            <EmptyState title="没有可导入的文件" description="已上传文件可能全部为空或结构错误。" />
          ) : (
            <div className="group-list" data-testid="group-list">
              {activeBatch.groups.map((group, index) => (
                <article className="group-card" key={group.id} data-testid={`group-${index}`}>
                  <header className="group-head">
                    <input
                      className="input group-name-input"
                      value={groupNames[group.id] ?? group.tableName}
                      aria-label="逻辑表名称"
                      disabled={locked}
                      data-testid={`group-name-${index}`}
                      onChange={(event) =>
                        setGroupNames((current) => ({ ...current, [group.id]: event.target.value }))
                      }
                    />
                    <Badge tone={group.completeness === 'complete' ? 'success' : group.completeness === 'incomplete' ? 'danger' : 'neutral'}>
                      {group.completeness === 'complete'
                        ? '分片完整'
                        : group.completeness === 'incomplete'
                          ? `缺片 ${group.missingParts.join('、')}`
                          : '完整性未知'}
                    </Badge>
                    <Badge tone={group.confidence === 'high' ? 'success' : group.confidence === 'medium' ? 'warning' : 'danger'}>
                      置信度 {group.confidence}
                    </Badge>
                    <span className="group-meta">
                      {group.fileIds.length} 个文件 · {group.fields.length} 个字段
                    </span>
                  </header>

                  {group.issues.length > 0 ? (
                    <ul className="group-issues">
                      {group.issues.map((issue) => (
                        <li key={`${group.id}-${issue.code}-${issue.fileId ?? ''}`}>
                          <Badge tone={issue.code === 'DUPLICATE_FILE' || issue.code === 'COLUMN_DRIFT' ? 'warning' : 'danger'}>
                            {issue.code}
                          </Badge>
                          <span>{issue.message}</span>
                        </li>
                      ))}
                    </ul>
                  ) : null}

                  <div className="group-body">
                    <div className="group-fields" role="region" aria-label={'字段预览 ' + (index + 1)} tabIndex={0}>
                      <table className="data-table compact">
                        <thead>
                          <tr>
                            <th scope="col">字段</th>
                            <th scope="col">推断类型</th>
                            <th scope="col">缺失分片</th>
                          </tr>
                        </thead>
                        <tbody>
                          {group.fields.map((field) => (
                            <tr key={field.stableKey}>
                              <td>{field.name}</td>
                              <td>
                                <Badge tone={TYPE_TONE[field.logicalType]}>
                                  {ASSET_TYPE_LABELS[field.logicalType]}
                                </Badge>
                              </td>
                              <td className="muted">
                                {Object.entries(field.sourceColumns)
                                  .filter(([, column]) => column === null)
                                  .map(([fileId]) => activeBatch.files.find((file) => file.id === fileId)?.name ?? fileId)
                                  .join('、') || '—'}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                    <div className="group-files">
                      <p className="group-files-title">批次文件</p>
                      <ul>
                        {activeBatch.files.map((file) => (
                          <li key={file.id}>
                            <label className="checkbox-row">
                              <input
                                type="checkbox"
                                checked={group.fileIds.includes(file.id)}
                                disabled={!!homeTicket || locked || file.status === 'duplicate' || file.status === 'rejected'}
                                onChange={() => toggleGroupFile(group, file.id)}
                              />
                              <span className="file-name">{file.name}</span>
                            </label>
                            <span className="file-meta">
                              {file.rowCount} 行 · {formatBytes(file.sizeBytes)}
                              {file.duplicateOf ? ' · 重复内容' : ''}
                              {file.contentConflict ? ' · 同名冲突' : ''}
                            </span>
                          </li>
                        ))}
                      </ul>
                      <label className="field">
                        <span className="field-label">声明分片总数（可选）</span>
                        <input
                          className="input"
                          disabled={locked || !!homeTicket}
                          inputMode="numeric"
                          placeholder="例如 8；填写后才检测缺片"
                          value={declaredParts[group.id] ?? ''}
                          onChange={(event) =>
                            setDeclaredParts((current) => ({
                              ...current,
                              [group.id]: event.target.value.replace(/[^0-9]/g, '')
                            }))
                          }
                        />
                      </label>
                    </div>
                  </div>
                </article>
              ))}
            </div>
          )}

          <div className="panel-footer inline-actions">
            <Button onClick={() => void saveGroups()} disabled={locked || !!homeTicket}>
              保存分组修改
            </Button>
            <Button
              variant="primary"
              onClick={() => void commit()}
              disabled={busy || !canCommit}
              data-testid="commit-ingest"
            >
              {busy ? '处理中…' : '确认并导入'}
            </Button>
            <Button
              variant="ghost"
              onClick={() => void cancel()}
              disabled={locked}
            >
              取消批次
            </Button>
          </div>
        </section>
      ) : null}
    </div>
  );
}
