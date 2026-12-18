import { useState, type FormEvent, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { Badge, type BadgeTone } from '../components/ui/Badge';
import { Button } from '../components/ui/Button';
import { Alert } from '../components/ui/Alert';
import { EmptyState } from '../components/ui/EmptyState';
import { Modal } from '../components/ui/Modal';
import { TextField } from '../components/ui/TextField';
import { Icon } from '../components/Icon';
import { apiPost, toApiClientError } from '../lib/api';
import { formatDateTime, shortenId } from '../lib/format';
import { fieldId, type Candidate, type Dictionary, type Field, type Table } from './knowledgeTypes';

interface Props {
  base: string;
  dictionary: Dictionary;
  tables: Table[];
  locked: boolean;
  refresh: (message?: string) => void;
  openLineage: (id: string) => void;
}

const states: Record<Field['status'], { label: string; tone: BadgeTone }> = {
  confirmed: { label: '已签认', tone: 'accent' },
  missing: { label: '未定义', tone: 'neutral' },
  candidate: { label: '待签认', tone: 'warning' },
  conflict: { label: '有冲突', tone: 'danger' }
};

function FieldStatus({ status }: { status: Field['status'] }) {
  return <Badge tone={states[status].tone}>{states[status].label}</Badge>;
}

function EditDefinition({ field, target, base, close, refresh }: {
  field: Field; target: Candidate | 'new'; base: string; close: () => void; refresh: Props['refresh'];
}) {
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [conflict, setConflict] = useState(false);
  const isNew = target === 'new';

  async function submit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (saving || conflict) return;
    const data = new FormData(event.currentTarget);
    const value = (key: string) => String(data.get(key) ?? '').trim();
    if (isNew ? !value('definition') || !value('sourceRef') : !value('reason')) {
      setError(isNew ? '请填写释义与来源。' : '请填写签认理由。');
      return;
    }
    const input = isNew
      ? { definition: value('definition'), sourceRef: value('sourceRef'), ...(value('unit') ? { unit: value('unit') } : {}) }
      : { candidateId: target.id, reason: value('reason') };
    setSaving(true);
    setError('');
    try {
      const { data: updated } = await apiPost<Field>(base + '/knowledge/' + (isNew ? 'candidates' : 'decisions'), {
        assetId: field.assetId, assetVersionId: field.assetVersionId, fieldKey: field.fieldKey,
        expectedRevision: field.revision, ...input
      });
      close();
      refresh(isNew ? (updated.status === 'conflict' ? '已保留两种定义，请核实并签认。' : '候选释义已保存，尚未生效。')
        : '已签认 ' + field.fieldName + '，请检查受影响的关联。');
    } catch (reason) {
      const failure = toApiClientError(reason);
      setError(failure.message);
      setConflict(failure.httpStatus === 409);
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal open title={isNew ? '新增候选释义' : '签认字段口径'} busy={saving} onClose={close}
      description={field.assetName + ' · ' + field.fieldName + ' · 修订 ' + field.revision}
      footer={<>
        <Button variant="ghost" disabled={saving} onClick={close}>取消</Button>
        {conflict ? <Button variant="primary" onClick={() => { close(); refresh(); }}>重新读取</Button> :
          <Button variant="primary" type="submit" form="kd-decision" disabled={saving}>
            {saving ? '提交中…' : isNew ? '保存候选' : '确认签认'}
          </Button>}
      </>}>
      <form id="kd-decision" className="kd-stack" onSubmit={event => void submit(event)}>
        {isNew ? <>
          <label className="field"><span className="field-label">字段释义</span>
            <textarea className="input kd-input-area" data-initial-focus name="definition" required
              maxLength={2000} placeholder="例如：合同含税总金额" />
          </label>
          <TextField label="计量单位（可选）" name="unit" maxLength={60} placeholder="如元、万元" />
          <TextField label="来源引用" name="sourceRef" maxLength={500} required placeholder="如《合同字典》第 3 页 · 2026-06" />
          <p className="kd-note">请保留原文依据。新增解释需要人工签认；有分歧时，原口径暂停使用。</p>
        </> : <>
          <div className="kd-quote">
            <strong>{target.definition}</strong>
            <div>单位：{target.unit || '未指定'}</div>
            <div>来源：{target.sourceRef}</div>
          </div>
          <TextField label="签认理由" name="reason" required data-initial-focus maxLength={1000}
            placeholder="写明采用这份定义的依据" />
          <p className="kd-note">签认只更新当前项目和资产版本的字段口径，不修改原始数据。</p>
        </>}
        {field.impact.length > 0 && <Alert tone="warning" title={'相关依赖 ' + field.impact.length + ' 项'}>
          变更后请复核：{field.impact.map(item => item.name).join('、')}
        </Alert>}
        {error && <Alert title={error} tone="danger" />}
      </form>
    </Modal>
  );
}

function FieldPane({ field, base, locked, refresh, openLineage }: Pick<Props, 'base' | 'locked' | 'refresh' | 'openLineage'> & { field: Field }) {
  const [target, setTarget] = useState<Candidate | 'new' | null>(null);
  const addButton = <Button variant="primary" icon={<Icon name="plus" />} disabled={locked}
    onClick={() => setTarget('new')}>新增候选</Button>;
  return (
    <section className="card" aria-label="字段口径">
      <div className="card-header">
        <div className="kd-stack kd-tight">
          <div className="kd-row"><h2>{field.fieldName}</h2><FieldStatus status={field.status} /></div>
          <p className="kd-note"><Link className="kd-link" to={base + '/assets/' + field.assetId}>{field.assetName}</Link>
            {' · '}<span title={field.assetVersionId}>资产版本 {shortenId(field.assetVersionId)}</span> · 修订 {field.revision}</p>
        </div>
        {addButton}
      </div>
      <div className="card-body kd-stack">
        {field.status === 'conflict' && <Alert tone="warning" title="候选口径不一致">
          请核实各自的单位、定义和来源。签认前该字段不作为正式口径。
        </Alert>}
        {!field.candidates.length ? <EmptyState icon="book" title="还没有字段释义"
          description="添加数据字典或业务文档中的原文和来源，再由项目负责人签认。" /> :
          <div className="kd-compare" aria-label="候选释义对比">
            {[...field.candidates].sort((a, b) => b.revision - a.revision).map(c => {
              const adopted = field.status === 'confirmed' && c.id === field.confirmed?.id;
              return <article key={c.id} className={'kd-candidate' + (adopted ? ' is-signed' : '')}>
                <div className="kd-row kd-between">
                  <span className="kd-note">候选 · r{c.revision}</span>
                  <Badge tone={c.unit ? 'info' : 'neutral'}>{c.unit || '无单位'}</Badge>
                </div>
                <p className="kd-definition">{c.definition}</p>
                <div className="kd-note">来源：{c.sourceRef}</div>
                <div className="kd-row kd-between kd-bottom">
                  <span className="kd-note">{formatDateTime(c.createdAt)}</span>
                  {adopted ? <Badge tone="accent" dot>当前口径</Badge> :
                    <Button size="sm" disabled={locked} aria-label={'签认候选 r' + c.revision + ' ' + (c.unit || c.definition)}
                      onClick={() => setTarget(c)}>签认此项</Button>}
                </div>
              </article>;
            })}
          </div>}
        <div className="kd-divider kd-stack">
          <div className="kd-row kd-between">
            <h3>变更影响 <span className="kd-note">{field.impact.length} 项关系</span></h3>
            <Link className="kd-link" to={base+'/knowledge?'+new URLSearchParams({view:'impact',assetId:field.assetId,
              versionId:field.assetVersionId,fieldKey:field.fieldKey})}>查看被哪些指标使用</Link>
          </div>
          {field.impact.map(impact => <button className="kd-impact" key={impact.id}
            onClick={() => openLineage(impact.id)}>
            <span>{impact.name}</span>
            <Badge tone={impact.stale ? 'warning' : 'accent'}>{impact.stale ? '需重新核验' : '已引用'}</Badge>
            <Icon name="chevronRight" />
          </button>)}
          {!field.impact.length && <p className="kd-note">尚无关系绑定此字段的口径。</p>}
        </div>
        {!!field.suggestions?.length && <details className="kd-divider">
          <summary>项目内同名参考 · {field.suggestions.length} 项</summary>
          <p className="kd-note kd-history">同名不代表同义，需核实来源后手动录入、签认。</p>
          {field.suggestions.map((item, index) => <div className="kd-history kd-quote" key={index}>
            <strong>{item.assetName} · {item.score} 分</strong>
            <p>{item.definition} {item.unit}</p>
            <p className="kd-note">{item.basis.join(' · ')} · 来源：{item.sourceRef}</p>
          </div>)}
        </details>}
        {!!field.decisions.length && <details className="kd-divider">
          <summary>签认记录 · {field.decisions.length}</summary>
          {[...field.decisions].sort((a,b) => b.revision - a.revision).map(decision => {
            const c = field.candidates.find(item => item.id === decision.candidateId);
            return <div key={decision.id} className="kd-history">
              <div className="kd-note">{formatDateTime(decision.createdAt)} · {decision.actorId} · 修订 {decision.revision}</div>
              <strong>{c?.definition ?? '历史候选'}{c?.unit ? '（' + c.unit + '）' : ''}</strong>
              <p>{decision.reason}</p>
            </div>;
          })}
        </details>}
      </div>
      {target && <EditDefinition field={field} target={target} base={base} close={() => setTarget(null)} refresh={refresh} />}
    </section>
  );
}

export function KnowledgeDictionary({ dictionary, tables, base, locked, refresh, openLineage }: Props): ReactNode {
  const [table, setTable] = useState('');
  const [query, setQuery] = useState('');
  const [status, setStatus] = useState('');
  const [pick, setPick] = useState('');
  const [limit, setLimit] = useState(60);
  const { items, coverage: counts } = dictionary;
  const term = query.trim().toLocaleLowerCase();
  const visible = items.filter(f => (!table || f.assetId === table) && (!status || f.status === status) &&
    (!term || [f.assetName, f.fieldName, f.fieldKey, ...f.candidates.flatMap(c => [c.definition, c.unit, c.sourceRef])]
      .some(value => value?.toLocaleLowerCase().includes(term))));
  const selected = visible.find(item => fieldId(item) === pick) ?? visible[0];
  const ratio = counts.total ? Math.round(counts.confirmed * 1000 / counts.total) / 10 : 0;

  return <div className="kd-stack">
    <section className="card kd-summary" aria-label="项目字典覆盖率">
      <div className="kd-coverage">
        <span className="kd-note">项目签认覆盖率</span>
        <strong>{ratio}%</strong>
        <progress value={counts.confirmed} max={counts.total || 1} aria-label="已签认字段占比" />
        <span className="kd-note">{counts.confirmed} / {counts.total} 字段</span>
      </div>
      <div className="kd-counts" role="group" aria-label="核对状态">
        {(['missing', 'candidate', 'conflict', 'confirmed'] as const).map(key =>
          <button key={key} className="kd-count" aria-pressed={status === key}
            onClick={() => { setStatus(status === key ? '' : key); setLimit(60); }}>
            <span>{states[key].label}</span><strong className={key === 'conflict' && counts.conflict ? 'kd-warning' : ''}>{counts[key]}</strong>
          </button>)}
      </div>
    </section>
    <div className="kd-columns">
      <section className="card" aria-label="字段目录">
        <div className="card-body kd-stack">
          <div className="kd-row kd-between"><h2>字段目录</h2><span className="kd-note" role="status">{visible.length} 个字段</span></div>
          <select className="input" aria-label="筛选资产" value={table} onChange={event => { setTable(event.target.value); setLimit(60); }}>
            <option value="">全部资产</option>
            {tables.map(t => <option key={t.id} value={t.id}>{t.name}</option>)}
          </select>
          <input className="input" type="search" placeholder="搜字段、定义、单位、来源" aria-label="搜索字典"
            value={query} onChange={event => { setQuery(event.target.value); setLimit(60); }} />
          {(query || table || status) && <div className="kd-row kd-between">
            <span className="kd-note">{status ? states[status as Field['status']].label : '已筛选'}</span>
            <Button variant="ghost" size="sm" onClick={() => { setStatus(''); setTable(''); setQuery(''); setLimit(60); }}>清空筛选</Button>
          </div>}
        </div>
        <div className="kd-field-list">
          {visible.slice(0, limit).map(f => <button key={fieldId(f)} type="button" className="kd-field-item"
            aria-pressed={f === selected} onClick={() => setPick(fieldId(f))}>
            <span><b>{f.fieldName}</b><span className="kd-note">{f.assetName}</span></span>
            <FieldStatus status={f.status} />
          </button>)}
          {visible.length > limit && <Button variant="ghost" onClick={() => setLimit(limit + 60)}>加载更多字段</Button>}
        </div>
      </section>
      {selected ? <FieldPane key={fieldId(selected)} field={selected} base={base} locked={locked} refresh={refresh}
        openLineage={openLineage} /> : <div className="card"><EmptyState icon="search"
          title="没有匹配的字段" description="换个关键词，或清空当前筛选条件。" /></div>}
    </div>
  </div>;
}
