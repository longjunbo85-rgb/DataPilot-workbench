import type { ApiError } from './errors.js';
import type { IsoUtcDateTime } from './ids.js';
import type { PageMeta } from './pagination.js';

export interface ResponseMeta {
  requestId: string;
  serverTime: IsoUtcDateTime;
  page?: PageMeta;
}

export interface ApiSuccess<T> {
  data: T;
  meta: ResponseMeta;
}

export interface ApiFailure {
  error: ApiError;
}

export type ApiEnvelope<T> = ApiSuccess<T> | ApiFailure;

export function isApiFailure<T>(value: ApiEnvelope<T>): value is ApiFailure {
  return typeof value === 'object' && value !== null && 'error' in value;
}
