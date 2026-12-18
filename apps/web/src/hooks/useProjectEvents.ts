import { useCallback, useEffect, useState } from 'react';
import type { TaskEvent } from '@datapilot/contracts';
import { apiGet, isAborted, toApiClientError, type ApiClientError } from '../lib/api';

interface EventsState {
  items: TaskEvent[];
  loading: boolean;
  error: ApiClientError | null;
}

export function useProjectEvents(
  projectId: string | null,
  limit = 12,
  refreshKey: string | null = null
): EventsState & {
  reload: () => void;
} {
  const [state, setState] = useState<EventsState>({ items: [], loading: true, error: null });
  const [token, setToken] = useState(0);

  const reload = useCallback((): void => {
    setToken((value) => value + 1);
  }, []);

  useEffect(() => {
    if (!projectId) {
      setState({ items: [], loading: false, error: null });
      return;
    }
    const controller = new AbortController();
    setState((previous) => ({ ...previous, loading: true, error: null }));
    void apiGet<{ items: TaskEvent[] }>(
      `/projects/${encodeURIComponent(projectId)}/events/recent?limit=${limit}`,
      { signal: controller.signal }
    )
      .then((result) => {
        if (!controller.signal.aborted) {
          setState({ items: result.data.items, loading: false, error: null });
        }
      })
      .catch((error: unknown) => {
        if (!isAborted(error)) {
          setState((previous) => ({
            ...previous,
            loading: false,
            error: toApiClientError(error)
          }));
        }
      });
    return () => controller.abort();
  }, [projectId, limit, token, refreshKey]);

  return { ...state, reload };
}
