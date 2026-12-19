import { describe, expect, it } from 'vitest';
import {
  TASK_STATES,
  TASK_STATE_TRANSITIONS,
  canTransitionTask,
  isTerminalTaskState,
  isPermissionActive,
  type PermissionGrant
} from '../src/index.js';

describe('T0 任务状态契约', () => {
  it('允许架构定义的主链路迁移', () => {
    expect(canTransitionTask('draft', 'queued')).toBe(true);
    expect(canTransitionTask('queued', 'running')).toBe(true);
    expect(canTransitionTask('running', 'validating')).toBe(true);
    expect(canTransitionTask('validating', 'verified')).toBe(true);
    expect(canTransitionTask('verified', 'published')).toBe(true);
    expect(canTransitionTask('verified', 'approval')).toBe(true);
    expect(canTransitionTask('approval', 'published')).toBe(true);
    expect(canTransitionTask('stale', 'draft')).toBe(true);
  });

  it('拒绝绕过验收或跳级发布', () => {
    expect(canTransitionTask('draft', 'published')).toBe(false);
    expect(canTransitionTask('running', 'published')).toBe(false);
    expect(canTransitionTask('validating', 'published')).toBe(false);
    expect(canTransitionTask('blocked', 'published')).toBe(false);
    expect(canTransitionTask('published', 'draft')).toBe(false);
    expect(canTransitionTask('cancelled', 'queued')).toBe(false);
  });

  it('为每个状态声明迁移列表', () => {
    for (const state of TASK_STATES) {
      expect(Array.isArray(TASK_STATE_TRANSITIONS[state])).toBe(true);
    }
  });

  it('终态只有 cancelled 与 published', () => {
    const terminal = TASK_STATES.filter((state) => isTerminalTaskState(state));
    expect(terminal).toEqual(['cancelled', 'published']);
  });
});

describe('T0 权限契约', () => {
  const base: PermissionGrant = {
    id: '11111111-1111-4111-8111-111111111111',
    projectId: '22222222-2222-4222-8222-222222222222',
    actorId: 'local-user',
    scope: 'read',
    actions: ['project.read'],
    targetRef: null,
    grantedAt: '2026-12-11T00:00:00.000Z',
    expiresAt: null,
    revokedAt: null
  };

  it('未撤销且未过期时有效', () => {
    expect(isPermissionActive(base, '2026-12-11T01:00:00.000Z')).toBe(true);
  });

  it('撤销后立即失效', () => {
    expect(
      isPermissionActive({ ...base, revokedAt: '2026-12-11T00:30:00.000Z' }, '2026-12-11T01:00:00.000Z')
    ).toBe(false);
  });

  it('过期后失效', () => {
    expect(
      isPermissionActive({ ...base, expiresAt: '2026-12-11T00:30:00.000Z' }, '2026-12-11T01:00:00.000Z')
    ).toBe(false);
  });

  it('授权到期时间等于检查时间视为失效', () => {
    expect(
      isPermissionActive({ ...base, expiresAt: '2026-12-11T01:00:00.000Z' }, '2026-12-11T01:00:00.000Z')
    ).toBe(false);
  });
});
