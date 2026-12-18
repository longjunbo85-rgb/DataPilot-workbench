export const ERROR_CODES = [
  'VALIDATION_FAILED',
  'CONFIG_INVALID',
  'STORAGE_UNAVAILABLE',
  'DATABASE_UNAVAILABLE',
  'MIGRATION_FAILED',
  'STARTUP_FAILED',
  'ROUTE_NOT_FOUND',
  'PROJECT_NOT_FOUND',
  'PROJECT_NAME_CONFLICT',
  'PROJECT_ARCHIVED',
  'PROJECT_DIRECTORY_INVALID',
  'REVISION_CONFLICT',
  'TEMPLATE_NOT_FOUND',
  'BACKUP_NOT_FOUND',
  'BACKUP_INVALID',
  'BACKUP_TOO_LARGE',
  'BACKUP_FILE_MISSING',
  'DATASOURCE_NOT_FOUND',
  'DATASOURCE_NAME_CONFLICT',
  'ASSET_NOT_FOUND',
  'ASSET_NAME_CONFLICT',
  'ASSET_VERSION_NOT_FOUND',
  'CONNECTOR_SNAPSHOT_NOT_FOUND',
  'INGEST_BATCH_NOT_FOUND',
  'INGEST_BATCH_CONFLICT',
  'INGEST_FILE_INVALID',
  'UNSUPPORTED_FORMAT',
  'FILE_TOO_LARGE',
  'SHARD_INCOMPLETE',
  'PARSE_FAILED',
  'QUALITY_RULE_NOT_FOUND',
  'QUALITY_RULE_INVALID',
  'QUALITY_BATCH_NOT_FOUND',
  'QUALITY_BATCH_RUNNING',
  'CLEANING_PLAN_NOT_FOUND',
  'CLEANING_PLAN_STALE',
  'EXPORT_NOT_READY',
  'EXPORT_INCOMPLETE',
  'EXPORT_TOO_LARGE',
  'IDEMPOTENCY_KEY_REQUIRED',
  'IDEMPOTENCY_KEY_REUSED',
  'CURSOR_INVALID',
  'UNAUTHORIZED',
  'FORBIDDEN',
  'CONFLICT',
  'UNSUPPORTED',
  'INTERNAL_ERROR'
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];

export interface ApiErrorDetail {
  /** 可定位的字段路径，例如 name、server.port、limit。 */
  path: string;
  message: string;
}

/**
 * 统一错误结构。traceId 与请求 ID 一致，可据此在运行日志中定位。
 * message 与 details 不得包含凭据、原始数据行或本机敏感路径以外的隐私内容。
 */
export interface ApiError {
  code: ErrorCode;
  message: string;
  traceId: string;
  retryable: boolean;
  details?: ApiErrorDetail[];
}

export function isErrorCode(value: string): value is ErrorCode {
  return (ERROR_CODES as readonly string[]).includes(value);
}
