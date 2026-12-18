import { useLayoutEffect, useRef, useState } from 'react';
import { Button } from '../components/ui/Button';
import { Icon } from '../components/Icon';
import { RowSource, displayValue, type SourceLine } from './SqlPilotShared';
import { PilotDownload } from './PilotDownload';
import { SqlTokens } from './SqlCodeEditor';
import {
  aliases, count, nameFor, sideNames, sidesOf, type JoinRequest, type JoinResult, type Tables, type Side
} from './MultiPilotModel';
import type { Relation } from './knowledgeTypes';

interface ResultProps {
  projectId: string;
  tables: Tables;
  relation: Relation;
  next?: Relation;
  input: JoinRequest;
  result: JoinResult;
}

function Diagnostics({tables, input, result}:Pick<ResultProps,'tables'|'input'|'result'>) {
  const d = result.diagnostics;
  const amount = d.amount;
  const side = input.amount?.side;
  const chain = !!tables.middle;
  const repeat = !!(d.leftRepeated || d.middleRepeated || d.rightRepeated);
  const compare = side && (side === 'left' ? d.leftRepeated : side === 'middle' ? d.middleRepeated : d.rightRepeated);
  const note = [
    d.leftRepeated ? '左表 ' + count(d.leftRepeated) + ' 行' : '',
    d.middleRepeated ? '中表 ' + count(d.middleRepeated) + ' 行' : '',
    d.rightRepeated ? '右表 ' + count(d.rightRepeated) + ' 行' : ''
  ].filter(Boolean).join('、');
  return <div className="mp-checks" data-testid="mp-checks">
    <div className="mp-counts">
      {chain ? <>
        <span>左 / 中 / 右表 <b>{count(d.leftRows)} / {count(d.middleRows!)} / {count(d.rightRows)}</b> 行</span>
        <Icon name="arrowRight" size={14} />
        <span>第一段 <b>{count(d.firstJoinRows!)}</b> 行</span>
        <Icon name="arrowRight" size={14} />
        <span>第二段 <b>{count(d.joinRows)}</b> 行</span>
        <span>未进入结果 {count(d.leftDropped!)} / {count(d.middleDropped!)} / {count(d.rightDropped!)} 行</span>
      </> : <>
        <span>左表 <b>{count(d.leftRows)}</b> 行 · 未匹配 {count(d.leftUnmatched!)}</span>
        <span>右表 <b>{count(d.rightRows)}</b> 行 · 未匹配 {count(d.rightUnmatched!)}</span>
        <Icon name="arrowRight" size={14} />
        <span>关联后 <b>{count(d.joinRows)}</b> 行</span>
        <Icon name="arrowRight" size={14} />
        <span>筛选后 <b>{count(result.totalRows)}</b> 行</span>
      </>}
    </div>
    {amount && input.amount && <div>
      <div className="mp-caption">
        <strong>{sideNames[input.amount.side]} · {nameFor(tables,input.amount)}</strong>
        <span>按当前版本已读记录核算，不受预览上限影响</span>
      </div>
      <dl className="mp-measures">
        <div><dt>来源合计</dt><dd>{amount.input}</dd></div>
        <div className={compare ? 'mp-duplicate' : ''}><dt>{chain ? '两段关联后' : '关联后 · 筛选前'}</dt><dd>{amount.joined}</dd></div>
        <div><dt>{chain ? '重复计入' : '筛选后 · 按明细'}</dt><dd>{chain ? amount.extra : amount.filtered}</dd></div>
        <div><dt>{chain ? '每源行只计一次' : '筛选后 · 每源行一次'}</dt><dd>{amount.uniqueFiltered}</dd></div>
      </dl>
    </div>}
    <div className={'mp-insight' + (repeat ? ' is-risk' : '')}>
      <Icon name={repeat ? 'alert' : 'info'} size={16} />
      <div>
        <p>{repeat ? note + '在关联后被多次匹配。' : '关联后没有源行重复出现。'}
          {amount && <>{!chain && '筛选前，'}所选字段重复计入 <strong>{amount.extra}</strong>，未进入关联的金额为 <strong>{amount.dropped}</strong>。</>}
        </p>
        {repeat && <p>{amount
          ? '按源行去重只用于对照，不等于业务口径。请先按业务键汇总明细再关联，不要按金额值去重。'
          : '直接累计重复行会放大汇总值。可选择金额字段后重算，或先按业务键汇总明细。'}</p>}
      </div>
    </div>
  </div>;
}

function Evidence({result, input, relation, next, tables}:Omit<ResultProps,'projectId'>) {
  return <details className="sp-note mp-proof">
    <summary>查看执行 SQL、绑定参数与血缘</summary>
    <p>以下为本次执行的受控语句，使用引擎内部表名与字段编号，不是可直接粘贴到外部数据库的脚本。</p>
    <pre data-testid="mp-sql"><SqlTokens sql={result.sql} /></pre>
    <dl className="sp-record">
      <div><dt>绑定参数</dt><dd>{JSON.stringify(result.params)}</dd></div>
      <div><dt>签认关系</dt><dd>{relation.id} · {relation.reason}</dd></div>
      {next && <div><dt>第二段签认</dt><dd>{next.id} · {next.reason}</dd></div>}
      <div><dt>执行编号</dt><dd>{result.executionId}</dd></div>
      <div><dt>试算指纹</dt><dd>{result.fingerprint}</dd></div>
      <div><dt>结果映射</dt><dd>{input.columns.map((c,i) =>
        'v' + i + ' = ' + sideNames[c.side] + '.' + nameFor(tables,c)).join(' · ')}</dd></div>
      {sidesOf(tables).map(side => {
        const src = result.source[side]!;
        return <div key={side}><dt>{sideNames[side]} · {tables[side]!.name}</dt>
          <dd>{[
            '版本 ' + src.versionId,
            '内容 ' + src.contentHash,
            '结构 ' + src.schemaHash,
            '坐标 ' + src.coordinateHash,
            src.fields.map((key, i) => (aliases[side].toLowerCase() + '.c') + i + ' = ' + key).join(' · ')
          ].join('\n')}</dd></div>;
      })}
    </dl>
  </details>;
}

const perPage = 25;
export function MultiPilotResults(props:ResultProps) {
  const {result, input, tables, relation, next, projectId} = props;
  const sides = sidesOf(tables);
  const [source, setSource] = useState<{side:Side;line:SourceLine} | null>(null);
  const [page, setPage] = useState(0);
  const anchor = useRef<HTMLElement>(null);
  const top = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = anchor.current;
    if (!el) return;
    const floor = el.closest('.workspace-scroll')?.getBoundingClientRect().bottom ?? window.innerHeight;
    if (el.getBoundingClientRect().top > floor - 218) el.scrollIntoView({block:'start'});
  }, []);
  const first = page * perPage;
  const total = result.rows.length;
  function go(next: number) {
    setPage(next);
    top.current?.scrollTo(0,0);
    top.current?.focus({preventScroll:true});
    top.current?.scrollIntoView({block:'nearest'});
  }
  const snapshot = {
    projectId, input, result,
    relationship: {
      id:relation.id, label:relation.label, reason:relation.reason, cardinality:relation.cardinality,
      leftKeys:relation.leftKeys, rightKeys:relation.rightKeys, window:relation.window,
      knowledgeIds:relation.knowledgeIds
    },
    ...(next && { secondRelationship: {
      id:next.id, label:next.label, reason:next.reason, cardinality:next.cardinality,
      leftKeys:next.leftKeys, rightKeys:next.rightKeys, knowledgeIds:next.knowledgeIds
    } }),
    sources: sides.map(side => ({
      side, name:tables[side]!.name, completeness:tables[side]!.completeness,
      versionNumber:tables[side]!.activeVersion!.version.versionNumber
    }))
  };
  return <section ref={anchor} className="panel sp-results mp-results" data-testid="mp-results" aria-label="关联结果">
    <div className="sp-bar">
      <h2 className="panel-title">关联结果</h2>
      <div className="sp-actions">
        <span className="sp-muted" role="status">返回 {total} / {count(result.totalRows)} 行 · {result.elapsedMs} ms</span>
        <PilotDownload kind={next ? '三表' : '双表'} executionId={result.executionId} truncated={result.truncated}
          rows={result.rows} columns={result.columns} evidence={snapshot} />
      </div>
    </div>
    <Diagnostics {...props} />
    {result.truncated && <p className="mp-limited">仅预览前 {total} 行，共匹配 {count(result.totalRows)} 行。导出也只包含已返回的预览。</p>}
    {!total ? <p className="sp-muted">没有符合条件的记录。请检查筛选字段、空值和前导零。</p> :
      <div className="sp-table data-table-wrap" ref={top} role="region" aria-label="关联明细" tabIndex={0}>
        <table className="data-table">
          <thead><tr>
            <th scope="col">分片 / 源行</th>
            {result.columns.map((column,i) => <th scope="col" key={column}>
              {nameFor(tables,input.columns[i]!)}<code>{sideNames[input.columns[i]!.side]} · {input.columns[i]!.key}</code>
            </th>)}
          </tr></thead>
          <tbody>{result.rows.slice(first,first+perPage).map((row,i) => {
            const pair = result.lineage[first+i]!;
            return <tr key={first+i}>
              <td>{sides.map(side => {
                const line = pair[side];
                return line ? <button type="button" className="sp-link" key={side}
                  aria-label={'查看' + sideNames[side] + '分片 ' + line.part + ' 第 ' + line.row + ' 行'}
                  onClick={() => setSource({side,line})}>
                  {sideNames[side][0]} {line.part} / {line.row}
                </button> : <span className="mp-empty sp-muted" key={side}>{sideNames[side]}未匹配</span>;
              })}</td>
              {row.map((value,j) => <td key={j}>{displayValue(value)}</td>)}
            </tr>;
          })}</tbody>
        </table>
      </div>}
    {total > perPage && <div className="sp-bar">
      <span>{first+1}–{Math.min(total,first+perPage)} / {total}</span>
      <div className="sp-actions">
        <Button size="sm" disabled={!page} onClick={() => go(page-1)}>上一页</Button>
        <Button size="sm" disabled={first+perPage>=total} onClick={() => go(page+1)}>下一页</Button>
      </div>
    </div>}
    <Evidence {...props} />
    {source && <RowSource asset={tables[source.side]!} line={source.line} close={() => setSource(null)} />}
  </section>;
}
