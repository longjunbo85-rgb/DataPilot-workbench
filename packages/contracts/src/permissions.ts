import type { IsoUtcDateTime, UUID } from './ids.js';

export const PERMISSION_SCOPES = ['read', 'self_approve', 'full'] as const;

/**
 * read：只读证据与受控试算；
 * self_approve：可对已批准资产生成派生、复算与归档候选，正式发布仍需签认；
 * full：在明确授权、资源与网络范围内执行更大批次与预授权发布。
 */
export type PermissionScope = (typeof PERMISSION_SCOPES)[number];

export interface PermissionGrant {
  id: UUID;
  projectId: UUID;
  actorId: string;
  scope: PermissionScope;
  /** 显式动作白名单，例如 project.create、quality.apply。 */
  actions: string[];
  targetRef: string | null;
  grantedAt: IsoUtcDateTime;
  expiresAt: IsoUtcDateTime | null;
  revokedAt: IsoUtcDateTime | null;
}

export function isPermissionActive(
  grant: PermissionGrant,
  at: IsoUtcDateTime = new Date().toISOString()
): boolean {
  if (grant.revokedAt !== null) {
    return false;
  }
  if (grant.expiresAt !== null && grant.expiresAt <= at) {
    return false;
  }
  return true;
}
