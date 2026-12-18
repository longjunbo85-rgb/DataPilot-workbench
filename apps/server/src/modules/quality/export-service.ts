import type { QualityExportKind } from '@datapilot/contracts';
import { AppError } from '../../errors.js';
import type { AssetService } from '../assets/service.js';
import type { QualityRepository } from './repository.js';

const MAX_EXPORT_ROWS = 50000;

function csvCell(value: string | number | null | undefined): string {
  const text = value === null || value === undefined ? '' : String(value);
  if (/[",\n\r]/.test(text)) {
    return `"${text.replace(/"/g, '""')}"`;
  }
  return text;
}

function csv(rows: Array<Array<string | number | null | undefined>>): Buffer {
  return Buffer.from(`\uFEFF${rows.map((row) => row.map(csvCell).join(',')).join('\r\n')}\r\n`, 'utf8');
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** 与 QualityRepository.mapBatch 使用同一判定：旧批次截断且未记录全量聚合。 */
function isLegacyTruncatedCounts(counts: {
  truncated?: boolean;
  detail?: unknown;
  legacyTruncatedStats?: boolean;
}): boolean {
  return counts.legacyTruncatedStats === true || (counts.truncated === true && !counts.detail);
}

export interface ExportResult {
  fileName: string;
  contentType: string;
  buffer: Buffer;
}

export class QualityExportService {
  constructor(
    private readonly repo: QualityRepository,
    private readonly assets: AssetService
  ) {}

  generate(projectId: string, kind: QualityExportKind, batchId: string | undefined): ExportResult {
    if (!batchId) {
      throw new AppError(400, 'VALIDATION_FAILED', '导出治理成果必须指定检测批次', {
        details: [{ path: 'batchId', message: '缺少批次 ID' }]
      });
    }
    const batch = this.repo.findBatch(projectId, batchId);
    if (!batch) {
      throw new AppError(404, 'QUALITY_BATCH_NOT_FOUND', '检测批次不存在');
    }
    if (batch.status !== 'completed') {
      throw new AppError(409, 'EXPORT_NOT_READY', '检测批次尚未完成，不能导出');
    }
    const version = this.assets.getVersion(projectId, batch.asset_version_id);
    if (!version) {
      throw new AppError(404, 'ASSET_VERSION_NOT_FOUND', '资产版本不存在');
    }
    const fields = this.assets.listVersionFields(batch.asset_id);
    const plan = this.repo.findExecutedPlanForVersion(projectId, batch.asset_version_id);
    const counts = JSON.parse(batch.counts) as {
      issueCount: number;
      blockingCount: number;
      detail?: { stored: number; total: number; limit: number; complete: boolean; note: string };
      truncated?: boolean;
      legacyTruncatedStats?: boolean;
    };
    const detailCoverageText = isLegacyTruncatedCounts(counts)
      ? '历史截断，统计不可用'
      : counts.detail
        ? `stored ${counts.detail.stored}/${counts.detail.total}${counts.detail.complete ? ' 完整' : ' 不完整'}`
        : '未记录';

    if ((kind === 'review_csv' || kind === 'issues_csv') &&
        ((kind === 'review_csv' && (counts.truncated || counts.detail?.complete === false))
          || this.repo.countIssues(batchId, {}) > MAX_EXPORT_ROWS)) {
      throw new AppError(409, 'EXPORT_INCOMPLETE', '明细不完整，不能生成完整清单。请查看治理报告并分批检测');
    }
    switch (kind) {
      case 'cleaned_csv': {
        // Validate the whole export before sending a success response.
        const chunks: Buffer[] = [];
        let bytes = 0;
        let pending = '\uFEFF';
        let exported = 0;
        const append = (values: string[]) => {
          pending += values.map(csvCell).join(',') + '\r\n';
          if (pending.length >= 65536) {
            const chunk = Buffer.from(pending);
            bytes += chunk.byteLength;
            if (bytes > 128 * 1024 * 1024) {
              throw new AppError(413, 'EXPORT_TOO_LARGE', '治理后 CSV 超过 128 MiB，请分批导出');
            }
            chunks.push(chunk);
            pending = '';
          }
        };
        append(fields.map(field => field.name));
        this.assets.iterateVersionRows(projectId, batch.asset_version_id, row => {
          append(fields.map(field => row.r[field.stableKey] ?? ''));
          exported++;
        });
        if (exported !== version.coverage.scannedRows) {
          throw new AppError(409, 'EXPORT_INCOMPLETE', '实际导出行数与资产版本不一致，已取消下载');
        }
        chunks.push(Buffer.from(pending));
        return {
          fileName: `cleaned-${batch.asset_name}-v${batch.version_number ?? 1}.csv`,
          contentType: 'text/csv; charset=utf-8',
          buffer: Buffer.concat(chunks)
        };
      }
      case 'issues_csv': {
        const issues = this.repo.listIssues(batchId, {}, 0, MAX_EXPORT_ROWS);
        return {
          fileName: `quality-issues-${batchId.slice(0, 8)}.csv`,
          contentType: 'text/csv; charset=utf-8',
          buffer: csv([
            [
              '规则',
              '规则版本',
              '规则类型',
              '严重度',
              '异常码',
              '字段',
              '分片',
              '物理源行',
              '逻辑记录号',
              '业务主键',
              '原始值',
              '说明',
              '处理状态',
              '明细覆盖'
            ],
            ...issues.map((issue) => [
              issue.rule_name,
              issue.rule_version_id,
              issue.rule_kind,
              issue.severity,
              issue.issue_code,
              issue.field_key ?? '',
              issue.part_ordinal === null ? '' : issue.part_ordinal + 1,
              issue.source_row,
              issue.record_number,
              issue.business_key ?? '',
              issue.raw_value ?? '',
              issue.message,
              issue.status,
              detailCoverageText
            ])
          ])
        };
      }
      case 'rejects_csv': {
        const rejects = this.assets.listVersionRejects(projectId, batch.asset_version_id, MAX_EXPORT_ROWS);
        if (rejects.length < version.coverage.rejectedRows) throw new AppError(409,'EXPORT_INCOMPLETE','拒绝明细不完整，取消导出');
        return {
          fileName: `parse-rejects-${batchId.slice(0, 8)}.csv`,
          contentType: 'text/csv; charset=utf-8',
          buffer: csv([
            ['分片', '物理源行', '原因', '明细', '原始内容'],
            ...rejects.map((reject) => [
              reject.partOrdinal + 1,
              reject.sourceRow,
              reject.reason,
              reject.detail,
              reject.rawLine
            ])
          ])
        };
      }
      case 'review_csv': {
        const issues = this.repo
          .listIssues(batchId, { status: 'open' }, 0, MAX_EXPORT_ROWS)
          .filter(
            (issue) =>
              issue.severity === 'blocking' ||
              ['KEY_CONFLICT', 'KEY_NOT_UNIQUE', 'UNPARSEABLE_VALUE'].includes(issue.issue_code)
          );
        return {
          fileName: `review-list-${batchId.slice(0, 8)}.csv`,
          contentType: 'text/csv; charset=utf-8',
          buffer: csv([
            ['业务主键', '逻辑记录号', '字段', '异常码', '原始值', '说明', '明细覆盖'],
            ...issues.map((issue) => [
              issue.business_key ?? '',
              issue.record_number,
              issue.field_key ?? '',
              issue.issue_code,
              issue.raw_value ?? '',
              issue.message,
              detailCoverageText
            ])
          ])
        };
      }
      case 'changes_csv': {
        const changes = plan
          ? this.repo.listChanges(projectId, batch.asset_version_id, MAX_EXPORT_ROWS)
          : [];
        const recheck = plan?.recheck
          ? (JSON.parse(plan.recheck) as { ledger?: { stored: number; total: number; complete: boolean } })
          : null;
        const ledgerText = recheck?.ledger
          ? `stored ${recheck.ledger.stored}/${recheck.ledger.total}${recheck.ledger.complete ? ' 完整' : ' 不完整'}`
          : '未记录';
        return {
          fileName: `data-changes-${batchId.slice(0, 8)}.csv`,
          contentType: 'text/csv; charset=utf-8',
          buffer: csv([
            ['分片', '物理源行', '字段', '原值', '修改后值', '原因', '动作', '时间', '台账覆盖'],
            ...changes.map((change) => [
              change.part_id ? change.part_id.slice(0, 8) : '',
              change.source_row,
              change.field_key ?? '',
              change.before_value ?? '',
              change.after_value ?? '',
              change.reason,
              change.action,
              change.created_at,
              ledgerText
            ])
          ])
        };
      }
      case 'report_json': {
        const detail = this.buildSummary(projectId, batchId);
        return {
          fileName: `quality-report-${batchId.slice(0, 8)}.json`,
          contentType: 'application/json; charset=utf-8',
          buffer: Buffer.from(JSON.stringify(detail, null, 2), 'utf8')
        };
      }
      case 'report_html':
      default: {
        const summary = this.buildSummary(projectId, batchId);
        return {
          fileName: `quality-report-${batchId.slice(0, 8)}.html`,
          contentType: 'text/html; charset=utf-8',
          buffer: Buffer.from(this.renderHtml(summary), 'utf8')
        };
      }
    }
  }

  private buildSummary(projectId: string, batchId: string): Record<string, unknown> {
    const batch = this.repo.findBatch(projectId, batchId);
    if (!batch) {
      throw new AppError(404, 'QUALITY_BATCH_NOT_FOUND', '检测批次不存在');
    }
    const counts = JSON.parse(batch.counts) as {
      issueCount: number;
      issueRows: number;
      blockingCount: number;
      warningCount: number;
      infoCount: number;
      detail?: { stored: number; total: number; limit: number; complete: boolean; note: string };
      truncated?: boolean;
      legacyTruncatedStats?: boolean;
    };
    const legacyStats = isLegacyTruncatedCounts(counts);
    if (legacyStats) {
      counts.legacyTruncatedStats = true;
    }
    const issueRules = this.repo.issuesByRule(batchId);
    const storedIssues = this.repo.countIssues(batchId, {});
    const coverage = counts.detail ?? {
      stored: storedIssues,
      total: counts.issueCount,
      limit: 20000,
      complete: storedIssues >= counts.issueCount,
      note:
        storedIssues >= counts.issueCount
          ? '未记录明细覆盖，但已保存明细数与总数一致'
          : '历史批次未记录明细覆盖，已保存明细少于总数，明细分页与导出不完整'
    };
    if (legacyStats) {
      coverage.note =
        '历史批次在旧版本中截断且未记录全量聚合；阻断、异常与评分可能偏低，不能作为完整结论，请重新检测';
    }
    const plan = this.repo.findExecutedPlanForVersion(projectId, batch.asset_version_id);
    const version = this.assets.getVersion(projectId, batch.asset_version_id);
    let cleaningRecheck = plan?.recheck
      ? (JSON.parse(plan.recheck) as Record<string, unknown>)
      : null;
    if (cleaningRecheck && !cleaningRecheck['coverage']) {
      const stored = this.repo.countIssues(
        String((cleaningRecheck['after'] as { batchId?: string })?.batchId ?? batchId),
        {}
      );
      cleaningRecheck = {
        ...cleaningRecheck,
        diff: {
          ...(cleaningRecheck['diff'] as Record<string, unknown>),
          resolved: null,
          remaining: null,
          introduced: null
        },
        coverage: {
          before: null,
          after: coverage,
          fingerprintsComparable: false,
          canConclude: false,
          note: `历史清洗计划未记录复检覆盖信息（当前复检明细保存 ${stored} 条），不展示完整对账结论`
        },
        ledger: cleaningRecheck['ledger'] ?? {
          stored: 0,
          total: 0,
          complete: false,
          note: '历史清洗计划未记录变更台账覆盖'
        }
      };
    }
    if (cleaningRecheck && !(cleaningRecheck['coverage'] as {canConclude?:boolean})?.canConclude) {
      for (const key of ['before','after']) {
        cleaningRecheck[key] = {...(cleaningRecheck[key] as object), issueRows:null, blockingCount:null};
      }
      cleaningRecheck['qualityBefore'] = cleaningRecheck['qualityAfter'] = null;
    }
    return {
      generatedAt: new Date().toISOString(),
      asset: { id: batch.asset_id, name: batch.asset_name },
      version: {
        id: batch.asset_version_id,
        number: batch.version_number ?? (version?.versionNumber ?? 1),
        contentHash: version?.contentHash ?? null
      },
      batch: {
        id: batch.id,
        status: batch.status,
        createdAt: batch.created_at,
        finishedAt: batch.finished_at,
        counts: legacyStats ? {...counts, blockingCount:null, warningCount:null, infoCount:null, issueRows:null} : counts,
        coverage,
        score: !legacyStats && batch.score ? (JSON.parse(batch.score) as unknown) : null
      },
      ruleVersions: (JSON.parse(batch.rule_snapshot) as Array<Record<string, unknown>>).map((rule) => ({
        ruleId: rule['id'],
        name: rule['name'],
        kind: rule['kind'],
        versionId: rule['versionId'],
        severity: rule['severity']
      })),
      issuesByRule: issueRules.map((row) => ({
        ruleId: row.rule_id,
        ruleName: row.rule_name,
        kind: row.rule_kind,
        severity: row.severity,
        count: row.count,
        affectedRows: row.affected_rows
      })),
      issuesByRuleComplete: coverage.complete,
      issuesBySeverityReliable: !legacyStats,
      issuesBySeverity: legacyStats ? null : {
        blocking: counts.blockingCount,
        warning: counts.warningCount,
        info: counts.infoCount
      },
      cleaningRecheck
    };
  }

  private renderHtml(summary: Record<string, unknown>): string {
    const asset = summary['asset'] as { name: string };
    const batch = summary['batch'] as {
      id: string;
      counts: {
        scannedRows: number;
        rejectedRows: number;
        issueRows: number;
        issueCount: number;
        blockingCount: number;
        warningCount: number;
        infoCount: number;
        truncated?: boolean;
        legacyTruncatedStats?: boolean;
      };
      coverage?: { stored: number; total: number; limit: number; complete: boolean; note: string };
    };
    const scoreValue = summary['batch'] as { score?: { overall?: number | null; dimensions?: Array<Record<string, unknown>> } };
    const recheck = summary['cleaningRecheck'] as
      | {
          before: Record<string, number>;
          after: Record<string, number>;
          diff: {
            resolved: number | null;
            remaining: number | null;
            introduced: number | null;
            removedRows: number;
          };
          coverage?: { canConclude: boolean; note: string };
          ledger?: { stored: number; total: number; complete: boolean; note: string };
          reconciliation: Record<string, unknown>;
        }
      | null;
    const rules = summary['issuesByRule'] as Array<{
      ruleName: string;
      kind: string;
      severity: string;
      count: number;
      affectedRows: number;
    }>;
    const overall = scoreValue.score?.overall ?? null;
    const legacy = batch.counts.legacyTruncatedStats === true;
    const dimensions = scoreValue.score?.dimensions ?? [];
    return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8" />
<title>治理报告 · ${escapeHtml(asset.name)}</title>
<style>
  body{font-family:"Segoe UI","Microsoft YaHei",system-ui,sans-serif;color:#151b1d;background:#f6f8f8;margin:0;padding:32px}
  main{max-width:960px;margin:0 auto;background:#fff;border:1px solid #e2e8e8;border-radius:10px;padding:28px 32px}
  h1{font-size:22px;margin:0 0 6px} h2{font-size:15px;margin:26px 0 10px;color:#0b5f58}
  p,td,th,li{font-size:13px;line-height:1.65} .meta{color:#5c6a6e;font-size:12px}
  table{width:100%;border-collapse:collapse;margin-top:8px}
  th,td{border:1px solid #e4e9e9;padding:7px 9px;text-align:left}
  th{background:#f4f7f7;font-weight:600}
  .kpis{display:grid;grid-template-columns:repeat(4,1fr);gap:12px;margin-top:14px}
  .kpi{border:1px solid #e4e9e9;border-radius:8px;padding:10px 12px}
  .kpi b{display:block;font-size:20px;margin-top:4px}
  .blocking{color:#982015;font-weight:600}
  footer{margin-top:24px;color:#7c888d;font-size:11px}
</style></head><body><main>
<h1>数据治理报告 · ${escapeHtml(asset.name)}</h1>
<p class="meta">批次 ${escapeHtml(batch.id)} · 生成时间 ${escapeHtml(String(summary['generatedAt']))}</p>
<div class="kpis">
  <div class="kpi"><span>扫描行数</span><b>${batch.counts.scannedRows}</b></div>
  <div class="kpi"><span>解析拒绝</span><b>${batch.counts.rejectedRows}</b></div>
  <div class="kpi"><span>异常记录</span><b>${batch.counts.issueRows ?? '不可用'}</b></div>
  <div class="kpi"><span>阻断问题</span><b class="blocking">${legacy ? '不可用（历史截断）' : batch.counts.blockingCount}</b></div>
</div>
<p class="meta">明细覆盖：${escapeHtml(batch.coverage?.note ?? '未记录明细覆盖')}</p>
<h2>质量评分</h2>
<p>总体评分：<b>${legacy ? '不可用（历史截断）' : overall === null ? '未评估' : `${overall}`}</b>${!legacy && batch.counts.blockingCount > 0 ? '（仍有阻断问题，不能因总分较高而忽略）' : ''}</p>
<ul>${dimensions
      .map(
        (dimension) =>
          `<li>${escapeHtml(String(dimension['label']))}：${
            dimension['score'] === null ? '未评估' : String(dimension['score'])
          } · ${escapeHtml(String(dimension['evidence']))}</li>`
      )
      .join('')}</ul>
<h2>异常分布</h2>
<table><thead><tr><th>规则</th><th>类型</th><th>严重度</th><th>异常数</th><th>影响记录</th></tr></thead><tbody>
${rules
  .map(
    (rule) =>
      `<tr><td>${escapeHtml(rule.ruleName)}</td><td>${escapeHtml(rule.kind)}</td><td>${escapeHtml(
        rule.severity
      )}</td><td>${rule.count}</td><td>${rule.affectedRows}</td></tr>`
  )
  .join('')}
</tbody></table>
${
  recheck
    ? `<h2>治理前后对比与对账</h2>
<table><thead><tr><th>指标</th><th>治理前</th><th>治理后</th></tr></thead><tbody>
<tr><td>记录数</td><td>${recheck.before['rowCount']}</td><td>${recheck.after['rowCount']}</td></tr>
<tr><td>异常记录</td><td>${recheck.before['issueRows'] ?? '不可用'}</td><td>${recheck.after['issueRows'] ?? '不可用'}</td></tr>
<tr><td>阻断问题</td><td>${recheck.before['blockingCount'] ?? '不可用'}</td><td>${recheck.after['blockingCount'] ?? '不可用'}</td></tr>
</tbody></table>
${
  recheck.coverage?.canConclude === false
    ? `<p class="blocking">复检无法完整对账：${escapeHtml(recheck.coverage.note)}</p>
<p>已解决、剩余与新出现数量不予展示，避免把截断明细误报为全部解决。${escapeHtml(
        recheck.ledger?.note ?? ''
      )}</p>`
    : `<p>已解决 ${recheck.diff.resolved}，剩余 ${recheck.diff.remaining}，新出现 ${recheck.diff.introduced}，移除重复 ${recheck.diff.removedRows}。</p>`
}
<p>${escapeHtml(String(recheck.reconciliation['statement']))}</p>`
    : '<h2>治理前后对比</h2><p>该批次尚未执行清洗，仅包含检测结果。</p>'
}
<footer>数据来源与版本、规则版本、批次与执行时间均随报告记录；统计来自实际检测结果。</footer>
</main></body></html>`;
  }
}
