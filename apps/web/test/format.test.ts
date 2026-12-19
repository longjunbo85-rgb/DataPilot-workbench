import { describe, expect, it } from 'vitest';
import {
  formatBytes,
  formatDurationMs,
  healthLabel,
  healthTone,
  shortenId
} from '../src/lib/format';

describe('T0 前端格式化工具', () => {
  it('按二进制单位格式化容量', () => {
    expect(formatBytes(0)).toBe('0 B');
    expect(formatBytes(1023)).toBe('1023 B');
    expect(formatBytes(1024)).toBe('1.00 KiB');
    expect(formatBytes(1024 * 1024)).toBe('1.00 MiB');
    expect(formatBytes(15.7 * 1024 * 1024 * 1024)).toBe('15.7 GiB');
  });

  it('未知容量显示占位符', () => {
    expect(formatBytes(null)).toBe('—');
    expect(formatBytes(undefined)).toBe('—');
    expect(formatBytes(Number.NaN)).toBe('—');
    expect(formatBytes(-1)).toBe('—');
  });

  it('格式化延迟', () => {
    expect(formatDurationMs(0)).toBe('<1 ms');
    expect(formatDurationMs(12.4)).toBe('12 ms');
    expect(formatDurationMs(1500)).toBe('1.50 s');
    expect(formatDurationMs(null)).toBe('—');
  });

  it('缩短 ID 但保留可识别前缀', () => {
    expect(shortenId('3f1a9c2e-4b5d-4e6f-8a90-123456789abc')).toBe('3f1a9c2e…');
    expect(shortenId('short')).toBe('short');
    expect(shortenId(null)).toBe('—');
  });

  it('健康状态同时映射文字与颜色语义', () => {
    expect(healthTone('ok')).toBe('success');
    expect(healthTone('degraded')).toBe('warning');
    expect(healthTone('error')).toBe('danger');
    expect(healthTone(null)).toBe('neutral');
    expect(healthLabel('ok')).toBe('正常');
    expect(healthLabel('degraded')).toBe('降级');
    expect(healthLabel('error')).toBe('异常');
    expect(healthLabel(null)).toBe('未知');
  });
});
