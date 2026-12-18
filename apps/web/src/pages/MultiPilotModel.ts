import type { AssetDetail } from '@datapilot/contracts';
import type { Relation } from './knowledgeTypes';
import type { SourceLine } from './SqlPilotShared';

export type Side = 'left' | 'middle' | 'right';
export const sideNames = { left: '左表', middle: '中表', right: '右表' };
export const aliases = {left:'L', middle:'M', right:'R'};
type Sources<T> = {left:T; right:T; middle?:T};
export type Tables = Sources<AssetDetail>;
export const sidesOf = (tables:Tables):Side[] => tables.middle ? ['left','middle','right'] : ['left','right'];
export type Ref = { side: Side; key: string };
export type Operator = '=' | '<>' | 'IS NULL' | 'IS NOT NULL';
export type JoinRequest = {
  joinType: 'LEFT' | 'INNER';
  columns: Ref[];
  amount?: Ref;
  limit: number;
} & ({
  relationshipId: string;
  relationshipIds?: never;
  filter?: Ref & { op: Operator; value?: string };
} | {
  relationshipIds: [string, string];
  relationshipId?: never;
  filter?: never;
});
interface Source {
  assetId: string;
  versionId: string;
  contentHash: string;
  schemaHash: string;
  coordinateHash: string;
  scannedRows: number;
  fields: string[];
}
export interface JoinResult {
  columns: string[];
  rows: (string | null)[][];
  totalRows: number;
  truncated: boolean;
  sql: string;
  params: string[];
  query: JoinRequest;
  relationshipId?: string;
  relationshipIds?: [string, string];
  joinType: JoinRequest['joinType'];
  lineage: Array<{left:SourceLine;middle?:SourceLine | null;right:SourceLine | null}>;
  source: Sources<Source> & {projectId:string};
  diagnostics: {
    leftRows: number; middleRows?: number; rightRows: number; firstJoinRows?: number; joinRows: number;
    leftUnmatched?: number; rightUnmatched?: number;
    leftRepeated: number; middleRepeated?: number; rightRepeated: number;
    leftDropped?: number; middleDropped?: number; rightDropped?: number;
    amount?: { input: string; joined: string; extra: string; dropped: string; filtered: string; uniqueFiltered: string };
  };
  elapsedMs: number;
  executionId: string;
  fingerprint: string;
}

export const fieldId = (ref: Ref) => ref.side + '.' + ref.key;
export const nameFor = (tables: Tables, {side, key}: Ref) =>
  tables[side]?.fields.find(f => f.stableKey === key)?.name ?? key;
export const count = (n: number) => n.toLocaleString('zh-CN');

export function isChain(first:Relation, next:Relation):boolean {
  return !first.window && !next.window && first.rightAssetId === next.leftAssetId &&
    first.rightVersionId === next.leftVersionId && first.leftAssetId !== next.rightAssetId;
}

export function available(tables: Tables, projectId: string, relation: Relation, next?:Relation): string {
  if (!!next !== !!tables.middle || (next && !isChain(relation,next))) return '中间表的活动版本不一致，请重新核验。';
  for (const side of sidesOf(tables)) {
    const table = tables[side]!, version = table.activeVersion?.version;
    const link = side === 'right' && next ? next : relation;
    const assetId = side === 'left' ? link.leftAssetId : link.rightAssetId;
    const versionId = side === 'left' ? link.leftVersionId : link.rightVersionId;
    if (!version || table.projectId !== projectId || table.id !== assetId || version.assetId !== assetId ||
        table.activeVersionId !== versionId || version.id !== versionId || version.status !== 'sealed') {
      return sideNames[side] + '版本已变化，请重新核验关系。';
    }
    if (version.coverage.scannedRows > 5000) return sideNames[side] + '超过 5,000 行，请缩小范围后重新核验。';
  }
  return '';
}

function validPosition(p: SourceLine, rows: number) {
  return p && [p.recordNumber, p.part, p.row].every(n => Number.isSafeInteger(n) && n > 0) && p.recordNumber <= rows;
}

// Never label an old result with a different project, source tuple, filter or amount field.
export function verifyResult(result: JoinResult, tables: Tables, input: JoinRequest) {
  const d = result.diagnostics;
  const chain = !!input.relationshipIds;
  const current = result.query;
  const sameField = (a?:Ref, b?:Ref) => a?.key === b?.key && a?.side === b?.side;
  if (result.source.projectId !== tables.left.projectId || result.joinType !== input.joinType ||
      (chain ? JSON.stringify(result.relationshipIds) !== JSON.stringify(input.relationshipIds)
        : result.relationshipId !== input.relationshipId) ||
      current.limit !== input.limit || !sameField(current.amount,input.amount) ||
      !sameField(current.filter,input.filter) || current.filter?.op !== input.filter?.op ||
      current.filter?.value !== input.filter?.value ||
      !result.executionId || !result.fingerprint || result.columns.length !== input.columns.length ||
      result.columns.some((column, i) => column !== fieldId(input.columns[i]!)) ||
      result.rows.length !== Math.min(input.limit, result.totalRows) ||
      result.truncated !== (result.rows.length < result.totalRows) || result.totalRows > d.joinRows ||
      !!input.amount !== !!d.amount || result.lineage.length !== result.rows.length ||
      result.rows.some(row => row.length !== result.columns.length)) {
    throw new Error('返回的查询或行数不一致，结果已隐藏。请刷新后重新试算。');
  }
  for (const side of sidesOf(tables)) {
    const src = result.source[side], table = tables[side]!, version = table.activeVersion!.version;
    if (!src || src.assetId !== table.id || src.versionId !== version.id || src.contentHash !== version.contentHash ||
        src.schemaHash !== version.schemaHash || src.scannedRows !== version.coverage.scannedRows ||
        src.scannedRows !== (side === 'left' ? d.leftRows : side === 'middle' ? d.middleRows : d.rightRows) ||
        src.fields.some(key => !table.fields.some(f => f.stableKey === key))) {
      throw new Error(sideNames[side] + '版本或字段与本次选择不一致，结果已隐藏。请刷新后再试。');
    }
    if (result.lineage.some(row => {
      const p = row[side];
      if (p === null) return input.joinType !== 'LEFT' || side === 'left' || (side === 'middle' && row.right !== null);
      return !p || !validPosition(p, src.scannedRows);
    })) throw new Error(sideNames[side] + '源坐标不一致，结果已隐藏。请刷新后再试。');
  }
}
