import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { Alert } from '../components/ui/Alert';
import { Button } from '../components/ui/Button';
import { EmptyState } from '../components/ui/EmptyState';
import { Icon } from '../components/Icon';
import { apiGet, apiPost, toApiClientError } from '../lib/api';
import { shortenId } from '../lib/format';
import { Diagnostic, RelationDiagram } from './KnowledgeLineage';
import type { Relation, RelationInput, RelationReport, Suggestion, Table } from './knowledgeTypes';

type Pair = { left: string; right: string };
type Props = {
  tables: Table[]; base: string; locked: boolean;
  seed?: Relation; saved: (id: string) => void;
};
const cardinalities = {
  '1:N': '一对多 · 左表键唯一，右表需匹配',
  'N:1': '多对一 · 右表键唯一，左表需匹配',
  '1:1': '一对一 · 双方唯一且互相匹配',
  'N:N': '多对多 · 允许两侧重复，可能放大金额'
};
const fieldOptions = (table: Table) =>
  table.fields.map(f => <option key={f.fieldKey} value={f.fieldKey}>{f.fieldName}</option>);

export function KnowledgeRelations(props: Props): ReactNode {
  const { tables, base } = props;
  if (tables.length < 2) return <div className="card"><EmptyState icon="workflow" title="需要两张不同的表"
    description="请先在当前项目导入至少两份独立资产，再选择关联键与基数。"
    action={<Link className="btn btn-primary btn-md" to={base + '/assets'}>前往数据资产</Link>} /></div>;
  return <Builder {...props} />;
}

function Builder({ tables, base, locked, seed, saved }: Props) {
  const [leftId, setLeftId] = useState(seed?.leftAssetId ?? tables[0]!.id);
  const [rightId, setRightId] = useState(seed?.rightAssetId ?? tables[1]!.id);
  const left = tables.find(t => t.id === leftId) ?? tables[0]!;
  const right = tables.find(t => t.id === rightId && t.id !== left.id) ?? tables.find(t => t.id !== left.id)!;
  const [keys, setKeys] = useState<Pair[]>(() => seed ? seed.leftKeys.map((key, i) => ({
    left: left.fields.some(f => f.fieldKey === key) ? key : '',
    right: right.fields.some(f => f.fieldKey === seed.rightKeys[i]) ? seed.rightKeys[i]! : ''
  })) : [{ left: '', right: '' }]);
  const [cardinality, setCardinality] = useState<RelationInput['cardinality']>(seed?.cardinality ?? '1:N');
  const [date, setDate] = useState(!!seed?.window);
  const [dateLeft, setDateLeft] = useState(seed?.window?.leftKey ?? '');
  const [dateRight, setDateRight] = useState(seed?.window?.rightKey ?? '');
  const [min, setMin] = useState(String(seed?.window?.minDays ?? 0));
  const [max, setMax] = useState(String(seed?.window?.maxDays ?? 30));
  const [bound, setBound] = useState<string[]>([]);
  const [suggestions, setSuggestions] = useState<Suggestion[]>([]);
  const [hintError, setHintError] = useState('');
  const [preview, setPreview] = useState<{ input: RelationInput; report: RelationReport } | null>(null);
  const [busy, setBusy] = useState<'preview' | 'save' | ''>('');
  const [error, setError] = useState('');
  const result = useRef<HTMLElement>(null);
  const signed = [...left.fields, ...right.fields].filter(f => f.status === 'confirmed' && f.confirmed);
  const first = keys[0]!;
  const blocked = locked || !!busy;

  useEffect(() => {
    const controller = new AbortController();
    setSuggestions([]);
    setHintError('');
    const query = new URLSearchParams({ leftAssetId: left.id, rightAssetId: right.id });
    void apiGet<{ items: Suggestion[] }>(base + '/relationships/suggestions?' + query, { signal: controller.signal })
      .then(({ data }) => { if (!controller.signal.aborted) setSuggestions(data.items); })
      .catch(e => { if (!controller.signal.aborted) setHintError(toApiClientError(e).message); });
    return () => controller.abort();
  }, [base, left.id, right.id, left.version, right.version]);

  function clearResult() {
    setPreview(null);
    setError('');
  }
  function changeTable(side: 'left' | 'right', id: string) {
    if (side === 'left') {
      if (right.id === id) setRightId(left.id);
      setLeftId(id);
    } else {
      if (left.id === id) setLeftId(right.id);
      setRightId(id);
    }
    setSuggestions([]); setKeys([{left: '', right: ''}]); setBound([]);
    setDate(false); setDateLeft(''); setDateRight(''); clearResult();
  }
  function updateKey(index: number, next: Pair) {
    setKeys(keys.map((key, i) => index === i ? next : key));
    clearResult();
  }
  async function inspect(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (blocked) return;
    clearResult();
    if (keys.some(key => !key.left || !key.right)) return setError('请补全每组关联键。');
    if (new Set(keys.map(k => k.left)).size !== keys.length || new Set(keys.map(k => k.right)).size !== keys.length) {
      return setError('复合键中，同一侧的字段不能重复。');
    }
    if (date && (!dateLeft || !dateRight || !min || !max || Number(min) > Number(max))) {
      return setError('请选择两侧日期，并确保最小天数不大于最大天数。');
    }
    const input: RelationInput = {
      leftAssetId: left.id, leftVersionId: left.version, leftKeys: keys.map(p => p.left),
      rightAssetId: right.id, rightVersionId: right.version, rightKeys: keys.map(p => p.right),
      cardinality, knowledgeIds: bound,
      ...(date ? { window: { leftKey: dateLeft, rightKey: dateRight, minDays: Number(min), maxDays: Number(max) } } : {})
    };
    setBusy('preview');
    try {
      const response = await apiPost<RelationReport>(base + '/relationships/preview', input, { timeoutMs: 60000 });
      setPreview({ input, report: response.data });
      requestAnimationFrame(() => {
        result.current?.focus({ preventScroll: true });
        if (window.innerWidth < 1060) result.current?.scrollIntoView({ block: 'start' });
      });
    } catch (e) { setError(toApiClientError(e).message); }
    finally { setBusy(''); }
  }
  async function save() {
    if (blocked || !preview) return;
    setBusy('save'); setError('');
    try {
      const { data } = await apiPost<Relation>(base + '/relationships', preview.input, { timeoutMs: 60000 });
      saved(data.id);
    } catch (e) { setError(toApiClientError(e).message); }
    finally { setBusy(''); }
  }
  const chooseTable = (label: string, value: Table, side: 'left' | 'right') =>
    <label className="field"><span className="field-label">{label}</span>
      <select className="input" value={value.id} aria-label={label} onChange={e => changeTable(side, e.target.value)}>
        {tables.map(t => <option key={t.id} value={t.id}>{t.name}</option>)}
      </select>
      <span className="kd-note mono" title={value.version}>版本 {shortenId(value.version, 10)}</span>
    </label>;

  return <div className="kd-builder">
    <section className="card">
      <div className="card-header"><h2>定义关联</h2><span className="kd-note">当前资产版本 · 不写回源表</span></div>
      <form className="card-body" onSubmit={event => void inspect(event)}>
        <fieldset className="kd-stack kd-form" disabled={blocked}>
          {seed && <Alert title="按当前资产重新核验">
            请检查键、时间窗和口径。原关系不会被替换，原有签认也不会自动沿用。
          </Alert>}
          <div className="kd-grid">{chooseTable('左表', left, 'left')}{chooseTable('右表', right, 'right')}</div>
          {!!suggestions.length && <div className="kd-stack kd-tight">
            <span className="kd-note">建议键 · 点击填入首组，仅供参考</span>
            {suggestions.slice(0, 3).map((hint, i) =>
              <button key={i} type="button" className="kd-suggest"
                onClick={() => updateKey(0, { left: hint.leftKey, right: hint.rightKey })}>
                <b>{left.fields.find(f => f.fieldKey === hint.leftKey)?.fieldName ?? hint.leftKey}
                  {' ↔ '}{right.fields.find(f => f.fieldKey === hint.rightKey)?.fieldName ?? hint.rightKey}</b>
                <strong>{hint.score} 分</strong><span className="kd-note">{hint.reason}</span>
              </button>)}
          </div>}
          {hintError && <p className="kd-warning">无法取得建议：{hintError}。可手选字段。</p>}
          <div className="kd-row kd-between"><h3>关联键</h3>
            <Button size="sm" variant="ghost" disabled={keys.length >= 8}
              onClick={() => { setKeys([...keys, { left: '', right: '' }]); clearResult(); }}
              icon={<Icon name="plus" size={13} />}>加一组</Button>
          </div>
          {keys.map((pair, index) => <div className="kd-key" key={index}>
            <select className="input" required value={pair.left} aria-label={'左表关联键 ' + (index + 1)}
              onChange={e => updateKey(index, { ...pair, left: e.target.value })}>
              <option value="">选左表字段</option>{fieldOptions(left)}
            </select>
            <span aria-hidden="true">=</span>
            <select className="input" required value={pair.right} aria-label={'右表关联键 ' + (index + 1)}
              onChange={e => updateKey(index, { ...pair, right: e.target.value })}>
              <option value="">选右表字段</option>{fieldOptions(right)}
            </select>
            {keys.length > 1 && <Button variant="ghost" size="sm" aria-label={'删除第 ' + (index + 1) + ' 组键'}
              onClick={() => { setKeys(keys.filter((_, i) => i !== index)); clearResult(); }} icon={<Icon name="close" />} />}
          </div>)}
          <label className="field"><span className="field-label">声明基数</span>
            <select className="input" value={cardinality} onChange={e => { setCardinality(e.target.value as RelationInput['cardinality']); clearResult(); }}>
              {Object.entries(cardinalities).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
            </select>
          </label>
          <label className="kd-check"><input type="checkbox" checked={date} onChange={e => { setDate(e.target.checked); clearResult(); }} />
            启用日期窗口 <span className="kd-note">右表日期 − 左表日期</span>
          </label>
          {date && <div className="kd-grid">
            <select className="input" required aria-label="左表日期" value={dateLeft} onChange={e => { setDateLeft(e.target.value); clearResult(); }}>
              <option value="">左表日期</option>{fieldOptions(left)}
            </select>
            <select className="input" required aria-label="右表日期" value={dateRight} onChange={e => { setDateRight(e.target.value); clearResult(); }}>
              <option value="">右表日期</option>{fieldOptions(right)}
            </select>
            <label className="field"><span className="field-label">最小天数（含）</span>
              <input className="input" type="number" min={-36525} max={36525} step={1} required
                value={min} onChange={e => { setMin(e.target.value); clearResult(); }} /></label>
            <label className="field"><span className="field-label">最大天数（含）</span>
              <input className="input" type="number" min={-36525} max={36525} step={1} required
                value={max} onChange={e => { setMax(e.target.value); clearResult(); }} /></label>
            <span className="kd-note">日期格式 YYYY-MM-DD</span>
          </div>}
          <details className="kd-divider" open={!!seed?.knowledgeIds?.length || undefined}>
            <summary>绑定签认口径 · 已选 {bound.length} 项</summary>
            <p className="kd-note kd-history">只显示当前两张表的已签认字段，最多 32 项。口径变更后对应关系需重新核验。</p>
            {signed.length === 0 && <p className="kd-note">暂无可绑定口径，请先在字段字典签认。</p>}
            {signed.map(f => {
              const id = f.confirmed!.id;
              return <label className="kd-check" key={id}>
                <input type="checkbox" checked={bound.includes(id)} disabled={bound.length >= 32 && !bound.includes(id)}
                  onChange={e => { setBound(e.target.checked ? [...bound, id] : bound.filter(v => v !== id)); clearResult(); }} />
                <span>{f.assetName} · {f.fieldName}：{f.confirmed!.definition}{f.confirmed!.unit ? '（' + f.confirmed!.unit + '）' : ''}</span>
              </label>;
            })}
          </details>
          {error && !preview && <Alert title={error} tone="danger" />}
          <Button type="submit" variant="primary" disabled={blocked || !first.left || !first.right}
            icon={<Icon name="workflow" />}>{busy === 'preview' ? '核验中…' : '运行核验'}</Button>
        </fieldset>
      </form>
    </section>
    <section className="card kd-preview" aria-label="核验结果" tabIndex={-1} ref={result}>
      <div className="card-header"><h2>核验结果</h2><span className="kd-note">保存后仍需签认</span></div>
      <div className="card-body kd-stack">
        {preview ? <>
          <RelationDiagram input={preview.input} tables={tables} />
          <Diagnostic report={preview.report} />
          {error && <Alert title={error} tone="danger" />}
          {preview.report.blocked && <p className="kd-warning">只能保存为待排查的候选，无法签认。</p>}
          <Button variant="primary" onClick={() => void save()} disabled={blocked}>{busy === 'save' ? '保存中…' : '保存关系候选'}</Button>
        </> : <EmptyState icon="workflow" title={busy === 'preview' ? '正在核验…' : '等待核验'}
          description="根据所选字段检查重键、空键和未匹配记录。修改条件后，旧预览自动失效。" />}
      </div>
    </section>
  </div>;
}
