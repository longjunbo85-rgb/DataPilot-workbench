import { AppError } from '../../errors.js';

export const PILOT_LIMITS = Object.freeze({
  sqlChars: 4096, sourceRows: 5000, sourceBytes: 4 * 1024 * 1024,
  fields: 32, predicates: 8, paramChars: 512, resultRows: 200,
  resultBytes: 1024 * 1024, timeoutMs: 5000, concurrent: 2
});

export interface PilotRequest {
  assetId: string;
  assetVersionId: string;
  sql: string;
  params: string[];
}

export interface Plan {
  columns: number[];
  filters: Array<{ col: number; op: '=' | '<>' | 'IS NULL' | 'IS NOT NULL' }>;
  order: { col: number; descending: boolean } | null;
  limit: number;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
function reject(path: string, message: string): never {
  throw new AppError(400, 'VALIDATION_FAILED', message, { details: [{path, message}] });
}

/** Manual checks deliberately avoid JSON schema coercing numeric IDs/parameters to text. */
export function pilotRequest(input: unknown): PilotRequest {
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
      Object.keys(input).some(key => !['assetId','assetVersionId','sql','params'].includes(key))) {
    reject('$', '仅接受资产、活动版本、查询及文本参数');
  }
  const {assetId, assetVersionId, sql, params = []} = input as Record<string, unknown>;
  if (typeof assetId !== 'string' || !UUID.test(assetId)) reject('assetId','请选择当前项目的资产');
  if (typeof assetVersionId !== 'string' || !UUID.test(assetVersionId)) reject('assetVersionId','请选择活动版本');
  if (typeof sql !== 'string' || !sql.trim() || sql.length > PILOT_LIMITS.sqlChars) {
    reject('sql','请输入 1 至 4096 字的只读查询');
  }
  if (!Array.isArray(params) || params.length > PILOT_LIMITS.predicates ||
      params.some(p => typeof p !== 'string' || p.length > PILOT_LIMITS.paramChars ||
        p.includes('\0') || Buffer.from(p).toString() !== p)) {
    reject('params','参数必须是文本数组，至多 8 个，每个不超过 512 字');
  }
  return {assetId, assetVersionId, sql, params};
}

/**
 * Complete grammar, not a blacklist or pass-through SQL sanitizer. Only column
 * indexes, finite operators and positions reach the SQL generator. No expression,
 * function, file name, table identifier, alias or fragment from SQL is executed.
 */
export function parsePilot(sql: string, parameterCount: number, keys: string[]) {
  const tokens: Array<{value:string; at:number}> = [];
  const scan = /\s+|[\p{L}_][\p{L}\p{N}_]*|"[\p{L}_][\p{L}\p{N}_]*"|[0-9]+|<>|[?*=,]/uy;
  for (let at = 0; at < sql.length;) {
    scan.lastIndex = at;
    const m = scan.exec(sql);
    if (!m) reject('sql['+at+']', '第 '+(at+1)+' 个字符不受支持；只允许单条 SELECT，值请用 ? 参数');
    if (!/^\s/u.test(m[0])) tokens.push({value:m[0],at});
    at = scan.lastIndex;
  }
  let i = 0;
  const error = (msg: string, at = tokens[i]?.at ?? sql.length): never =>
    reject('sql['+at+']', '第 '+(at+1)+' 个字符：'+msg);
  function accept(word: string) {
    if (tokens[i]?.value.toUpperCase() !== word) return false;
    i++;
    return true;
  }
  function requireWord(word: string) {
    if (!accept(word)) error('此处需要 '+word);
  }
  const fields: string[] = [];
  const catalog = new Set(keys);
  function field(): number {
    const tok = tokens[i];
    if (!tok) return error('请选择资产的字段键');
    const key = tok.value.startsWith('"') ? tok.value.slice(1,-1) : tok.value.toLowerCase();
    if (!catalog.has(key)) return error('请使用当前资产的稳定字段键，如 col_id');
    i++;
    let index = fields.indexOf(key);
    if (index < 0) {
      if (fields.length >= PILOT_LIMITS.fields) return error('单次试算最多读取 32 列，请缩小选列范围', tok.at);
      index = fields.push(key)-1;
    }
    return index;
  }
  requireWord('SELECT');
  const columns: number[] = [];
  if (accept('*')) {
    if (!keys.length || keys.length > PILOT_LIMITS.fields) error('请选择 1 至 32 个具体字段');
    for (const key of keys) columns.push(fields.push(key)-1);
  } else {
    do {
      const col = field();
      if (columns.includes(col)) error('输出列不可重复', tokens[i-1]!.at);
      columns.push(col);
    } while (accept(','));
  }
  requireWord('FROM');
  requireWord('INPUT');
  const filters: Plan['filters'] = [];
  let placeholders = 0;
  if (accept('WHERE')) {
    do {
      if (filters.length === PILOT_LIMITS.predicates) error('筛选条件最多 8 项');
      const col = field();
      if (accept('IS')) {
        const not = accept('NOT');
        requireWord('NULL');
        filters.push({col, op: not ? 'IS NOT NULL' : 'IS NULL'});
      } else {
        const equality = accept('=');
        if (!equality && !accept('<>')) error('仅支持 = ?、<> ?、IS NULL 和 IS NOT NULL');
        requireWord('?');
        filters.push({col, op: equality ? '=' : '<>'});
        placeholders++;
      }
    } while (accept('AND'));
  }
  let order: Plan['order'] = null;
  if (accept('ORDER')) {
    requireWord('BY');
    const col = field();
    const descending = accept('DESC');
    if (!descending) accept('ASC');
    order = {col, descending};
  }
  let limit = 50;
  if (accept('LIMIT')) {
    const literal = tokens[i]?.value ?? '';
    if (!/^[1-9]\d{0,2}$/.test(literal) || Number(literal) > PILOT_LIMITS.resultRows) {
      error('LIMIT 必须是 1 至 200 的整数');
    }
    limit = Number(literal);
    i++;
  }
  if (i !== tokens.length) error('仅支持单资产筛选、单列文本排序和 LIMIT；不需要分号');
  if (placeholders !== parameterCount) reject('params','查询需要 '+placeholders+' 个文本参数，当前为 '+parameterCount+' 个');
  return {fields, plan:{columns,filters,order,limit} satisfies Plan};
}
