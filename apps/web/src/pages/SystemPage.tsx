import type { ReactNode } from 'react';
import { useHealth } from '../context/health';
import {
  formatBytes,
  formatDateTime,
  formatDurationMs,
  healthLabel,
  healthTone
} from '../lib/format';
import { Icon } from '../components/Icon';
import { Alert } from '../components/ui/Alert';
import { Badge } from '../components/ui/Badge';
import { Button } from '../components/ui/Button';
import { Skeleton } from '../components/ui/Skeleton';

interface CheckRow {
  name: string;
  status: 'ok' | 'degraded' | 'error';
  detail: string;
  latency: string;
}

export function SystemPage(): ReactNode {
  const { health, system, error, loading, refresh } = useHealth();

  const rows: CheckRow[] = health
    ? [
        {
          name: 'HTTP 服务',
          status: health.checks.api.status,
          detail: health.checks.api.detail ?? '—',
          latency: formatDurationMs(health.checks.api.latencyMs)
        },
        {
          name: 'SQLite 元数据',
          status: health.checks.database.status,
          detail: `${health.checks.database.journalMode.toUpperCase()} · schema v${
            health.checks.database.schemaVersion
          } · ${health.checks.database.migrationsApplied} 个迁移 · ${formatBytes(
            health.checks.database.sizeBytes
          )}`,
          latency: formatDurationMs(health.checks.database.latencyMs)
        },
        {
          name: '数据根目录',
          status: health.checks.storage.status,
          detail: `${health.checks.storage.dataRoot} · ${
            health.checks.storage.writable ? '可写' : '不可写'
          } · 剩余 ${formatBytes(health.checks.storage.freeBytes)}`,
          latency: formatDurationMs(health.checks.storage.latencyMs)
        },
        {
          name: '配置来源',
          status: health.checks.config.status,
          detail: `${
            health.checks.config.source === 'file' ? '配置文件' : '内置默认值'
          } · ${health.checks.config.host}:${health.checks.config.port} · 环境覆盖 ${
            health.checks.config.overrides.length
          } 项`,
          latency: formatDurationMs(health.checks.config.latencyMs)
        }
      ]
    : [];

  return (
    <div className="page">
      <header className="page-header">
        <div>
          <p className="eyebrow">系统 / 诊断</p>
          <h1>启动诊断</h1>
          <p className="page-description">
            显示「整体正常」时，可以回工作台继续。这里检查程序能否运行，表格中的错漏请到项目里的「质量治理」查看。
          </p>
        </div>
        <div className="page-actions">
          {health ? (
            <span data-testid="health-overall">
              <Badge tone={healthTone(health.status)} dot>
                整体{healthLabel(health.status)}
              </Badge>
            </span>
          ) : (
            <Badge tone="neutral">等待检查</Badge>
          )}
          <Button
            variant="secondary"
            icon={<Icon name="refresh" size={14} />}
            onClick={refresh}
          >
            重新检查
          </Button>
        </div>
      </header>

      {error ? (
        <Alert tone="danger" title="诊断请求失败">
          <p>{error.message}</p>
          <p className="mono text-xs">
            code={error.code} · traceId={error.traceId}
          </p>
        </Alert>
      ) : null}

      <section className="card" aria-labelledby="checks-title">
        <div className="card-header">
          <div className="card-title-group">
            <h2 id="checks-title">健康检查</h2>
            <span className="card-subtitle">
              {health
                ? `启动于 ${formatDateTime(health.startedAt)} · 运行 ${formatDurationMs(
                    health.uptimeMs
                  )}`
                : '尚未取得响应'}
            </span>
          </div>
        </div>
        <div className="card-body card-body-flush">
          {loading && !health ? (
            <div className="card-pad">
              <Skeleton lines={4} />
            </div>
          ) : (
            <div className="table-scroll">
              <table className="data-table">
                <thead>
                  <tr>
                    <th scope="col">检查项</th>
                    <th scope="col">状态</th>
                    <th scope="col">详情</th>
                    <th scope="col" className="cell-num">
                      延迟
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((row) => (
                    <tr key={row.name}>
                      <th scope="row">{row.name}</th>
                      <td>
                        <Badge tone={healthTone(row.status)} dot>
                          {healthLabel(row.status)}
                        </Badge>
                      </td>
                      <td className="cell-detail">{row.detail}</td>
                      <td className="cell-num mono">{row.latency}</td>
                    </tr>
                  ))}
                  {rows.length === 0 ? (
                    <tr>
                      <td colSpan={4} className="cell-empty">
                        暂无检查结果
                      </td>
                    </tr>
                  ) : null}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </section>

      <section className="card" aria-labelledby="info-title">
        <div className="card-header">
          <div className="card-title-group">
            <h2 id="info-title">运行信息</h2>
            <span className="card-subtitle">来自 /api/v1/system/info</span>
          </div>
        </div>
        <div className="card-body">
          <dl className="info-grid">
            <div>
              <dt>应用</dt>
              <dd>
                {system ? `${system.appName} · v${system.version}` : '—'}
              </dd>
            </div>
            <div>
              <dt>兼容阶段标记</dt>
              <dd>{system ? `${system.stage}` : '—'}</dd>
            </div>
            <div>
              <dt>接口契约版本</dt>
              <dd className="mono">{system?.contractVersion ?? '—'}</dd>
            </div>
            <div>
              <dt>运行环境</dt>
              <dd>{system?.environment ?? '—'}</dd>
            </div>
            <div>
              <dt>Node / 平台</dt>
              <dd className="mono">
                {system ? `${system.nodeVersion} · ${system.platform} ${system.arch}` : '—'}
              </dd>
            </div>
            <div>
              <dt>进程</dt>
              <dd className="mono">{system ? `PID ${system.pid}` : '—'}</dd>
            </div>
            <div>
              <dt>服务绑定</dt>
              <dd className="mono">
                {system ? `${system.server.host}:${system.server.port}` : '—'}{' '}
                {system?.server.loopbackOnly ? (
                  <Badge tone="success">仅回环</Badge>
                ) : null}
              </dd>
            </div>
            <div>
              <dt>数据库版本</dt>
              <dd>
                {system
                  ? `schema v${system.database.schemaVersion} · ${system.database.journalMode.toUpperCase()}`
                  : '—'}
              </dd>
            </div>
            <div className="info-span">
              <dt>数据根目录</dt>
              <dd className="mono">{system?.paths.dataRoot ?? '—'}</dd>
            </div>
            <div className="info-span">
              <dt>数据库文件</dt>
              <dd className="mono">{system?.paths.databaseFile ?? '—'}</dd>
            </div>
            <div className="info-span">
              <dt>迁移目录</dt>
              <dd className="mono">{system?.paths.migrationsDir ?? '—'}</dd>
            </div>
            <div className="info-span">
              <dt>前端构建目录</dt>
              <dd className="mono">{system?.paths.webDist ?? '—'}</dd>
            </div>
            <div className="info-span">
              <dt>配置覆盖项</dt>
              <dd className="mono">
                {system
                  ? system.configOverrides.length > 0
                    ? system.configOverrides.join(', ')
                    : '无'
                  : '—'}
              </dd>
            </div>
            <div>
              <dt>启动时间</dt>
              <dd>{system ? formatDateTime(system.startedAt) : '—'}</dd>
            </div>
          </dl>
        </div>
      </section>

      <details className="raw-details">
        <summary>查看原始诊断 JSON</summary>
        <pre className="code-block">{JSON.stringify({ health, system, error }, null, 2)}</pre>
      </details>

      <p className="page-footnote">
        <Icon name="info" size={14} />
        诊断信息只在本机回环地址内提供；不包含凭据、原始数据行或外部服务密钥。
      </p>
    </div>
  );
}
