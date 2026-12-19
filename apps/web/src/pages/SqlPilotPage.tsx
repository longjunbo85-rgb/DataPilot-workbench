import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Link, useParams } from 'react-router-dom';
import type { AssetDetail, AssetSummary } from '@datapilot/contracts';
import { useWorkspace } from '../context/workspace';
import { apiPost, toApiClientError, type ApiClientError } from '../lib/api';
import { Icon } from '../components/Icon';
import { Alert } from '../components/ui/Alert';
import { Badge } from '../components/ui/Badge';
import { Button } from '../components/ui/Button';
import { EmptyState } from '../components/ui/EmptyState';
import { RowSource, displayValue, useRead, type SourceLine } from './SqlPilotShared';
import { ChainPilot, MultiPilot } from './MultiPilot';
import { PilotDownload } from './PilotDownload';
import { formatPilot, SqlCodeEditor } from './SqlCodeEditor';
import { navigateTabs } from '../lib/tabNavigation';
import { Skeleton } from '../components/ui/Skeleton';
import './SqlPilotPage.css';
import { SqlDraftShelf } from './SqlDraftShelf';
import { logSuccessfulQuery } from './sqlShelf';

interface PilotResult {
  columns: string[];
  rows: Array<Array<string | null>>;
  truncated: boolean;
  source: {
    projectId: string;
    assetId: string;
    assetVersionId: string;
    contentHash: string;
    schemaHash: string;
    fields: string[];
    scannedRows: number;
    completeness: 'complete' | 'unknown' | 'incomplete';
  };
  lineage: SourceLine[];
  elapsedMs: number;
  executionId: string;
  fingerprint: string;
  limit: number;
}

const PREVIEW = 'SELECT * FROM input LIMIT 50';
const PER_PAGE = 25;
const ASSET_PAGE = 100;
const quoteKey = (name: string) => '"' + name.replaceAll('"', '""') + '"';
function Results({ result, asset }: { result: PilotResult; asset: AssetDetail }): ReactNode {
  const [line, setLine] = useState<SourceLine | null>(null);
  const [page, setPage] = useState(0);
  const top = useRef<HTMLDivElement>(null);
  const start = page * PER_PAGE;
  const count = result.rows.length;
  const names = new Map(asset.fields.map((f) => [f.stableKey, f.name]));
  function go(next: number) {
    setPage(next);
    top.current?.scrollTo(0, 0);
    top.current?.focus({ preventScroll: true });
    top.current?.scrollIntoView({ block: 'nearest' });
  }
  return (
    <section className="panel sp-results" aria-label="试算结果" data-testid="sql-results">
      <div className="panel-header">
        <h2 className="panel-title">试算结果</h2>
        <div className="sp-actions">
          <span className="panel-hint" role="status">
            扫描 {result.source.scannedRows.toLocaleString('zh-CN')} 行 · 返回 {count} 行 · {result.elapsedMs} ms
          </span>
          <PilotDownload kind="单表" executionId={result.executionId} truncated={result.truncated}
            columns={result.columns} rows={result.rows} evidence={{assetName:asset.name, result}} />
        </div>
      </div>
      {result.truncated ? <Alert tone="warning" title="仅显示部分结果">
        命中记录超过本次限制（{result.limit} 行），请缩小筛选范围。预览结果不代表全部记录。
      </Alert> : null}
      {!count ? <p className="sp-muted">没有匹配记录。可检查筛选字段、前导零和空格。</p> :
        <div ref={top} className="sp-table data-table-wrap" tabIndex={0} role="region" aria-label="试算数据表">
          <table className="data-table">
            <thead><tr>
              <th scope="col">分片 / 源行</th>
              {result.columns.map((column, index) => <th scope="col" key={index}>
                {names.get(column) ?? column}
                {names.has(column) ? <code>{column}</code> : null}
              </th>)}
            </tr></thead>
            <tbody>{result.rows.slice(start, start + PER_PAGE).map((row, index) => {
              const source = result.lineage[start + index]!;
              return <tr key={start + index}>
                <td><button type="button" className="sp-link"
                  aria-label={'查看分片 ' + source.part + ' 第 ' + source.row + ' 行'}
                  onClick={() => setLine(source)}>{source.part} / {source.row}
                  <Icon name="arrowRight" size={12} /></button></td>
                {row.map((value, i) => <td key={i}>{displayValue(value)}</td>)}
              </tr>;
            })}</tbody>
          </table>
        </div>}
      {count > PER_PAGE ? <div className="sp-bar">
        <span>{start + 1}–{Math.min(start + PER_PAGE, count)} / {count}</span>
        <div className="sp-actions">
          <Button size="sm" disabled={!page} onClick={() => go(page - 1)}>上一页</Button>
          <Button size="sm" disabled={start + PER_PAGE >= count} onClick={() => go(page + 1)}>下一页</Button>
        </div>
      </div> : null}
      <details className="sp-note">
        <summary>执行依据与字段血缘</summary>
        <dl className="sp-record" data-testid="sql-evidence">
          <div><dt>来源</dt><dd>{asset.name} · v{asset.activeVersion!.version.versionNumber}</dd></div>
          <div><dt>引用字段</dt><dd>{result.source.fields.join(' · ')}</dd></div>
          <div><dt>版本 ID</dt><dd>{result.source.assetVersionId}</dd></div>
          <div><dt>数据哈希</dt><dd>{result.source.contentHash}</dd></div>
          <div><dt>结构哈希</dt><dd>{result.source.schemaHash}</dd></div>
          <div><dt>执行编号</dt><dd>{result.executionId}</dd></div>
          <div><dt>试算指纹</dt><dd>{result.fingerprint}</dd></div>
        </dl>
      </details>
      {line ? <RowSource asset={asset} line={line} close={() => setLine(null)} /> : null}
    </section>
  );
}

function editorPosition(error: ApiClientError | null, sql: string) {
  const path = error?.details?.[0]?.path;
  const match = typeof path === 'string' ? /^sql\[(\d+)\]$/.exec(path) : null;
  if (!match) return null;
  const offset = Math.min(sql.length, Number(match[1]));
  const lines = sql.slice(0, offset).split('\n');
  return { offset, line: lines.length, column: (lines.at(-1)?.length ?? 0) + 1 };
}

function PilotEditor({ asset, refresh }: { asset: AssetDetail; refresh: () => void }): ReactNode {
  const version = asset.activeVersion!.version;
  const sourcePin = {projectId:asset.projectId, assetId:asset.id, versionId:version.id, versionNumber:version.versionNumber, schemaHash:version.schemaHash, contentHash:version.contentHash};
  const [sql, setSql] = useState(PREVIEW);
  const [values, setValues] = useState<string[]>([]);
  const [running, setRunning] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState<ApiClientError | null>(null);
  const [result, setResult] = useState<PilotResult | null>(null);
  const [keyFilter, setKeyFilter] = useState('');
  const [density,setDensity]=useState<'standard'|'fields'|'results'>('standard');
  const [templateKey, setTemplateKey] = useState(asset.fields[0]?.stableKey ?? '');
  const request = useRef<AbortController | null>(null);
  const editor = useRef<HTMLTextAreaElement>(null);
  const firstParam = useRef<HTMLInputElement>(null);
  const placeholders = (sql.replace(/"(?:[^"]|"")*"/g, '').match(/\?/g) ?? []).length;
  const point = editorPosition(error, sql);
  const coverage = version.coverage;
  const blocked = coverage.missingParts || coverage.unreadRanges.length || coverage.rejectedRows
    ? '当前版本有缺片、未读区间或解析拒绝，请先在数据资产中处理。'
    : coverage.scannedRows > 5000 ? '单次试算最多读取 5,000 行，请先拆分数据。'
    : sql.length > 4096 ? 'SQL 超过 4,096 个字符，请缩短后试算。'
    : placeholders > 8 ? '单次试算最多绑定 8 个参数。'
    : '';
  const canRun = !running && !!sql.trim() && !blocked;
  const needle = keyFilter.trim().toLowerCase();
  const fields = asset.fields.filter((f) => !needle || (f.name + ' ' + f.stableKey).toLowerCase().includes(needle));
  useEffect(() => () => request.current?.abort(), []);
  function invalidate() {
    request.current?.abort();
    request.current = null;
    setRunning(false);
    setError(null);
    setNotice('');
    setResult(null);
  }
  function rewrite(text: string) {
    invalidate();
    setSql(text);
    setValues((old) => old.slice(0, (text.match(/\?/g) ?? []).length));
  }
  function format() {
    if (running) return;
    const pretty = formatPilot(sql);
    if (pretty === null) {
      setNotice('未改动：格式化仅支持限额内的单表查询语法。');
      return;
    }
    if (pretty !== sql) rewrite(pretty);
    editor.current?.focus();
  }
  function insert(key: string) {
    const area = editor.current;
    if (!area) return;
    const token = quoteKey(key);
    let start = area.selectionStart, end = area.selectionEnd;
    let fragment = token;
    if (sql === PREVIEW && start === end && [0, sql.length].includes(start)) {
      start = sql.indexOf('*');
      end = start + 1;
    } else if (start === end && /^select\s+.+$/is.test(sql.slice(0, start)) &&
      /^\s+from\s+input\b/i.test(sql.slice(end))) {
      fragment = ', ' + token;
    }
    rewrite(sql.slice(0, start) + fragment + sql.slice(end));
    const at = start + fragment.length;
    requestAnimationFrame(() => { area.focus(); area.setSelectionRange(at, at); });
  }
  function applyTemplate(kind: 'preview' | 'filter' | 'missing') {
    const col = quoteKey(templateKey);
    const text = kind === 'preview' ? PREVIEW :
      'SELECT * FROM input\nWHERE ' + col + (kind === 'filter' ? ' = ?' : ' IS NULL') + '\nLIMIT 50';
    rewrite(text);
    setValues([]);
    requestAnimationFrame(() => {
      if (kind === 'filter') firstParam.current?.focus();
      else editor.current?.focus();
    });
  }
  async function run() {
    if (!canRun || request.current) return;
    const task = new AbortController();
    request.current = task;
    setRunning(true);
    setResult(null);
    setError(null);
    setNotice('');
    try {
      const {data} = await apiPost<PilotResult>('/projects/' + asset.projectId + '/sql/pilots', {
        assetId: asset.id, assetVersionId: version.id, sql,
        params: Array.from({ length: placeholders }, (_, i) => values[i] ?? '')
      }, { signal: task.signal, timeoutMs: 12000 });
      if (task.signal.aborted || request.current !== task) return;
      if (data.source.projectId !== asset.projectId || data.source.assetId !== asset.id ||
        data.source.assetVersionId !== version.id || data.source.contentHash !== version.contentHash ||
        data.source.schemaHash !== version.schemaHash || data.lineage.length !== data.rows.length ||
        data.rows.some((row) => row.length !== data.columns.length)) {
        throw new Error('试算版本或来源坐标不一致，已停止显示，请刷新资产。');
      }
      setResult(data);
      logSuccessfulQuery(asset.projectId, asset.id, sql, sourcePin);
    } catch (failure: unknown) {
      if (!task.signal.aborted && request.current === task) setError(toApiClientError(failure));
    } finally {
      if (request.current === task) {
        request.current = null;
        if (!task.signal.aborted) setRunning(false);
      }
    }
  }
  return (
    <>
      <details className="sp-layout-choice"><summary>调整工作区布局</summary><label>布局侧重 <select value={density} onChange={e=>setDensity(e.target.value as typeof density)}><option value="standard">均衡</option><option value="fields">优先查看字段</option><option value="results">优先查看结果</option></select></label><p>仅调整显示，不执行查询，也不修改草稿。</p></details>
      <div className={'sp-layout sp-layout-'+density}>
        <section className="panel sp-fields" aria-label="输入字段">
          <div className="sp-bar">
            <h2 className="panel-title">字段</h2>
            <Badge tone="neutral">{asset.fields.length} 列</Badge>
          </div>
          {asset.fields.length > 8 ? <input type="search" className="input"
            aria-label="筛选字段" placeholder="查找列名或字段键" value={keyFilter}
            onChange={(e) => setKeyFilter(e.target.value)} /> : null}
          <div className="sp-keys">
            {fields.map((field) => <button type="button" key={field.stableKey}
              aria-label={'插入字段 ' + field.name} disabled={running}
              onClick={() => { setTemplateKey(field.stableKey); insert(field.stableKey); }}>
              <span>{field.name}<code>{field.stableKey}</code></span><Icon name="plus" size={14} />
            </button>)}
            {!fields.length ? <p className="sp-muted">没有匹配字段。</p> : null}
          </div>
          <Link className="sp-link" to={'/projects/' + asset.projectId + '/assets/' + asset.id}>
            查看数据资产 <Icon name="arrowRight" size={14} />
          </Link>
        </section>
        <section className="panel sp-editor" aria-label="查询编辑器">
          <div className="sp-bar">
            <h2 className="panel-title"><Icon name="code" size={16} /> SQL 编辑器</h2>
            <div className="sp-actions">
              <label>
                <span className="sr-only">模板字段</span>
                <select className="input" disabled={running} value={templateKey}
                  onChange={(e) => setTemplateKey(e.target.value)}>
                  {asset.fields.map((field) => <option key={field.id} value={field.stableKey}>
                    {field.name}
                  </option>)}
                </select>
              </label>
              <Button size="sm" disabled={running || !templateKey}
                onClick={() => applyTemplate('filter')}>等值筛选</Button>
              <Button size="sm" disabled={running || !templateKey}
                onClick={() => applyTemplate('missing')}>查空值</Button>
              <Button size="sm" variant="ghost" disabled={running}
                onClick={() => applyTemplate('preview')}>重置</Button>
            </div>
          </div>
          <SqlDraftShelf source={sourcePin} assetName={asset.name} sql={sql} disabled={running}
            load={(text) => { rewrite(text); setValues([]); editor.current?.focus(); }} />
          <div className="sp-surface">
            <SqlCodeEditor editor={editor} sql={sql} errorLine={point?.line} running={running}
              rewrite={rewrite} run={() => void run()} format={format} />
            <div className="sp-bar sp-help" id="sql-hint">
              <span>表名 <code>input</code> · 用 <code>?</code> 绑定参数 · 不加分号</span>
              <div className="sp-actions">
                <span>{sql.length} / 4096</span>
                <Button variant="ghost" size="sm" title="Ctrl + Shift + F" onClick={format}
                  disabled={running || !sql.trim() || sql.length > 4096}>格式化</Button>
              </div>
            </div>
          </div>
          {placeholders > 0 && placeholders <= 8 ? <div className="sp-params">
            {Array.from({length: placeholders}, (_, i) => <label key={i} className="field">
              <span className="field-label">参数 {i + 1}</span>
              <input ref={i === 0 ? firstParam : undefined} className="input" value={values[i] ?? ''}
                autoComplete="off" maxLength={512} placeholder="留空按空串匹配" readOnly={running}
                onChange={(e) => {
                  const next = [...values];
                  next[i] = e.target.value;
                  setValues(next);
                  invalidate();
                }} />
            </label>)}
          </div> : null}
          {blocked ? <Alert tone="warning" title="暂不能试算">{blocked}</Alert> : null}
          {error ? <Alert tone="danger" title="试算未通过">
            <p>{error.message}</p>
            {point ? <button type="button" className="sp-link" onClick={() => {
              editor.current?.focus();
              editor.current?.setSelectionRange(point.offset, point.offset + 1);
            }}>定位到第 {point.line} 行，第 {point.column} 列</button> : null}
            {error.httpStatus === 409 ?
              <Button size="sm" onClick={refresh}>刷新版本</Button> : null}
          </Alert> : null}
          <div className="sp-bar">
            <span className="sp-muted" role="status">
              {running ? '正在本地试算…' : notice || 'Ctrl + Enter 试算'}
            </span>
            <div className="sp-actions">
              {running ? <Button onClick={() => { invalidate(); setNotice('已停止等待本次结果'); }}>
                停止等待
              </Button> : null}
              <Button variant="primary" icon={<Icon name="terminal" size={15} />}
                disabled={!canRun} onClick={() => void run()} data-testid="sql-run">
                {running ? '试算中…' : '运行试算'}
              </Button>
            </div>
          </div>
          <details className="sp-note">
            <summary>语法与限额</summary>
            <p>LIMIT 限制返回行数，不缩小扫描范围；绑定参数只对本次运行生效，不随草稿保存。</p>
            <p>仅支持单表 SELECT，按字段键选列。可用 = ?、&lt;&gt; ?、IS NULL、IS NOT NULL，最多 8 个条件，以 AND 组合。参数按问号顺序填写，不要加引号。</p>
            <p>比较和 ORDER BY 均按原始文本处理，数字也按字典序排序。查空值不含空串。不得写入、跨表或执行多条语句。</p>
            <p>最多读取 5,000 行、4 MiB，最多 32 个字段。LIMIT 为 1–200，结果不超过 1 MiB。计算限时 5 秒。</p>
          </details>
        </section>
      </div>
      {result ? <div className={'sp-result-'+density}><Results result={result} asset={asset} /></div> : null}
    </>
  );
}

function ProjectPilot({ projectId }: { projectId: string }): ReactNode {
  const [mode, setMode] = useState(0);
  const [assetId, setAssetId] = useState('');
  const [refresh, setRefresh] = useState(0);
  const [offset, setOffset] = useState(0);
  const path = '/projects/' + projectId + '/assets';
  const list = useRead<{ items: AssetSummary[]; total: number }>(
    path + '?limit=' + ASSET_PAGE + '&offset=' + offset, refresh);
  const assets = list?.data?.items ?? [];
  const selected = assets.find((a) => a.id === assetId) ?? assets[0];
  const detail = useRead<AssetDetail>(selected ? path + '/' + selected.id : null, refresh);
  const asset = detail?.data;
  const version = asset?.activeVersion?.version;
  const error = list?.error ?? detail?.error;
  const reload = () => setRefresh((n) => n + 1);
  const total = list?.data?.total ?? 0;
  const nav = (start: number) => { setAssetId(''); setOffset(start); };
  return (
    <div className="page sp-root">
      <header className="page-header">
        <div>
          <p className="page-eyebrow"><Icon name="code" size={14} /> 数据工程</p>
          <h1>SQL 试算</h1>
          <p className="page-description">{mode === 2
            ? '用两段签认关系串联三张表，核对每段的行数变化和金额差异。' : mode === 1
            ? '用已签认的关系生成只读 SQL，核对匹配、漏计与重复计入的金额。'
            : '只读查询当前版本，点击结果中的源行可查看原记录。'}</p>
        </div>
        <div role="tablist" aria-label="试算方式" className="sp-modes" onKeyDown={navigateTabs}>
          {['单表查询', '双表关联', '三表串联'].map((label, i) => (
            <button key={label} id={'sp-tab-' + i} type="button" role="tab" aria-selected={mode === i}
              tabIndex={mode === i ? 0 : -1} aria-controls={'sp-panel-' + i} onClick={() => setMode(i)}>
              <Icon name={i === 2 ? 'layers' : i ? 'workflow' : 'code'} size={15} />{label}
            </button>
          ))}
        </div>
      </header>
      <div role="tabpanel" id="sp-panel-0" aria-labelledby="sp-tab-0" hidden={mode !== 0} className="sp-stack">
      {list?.data && (selected || offset > 0) ? <div className="sp-input panel">
        <div className="sp-actions">
          <label className="sp-select">
            <span>逻辑表</span>
            <select className="input" value={selected?.id ?? ''} onChange={(e) => setAssetId(e.target.value)}
              data-testid="sql-asset">
              {assets.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
            </select>
          </label>
          {version ? <span className="sp-muted">
            v{version.versionNumber} · {version.coverage.scannedRows.toLocaleString('zh-CN')} 行
            {asset?.completeness === 'unknown' ? ' · 分片完整性未知' : ''}
          </span> : null}
        </div>
        <div className="sp-actions">
          {total > ASSET_PAGE || offset > 0 ? <>
            <Button size="sm" disabled={offset === 0} onClick={() => nav(Math.max(0, offset - ASSET_PAGE))}>前一批</Button>
            <span>{Math.floor(offset / ASSET_PAGE) + 1} / {Math.max(1, Math.ceil(total / ASSET_PAGE))}</span>
            <Button size="sm" disabled={offset + ASSET_PAGE >= total} onClick={() => nav(offset + ASSET_PAGE)}>后一批</Button>
          </> : null}
          <Button size="sm" variant="ghost" onClick={reload} icon={<Icon name="refresh" size={14} />}>刷新资产</Button>
        </div>
      </div> : null}
      {error ? <Alert tone="danger" title="读取资产失败" action={<Button onClick={reload}>重试</Button>}>
        {error}
      </Alert> : !list ? <Skeleton lines={5} /> : !selected ?
        <EmptyState icon="database" title={offset ? '当前批次没有资产' : '还没有可试算的逻辑表'}
          description="先导入一张 CSV 或 XLSX，再选择字段试算。"
          action={<Link className="btn btn-primary btn-md" to={path}>打开数据资产</Link>} /> :
        !detail ? <Skeleton lines={6} /> :
        !asset || !version || asset.id !== selected.id || asset.projectId !== projectId ||
          version.id !== asset.activeVersionId || version.assetId !== selected.id ?
          <Alert tone="warning" title="没有可用的活动版本">请返回数据资产确认版本，或刷新后重试。</Alert> :
          <PilotEditor key={version.id} asset={asset} refresh={reload} />}
      </div>
      <div role="tabpanel" id="sp-panel-1" aria-labelledby="sp-tab-1" hidden={mode !== 1} className="sp-stack">
        {mode === 1 && <MultiPilot projectId={projectId} />}
      </div>
      <div role="tabpanel" id="sp-panel-2" aria-labelledby="sp-tab-2" hidden={mode !== 2} className="sp-stack">
        {mode === 2 && <ChainPilot projectId={projectId} />}
      </div>
    </div>
  );
}

export function SqlPilotPage(): ReactNode {
  const { projectId } = useParams();
  const { currentProject, currentError, refreshCurrent } = useWorkspace();
  if (!projectId) return <EmptyState title="请先选择项目" />;
  if (currentError) return <Alert tone="danger" title="读取项目失败"
    action={<Button onClick={refreshCurrent}>重试</Button>}>{currentError.message}</Alert>;
  if (currentProject?.id !== projectId) return <Skeleton lines={4} />;
  if (currentProject.status === 'archived') return <div className="page">
    <h1>SQL 试算</h1>
    <Alert tone="warning" title="项目已归档">请先恢复项目，再对活动资产进行试算。</Alert>
  </div>;
  return <ProjectPilot key={projectId} projectId={projectId} />;
}
