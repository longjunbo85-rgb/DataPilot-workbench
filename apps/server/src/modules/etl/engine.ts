import { createHash } from 'node:crypto';
import { lstatSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { classifyRaw, stableKeyFor } from '@datapilot/ingest';
import { AppError } from '../../errors.js';
import type { AssetService } from '../assets/service.js';
import type { AssetStorage } from '../assets/storage.js';
import type { ProjectRepository } from '../projects/repository.js';
import { getKnowledgeSnapshot } from '../knowledge/service.js';

export interface EngineDeps {
  db: DatabaseSync;
  projects: Pick<ProjectRepository, 'findById'>;
  assets: AssetService;
  storage: AssetStorage;
}

export const ETL_LIMITS = {
  rows: 5000, bytes: 4 * 1024 * 1024, columns: 32,
  previewRows: 20, previewBytes: 64 * 1024, confirmationMinutes: 15
} as const;
export const ETL_LAYERS = ['ODS','DWD','DWS','ADS','DIM'] as const;
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
export const sha = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');
export function invalid(message: string): never {
  throw new AppError(400,'VALIDATION_FAILED',message);
}
export function stale(message = '输入版本、字段或口径已变化，请重新保存任务'): never {
  throw new AppError(409,'CONFLICT',message);
}
function inconsistent(): never {
  stale('资产行存储与封存内容不一致，请检查输入资产');
}
function tooLarge(): never {
  throw new AppError(422,'VALIDATION_FAILED','单表加工限 5,000 行、4 MiB 规范化内容和 32 个输出字段');
}

export function object(value: unknown, allowed: string[]) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).some(k=>!allowed.includes(k))) invalid('请求格式不正确或含有不支持的选项');
  return value as Record<string,unknown>;
}
export function identifier(value: unknown): string {
  if (typeof value !== 'string' || !uuid.test(value)) invalid('请提供有效的标识符');
  return value;
}
function text(value: unknown, max: number, key: string): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max ||
      /[\u0000-\u001f\u007f]/.test(value) || Buffer.from(value).toString() !== value) {
    invalid('请检查' + key + '，最多 ' + max + ' 个字符');
  }
  return value.trim();
}
type Filter =
  | {field: string; op:'isEmpty'|'notEmpty'}
  | {field: string; op:'eq'|'ne'|'contains'; value:string};

function parseFilter(value: unknown): Filter | null {
  if (value === null || value === undefined) return null;
  const o = object(value,['field','op','value']);
  const field = text(o.field,128,'筛选字段');
  const op = o.op;
  if (op === 'isEmpty' || op === 'notEmpty') {
    if ('value' in o) invalid('空值判断不能附加文本参数');
    return {field,op};
  }
  if (op !== 'eq' && op !== 'ne' && op !== 'contains') invalid('请使用受支持的文本筛选条件');
  const v = o.value;
  if (typeof v !== 'string' || v.includes('\0') || Buffer.from(v).toString() !== v ||
      v.length > 512 || (op === 'contains' && !v.length)) invalid('筛选值必须为最多 512 个字符的文本');
  return {field,op,value:v};
}

export function definition(body: unknown) {
  const o = object(body,['name','layer','assetId','assetVersionId','columns','filter','aggregate']);
  const name = text(o.name,40,'任务名称');
  const layer = text(o.layer,16,'输出层级');
  if (!/^[\p{L}\p{N}_-]+$/u.test(layer) || !/^[\p{L}\p{N}_· .()（）-]+$/u.test(name)) {
    invalid('层级和任务名称请使用中文、字母、数字或短横线等常用字符');
  }
  if (!Array.isArray(o.columns) || !o.columns.length || o.columns.length > ETL_LIMITS.columns) {
    invalid('请选择 1 至 32 个输出字段');
  }
  const columns = o.columns.map(item=>{
    const c = object(item,['source','as']);
    const source = text(c.source,128,'输入字段');
    const alias = text(c.as,80,'输出列名');
    if (/^[=+\-@]/.test(alias)) invalid('输出列名不能以公式符号开头');
    return {source,as:alias};
  });
  if (new Set(columns.map(c=>c.source)).size !== columns.length ||
      new Set(columns.map(c=>stableKeyFor(c.as))).size !== columns.length ||
      new Set(columns.map(c=>c.as.toLowerCase())).size !== columns.length) {
    invalid('请移除重复的输入字段，或调整规范化后重名的输出列');
  }
  const aggregate = o.aggregate===undefined ? undefined :
    {sum:text(object(o.aggregate,['sum']).sum,128,'求和字段')};
  if (aggregate && (columns.length>ETL_LIMITS.columns-2 || columns.some(c=>c.source===aggregate.sum ||
      ['col_记录数','col_金额合计'].includes(stableKeyFor(c.as))))) {
    invalid('请选择 1 至 30 个分组字段，求和字段不能同时分组，且输出列不能与记录数或金额合计重名');
  }
  return {name,layer,assetId:identifier(o.assetId),assetVersionId:identifier(o.assetVersionId),
    columns,filter:parseFilter(o.filter),...(aggregate?{aggregate}:{})};
}
export type Definition = ReturnType<typeof definition>;

export function requireProject(d: EngineDeps, projectId: string) {
  const p = d.projects.findById(identifier(projectId));
  if (!p) throw new AppError(404,'PROJECT_NOT_FOUND','项目不存在');
  if (p.status !== 'active') throw new AppError(409,'PROJECT_ARCHIVED','归档项目无法加工');
  if (p.id !== projectId || p.directoryName !== 'project-' + projectId) stale('项目目录与项目标识不一致');
  return p;
}

export function makePlan(d: EngineDeps, projectId: string, spec: Definition) {
  requireProject(d,projectId);
  const detail = d.assets.getAsset(projectId,spec.assetId);
  const v = detail.activeVersion;
  if (detail.projectId !== projectId || detail.id !== spec.assetId || !v ||
      v.version.id !== spec.assetVersionId || v.version.assetId !== spec.assetId ||
      detail.activeVersionId !== spec.assetVersionId || v.version.status !== 'sealed') stale();
  if (!d.assets.listDataSources(projectId).some(s=>s.id===detail.sourceId && s.status==='enabled')) {
    stale('输入数据源已停用，请先启用数据源');
  }
  const c = v.version.coverage;
  if (c.missingParts || c.rejectedRows || c.unreadRanges.length ||
      !v.profileCoverage.fullScan || c.scannedRows !== v.profileCoverage.scannedRows ||
      v.profileCoverage.rejectedRows || !c.acceptedParts || v.parts.length !== c.acceptedParts ||
      (c.declaredParts !== null && c.declaredParts !== c.acceptedParts)) {
    stale('请先处理缺失分片、拒绝行和未完成的扫描');
  }
  if (c.scannedRows > ETL_LIMITS.rows) tooLarge();
  const keys = new Set(spec.columns.map(c=>c.source));
  if (spec.filter) keys.add(spec.filter.field);
  if (spec.aggregate) keys.add(spec.aggregate.sum);
  const inputs = Array.from(keys,fieldKey=>{
    const field = detail.fields.find(f=>f.stableKey===fieldKey && f.assetId===spec.assetId);
    if (!field) invalid('所选字段不属于当前输入资产');
    const k = getKnowledgeSnapshot(d.db,projectId,spec.assetId,spec.assetVersionId,fieldKey);
    if (k.status === 'candidate' || k.status === 'conflict') {
      stale('所选字段存在待签认或冲突的口径，请先在知识字典中处理');
    }
    return {fieldKey,logicalType:field.logicalType,confirmedType:field.confirmedType,
      knowledge:k.confirmed ? {id:k.confirmed.id,version:k.revision} : null};
  });
  return {engine:spec.aggregate?'decimal-group-v1':'text-projection-v1',sql:null,projectId,spec,sourceId:detail.sourceId,inputs,
    contentHash:v.version.contentHash,schemaHash:v.version.schemaHash,inputRows:c.scannedRows,
    completeness:detail.completeness};
}
export type Plan = ReturnType<typeof makePlan>;

function matches(f: Filter | null, values: Record<string,string>) {
  if (!f) return true;
  const raw = values[f.field]!;
  switch (f.op) {
    case 'eq': return raw === f.value;
    case 'ne': return raw !== f.value;
    case 'contains': return raw.includes(f.value);
    case 'isEmpty': return raw === '';
    case 'notEmpty': return raw !== '';
  }
}

export function safeDirs(storage: AssetStorage, dir: string) {
  const roots = [storage.projectRoot(dir),...['derived','original','staging'].map(s=>storage.resolve(dir,s))];
  for (const root of roots) {
    const entry = lstatSync(root,{throwIfNoEntry:false});
    if (!entry?.isDirectory() || entry.isSymbolicLink()) stale('资产目录不可用或包含链接');
  }
}

interface Bucket {keys:string[]; count:number; amount:bigint; scale:number|null}

/** Signed base-10 arithmetic, preserving the group's largest observed scale.
 * COUNT(*) includes missing amounts. No Number coercion, no SUM(DISTINCT). */
function accumulate(groups:Map<string,Bucket>, keys:string[], amount:string, row:number) {
  const key=JSON.stringify(keys);
  let b=groups.get(key);
  if (!b) {
    b={keys,count:0,amount:0n,scale:null};
    groups.set(key,b);
  }
  b.count++;
  const kind=classifyRaw(amount);
  if (kind==='null' || kind==='empty') return;
  const match=/^([+-]?)([0-9]{1,38})(?:\.([0-9]{1,18}))?$/.exec(amount.trim());
  if (!match || match[2]!.length+(match[3]?.length??0)>38) {
    throw new AppError(422,'VALIDATION_FAILED','第 '+row+' 条记录的金额无法精确求和。请使用总位数 ≤ 38、小数 ≤ 18 位的十进制文本');
  }
  const fraction=match[3]??'';
  const previous=b.scale??0;
  const scale=Math.max(previous,fraction.length);
  const units=BigInt(match[2]!+fraction)*(match[1]==='-'?-1n:1n);
  b.amount=b.amount*10n**BigInt(scale-previous)+units*10n**BigInt(scale-fraction.length);
  b.scale=scale;
}
function decimal(b:Bucket) {
  if (b.scale===null) return '';
  if (b.scale===0) return b.amount.toString();
  const digits=(b.amount<0n?-b.amount:b.amount).toString().padStart(b.scale+1,'0');
  return (b.amount<0n?'-':'')+digits.slice(0,-b.scale)+'.'+digits.slice(-b.scale);
}

/** Verify the exact stored values, not inferred SQL/numeric types. */
export function scan(d: EngineDeps, p: Plan) {
  const {projectId,spec} = p;
  const dir = requireProject(d,projectId).directoryName;
  safeDirs(d.storage,dir);
  const version = identifier(spec.assetVersionId);
  const folder = lstatSync(d.storage.derivedAbsolute(dir,version),{throwIfNoEntry:false});
  if (!folder?.isDirectory() || folder.isSymbolicLink()) inconsistent();
  const file = lstatSync(d.storage.rowStorePaths(dir,version).rows,{throwIfNoEntry:false});
  if (!file?.isFile() || file.isSymbolicLink()) inconsistent();
  if (file.size > ETL_LIMITS.bytes + 512 * 1024) tooLarge();
  const rows: string[][] = [];
  const groups = new Map<string,Bucket>();
  const hash = createHash('sha256');
  const parts = new Set<number>();
  let count=0, bytes=0;
  const result = d.assets.iterateVersionRows(projectId,version,row=>{
    const line = JSON.stringify({r:row.r,e:row.e??null})+'\n';
    bytes += Buffer.byteLength(line);
    if (bytes > ETL_LIMITS.bytes || ++count > ETL_LIMITS.rows) tooLarge();
    hash.update(line);
    if (row.n !== count || !Number.isSafeInteger(row.s) || row.s < 1 ||
        !Number.isSafeInteger(row.p) || row.p < 0) inconsistent();
    parts.add(row.p);
    for (const {fieldKey:key} of p.inputs) {
      const raw = row.r[key];
      if (!Object.hasOwn(row.r,key) || typeof raw !== 'string' || raw.includes('\0') ||
          Buffer.from(raw).toString() !== raw) inconsistent();
    }
    if (matches(spec.filter,row.r)) {
      const projected = spec.columns.map(c=>row.r[c.source]!);
      if (spec.aggregate) {
        accumulate(groups,projected,row.r[spec.aggregate.sum]!,row.n);
        return;
      }
      // CSV ingestion intentionally ignores all-blank records. Never silently drop one.
      if (projected.every(cell=>!cell.trim())) {
        throw new AppError(422,'VALIDATION_FAILED','输出包含全空记录，无法无损入库。请保留标识列或先筛掉空行');
      }
      rows.push(projected);
    }
  });
  if (count !== p.inputRows || result.rowCount !== count || hash.digest('hex') !== p.contentHash ||
      [...parts].some(n=>!result.partsByOrdinal.has(n))) inconsistent();
  const columns = spec.columns.map(c=>c.as);
  if (spec.aggregate) {
    columns.push('记录数','金额合计');
    for (const group of groups.values()) rows.push([...group.keys,String(group.count),decimal(group)]);
  }
  const resultHash = sha(JSON.stringify({columns,rows}));
  return {columns,rows,resultHash,inputRows:count,outputRows:rows.length};
}
export type Output = ReturnType<typeof scan>;
export function asCsv(out: Pick<Output,'columns'|'rows'>): Buffer {
  const line = (cells:string[])=>cells.map(cell=>
    /[",\r\n\t;|]/.test(cell) ? '"'+cell.replaceAll('"','""')+'"' : cell
  ).join(',');
  const csv = Buffer.from([line(out.columns),...out.rows.map(line),''].join('\r\n'),'utf8');
  if (csv.length > 9*1024*1024) tooLarge();
  return csv;
}
