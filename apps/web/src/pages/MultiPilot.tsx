import { Fragment, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import type { AssetDetail } from '@datapilot/contracts';
import { apiPost, toApiClientError, type ApiClientError } from '../lib/api';
import { Icon } from '../components/Icon';
import { Alert } from '../components/ui/Alert';
import { Badge } from '../components/ui/Badge';
import { Button } from '../components/ui/Button';
import { EmptyState } from '../components/ui/EmptyState';
import { Skeleton } from '../components/ui/Skeleton';
import type { Relation, Relations } from './knowledgeTypes';
import { useRead } from './SqlPilotShared';
import { MultiPilotResults } from './MultiPilotResults';
import { JoinEtlPublish } from './JoinEtlPublish';
import {
  aliases, available, count, fieldId, isChain, nameFor, sideNames, sidesOf, verifyResult,
  type JoinRequest, type JoinResult, type Operator, type Ref, type Tables
} from './MultiPilotModel';
import './MultiPilot.css';

const batchSize = 100;
const isSigned = (r: Relation) => r.status === 'confirmed' && !r.report.blocked;

export function MultiPilot({ projectId }: { projectId: string }) {
  const base = '/projects/' + encodeURIComponent(projectId);
  const [offset, setOffset] = useState(0);
  const [refresh, setRefresh] = useState(0);
  const [selection, setSelection] = useState('');
  const list = useRead<Relations>(base + '/relationships?offset=' + offset + '&limit=' + batchSize, refresh);
  const items = list?.data?.items ?? [];
  const signed = items.filter(isSigned);
  const relation = signed.find(r => r.id === selection) ?? signed[0];
  const path = base + '/assets/';
  const left = useRead<AssetDetail>(relation ? path + relation.leftAssetId : null, refresh);
  const right = useRead<AssetDetail>(relation ? path + relation.rightAssetId : null, refresh);
  const error = list?.error || left?.error || right?.error;
  const reload = () => setRefresh(n => n + 1);
  const guide = <Link to={base + '/knowledge'} className="sp-link">知识与关联 <Icon name="arrowRight" size={14} /></Link>;
  function changeBatch(next: number) {
    setSelection('');
    setOffset(next);
  }
  return <>
    {list?.data && (items.length || offset) ? <section className="panel mp-picker" aria-label="选择签认关系">
      <label className="sp-select">
        <span>签认关系</span>
        <select className="input" value={relation?.id ?? ''} data-testid="mp-relation"
          onChange={e => setSelection(e.target.value)}>
          {!relation && <option value="">当前批次没有可用关系</option>}
          {items.map(r => <option key={r.id} disabled={!isSigned(r)} value={r.id}>
            {r.label} · {r.cardinality} · {isSigned(r) ? '已签认' : r.status === 'stale' ? '已失效' : '待签认'} · {r.id.slice(0, 6)}
          </option>)}
        </select>
      </label>
      <div className="sp-actions">
        {offset > 0 || list.data.hasMore ? <>
          <Button size="sm" disabled={!offset} onClick={() => changeBatch(offset - batchSize)}>前一批</Button>
          <span className="sp-muted">第 {offset / batchSize + 1} 批</span>
          <Button size="sm" disabled={!list.data.hasMore} onClick={() => changeBatch(offset + batchSize)}>后一批</Button>
        </> : null}
        <Button size="sm" variant="ghost" icon={<Icon name="refresh" size={14} />} onClick={reload}>刷新关系</Button>
        {guide}
      </div>
    </section> : null}
    {error ? <Alert title="读取关系或资产失败" tone="danger" action={<Button onClick={reload}>重试</Button>}>
      {error}
    </Alert> : !list ? <Skeleton lines={5} /> : !relation ?
      <div className="panel"><EmptyState icon="workflow" title={offset || list.data?.hasMore
        ? '这批记录里没有可用的签认关系' : '还没有可用的签认关系'}
        description="在「知识与关联」中选择两张表，核验关联键，保存候选并签认。版本变化或口径失效后需重新核验。"
        action={<Link className="btn btn-primary btn-md" to={base + '/knowledge'}>前往知识与关联</Link>} /></div> :
      !left?.data || !right?.data ? <Skeleton lines={5} /> :
        <Pair key={relation.id} projectId={projectId} tables={{left:left.data, right:right.data}}
          relation={relation} refresh={reload} />}
  </>;
}

// Each leg pages independently so a chain can span more than 100 historical relations.
export function ChainPilot({projectId}:{projectId:string}) {
  const base = '/projects/' + encodeURIComponent(projectId);
  const [firstId, setFirst] = useState('');
  const [secondId, setSecond] = useState('');
  const [from, setFrom] = useState(0);
  const [to, setTo] = useState(0);
  const [revision, setRevision] = useState(0);
  const refresh = () => setRevision(n => n + 1);
  const query = (offset:number) => base + '/relationships?offset=' + offset + '&limit=' + batchSize;
  const firstPage = useRead<Relations>(query(from),revision);
  const more = useRead<Relations>(from === to ? null : query(to),revision);
  const secondPage = from === to ? firstPage : more;
  const eligible = (r:Relation) => isSigned(r) && !r.window;
  const a = (firstPage?.data?.items ?? []).filter(eligible);
  const b = (secondPage?.data?.items ?? []).filter(eligible);
  const first = a.find(r => r.id === firstId) ?? a.find(r => b.some(s => isChain(r,s))) ?? a[0];
  const options = first ? b.filter(r => isChain(first,r)) : [];
  const second = options.find(r => r.id === secondId) ?? options[0];
  const path = base + '/assets/';
  const left = useRead<AssetDetail>(first && second ? path + first.leftAssetId : null,revision);
  const middle = useRead<AssetDetail>(second ? path + second.leftAssetId : null,revision);
  const right = useRead<AssetDetail>(second ? path + second.rightAssetId : null,revision);
  const error = firstPage?.error || secondPage?.error || left?.error || middle?.error || right?.error;
  function picker(isFirst:boolean) {
    const page = isFirst ? firstPage : secondPage;
    const offset = isFirst ? from : to;
    function move(n:number) {
      if (isFirst) {setFirst('');setFrom(n);}
      else {
        if (first) setFirst(first.id);
        setTo(n);
      }
      setSecond('');
    }
    return <div className="mp-leg">
      <label className="field">
        <span className="field-label">{isFirst ? '第一段 · 左表 → 中表' : '第二段 · 中表 → 右表'}</span>
        <select className="input" data-testid={isFirst ? 'mp-first' : 'mp-second'}
          value={(isFirst ? first : second)?.id ?? ''} disabled={isFirst ? !a.length : !options.length}
          onChange={e => {
            if (isFirst) {setFirst(e.target.value);setSecond('');}
            else setSecond(e.target.value);
          }}>
          {!(isFirst ? first : second) && <option value="">当前批次无可用关系</option>}
          {(isFirst ? a : options).map(r => <option key={r.id} value={r.id}>
            {r.label} · {r.cardinality} · {r.id.slice(0,6)}
          </option>)}
        </select>
      </label>
      {(offset > 0 || page?.data?.hasMore) && <div className="sp-actions">
        <Button size="sm" disabled={!offset} onClick={() => move(offset-batchSize)}>前一批</Button>
        <span className="sp-muted">第 {offset/batchSize+1} 批</span>
        <Button size="sm" disabled={!page?.data?.hasMore} onClick={() => move(offset+batchSize)}>后一批</Button>
      </div>}
    </div>;
  }
  return <>
    <section className="panel mp-legs" aria-label="连续签认关系">
      {picker(true)}{picker(false)}
      <div className="sp-actions">
        <Button size="sm" variant="ghost" icon={<Icon name="refresh" size={14}/>} onClick={refresh}>刷新关系</Button>
        <Link to={base + '/knowledge'} className="sp-link">知识与关联 <Icon name="arrowRight" size={14}/></Link>
      </div>
    </section>
    {error ? <Alert tone="danger" title="读取签认关系失败" action={<Button onClick={refresh}>重试</Button>}>
      {error}
    </Alert> : !firstPage || !secondPage ? <Skeleton lines={5}/> : !first || !second ?
      <div className="panel"><EmptyState icon="workflow" title="还没有可串联的两段关系"
        description="需要三张不同的表，例如「客户 → 合同」和「合同 → 回款」。中间表的版本必须相同，两段关系均需签认且不含日期窗口。也可切换第一段或翻页查找。"
        action={<Link className="btn btn-primary btn-md" to={base + '/knowledge'}>前往知识与关联</Link>}/></div> :
      !left?.data || !middle?.data || !right?.data ? <Skeleton lines={5}/> :
        <Pair key={first.id+second.id} projectId={projectId} relation={first} next={second}
          tables={{left:left.data,middle:middle.data,right:right.data}} refresh={refresh}/>}
  </>;
}

interface PairProps {
  projectId: string;
  tables: Tables;
  relation: Relation;
  next?: Relation;
  refresh: () => void;
}
function Pair(props: PairProps) {
  const reason = available(props.tables, props.projectId, props.relation, props.next);
  if (reason) return <Alert tone="warning" title="当前关系不能试算" action={<Button onClick={props.refresh}>刷新关系</Button>}>
    {reason}
  </Alert>;
  return <JoinBuilder {...props} />;
}

function Columns({ tables, fields, selected, update }:{
  tables:Tables; fields:Ref[]; selected:Set<string>; update:(values:Set<string>) => void;
}) {
  const [search, setSearch] = useState('');
  const query = search.trim().toLowerCase();
  const sides = sidesOf(tables);
  const names = new Map(sides.flatMap(side => tables[side]!.fields.map(f => [fieldId({side,key:f.stableKey}),f.name] as const)));
  return <details className="mp-columns">
    <summary>输出字段 · {selected.size} / 20</summary>
    <div className="sp-bar">
      <input type="search" className="input" value={search} aria-label="搜索输出字段" placeholder="按列名或字段键搜索"
        onChange={e => setSearch(e.target.value)} />
      <div className="sp-actions">
        {fields.length <= 20 && <Button size="sm" onClick={() => update(new Set(fields.map(fieldId)))}>全选</Button>}
        <Button size="sm" onClick={() => update(new Set())}>清空</Button>
      </div>
    </div>
    <div className={'mp-selections' + (tables.middle ? ' is-chain' : '')}>
      {sides.map(side => {
        const matches = fields.filter(f => f.side === side &&
          (!query || (names.get(fieldId(f)) + ' ' + f.key).toLowerCase().includes(query)));
        return <div key={side}>
          <h3>{sideNames[side]} · {tables[side]!.name}</h3>
          <div className="mp-choice-list">{!matches.length ? <p className="sp-muted">没有匹配字段</p> :
            matches.map(ref => {
              const id = fieldId(ref), checked = selected.has(id);
              return <label key={id}>
                <input type="checkbox" aria-label={'输出' + sideNames[side] + ' ' + names.get(id)}
                  disabled={!checked && selected.size >= 20} checked={checked} onChange={() => {
                    const next = new Set(selected);
                    if (checked) next.delete(id);
                    else next.add(id);
                    update(next);
                  }} />
                <span>{names.get(id)} <code>{ref.key}</code></span>
              </label>;
            })}
          </div>
        </div>;
      })}
    </div>
  </details>;
}

function JoinBuilder({ projectId, tables, relation, next, refresh }: PairProps) {
  const sides = sidesOf(tables);
  const [joinType, setJoinType] = useState<JoinRequest['joinType']>('LEFT');
  const [amount, setAmount] = useState('');
  const [filter, setFilter] = useState('');
  const [operator, setOperator] = useState<Operator>('=');
  const [value, setValue] = useState('');
  const [limit, setLimit] = useState('50');
  const [selected, setSelected] = useState(() => new Set(sides.flatMap(side =>
    tables[side]!.fields.slice(0, 4).map(f => fieldId({side, key:f.stableKey})))));
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<ApiClientError | null>(null);
  const [notice, setNotice] = useState('');
  const [receipt, setReceipt] = useState<{ input:JoinRequest; result:JoinResult } | null>(null);
  const request = useRef<AbortController | null>(null);
  const fields:Ref[] = sides.flatMap(side => tables[side]!.fields.map(f => ({side, key: f.stableKey})));
  const options = sides.map(side => <optgroup label={sideNames[side] + ' · ' + tables[side]!.name} key={side}>
    {tables[side]!.fields.map(field => <option key={field.id} value={fieldId({side,key:field.stableKey})}>
      {sideNames[side]} · {field.name}
    </option>)}
  </optgroup>);
  const chosen = fields.find(f => fieldId(f) === amount);
  const condition = fields.find(f => fieldId(f) === filter);
  const needsValue = operator === '=' || operator === '<>';
  const validLimit = /^(?:[1-9]\d?|1\d\d|200)$/.test(limit);
  const ready = !running && selected.size > 0 && selected.size <= 20 && validLimit;
  const report = relation.report;
  const expectedRows = report.matchedPairs + (joinType === 'LEFT' ? report.leftUnmatched : 0);
  const overLimit = expectedRows > 50000;
  const unknown = sides.some(side => tables[side]!.completeness === 'unknown');
  useEffect(() => () => request.current?.abort(), []);
  function reset() {
    request.current?.abort();
    request.current = null;
    setRunning(false);
    setError(null);
    setReceipt(null);
    setNotice('');
  }
  async function run() {
    if (!ready || overLimit || request.current) return;
    const task = new AbortController();
    request.current = task;
    const input:JoinRequest = {
      joinType, limit:Number(limit), columns: fields.filter(f => selected.has(fieldId(f))),
      ...(chosen && {amount:chosen}),
      ...(next ? {relationshipIds: [relation.id,next.id] as [string,string]} :
        {relationshipId:relation.id, ...(condition && {filter:{...condition, op:operator, ...(needsValue && {value})}})})
    };
    setRunning(true);
    setNotice('');
    setReceipt(null);
    setError(null);
    try {
      const { data } = await apiPost<JoinResult>('/projects/' + projectId +
        (next ? '/sql/chain-pilots' : '/sql/multi-pilots'), input,
        { signal: task.signal, timeoutMs: 18000 });
      if (task.signal.aborted || task !== request.current) return;
      verifyResult(data, tables, input);
      setReceipt({input, result:data});
    } catch (failure) {
      if (!task.signal.aborted && task === request.current) setError(toApiClientError(failure));
    } finally {
      if (request.current === task) {
        request.current = null;
        if (!task.signal.aborted) setRunning(false);
      }
    }
  }
  return <>
    <form aria-label="关联查询" className="panel mp-form" onSubmit={e => {e.preventDefault(); void run();}}
      onKeyDown={e => {
        if ((e.ctrlKey || e.metaKey) && e.key === 'Enter' && !e.nativeEvent.isComposing) {
          e.preventDefault(); void run();
        }
      }}>
      <div className={'mp-sources' + (next ? ' is-chain' : '')}>
        {sides.map(side => {
          const table = tables[side]!;
          const v = table.activeVersion!.version;
          const keys = side === 'left' ? relation.leftKeys : side === 'middle' ? relation.rightKeys : (next ?? relation).rightKeys;
          const link = side === 'middle' ? next : relation;
          return <Fragment key={side}>
            <div className={'mp-source mp-'+side}>
            <div className="mp-source-label">
              <span className="mp-marker">{aliases[side]}</span>
              <Link to={'/projects/' + projectId + '/assets/' + table.id}>{table.name}</Link>
              <span className="sp-muted">v{v.versionNumber} · {count(v.coverage.scannedRows)} 行</span>
            </div>
            <p>{side === 'middle' ? '接入' : sideNames[side] + '键'} <code>{keys.map(key => nameFor(tables,{side,key})).join(' + ')}</code></p>
            {side === 'middle' && next && <p>接出 <code>{next.leftKeys.map(key => nameFor(tables,{side,key})).join(' + ')}</code></p>}
            </div>
            {side !== 'right' && link && <div className="mp-junction"><Badge tone="accent">{link.cardinality}</Badge></div>}
          </Fragment>;
        })}
      </div>
      {relation.window && <p className="sp-muted">签认窗口：右表 {nameFor(tables,{side:'right',key:relation.window.rightKey})}
        {' − '}左表 {nameFor(tables,{side:'left',key:relation.window.leftKey})}
        {' = '}{relation.window.minDays} 至 {relation.window.maxDays} 天（含两端）</p>}
      <fieldset disabled={running} className="mp-settings">
        <div className={'mp-controls' + (next ? ' is-chain' : '')}>
          <label className="field"><span className="field-label">连接方式</span>
            <select className="input" value={joinType} onChange={e => {
              reset(); setJoinType(e.target.value as JoinRequest['joinType']);
            }}>
              <option value="LEFT">保留左表 · LEFT JOIN</option>
              <option value="INNER">仅匹配行 · INNER JOIN</option>
            </select>
          </label>
          <label className="field"><span className="field-label">核对金额</span>
            <select className="input" value={amount} data-testid="mp-amount" onChange={e => {reset();setAmount(e.target.value);}}>
              <option value="">不核算金额</option>
              {options}
            </select>
          </label>
          {!next && <label className="field"><span className="field-label">筛选字段</span>
            <select className="input" value={filter} data-testid="mp-filter" onChange={e => {
              reset();setFilter(e.target.value);setValue('');setOperator('=');
            }}>
              <option value="">不筛选</option>
              {options}
            </select>
          </label>}
          <label className="field"><span className="field-label">预览行数</span>
            <input className="input" inputMode="numeric" maxLength={3} value={limit} aria-invalid={!validLimit}
              onChange={e => {reset();setLimit(e.target.value);}} />
          </label>
        </div>
        {condition && <div className="mp-condition">
          <label className="field"><span className="field-label">筛选条件</span>
            <select className="input" value={operator} onChange={e => {reset();setOperator(e.target.value as Operator);}}>
              <option value="=">等于</option><option value="<>">不等于</option>
              <option value="IS NULL">为 NULL</option><option value="IS NOT NULL">不为 NULL</option>
            </select>
          </label>
          {needsValue && <label className="field"><span className="field-label">绑定参数</span>
            <input className="input" maxLength={512} autoComplete="off" spellCheck={false}
              placeholder="按文本精确匹配，留空即空串" value={value} onChange={e => {reset();setValue(e.target.value);}} />
          </label>}
          <p className="sp-muted">条件在关联后生效。{joinType === 'LEFT' && condition.side === 'right' &&
            '筛选右表时，未匹配行的右表值为 NULL。'}</p>
        </div>}
        <Columns tables={tables} fields={fields} selected={selected} update={next => { reset();setSelected(next); }} />
      </fieldset>
      {!validLimit || !selected.size || overLimit ? <Alert tone="warning" title="暂不能关联">
        {overLimit ? '预计关联结果超过 50,000 行，请先缩小源表范围。' :
          !selected.size ? '至少选择一个输出字段。' : '预览行数请填 1 至 200 的整数。'}
      </Alert> : null}
      {error && <Alert tone="danger" title="关联试算未通过"
        action={error.httpStatus === 409 && <Button onClick={refresh}>刷新关系</Button>}>{error.message}</Alert>}
      <div className="sp-bar">
        <div className="sp-muted" role="status">
          {running ? '正在读取来源并核验版本…' : notice || (next
            ? '第一段预计 ' + count(expectedRows) + ' 行 · 第二段按相同方式继续关联'
            : '签认时匹配 ' + count(report.matchedPairs) + ' 对 · 筛选前预计 ' + count(expectedRows) + ' 行')}
          {unknown && <p>分片完整性未知，仅覆盖当前版本已读记录。</p>}
        </div>
        <div className="sp-actions">
          {running && <Button onClick={() => {reset();setNotice('已停止等待本次结果');}}>停止等待</Button>}
          <Button type="submit" variant="primary" disabled={!ready || overLimit} data-testid="mp-run"
            icon={<Icon name="terminal" size={15} />}>{running ? '试算中…' : '运行关联'}</Button>
        </div>
      </div>
    </form>
    {receipt && <MultiPilotResults projectId={projectId} tables={tables} relation={relation} next={next} {...receipt} />}
    {receipt && !next && <JoinEtlPublish key={receipt.result.executionId} projectId={projectId} tables={tables} result={receipt.result} />}
    <details className="sp-note">
      <summary>签认依据与试算限额</summary>
      <p>签认说明：{relation.reason ?? '未提供'} · 关系编号 {relation.id}</p>
      {next && <p>第二段签认：{next.reason ?? '未提供'} · 关系编号 {next.id}</p>}
      <p>仅限当前项目已封存的活动表。{next ? '两段沿用同一连接方式，暂不支持日期窗口与额外筛选。' :
        '沿用签认的关联键与日期窗口，可附加一个文本筛选条件。'}由选项生成 SQL，不接受任意 SQL 文本。</p>
      <p>每表最多 5,000 行、4 MiB 规范化内容；每段关联后最多 50,000 行。可选 1 至 20 列，预览 1 至 200 行、上限 1 MiB。计算限时 5 秒。</p>
      <p>金额只接受同一单位的十进制文本（最多 38 位，其中小数不超过 18 位），不能含单位、逗号或空格。按 Ctrl + Enter 可运行。</p>
    </details>
  </>;
}
