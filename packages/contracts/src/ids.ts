/**
 * 统一对象标识与时间表示。
 * - 对象 ID 使用 UUID 字符串。
 * - 时间戳统一为 UTC ISO-8601（毫秒精度，Z 结尾）。
 * - 内容指纹统一为小写 SHA-256 十六进制字符串。
 */
export type UUID = string;
export type IsoUtcDateTime = string;
export type Sha256Hex = string;
export type SemVer = string;

export const ISO_UTC_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
export const SHA256_PATTERN = /^[a-f0-9]{64}$/;

export function isIsoUtcDateTime(value: string): boolean {
  if (!ISO_UTC_PATTERN.test(value)) {
    return false;
  }
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString() === value;
}

export function isSha256Hex(value: string): boolean {
  return SHA256_PATTERN.test(value);
}

export function toIsoUtcDateTime(value: Date): IsoUtcDateTime {
  return value.toISOString();
}

export function nowIsoUtc(): IsoUtcDateTime {
  return new Date().toISOString();
}
