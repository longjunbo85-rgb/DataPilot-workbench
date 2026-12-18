import type { IsoUtcDateTime } from './ids.js';
import type { StageId } from './version.js';

export type HealthState = 'ok' | 'degraded' | 'error';
export type RuntimeEnvironment = 'development' | 'test' | 'production';

export interface HealthCheckBase {
  status: HealthState;
  latencyMs: number | null;
  detail: string | null;
}

export interface ApiHealthCheck extends HealthCheckBase {
  version: string;
  stage: StageId;
}

export interface DatabaseHealthCheck extends HealthCheckBase {
  schemaVersion: number;
  migrationsApplied: number;
  journalMode: string;
  file: string;
  sizeBytes: number;
}

export interface StorageHealthCheck extends HealthCheckBase {
  dataRoot: string;
  writable: boolean;
  freeBytes: number | null;
}

export interface ConfigHealthCheck extends HealthCheckBase {
  source: 'default' | 'file';
  overrides: string[];
  host: string;
  port: number;
}

export interface HealthResponse {
  status: HealthState;
  version: string;
  stage: StageId;
  startedAt: IsoUtcDateTime;
  uptimeMs: number;
  checks: {
    api: ApiHealthCheck;
    database: DatabaseHealthCheck;
    storage: StorageHealthCheck;
    config: ConfigHealthCheck;
  };
}

export interface SystemInfo {
  appName: string;
  version: string;
  stage: StageId;
  contractVersion: string;
  environment: RuntimeEnvironment;
  nodeVersion: string;
  platform: string;
  arch: string;
  pid: number;
  server: {
    host: string;
    port: number;
    loopbackOnly: boolean;
  };
  paths: {
    repoRoot: string;
    dataRoot: string;
    databaseFile: string;
    logDir: string;
    webDist: string;
    migrationsDir: string;
  };
  database: {
    schemaVersion: number;
    migrationsApplied: number;
    journalMode: string;
  };
  configSource: 'default' | 'file';
  configOverrides: string[];
  startedAt: IsoUtcDateTime;
}
