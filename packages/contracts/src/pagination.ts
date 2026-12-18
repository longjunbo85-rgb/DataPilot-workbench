export const DEFAULT_PAGE_SIZE = 50;
export const MAX_PAGE_SIZE = 200;
export const DEFAULT_EVENT_PAGE_SIZE = 100;
export const MAX_EVENT_PAGE_SIZE = 500;

/**
 * 游标分页结果。nextCursor 为 null 表示没有下一页。
 * 游标绑定当前查询的数据版本；跨版本复用游标必须被拒绝，不能静默返回错误页。
 */
export interface CursorPage<T> {
  items: T[];
  nextCursor: string | null;
}

export interface PageMeta {
  limit: number;
  returned: number;
  hasMore: boolean;
}

export interface PaginationQuery {
  limit?: number;
  cursor?: string;
}
