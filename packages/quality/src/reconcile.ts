import type { QualityRecheck } from '@datapilot/contracts';
import { fingerprintOf, type IssueDraft } from './model.js';

export function issueFingerprint(issue: IssueDraft): string {
  return fingerprintOf({
    ruleId: issue.ruleId,
    businessKey: issue.businessKey,
    partOrdinal: issue.partOrdinal,
    sourceRow: issue.sourceRow,
    fieldKey: issue.fieldKey,
    issueCode: issue.issueCode
  });
}

export function diffIssueSets(
  before: IssueDraft[],
  after: IssueDraft[]
): { resolved: number; remaining: number; introduced: number } {
  const beforeSet = new Set(before.map((issue) => issueFingerprint(issue)));
  const afterSet = new Set(after.map((issue) => issueFingerprint(issue)));
  let resolved = 0;
  for (const fingerprint of beforeSet) {
    if (!afterSet.has(fingerprint)) {
      resolved += 1;
    }
  }
  let introduced = 0;
  for (const fingerprint of afterSet) {
    if (!beforeSet.has(fingerprint)) {
      introduced += 1;
    }
  }
  let remaining = 0;
  for (const fingerprint of beforeSet) {
    if (afterSet.has(fingerprint)) {
      remaining += 1;
    }
  }
  return { resolved, remaining, introduced };
}

export interface ReconciliationInput {
  beforeAccepted: number;
  beforeRejected: number;
  afterRows: number;
  removedRows: number;
  reviewRows: number;
}

/** 行数对账：有效输入 = 输出 + 有依据移除；输入 = 有效 + 解析拒绝。 */
export function buildReconciliation(input: ReconciliationInput): QualityRecheck['reconciliation'] {
  const inputRecords = input.beforeAccepted + input.beforeRejected;
  const balanced =
    inputRecords === input.beforeAccepted + input.beforeRejected &&
    input.beforeAccepted === input.afterRows + input.removedRows;
  const statement =
    `输入记录 ${inputRecords} = 有效 ${input.beforeAccepted} + 解析拒绝 ${input.beforeRejected}；` +
    `有效 ${input.beforeAccepted} = 治理后 ${input.afterRows} + 有依据移除 ${input.removedRows}；` +
    `待复核 ${input.reviewRows} 条保留在结果中。` +
    (balanced ? '行数闭合，差额 0。' : '行数未闭合，禁止将结果作为正式发布。');
  return {
    inputRecords,
    acceptedRows: input.beforeAccepted,
    rejectedRows: input.beforeRejected,
    outputRows: input.afterRows,
    removedRows: input.removedRows,
    reviewRows: input.reviewRows,
    balanced,
    statement
  };
}
