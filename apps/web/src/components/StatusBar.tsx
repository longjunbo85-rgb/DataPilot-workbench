import type { ReactNode } from 'react';
import { useHealth } from '../context/health';
import { useWorkspace } from '../context/workspace';
import { formatDurationMs } from '../lib/format';

export function StatusBar(): ReactNode {
  const { health, system, error, loading, latencyMs } = useHealth();
  const { currentProject, currentLoading } = useWorkspace();

  const apiState = loading && !health && !error ? 'checking' : health ? 'ok' : 'error';
  const apiLabel =
    apiState === 'checking'
      ? 'API 检查中'
      : apiState === 'ok'
        ? health?.status === 'ok'
          ? 'API 已连接'
          : 'API 已连接 · 降级'
        : 'API 未连接';

  const database = health?.checks.database;
  const databaseLabel = database
    ? `SQLite · v${database.schemaVersion} · ${database.journalMode.toUpperCase()}`
    : 'SQLite · —';

  return (
    <footer className="statusbar">
      <span className={`status-item status-${apiState}`} data-testid="api-status">
        <span className="status-dot" aria-hidden="true" />
        {apiLabel}
        {apiState === 'ok' && latencyMs !== null ? (
          <span className="status-dim">{formatDurationMs(latencyMs)}</span>
        ) : null}
      </span>
      <span className="status-sep" aria-hidden="true" />
      <span className="status-item status-storage">
        <span className="status-dim">存储</span>
        {databaseLabel}
      </span>
      <span className="status-sep status-optional" aria-hidden="true" />
      <span className="status-item status-optional">
        <span className="status-dim">工作区</span>
        {currentProject?.name ?? (currentLoading ? '项目加载中…' : '本地')}
      </span>
      <span className="status-spacer" />
      <span className="status-item status-optional">
        <span className="status-dim">环境</span>
        {system?.environment ?? '—'}
      </span>
      <span className="status-item status-mono">
        {system ? (system.server.port === 0 ? '自动端口' : `${system.server.host}:${system.server.port}`) : '地址未核实'}
      </span>
      <span className="status-item status-mono status-version" aria-label={system ? '最近读取的软件版本 v' + system.version : '软件版本未核实'}>{system ? 'v' + system.version : '版本未核实'}</span>
    </footer>
  );
}
