import { AppError } from '../../errors.js';
import { JOIN_LIMITS, readJoinRequest } from './request.js';
import type { Relation } from '../relationships/service.js';
import type { ChainPlan, Lane, Slot } from './chain-worker.js';

type Ref = {side:Lane; key:string};
export type ChainRequest = {
  relationshipIds:[string,string]; joinType:'LEFT'|'INNER'; columns?:Ref[]; amount?:Ref; limit:number;
};
function invalid(path: string, message: string): never {
  throw new AppError(400, 'VALIDATION_FAILED', message, {details:[{path, message}]});
}

function object(input: unknown, path: string, allowed: string[]): Record<string,unknown> {
  if (!input || typeof input !== 'object' || Array.isArray(input) || Buffer.isBuffer(input) ||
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
  if ((o.side !== 'left' && o.side !== 'right' && o.side !== 'middle') || !safeText(o.key) || !o.key) {
    invalid(path, '请选择左表、中表或右表的稳定字段键');
  }
  return {side:o.side, key:o.key};
}


export function readChainRequest(body:unknown):ChainRequest {
  const b = object(body,'$',['relationshipIds','joinType','columns','amount','limit']);
  const ids = b.relationshipIds;
  if (!Array.isArray(ids) || ids.length !== 2 || ids[0] === ids[1]) {
    invalid('relationshipIds','请选择两个不同的已签认关系，按左表 → 中表 → 右表排列');
  }
  const parse = (relationshipId:unknown) => readJoinRequest({relationshipId,joinType:b.joinType,limit:b.limit});
  const first = parse(ids[0]), second = parse(ids[1]);
  const request:ChainRequest = {
    relationshipIds:[first.relationshipId,second.relationshipId], joinType:first.joinType, limit:first.limit
  };
  if (b.amount !== undefined) request.amount = field(object(b.amount,'amount',['side','key']),'amount');
  if (b.columns !== undefined) {
    if (!Array.isArray(b.columns) || !b.columns.length || b.columns.length > JOIN_LIMITS.columns) {
      invalid('columns','请选择 1 至 20 个输出字段');
    }
    request.columns = b.columns.map(v => field(object(v,'columns',['side','key']),'columns'));
    if (new Set(request.columns.map(c => c.side + '.' + c.key)).size !== request.columns.length) {
      invalid('columns','同一侧的输出字段不能重复');
    }
  }
  return request;
}

export function planChain(req:ChainRequest, first:Relation, second:Relation, catalog:Record<Lane,string[]>) {
  const fields:Record<Lane,string[]> = {left:[],middle:[],right:[]};
  const defaultFields = (side:Lane) => catalog[side].slice(0,4).map(key => ({side,key}));
  const refs = req.columns ?? [...defaultFields('left'),...defaultFields('middle'),...defaultFields('right')];
  function slot({side,key}:Ref):Slot {
    if (!catalog[side].includes(key)) invalid('key','字段不属于所选三表的当前版本');
    const i = fields[side].indexOf(key);
    return {side,index:i < 0 ? fields[side].push(key)-1 : i};
  }
  function keys(relation:Relation,a:Lane,b:Lane) {
    if (relation.window) invalid('relationshipIds','三表试算暂不支持日期窗，请使用双表核对');
    if (relation.leftKeys.length !== relation.rightKeys.length || !relation.leftKeys.length ||
        relation.leftKeys.length > 8) invalid('relationshipIds','签认复合键不完整');
    return relation.leftKeys.map((key,i) => ({
      a:slot({side:a,key}).index, b:slot({side:b,key:relation.rightKeys[i]!}).index
    }));
  }
  const plan:ChainPlan = {
    first:keys(first,'left','middle'), second:keys(second,'middle','right'),
    joinType:req.joinType, limit:req.limit, columns:refs.map(slot)
  };
  if (req.amount) plan.amount = slot(req.amount);
  return {plan,fields,columns:refs.map(c => c.side + '.' + c.key)};
}
