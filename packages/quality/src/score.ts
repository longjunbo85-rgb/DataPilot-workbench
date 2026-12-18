import type { QualityDimensionScore, QualityScore } from '@datapilot/contracts';
import {
  DIMENSION_BY_KIND,
  DIMENSION_LABELS,
  type EvaluateStats,
  type IssueDraft,
  type QualityDimension,
  type RuleInput
} from './model.js';

const DIMENSIONS: QualityDimension[] = [
  'completeness',
  'uniqueness',
  'validity',
  'consistency'
];

/** 用截断前的全量聚合评分：明细条数变化不得影响维度与总分。 */
export function computeScoreFromStats(
  rules: RuleInput[],
  stats: EvaluateStats,
  evaluatedRows: number
): QualityScore {
  const dimensions: QualityDimensionScore[] = [];
  for (const dimension of DIMENSIONS) {
    const dimensionRules = rules.filter((rule) => DIMENSION_BY_KIND[rule.kind] === dimension);
    const applicable = dimensionRules.length > 0;
    const failedRecords = stats.failedRowsByDimension[dimension] ?? 0;
    const score =
      applicable && evaluatedRows > 0
        ? Math.max(0, Math.round((1 - failedRecords / evaluatedRows) * 10000) / 100)
        : null;
    dimensions.push({
      key: dimension,
      label: DIMENSION_LABELS[dimension],
      applicable,
      score,
      evaluatedRecords: evaluatedRows,
      failedRecords,
      weight: 0.25,
      evidence: applicable
        ? `${dimensionRules.length} 条规则，${failedRecords} / ${evaluatedRows} 行命中（全量统计）`
        : '未映射该维度规则，标记为未评估'
    });
  }

  const scored = dimensions.filter((dimension) => dimension.applicable && dimension.score !== null);
  const weightSum = scored.reduce((sum, dimension) => sum + dimension.weight, 0);
  const overall =
    scored.length === 0 || weightSum === 0
      ? null
      : Math.round(
          (scored.reduce((sum, dimension) => sum + (dimension.score ?? 0) * dimension.weight, 0) /
            weightSum) *
            100
        ) / 100;

  return {
    overall,
    dimensions,
    blockingIssues: stats.severity.blocking,
    evaluatedRows,
    formula:
      scored.length === 0
        ? '没有可评估维度'
        : `仅对已评估维度按等权平均：${scored.map((dimension) => `${dimension.label} ${dimension.score}`).join('；')}`
  };
}

/** 可解释质量评分：只对已映射且实际评估的维度计分，未评估维度不按满分处理。 */
export function computeScore(
  rules: RuleInput[],
  issues: IssueDraft[],
  evaluatedRows: number
): QualityScore {
  const failedRowsByDimension: Record<QualityDimension, Set<number>> = {
    completeness: new Set<number>(),
    uniqueness: new Set<number>(),
    validity: new Set<number>(),
    consistency: new Set<number>()
  };
  const severity = { blocking: 0, warning: 0, info: 0 };
  const issueRows = new Set<number>();
  const ruleById = new Map(rules.map((rule) => [rule.id, rule]));
  for (const issue of issues) {
    const rule = ruleById.get(issue.ruleId);
    if (!rule) {
      continue;
    }
    failedRowsByDimension[DIMENSION_BY_KIND[rule.kind]].add(issue.recordNumber);
    severity[issue.severity] += 1;
    issueRows.add(issue.recordNumber);
  }
  return computeScoreFromStats(
    rules,
    {
      issueCount: issues.length,
      issueRows: issueRows.size,
      severity,
      failedRowsByDimension: {
        completeness: failedRowsByDimension.completeness.size,
        uniqueness: failedRowsByDimension.uniqueness.size,
        validity: failedRowsByDimension.validity.size,
        consistency: failedRowsByDimension.consistency.size
      },
      detailStored: issues.length,
      detailLimit: issues.length,
      complete: true
    },
    evaluatedRows
  );
}
