import { useCallback, useEffect, useRef, useState } from 'react';
import type { CursorPage, Project, ProjectListStatus, ProjectSort } from '@datapilot/contracts';
import { apiGet, toApiClientError, type ApiClientError } from '../lib/api';

export interface ProjectListFilters {
  q: string;
  status: ProjectListStatus;
  sort: ProjectSort;
  limit?: number;
}

interface ProjectListState {
  key: string;
  items: Project[];
  nextCursor: string | null;
  error: ApiClientError | null;
  moreError: ApiClientError | null;
}

const EMPTY: ProjectListState = {
  key: '', items: [], nextCursor: null, error: null, moreError: null
};

function validatePage(data: CursorPage<Project>, status: ProjectListStatus): void {
  if (!Array.isArray(data?.items) || !data.items.every(item => item?.id && item.name &&
      (status === 'all' ? ['active', 'archived'].includes(item.status) : item.status === status)) ||
      (data.nextCursor !== null && (typeof data.nextCursor !== 'string' || !data.nextCursor || !data.items.length))) {
    throw new Error('项目列表不完整，请重试。');
  }
}

export function useProjectList(filters: ProjectListFilters, enabled = true) {
  const [state, setState] = useState<ProjectListState>(EMPTY);
  const [loadingMore, setLoadingMore] = useState(false);
  const [token, setToken] = useState(0);
  const moreRequest = useRef<AbortController | null>(null);
  const reload = useCallback(() => setToken((value) => value + 1), []);
  const params = new URLSearchParams({ status: filters.status, sort: filters.sort, limit: String(filters.limit ?? 50) });
  if (filters.q.trim()) params.set('q', filters.q.trim());
  const url = '/projects?' + params.toString();
  const key = enabled ? url + ':' + token : '';
  const status = filters.status;

  // A delayed response from an old filter must never become the new result, even on Enter.
  const current = state.key === key ? state : EMPTY;
  useEffect(() => {
    setLoadingMore(false);
    if (!key) {
      setState(EMPTY);
      return;
    }
    const controller = new AbortController();
    void apiGet<CursorPage<Project>>(url, { signal: controller.signal })
      .then(({ data }) => {
        if (!controller.signal.aborted) {
          validatePage(data, status);
          setState({ ...EMPTY, key, items: data.items, nextCursor: data.nextCursor });
        }
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) setState({ ...EMPTY, key, error: toApiClientError(error) });
      });
    return () => {
      controller.abort();
      moreRequest.current?.abort();
      moreRequest.current = null;
    };
  }, [url, key, status]);

  const loadMore = useCallback((): void => {
    if (!current.nextCursor || moreRequest.current) return;
    const controller = new AbortController();
    moreRequest.current = controller;
    setLoadingMore(true);
    setState((previous) => ({ ...previous, moreError: null }));
    const nextUrl = url + '&cursor=' + encodeURIComponent(current.nextCursor);
    void apiGet<CursorPage<Project>>(nextUrl, { signal: controller.signal })
      .then(({ data }) => {
        if (controller.signal.aborted) return;
        validatePage(data, status);
        setState((previous) => previous.key !== key ? previous : {
          ...previous,
          items: [...previous.items, ...data.items],
          nextCursor: data.nextCursor
        });
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        setState((previous) => previous.key !== key ? previous : {
          ...previous, moreError: toApiClientError(error)
        });
      })
      .finally(() => {
        if (moreRequest.current === controller) {
          moreRequest.current = null;
          setLoadingMore(false);
        }
      });
  }, [url, key, current.nextCursor, status]);

  return { ...current, loading: current.key !== key, reload, loadMore, loadingMore };
}
