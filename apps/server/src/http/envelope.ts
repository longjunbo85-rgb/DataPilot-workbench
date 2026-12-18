import { nowIsoUtc, type ApiFailure, type ApiSuccess, type PageMeta } from '@datapilot/contracts';

export function success<T>(data: T, requestId: string, page?: PageMeta): ApiSuccess<T> {
  const meta: ApiSuccess<T>['meta'] = {
    requestId,
    serverTime: nowIsoUtc()
  };
  if (page) {
    meta.page = page;
  }
  return { data, meta };
}

export function failure(error: ApiFailure['error']): ApiFailure {
  return { error };
}
