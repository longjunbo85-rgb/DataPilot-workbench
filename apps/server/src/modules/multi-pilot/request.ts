import { AppError } from '../../errors.js';
import type { Relation } from '../relationships/service.js';
import type { Side } from '../relationships/diagnostics.js';
import type { JoinPlan, Operator, Slot } from './worker.js';

export const JOIN_LIMITS = Object.freeze({
  sourceRows: 5_000, sourceBytes: 4 * 1024 * 1024, joinRows: 50_000,
  columns: 20, paramChars: 512, resultRows: 200, resultBytes: 1_048_576,
  timeoutMs: 5_000, concurrent: 2, decimalDigits: 38, decimalScale: 18
});

type Ref = {side: Side; key: string};
export type JoinRequest = {
  relationshipId: string;
  joinType: 'INNER' | 'LEFT';
  columns?: Ref[];
  filter?: Ref & {op: Operator; value?: string};
  amount?: Ref;
  limit: number;
};
function invalid(path: string, message: string): never {
  throw new AppError(400, 'VALIDATION_FAILED', message, {details:[{path, message}]});
}

function object(input: unknown, path: string, allowed: string[]): Record<string,unknown> {
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
      Object.keys(input).some(k => !allowed.includes(k))) {
    invalid(path, '仅接受受控选项，不接受原始 SQL、表达式或外部数据源');
  }
  return input as Record<string, unknown>;
}
function safeText(s: unknown): s is string {
  return typeof s === 'string' && s.length <= JOIN_LIMITS.paramChars && !s.includes('\0') &&
    Buffer.from(s, 'utf8').toString('utf8') === s;
}
function field(o: Record<string,unknown>, path: string): Ref {
  if ((o.side !== 'left' && o.side !== 'right') || !safeText(o.key) || !o.key) {
    invalid(path, '请选择左表或右表的稳定字段键');
  }
  return {side:o.side, key:o.key};
}

// The host coerces query params. Never coerce identifiers, limits or comparison values in JSON.
export function readJoinRequest(input: unknown): JoinRequest {
  const b = object(input, '$', ['relationshipId','joinType','columns','filter','amount','limit']);
  const { relationshipId, joinType, limit = 50 } = b;
  if (typeof relationshipId !== 'string' || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(relationshipId)) {
    invalid('relationshipId', '请先选择已签认的关联');
  }
  if (joinType !== 'LEFT' && joinType !== 'INNER') invalid('joinType', '仅支持 LEFT 或 INNER 关联');
  if (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1 || limit > JOIN_LIMITS.resultRows) {
    invalid('limit', '预览行数必须是 1 至 200 的整数');
  }
  const request: JoinRequest = {relationshipId, joinType, limit};
  if (b.columns !== undefined) {
    if (!Array.isArray(b.columns) || !b.columns.length || b.columns.length > JOIN_LIMITS.columns) {
      invalid('columns','请选择 1 至 20 个输出字段');
    }
    request.columns = b.columns.map((raw, index) => {
      const path = 'columns[' + index + ']';
      return field(object(raw, path, ['side','key']), path);
    });
    if (new Set(request.columns.map(ref => ref.side + '.' + ref.key)).size !== request.columns.length) {
      invalid('columns','同一侧的输出字段不能重复');
    }
  }
  if (b.filter !== undefined) {
    const f = object(b.filter, 'filter', ['side','key','op','value']);
    const ref = field(f, 'filter');
    const {op, value} = f;
    if (op === '=' || op === '<>') {
      if (!safeText(value)) invalid('filter.value', '比较值必须为不超过 512 字的文本');
      request.filter = {...ref, op, value};
    } else if (op === 'IS NULL' || op === 'IS NOT NULL') {
      if (Object.hasOwn(f, 'value')) invalid('filter.value','判空不接受额外参数');
      request.filter = {...ref, op};
    } else invalid('filter.op','仅支持 =、<>、IS NULL 或 IS NOT NULL');
  }
  if (b.amount !== undefined) {
    request.amount = field(object(b.amount, 'amount', ['side','key']), 'amount');
  }
  return request;
}

// Only side tags and checked integer slots reach the worker, never asset names or SQL snippets.
export function planJoin(req: JoinRequest, relation: Relation, catalog: Record<Side,string[]>) {
  const fields: Record<Side,string[]> = {left:[], right:[]};
  const defaults = (side: Side): Ref[] => catalog[side].slice(0, 5).map(key => ({side, key}));
  const columns = req.columns ?? [...defaults('left'), ...defaults('right')];
  function slot({side, key}: Ref): Slot {
    if (!catalog[side].includes(key)) invalid('key', '字段不属于所选关联的当前版本');
    const found = fields[side].indexOf(key);
    return {side, index: found < 0 ? fields[side].push(key) - 1 : found};
  }
  const {window, leftKeys, rightKeys} = relation;
  if (!leftKeys.length || leftKeys.length > 8 || leftKeys.length !== rightKeys.length) {
    throw new AppError(409, 'CONFLICT', '签认的复合键已失效，请重新核对');
  }
  const plan: JoinPlan = {
    joinType:req.joinType, limit:req.limit,
    keys:leftKeys.map((key, i) => ({
      left:slot({side:'left', key}).index, right:slot({side:'right', key:rightKeys[i]!}).index
    })),
    columns:columns.map(slot)
  };
  if (window) plan.window = {
    left:slot({side:'left', key:window.leftKey}).index, right:slot({side:'right', key:window.rightKey}).index,
    minDays:window.minDays, maxDays:window.maxDays
  };
  if (req.filter) plan.filter = {...slot(req.filter), op:req.filter.op, value:req.filter.value};
  if (req.amount) plan.amount = slot(req.amount);
  return {fields, plan, columns:columns.map(c => c.side + '.' + c.key)};
}
