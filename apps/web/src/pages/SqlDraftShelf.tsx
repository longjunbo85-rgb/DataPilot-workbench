import { useEffect, useId, useState, type ReactNode } from 'react';
import { Button } from '../components/ui/Button';
import { QUERY_SHELF_EVENT, canLoadQuery, readShelf, reuseState, writeShelf, type QueryEntry, type QuerySource } from './sqlShelf';
import './SqlDraftShelf.css';

function read(project: string, asset: string) {
  try { return readShelf(window.localStorage, project, asset); }
  catch { return { drafts: [], recent: [] }; }
}
export function SqlDraftShelf({ source, assetName, sql, disabled, load }: {
  source: QuerySource; assetName: string; sql: string; disabled: boolean; load: (sql: string) => void;
}): ReactNode {
  const {projectId:project,assetId:asset}=source;
  const id = useId();
  const [title, setTitle] = useState('');
  const [selection, setSelection] = useState('');
  const [reviewed, setReviewed] = useState('');
  const [feedback, setFeedback] = useState('');
  const [state, setState] = useState(() => read(project, asset));
  useEffect(() => {
    const refresh = () => {setState(read(project, asset)); setReviewed('');};
    refresh();
    window.addEventListener(QUERY_SHELF_EVENT, refresh);
    window.addEventListener('storage', refresh);
    return () => {
      window.removeEventListener(QUERY_SHELF_EVENT, refresh);
      window.removeEventListener('storage', refresh);
    };
  }, [project, asset]);
  const chosen = [...state.drafts, ...state.recent].find(x => x.id === selection);
  const status = reuseState(chosen?.source,source);
  const reviewKey = JSON.stringify([source,chosen]);
  const reviewedNow = reviewed === reviewKey;
  const allowed=!!chosen && canLoadQuery(status,reviewedNow);
  function save() {
    try {
      if (writeShelf(window.localStorage, project, asset, 'drafts', sql, title, new Date(), source)) {
        setState(read(project, asset));
        setFeedback('已保存草稿，参数未保存。');
        setTitle('');
        return;
      }
    } catch { /* blocked or full local storage */ }
    setFeedback('未保存，请检查名称、来源版本或浏览器本地存储设置。');
  }
  function options(list: QueryEntry[]) {
    return list.map(x => <option key={x.id} value={x.id}>{x.title}
      {list.some(o=>o.id!==x.id && o.title===x.title) ? (x.source ? ' · v'+x.source.versionNumber : ' · 旧草稿') : ''}
    </option>);
  }
  return <details className="dp-query-shelf">
    <summary>草稿和最近查询</summary>
    <p>按项目和逻辑表保存查询配置。当前来源：{assetName} · v{source.versionNumber}。同名草稿只更新同一来源版本，每栏最多保留最近 12 条。</p>
    <div className="dp-query-shelf-row">
      <label htmlFor={id + '-title'}>草稿名称</label>
      <input id={id + '-title'} className="input" maxLength={80} value={title}
        disabled={disabled} onChange={e => setTitle(e.target.value)} />
      <Button size="sm" disabled={disabled || !title.trim() || !sql.trim() || sql.length > 4096} onClick={save}>保存草稿</Button>
    </div>
    <div className="dp-query-shelf-row">
      <label htmlFor={id + '-choice'}>选择查询</label>
      <select id={id + '-choice'} className="input" value={selection} disabled={disabled}
        onChange={e => {setSelection(e.target.value);setReviewed('');setFeedback('');}}>
        <option value="">选择草稿或最近查询</option>
        <optgroup label="草稿">{options(state.drafts)}</optgroup>
        <optgroup label="成功查询">{options(state.recent)}</optgroup>
      </select>
    </div>
    {chosen && <div className="dp-query-impact" data-testid="p07-query-impact">
      <strong>载入影响预览</strong>
      <p>{status === 'exact' ? '同一来源版本，结构和数据摘要一致。' :
        status === 'changed' ? '来源版本已变：v'+chosen.source!.versionNumber+' → v'+source.versionNumber+'。'+
          (chosen.source!.schemaHash !== source.schemaHash ? '列结构已变，请检查字段键。' : '结构摘要相同，仍需核对新版本的数据范围。') :
        status === 'legacy' ? '旧查询未记录来源版本。请对照当前字段和范围，不要沿用先前结论。' :
        '来源标识或摘要不一致，不能载入。请刷新资产或新建查询。'}</p>
      <p>只替换当前编辑器内的 SQL，并清空绑定参数和上次结果。不会运行、改表或发布。</p>
      <details><summary>查看待载入的 SQL</summary><pre>{chosen.sql}</pre></details>
      {(status === 'changed' || status === 'legacy') && <label className="dp-query-review">
        <input type="checkbox" checked={reviewedNow} disabled={disabled} onChange={e=>setReviewed(e.target.checked?reviewKey:'')}/>
        我已核对当前版本的字段和范围
      </label>}
    </div>}
    <Button size="sm" disabled={disabled || !allowed} onClick={() => {
      if (!disabled && chosen && canLoadQuery(reuseState(chosen.source,source),reviewedNow)) {
        load(chosen.sql);setFeedback('已载入，请重新填写参数后试算。');
      }
    }}>载入编辑器</Button>
    <span role="status">{feedback}</span>
  </details>;
}
