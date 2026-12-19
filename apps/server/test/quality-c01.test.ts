import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  CleaningApplier,
  QualityEvaluator,
  type FieldInput,
  type RowInput,
  type RuleInput
} from '@datapilot/quality';
import type { AssetDetail, CleaningPlan, QualityBatch, QualityBatchDetail, QualityIssuePage } from '@datapilot/contracts';
import { createTestRuntime, type TestRuntime } from './helpers.js';

/**
 * C01 专项：先按目标语义写断言，用于在修复前复现失败。
 * 部分新字段在修复前不存在，使用局部结构断言，避免依赖尚未更新的契约类型。
 */

interface DetailCoverage {
  stored: number;
  total: number;
  limit: number;
  complete: boolean;
  note: string;
}

interface C01Counts {
  scannedRows: number;
  rejectedRows: number;
  issueRows: number;
  issueCount: number;
  blockingCount: number;
  warningCount: number;
  infoCount: number;
  truncated?: boolean;
  legacyTruncatedStats?: boolean;
  detail?: DetailCoverage;
}

interface C01Recheck {
  before: { rowCount: number; issueRows: number; issueCount: number; blockingCount: number };
  after: {
    batchId: string;
    rowCount: number;
    issueRows: number;
    issueCount: number;
    blockingCount: number;
  };
  diff: { resolved: number | null; remaining: number | null; introduced: number | null; removedRows: number };
  coverage?: {
    before: DetailCoverage | null;
    after: DetailCoverage;
    fingerprintsComparable: boolean;
    canConclude: boolean;
    note: string;
  };
  ledger?: { stored: number; total: number; complete: boolean; note: string };
  reconciliation: { balanced: boolean; statement: string };
}

interface C01Plan extends Omit<CleaningPlan, 'recheck'> {
  recheck?: C01Recheck | null;
  ledgerCoverage?: { stored: number; total: number; complete: boolean; note: string };
}

interface C01IssuePage extends QualityIssuePage {
  coverage?: DetailCoverage;
}

const HEADER = 'id,warn,block';

let runtime: TestRuntime;

async function call<T>(
  url: string,
  method: 'GET' | 'POST' | 'PATCH' = 'GET',
  payload?: unknown,
  headers?: Record<string, string>
): Promise<T> {
  const response = await runtime.app.inject({
    method,
    url,
    payload: payload as never,
    headers
  });
  if (response.statusCode >= 400) {
    throw new Error(`${method} ${url} -> ${response.statusCode}: ${response.body}`);
  }
  if (response.statusCode === 204) {
    return undefined as T;
  }
  return (response.json() as { data: T }).data;
}

async function createProject(name: string): Promise<string> {
  const project = await call<{ id: string }>('/api/v1/projects', 'POST', { name }, {
    'idempotency-key': randomUUID()
  });
  return project.id;
}

async function importCsv(projectId: string, fileName: string, content: string): Promise<AssetDetail> {
  const source = await call<{ id: string }>(`/api/v1/projects/${projectId}/data-sources`, 'POST', {
    name: `C01-${randomUUID().slice(0, 6)}`
  });
  const batch = await call<{ id: string }>(`/api/v1/projects/${projectId}/ingest/batches`, 'POST', {
    sourceId: source.id
  });
  const upload = await runtime.app.inject({
    method: 'POST',
    url: `/api/v1/projects/${projectId}/ingest/batches/${batch.id}/files?name=${encodeURIComponent(fileName)}`,
    payload: Buffer.from(content, 'utf8'),
    headers: { 'content-type': 'text/csv' }
  });
  if (upload.statusCode >= 400) {
    throw new Error(`upload -> ${upload.statusCode}: ${upload.body}`);
  }
  const commit = await call<{ assets: Array<{ assetId: string }> }>(
    `/api/v1/projects/${projectId}/ingest/batches/${batch.id}/commit`,
    'POST',
    {}
  );
  return call<AssetDetail>(`/api/v1/projects/${projectId}/assets/${commit.assets[0]!.assetId}`);
}

async function createRule(
  projectId: string,
  name: string,
  fieldKey: string,
  severity: 'blocking' | 'warning'
): Promise<void> {
  await call(`/api/v1/projects/${projectId}/quality/rules`, 'POST', {
    name,
    kind: 'not_null',
    severity,
    args: { fieldKeys: [fieldKey] }
  });
}

async function mapAllRules(projectId: string, versionId: string): Promise<void> {
  const rules = await call<{ items: Array<{ id: string; args: { fieldKeys: string[] } }> }>(
    `/api/v1/projects/${projectId}/quality/rules`
  );
  for (const rule of rules.items) {
    await call(`/api/v1/projects/${projectId}/quality/mappings`, 'POST', {
      ruleId: rule.id,
      assetVersionId: versionId,
      fieldKeys: rule.args.fieldKeys
    });
  }
}

async function waitBatch(projectId: string, batchId: string): Promise<QualityBatch> {
  const started = Date.now();
  for (;;) {
    const batch = await call<QualityBatch>(
      `/api/v1/projects/${projectId}/quality/batches/${batchId}`
    );
    if (['completed', 'failed', 'cancelled'].includes(batch.status)) {
      return batch;
    }
    if (Date.now() - started > 60000) {
      throw new Error(`batch timeout: ${batch.status}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

async function startBatch(projectId: string, versionId: string): Promise<QualityBatch> {
  const created = await call<QualityBatch>(`/api/v1/projects/${projectId}/quality/batches`, 'POST', {
    assetVersionId: versionId
  });
  return waitBatch(projectId, created.id);
}

async function setupWarningBlockDataset(
  name: string,
  rowCount: number
): Promise<{ projectId: string; asset: AssetDetail; batch: QualityBatch; counts: C01Counts }> {
  const lines = [HEADER];
  for (let index = 1; index <= rowCount; index += 1) {
    if (index === rowCount) {
      lines.push(`R${index},ok,`);
    } else {
      lines.push(`R${index},,ok`);
    }
  }
  const projectId = await createProject(name);
  const asset = await importCsv(projectId, 'c01.csv', `${lines.join('\n')}\n`);
  const versionId = asset.activeVersion!.version.id;
  await createRule(projectId, '缺失-警告', 'col_warn', 'warning');
  await createRule(projectId, '缺失-阻断', 'col_block', 'blocking');
  await mapAllRules(projectId, versionId);
  const batch = await startBatch(projectId, versionId);
  return { projectId, asset, batch, counts: batch.counts as unknown as C01Counts };
}

function field(stableKey: string, logicalType: FieldInput['logicalType'] = 'string'): FieldInput {
  return { stableKey, name: stableKey, logicalType };
}

function rowInput(recordNumber: number, values: Record<string, string>, partOrdinal = 0): RowInput {
  return {
    recordNumber,
    partOrdinal,
    partId: `p${partOrdinal}`,
    sourceRow: recordNumber + 1,
    values,
    parseErrors: {}
  };
}

function rule(
  id: string,
  name: string,
  kind: RuleInput['kind'],
  fieldKeys: string[],
  severity: RuleInput['severity'],
  extra: Partial<RuleInput> = {}
): RuleInput {
  return {
    id,
    versionId: `${id}-v1`,
    name,
    kind,
    severity,
    args: { fieldKeys },
    fieldKeys,
    keyFields: [],
    ...extra
  };
}

beforeEach(async () => {
  runtime = await createTestRuntime();
});

afterEach(async () => {
  delete process.env.DATAPILOT_QUALITY_DETAIL_LIMIT;
  await runtime.close();
});

describe('C01-A 截断与全量统计', () => {
  it('评估器在明细截断前保留全量计数、严重度与维度失败行', () => {
    const fields = [field('col_a'), field('col_b')];
    const rules = [
      rule('r-warn', '警告缺失', 'not_null', ['col_a'], 'warning'),
      rule('r-block', '阻断缺失', 'not_null', ['col_b'], 'blocking')
    ];
    const evaluator = new QualityEvaluator(rules, fields, { maxIssues: 3 });
    for (let index = 1; index <= 5; index += 1) {
      evaluator.addRow(rowInput(index, { col_a: '', col_b: '' }));
    }
    const result = evaluator.finish() as unknown as {
      issueCount: number;
      truncated: boolean;
      issues: unknown[];
      stats?: {
        issueRows: number;
        severity: { blocking: number; warning: number; info: number };
        failedRowsByDimension: Record<string, number>;
        detailStored: number;
        complete: boolean;
      };
    };
    expect(result.issueCount).toBe(10);
    expect(result.issues).toHaveLength(3);
    expect(result.truncated).toBe(true);
    expect(result.stats?.issueRows).toBe(5);
    expect(result.stats?.severity).toEqual({ blocking: 5, warning: 5, info: 0 });
    expect(result.stats?.failedRowsByDimension.completeness).toBe(5);
    expect(result.stats?.detailStored).toBe(3);
    expect(result.stats?.complete).toBe(false);
  });

  it('19,999 / 20,000 / 20,001 三组：末条阻断、全量计数与保存上限正确', async () => {
    for (const rowCount of [19999, 20000, 20001]) {
      const { counts } = await setupWarningBlockDataset(`C01 截断 ${rowCount}`, rowCount);
      expect(counts.scannedRows).toBe(rowCount);
      expect(counts.issueCount).toBe(rowCount);
      expect(counts.blockingCount).toBe(1);
      expect(counts.warningCount).toBe(rowCount - 1);
      expect(counts.infoCount).toBe(0);
      expect(counts.issueRows).toBe(rowCount);
      expect(counts.detail?.stored).toBe(Math.min(rowCount, 20000));
      expect(counts.detail?.total).toBe(rowCount);
      expect(counts.detail?.limit).toBe(20000);
      expect(counts.detail?.complete).toBe(rowCount <= 20000);
    }
  });

  it('截断批次的详情与列表使用全量严重度，并明确明细覆盖', async () => {
    const { projectId, batch, counts } = await setupWarningBlockDataset('C01 详情覆盖', 20001);
    expect(counts.blockingCount).toBe(1);
    expect(counts.detail?.complete).toBe(false);

    const detail = await call<QualityBatchDetail & { coverage?: DetailCoverage }>(
      `/api/v1/projects/${projectId}/quality/batches/${batch.id}/detail`
    );
    expect(detail.issuesBySeverity.blocking).toBe(1);
    expect(detail.issuesBySeverity.warning).toBe(20000);
    expect(detail.coverage?.stored).toBe(20000);
    expect(detail.coverage?.total).toBe(20001);
    expect(detail.coverage?.complete).toBe(false);

    const page = await call<C01IssuePage>(
      `/api/v1/projects/${projectId}/quality/batches/${batch.id}/issues?limit=5`
    );
    expect(page.total).toBe(20000);
    expect(page.coverage?.total).toBe(20001);
    expect(page.coverage?.stored).toBe(20000);
    expect(page.coverage?.complete).toBe(false);
    expect(page.coverage?.note).toContain('20000');
  });

  it('调低明细上限后总数、阻断与评分不变', async () => {
    const normal = await setupWarningBlockDataset('C01 上限对照', 20001);
    const normalScore = normal.batch.score?.overall;
    expect(normal.counts.blockingCount).toBe(1);

    process.env.DATAPILOT_QUALITY_DETAIL_LIMIT = '100';
    const limited = await setupWarningBlockDataset('C01 低上限', 20001);
    expect(limited.counts.issueCount).toBe(20001);
    expect(limited.counts.blockingCount).toBe(1);
    expect(limited.counts.warningCount).toBe(20000);
    expect(limited.counts.detail?.limit).toBe(100);
    expect(limited.counts.detail?.stored).toBe(100);
    expect(limited.counts.detail?.complete).toBe(false);
    expect(limited.batch.score?.overall).toBe(normalScore);
  });

  it('调低明细上限后非零评分与维度失败行不变', async () => {
    async function run(name: string): Promise<{ counts: C01Counts; overall: number | null }> {
      const lines = ['id,warn,date,block'];
      for (let index = 1; index <= 20001; index += 1) {
        const warn = index <= 10000 ? '' : 'ok';
        const block = index === 20001 ? '' : 'ok';
        lines.push(`R${index},${warn},2026-02-30,${block}`);
      }
      const projectId = await createProject(name);
      const asset = await importCsv(projectId, 'score.csv', `${lines.join('\n')}\n`);
      const versionId = asset.activeVersion!.version.id;
      await createRule(projectId, '缺失-警告', 'col_warn', 'warning');
      await call(`/api/v1/projects/${projectId}/quality/rules`, 'POST', {
        name: '日期非法',
        kind: 'date_check',
        severity: 'warning',
        args: { fieldKeys: ['col_date'] }
      });
      await createRule(projectId, '缺失-阻断', 'col_block', 'blocking');
      await mapAllRules(projectId, versionId);
      const batch = await startBatch(projectId, versionId);
      return { counts: batch.counts as unknown as C01Counts, overall: batch.score?.overall ?? null };
    }

    const normal = await run('C01 非零评分对照');
    expect(normal.counts.issueCount).toBe(30002);
    expect(normal.counts.warningCount).toBe(30001);
    expect(normal.counts.blockingCount).toBe(1);
    expect(normal.overall).toBe(25);

    process.env.DATAPILOT_QUALITY_DETAIL_LIMIT = '100';
    const limited = await run('C01 非零评分低上限');
    expect(limited.counts.issueCount).toBe(30002);
    expect(limited.counts.warningCount).toBe(30001);
    expect(limited.counts.blockingCount).toBe(1);
    expect(limited.counts.detail?.stored).toBe(100);
    expect(limited.overall).toBe(normal.overall);
  });

  it('同一记录同维度命中多条规则只计一条失败行', () => {
    const fields = [field('col_a'), field('col_b')];
    const rules = [
      rule('r1', '缺失A', 'not_null', ['col_a'], 'warning'),
      rule('r2', '缺失B', 'not_null', ['col_b'], 'blocking')
    ];
    const evaluator = new QualityEvaluator(rules, fields, { maxIssues: 100 });
    evaluator.addRow(rowInput(1, { col_a: '', col_b: '' }));
    const result = evaluator.finish() as unknown as {
      issueCount: number;
      stats?: { issueRows: number; failedRowsByDimension: Record<string, number> };
    };
    expect(result.issueCount).toBe(2);
    expect(result.stats?.issueRows).toBe(1);
    expect(result.stats?.failedRowsByDimension.completeness).toBe(1);
  });

  it('复检前后都超限时返回不完整原因，不给出完整解决结论', async () => {
    const rows: string[] = [HEADER];
    rows.push('R1,,ok');
    rows.push('R1,,ok');
    for (let index = 3; index <= 40001; index += 1) {
      rows.push(`R${index},,ok`);
    }
    rows.push('R40002,ok,');
    const projectId = await createProject('C01 截断复检');
    const asset = await importCsv(projectId, 'c01-recheck.csv', `${rows.join('\n')}\n`);
    const versionId = asset.activeVersion!.version.id;
    await createRule(projectId, '缺失-警告', 'col_warn', 'warning');
    await createRule(projectId, '缺失-阻断', 'col_block', 'blocking');
    await mapAllRules(projectId, versionId);
    const before = await startBatch(projectId, versionId);
    const beforeCounts = before.counts as unknown as C01Counts;
    expect(beforeCounts.issueCount).toBe(40002);
    expect(beforeCounts.blockingCount).toBe(1);
    expect(beforeCounts.detail?.complete).toBe(false);

    const plan = await call<C01Plan>(`/api/v1/projects/${projectId}/quality/cleaning-plans`, 'POST', {
      assetVersionId: versionId,
      batchId: before.id,
      keyFields: ['col_id'],
      options: { actions: [], removeExactDuplicates: true }
    });
    expect(plan.preview.duplicateRows).toBe(1);
    const executed = await call<C01Plan>(
      `/api/v1/projects/${projectId}/quality/cleaning-plans/${plan.id}/execute`,
      'POST',
      { expectedVersionId: versionId }
    );
    const recheck = executed.recheck!;
    expect(recheck.before.issueCount).toBe(40002);
    expect(recheck.after.issueCount).toBe(40001);
    expect(recheck.before.blockingCount).toBe(1);
    expect(recheck.after.blockingCount).toBe(1);
    expect(recheck.coverage?.canConclude).toBe(false);
    expect(recheck.coverage?.fingerprintsComparable).toBe(false);
    expect(recheck.coverage?.note).toMatch(/明细|截断/);
    expect(recheck.diff.resolved).toBeNull();
    expect(recheck.diff.remaining).toBeNull();
    expect(recheck.diff.introduced).toBeNull();
    expect(recheck.ledger?.complete).toBe(true);

    const html = await runtime.app.inject({
      method: 'GET',
      url: `/api/v1/projects/${projectId}/quality/exports?kind=report_html&batchId=${recheck.after.batchId}`
    });
    expect(html.statusCode).toBe(200);
    expect(html.body).toContain('无法完整对账');
    expect(html.body).toContain('20000');

    const jsonResponse = await runtime.app.inject({
      method: 'GET',
      url: `/api/v1/projects/${projectId}/quality/exports?kind=report_json&batchId=${recheck.after.batchId}`
    });
    const report = JSON.parse(jsonResponse.body) as {
      batch: { counts: C01Counts };
      cleaningRecheck: { coverage: { canConclude: boolean }; diff: { resolved: number | null } };
    };
    expect(report.batch.counts.detail?.complete).toBe(false);
    expect(report.cleaningRecheck.coverage.canConclude).toBe(false);
    expect(report.cleaningRecheck.diff.resolved).toBeNull();

    const issuesCsv = await runtime.app.inject({
      method: 'GET',
      url: `/api/v1/projects/${projectId}/quality/exports?kind=issues_csv&batchId=${recheck.after.batchId}`
    });
    expect(issuesCsv.body.split(/\r?\n/)[0]).toContain('明细覆盖');
    expect(issuesCsv.body).toContain('20000');
  });

  it('历史截断批次不补造统计，API/HTML/JSON/CSV 不得误报零阻断或全部解决', async () => {
    const { projectId, asset, batch } = await setupWarningBlockDataset('C01 历史截断批次', 20001);
    const versionId = asset.activeVersion!.version.id;
    // 模拟旧版本落库形态：截断为真、无 detail 覆盖、阻断计数被截断成 0。
    runtime.db.db
      .prepare('UPDATE quality_batches SET counts = ? WHERE id = ?')
      .run(
        JSON.stringify({
          scannedRows: 20001,
          rejectedRows: 0,
          issueRows: 20001,
          issueCount: 20001,
          blockingCount: 0,
          warningCount: 20000,
          infoCount: 0,
          truncated: true
        }),
        batch.id
      );

    const reread = await call<QualityBatch>(
      `/api/v1/projects/${projectId}/quality/batches/${batch.id}`
    );
    const counts = reread.counts as unknown as C01Counts;
    expect(counts.legacyTruncatedStats).toBe(true);
    expect(counts.detail).toBeUndefined();

    const detail = await call<
      QualityBatchDetail & {
        coverage?: DetailCoverage;
        issuesByRuleComplete?: boolean;
        issuesBySeverityReliable?: boolean;
      }
    >(`/api/v1/projects/${projectId}/quality/batches/${batch.id}/detail`);
    expect(detail.issuesBySeverityReliable).toBe(false);
    expect(detail.issuesByRuleComplete).toBe(false);
    expect(detail.coverage?.complete).toBe(false);
    expect(detail.coverage?.note).toContain('历史批次');

    const page = await call<C01IssuePage>(
      `/api/v1/projects/${projectId}/quality/batches/${batch.id}/issues?limit=5`
    );
    expect(page.total).toBe(20000);
    expect(page.coverage?.complete).toBe(false);
    expect(page.coverage?.note).toContain('历史批次');

    const html = await runtime.app.inject({
      method: 'GET',
      url: `/api/v1/projects/${projectId}/quality/exports?kind=report_html&batchId=${batch.id}`
    });
    expect(html.statusCode).toBe(200);
    expect(html.body).toContain('不可用（历史截断）');
    expect(html.body).toContain('历史批次在旧版本中截断');

    const jsonResponse = await runtime.app.inject({
      method: 'GET',
      url: `/api/v1/projects/${projectId}/quality/exports?kind=report_json&batchId=${batch.id}`
    });
    const report = JSON.parse(jsonResponse.body) as {
      batch: { counts: C01Counts; coverage: DetailCoverage };
    };
    expect(report.batch.counts.legacyTruncatedStats).toBe(true);
    expect(report.batch.coverage.complete).toBe(false);
    expect(report.batch.coverage.note).toContain('历史批次');

    const issuesCsv = await runtime.app.inject({
      method: 'GET',
      url: `/api/v1/projects/${projectId}/quality/exports?kind=issues_csv&batchId=${batch.id}`
    });
    expect(issuesCsv.body.split(/\r?\n/)[0]).toContain('明细覆盖');
    expect(issuesCsv.body).toContain('历史截断，统计不可用');

    // 旧清洗计划缺少 coverage/ledger 时，服务端保守归一，不沿用旧的解决数。
    const plan = await call<C01Plan>(`/api/v1/projects/${projectId}/quality/cleaning-plans`, 'POST', {
      assetVersionId: versionId,
      batchId: batch.id,
      keyFields: ['col_id'],
      options: { actions: [], removeExactDuplicates: true }
    });
    runtime.db.db
      .prepare("UPDATE cleaning_plans SET recheck = ?, status = 'executed', executed_at = ? WHERE id = ?")
      .run(
        JSON.stringify({
          batchId: batch.id,
          assetVersionId: versionId,
          before: {
            rowCount: 20001,
            rejectedRows: 0,
            issueRows: 20001,
            issueCount: 20001,
            blockingCount: 1
          },
          after: {
            batchId: batch.id,
            rowCount: 20001,
            rejectedRows: 0,
            issueRows: 20001,
            issueCount: 20001,
            blockingCount: 1
          },
          diff: { resolved: 20000, remaining: 1, introduced: 0, removedRows: 0 },
          reconciliation: {
            inputRecords: 20001,
            acceptedRows: 20001,
            rejectedRows: 0,
            outputRows: 20001,
            removedRows: 0,
            reviewRows: 0,
            balanced: true,
            statement: '历史对账'
          },
          qualityBefore: null,
          qualityAfter: null
        }),
        new Date().toISOString(),
        plan.id
      );
    const legacyPlan = await call<C01Plan>(
      `/api/v1/projects/${projectId}/quality/cleaning-plans/${plan.id}`
    );
    expect(legacyPlan.recheck?.coverage?.canConclude).toBe(false);
    expect(legacyPlan.recheck?.coverage?.fingerprintsComparable).toBe(false);
    expect(legacyPlan.recheck?.coverage?.note).toContain('历史清洗计划');
    expect(legacyPlan.recheck?.diff.resolved).toBeNull();
    expect(legacyPlan.recheck?.diff.remaining).toBeNull();
    expect(legacyPlan.recheck?.diff.introduced).toBeNull();
    expect(legacyPlan.ledgerCoverage?.complete).toBe(false);
  });
});

describe('C01-B 重复识别与安全清洗', () => {
  const fields = [field('col_code'), field('col_date', 'date'), field('col_amount')];

  it('未知值与空值在去重勾选后仍保留两行', () => {
    const applier = new CleaningApplier(fields, {
      actions: ['trim_whitespace', 'normalize_placeholder', 'normalize_date'],
      removeExactDuplicates: true
    });
    const first = applier.apply(
      rowInput(1, { col_code: '001', col_date: '2026-06-01', col_amount: '未知' })
    );
    const second = applier.apply(
      rowInput(2, { col_code: '001', col_date: '2026-06-01', col_amount: '' })
    );
    expect(first.removed).toBe(false);
    expect(second.removed).toBe(false);
    const preview = applier.finish() as unknown as { rowCount: number; suspectedDuplicateRows?: number };
    expect(preview.rowCount).toBe(2);
    expect(preview.suspectedDuplicateRows ?? 0).toBe(0);
  });

  it('占位符仅在字段级确认后才变更，标准化相同只标记疑似', () => {
    const applier = new CleaningApplier(fields, {
      actions: ['normalize_placeholder'],
      removeExactDuplicates: true,
      confirmedPlaceholderFields: ['col_amount']
    });
    const first = applier.apply(
      rowInput(1, { col_code: '001', col_date: '2026-06-01', col_amount: '未知' })
    );
    expect(first.values.col_amount).toBe('');
    const second = applier.apply(
      rowInput(2, { col_code: '001', col_date: '2026-06-01', col_amount: '' })
    );
    expect(second.removed).toBe(false);
    const preview = applier.finish() as unknown as {
      rowCount: number;
      suspectedDuplicateRows?: number;
    };
    expect(preview.rowCount).toBe(2);
    expect(preview.suspectedDuplicateRows).toBe(1);
  });

  it('仅空格、日期格式、前导零不同的记录不被误删', () => {
    const applier = new CleaningApplier(fields, {
      actions: ['trim_whitespace', 'normalize_date'],
      removeExactDuplicates: true
    });
    const outcomes = [
      applier.apply(rowInput(1, { col_code: '001', col_date: '2026-06-01', col_amount: '10.00' })),
      applier.apply(rowInput(2, { col_code: '001', col_date: '2026/6/1', col_amount: ' 10.00 ' })),
      applier.apply(rowInput(3, { col_code: '1', col_date: '2026-06-01', col_amount: '10.00' }))
    ];
    expect(outcomes.filter((outcome) => outcome.removed)).toHaveLength(0);
    const preview = applier.finish() as unknown as {
      rowCount: number;
      suspectedDuplicateRows?: number;
    };
    expect(preview.rowCount).toBe(3);
    expect(preview.suspectedDuplicateRows ?? 0).toBeGreaterThanOrEqual(1);
  });

  it('分隔符碰撞与缺失/文本差异不构成完全重复', () => {
    const keyFields = [field('col_k1'), field('col_k2')];
    const applier = new CleaningApplier(keyFields, {
      actions: [],
      removeExactDuplicates: true
    });
    const outcomes = [
      applier.apply(rowInput(1, { col_k1: 'x', col_k2: 'y\u0001col_k2=z' })),
      applier.apply(rowInput(2, { col_k1: 'x\u0001col_k2=y', col_k2: 'z' })),
      applier.apply(rowInput(3, { col_k1: '', col_k2: 'NULL' })),
      applier.apply(rowInput(4, { col_k1: 'NULL', col_k2: '' }))
    ];
    expect(outcomes.filter((outcome) => outcome.removed)).toHaveLength(0);
    expect((applier.finish() as unknown as { rowCount: number }).rowCount).toBe(4);
  });

  it('完全相同的跨片记录只删副本，预览与台账一致', async () => {
    const projectId = await createProject('C01 跨片重复');
    const header = 'biz_key,code,amount';
    const source = await call<{ id: string }>(`/api/v1/projects/${projectId}/data-sources`, 'POST', {
      name: '跨片'
    });
    const batch = await call<{ id: string }>(`/api/v1/projects/${projectId}/ingest/batches`, 'POST', {
      sourceId: source.id
    });
    for (const [fileName, content] of [
      ['sales_part1.csv', `${header}\nK1,001,未知\nK3,003,10.00\n`],
      ['sales_part2.csv', `${header}\nK1,001,未知\nK4,004,20.00\n`]
    ] as const) {
      const response = await runtime.app.inject({
        method: 'POST',
        url: `/api/v1/projects/${projectId}/ingest/batches/${batch.id}/files?name=${encodeURIComponent(fileName)}`,
        payload: Buffer.from(content, 'utf8'),
        headers: { 'content-type': 'text/csv' }
      });
      expect(response.statusCode).toBe(201);
    }
    const committed = await call<{ assets: Array<{ assetId: string }> }>(
      `/api/v1/projects/${projectId}/ingest/batches/${batch.id}/commit`,
      'POST',
      {}
    );
    const asset = await call<AssetDetail>(
      `/api/v1/projects/${projectId}/assets/${committed.assets[0]!.assetId}`
    );
    const versionId = asset.activeVersion!.version.id;
    const beforeHash = asset.activeVersion!.version.contentHash;

    const plan = await call<C01Plan>(`/api/v1/projects/${projectId}/quality/cleaning-plans`, 'POST', {
      assetVersionId: versionId,
      keyFields: ['col_biz_key'],
      options: { actions: [], removeExactDuplicates: true }
    });
    expect(plan.preview.duplicateRows).toBe(1);
    expect(plan.preview.rowCount).toBe(4);
    const executed = await call<C01Plan>(
      `/api/v1/projects/${projectId}/quality/cleaning-plans/${plan.id}/execute`,
      'POST',
      { expectedVersionId: versionId }
    );
    expect(executed.status).toBe('executed');
    expect(executed.recheck?.after.rowCount).toBe(3);

    const refreshed = await call<AssetDetail>(`/api/v1/projects/${projectId}/assets/${asset.id}`);
    const original = refreshed.versions.find((version) => version.id === versionId)!;
    expect(original.contentHash).toBe(beforeHash);
    expect(original.coverage.scannedRows).toBe(4);
    const originalParts = await call<{ items: Array<{ sha256: string }> }>(
      `/api/v1/projects/${projectId}/assets/${asset.id}/preview?versionId=${versionId}&limit=1`
    );
    void originalParts;

    const changes = await runtime.app.inject({
      method: 'GET',
      url: `/api/v1/projects/${projectId}/quality/exports?kind=changes_csv&batchId=${executed.recheck!.after.batchId}`
    });
    expect(changes.body).toContain('remove_exact_duplicates');
    expect(changes.body).toContain('记录 3');
    expect(changes.body).toMatch(/\r?\n[0-9a-f]{8},\d+,/);
  });

  it('界面默认动作（未提供 actions）保留未知值，不因去重删除空值行', async () => {
    const projectId = await createProject('C01 默认动作');
    const asset = await importCsv(projectId, 'unknown.csv', 'code,amount\n001,未知\n001,\n');
    const versionId = asset.activeVersion!.version.id;
    const plan = await call<C01Plan>(`/api/v1/projects/${projectId}/quality/cleaning-plans`, 'POST', {
      assetVersionId: versionId,
      keyFields: ['col_code'],
      options: { removeExactDuplicates: true }
    });
    expect(plan.preview.rowCount).toBe(2);
    expect(plan.preview.duplicateRows).toBe(0);
  });
});

it('台账 19999 + 5 不越界，异常完整也拒绝完整对账',async()=>{
 const id=await createProject('台账边界');
 const rows=['id,warn,block,a,b,c'];
 for(let i=0;i<19999;i++)rows.push('K'+i+', x ,w,a,b,c');
 rows.push('last, x , w , a , b , c ');
 const asset=await importCsv(id,'ledger.csv',rows.join('\n')+'\n');
 const version=asset.activeVersion!.version.id;
 await createRule(id,'缺失','col_warn','warning');
 await mapAllRules(id,version);
 const before=await startBatch(id,version);
 const url='/api/v1/projects/'+id+'/quality/cleaning-plans';
 const plan=await call<C01Plan>(url,'POST',{assetVersionId:version,batchId:before.id,options:{actions:['trim_whitespace']}});
 expect(plan.preview.totalChanges).toBe(20004);
 expect(plan.preview.sampleChanges.length).toBe(20);
 const result=await call<C01Plan>(url+'/'+plan.id+'/execute','POST',{expectedVersionId:version});
 expect(result.recheck?.ledger).toMatchObject({stored:20000,total:20004,complete:false});
 expect(result.recheck?.coverage?.canConclude).toBe(false);
 expect(result.recheck?.diff.remaining).toBeNull();
});
