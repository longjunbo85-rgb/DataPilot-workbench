import type { ApiErrorDetail, ErrorCode } from '@datapilot/contracts';

/** 带稳定错误码的服务端异常，可直接映射为统一错误响应。 */
export class CodedError extends Error {
  readonly code: ErrorCode;
  readonly retryable: boolean;
  readonly details: ApiErrorDetail[] | undefined;

  constructor(
    code: ErrorCode,
    message: string,
    options: { retryable?: boolean; details?: ApiErrorDetail[]; cause?: unknown } = {}
  ) {
    super(message, { cause: options.cause });
    this.name = 'CodedError';
    this.code = code;
    this.retryable = options.retryable ?? false;
    this.details = options.details;
  }
}

/** 可返回给客户端的业务异常。 */
export class AppError extends CodedError {
  readonly statusCode: number;

  constructor(
    statusCode: number,
    code: ErrorCode,
    message: string,
    options: { retryable?: boolean; details?: ApiErrorDetail[]; cause?: unknown } = {}
  ) {
    super(code, message, options);
    this.name = 'AppError';
    this.statusCode = statusCode;
  }
}

/** 启动阶段异常：必须包含可定位的配置字段或迁移来源。 */
export class StartupError extends CodedError {
  readonly source: string | null;
  readonly fieldPath: string | null;

  constructor(
    code: ErrorCode,
    message: string,
    options: { source?: string; fieldPath?: string; cause?: unknown } = {}
  ) {
    super(code, message, { cause: options.cause });
    this.name = 'StartupError';
    this.source = options.source ?? null;
    this.fieldPath = options.fieldPath ?? null;
  }
}
