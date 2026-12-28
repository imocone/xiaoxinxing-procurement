import { sql, type SQL } from 'drizzle-orm';
import type { VersionEvidence } from '@server/domain/quote-integrity';

export type ProofRow = { evidence?: Record<string, VersionEvidence> };

/** 统一走 SECURITY DEFINER 脱敏函数读取版本佐证与技术摘录快照，无看价权时仅剥离原表价格与商务条款 */
export function versionEvidence(
  projectId: string,
  userId: string,
  invitationId?: string,
  includeSnapshot = false,
): SQL {
  return sql`v2_qry_version_evidence(${projectId}::uuid, ${userId}, ${invitationId ?? null}::uuid, ${includeSnapshot})`;
}
