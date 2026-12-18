import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import type { HealthResponse, SystemInfo } from '@datapilot/contracts';
import { apiGet, isAborted, toApiClientError, type ApiClientError } from '../lib/api';

interface HealthContextValue {
  health: HealthResponse | null;
  system: SystemInfo | null;
  loading: boolean;
  error: ApiClientError | null;
  lastCheckedAt: string | null;
  latencyMs: number | null;
  refresh: () => void;
}

const HealthContext = createContext<HealthContextValue | null>(null);

const POLL_INTERVAL_MS = 20000;

export function HealthProvider({ children }: { children: ReactNode }): ReactNode {
  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [system, setSystem] = useState<SystemInfo | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<ApiClientError | null>(null);
  const [lastCheckedAt, setLastCheckedAt] = useState<string | null>(null);
  const [latencyMs, setLatencyMs] = useState<number | null>(null);
  const inFlight = useRef<AbortController | null>(null);

  const refresh = useCallback((): void => {
    inFlight.current?.abort();
    const controller = new AbortController();
    inFlight.current = controller;
    const startedAt = performance.now();

    void apiGet<HealthResponse>('/health', { signal: controller.signal })
      .then((result) => {
        if (controller.signal.aborted) {
          return;
        }
        setHealth(result.data);
        setLatencyMs(performance.now() - startedAt);
        setLastCheckedAt(result.meta.serverTime);
        setError(null);
      })
      .catch((caught: unknown) => {
        if (isAborted(caught)) {
          return;
        }
        setHealth(null);
        setLatencyMs(null);
        setLastCheckedAt(new Date().toISOString());
        setError(toApiClientError(caught));
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          setLoading(false);
        }
      });

    void apiGet<SystemInfo>('/system/info', { signal: controller.signal })
      .then((result) => {
        if (!controller.signal.aborted) {
          setSystem(result.data);
        }
      })
      .catch(() => {
        // 系统信息失败由健康检查错误统一呈现，避免重复告警。
      });
  }, []);

  useEffect(() => {
    refresh();
    const timer = setInterval(refresh, POLL_INTERVAL_MS);
    const onFocus = (): void => refresh();
    window.addEventListener('focus', onFocus);
    return () => {
      clearInterval(timer);
      window.removeEventListener('focus', onFocus);
      inFlight.current?.abort();
    };
  }, [refresh]);

  return (
    <HealthContext.Provider
      value={{ health, system, loading, error, lastCheckedAt, latencyMs, refresh }}
    >
      {children}
    </HealthContext.Provider>
  );
}

export function useHealth(): HealthContextValue {
  const value = useContext(HealthContext);
  if (!value) {
    throw new Error('useHealth 必须在 HealthProvider 内使用');
  }
  return value;
}
