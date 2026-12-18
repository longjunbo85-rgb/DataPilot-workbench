import { isIsoUtcDateTime, type ProjectSort } from '@datapilot/contracts';
import { AppError } from '../../errors.js';

export interface ProjectCursor {
  sort: ProjectSort;
  key: string;
  id: string;
}

const UUID_PATTERN = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}$/;
const CURSOR_PREFIX = 'v2.';
const SORTS: readonly ProjectSort[] = ['recent', 'created', 'name'];

export function encodeProjectCursor(cursor: ProjectCursor): string {
  const payload = JSON.stringify({ s: cursor.sort, k: cursor.key, i: cursor.id });
  return `${CURSOR_PREFIX}${Buffer.from(payload, 'utf8').toString('base64url')}`;
}

export function decodeProjectCursor(raw: string): ProjectCursor {
  if (!raw.startsWith(CURSOR_PREFIX)) {
    throw new AppError(400, 'CURSOR_INVALID', '游标格式不受支持，请从第一页重新查询', {
      details: [{ path: 'cursor', message: '未知游标版本' }]
    });
  }
  let parsed: unknown;
  try {
    const json = Buffer.from(raw.slice(CURSOR_PREFIX.length), 'base64url').toString('utf8');
    parsed = JSON.parse(json);
  } catch {
    throw new AppError(400, 'CURSOR_INVALID', '游标无法解码，请从第一页重新查询', {
      details: [{ path: 'cursor', message: '游标不是合法编码' }]
    });
  }
  if (typeof parsed !== 'object' || parsed === null) {
    throw new AppError(400, 'CURSOR_INVALID', '游标内容无效，请从第一页重新查询', {
      details: [{ path: 'cursor', message: '游标缺少字段' }]
    });
  }
  const candidate = parsed as { s?: unknown; k?: unknown; i?: unknown };
  if (
    typeof candidate.s !== 'string' ||
    !SORTS.includes(candidate.s as ProjectSort) ||
    typeof candidate.k !== 'string' ||
    typeof candidate.i !== 'string' ||
    !UUID_PATTERN.test(candidate.i)
  ) {
    throw new AppError(400, 'CURSOR_INVALID', '游标内容无效，请从第一页重新查询', {
      details: [{ path: 'cursor', message: '游标字段格式不正确' }]
    });
  }
  const sort = candidate.s as ProjectSort;
  if (sort === 'name') {
    if (candidate.k.length === 0 || candidate.k.length > 120) {
      throw new AppError(400, 'CURSOR_INVALID', '游标内容无效，请从第一页重新查询');
    }
  } else if (!isIsoUtcDateTime(candidate.k)) {
    throw new AppError(400, 'CURSOR_INVALID', '游标时间格式无效，请从第一页重新查询');
  }
  return { sort, key: candidate.k, id: candidate.i };
}

export function projectSortKey(
  row: { last_opened_at: string | null; created_at: string; name: string },
  sort: ProjectSort
): string {
  if (sort === 'name') {
    return row.name;
  }
  if (sort === 'created') {
    return row.created_at;
  }
  return row.last_opened_at ?? row.created_at;
}
