import { createHash, randomUUID } from 'node:crypto';
import AdmZip from 'adm-zip';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  type AssetDetail,
  type QualityBatch,
  type QualityBatchDetail,
  type QualityIssuePage,
  type QualityRuleArgs,
  type QualityRuleKind,
  type QualityRuleSummary,
  type CleaningPlan
} from '@datapilot/contracts';
import { repoRoot } from '../src/paths.js';
import { createTestRuntime, type TestRuntime } from './helpers.js';

let runtime: TestRuntime;

const fixture = (relative: string): Buffer =>
  readFileSync(path.join(repoRoot, 'fixtures/synthetic', relative));

interface ApiOptions {
  method?: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  payload?: unknown;
  headers?: Record<string, string>;
  raw?: boolean;
}

async function call<T>(url: string, options: ApiOptions = {}): Promise<T> {
  const response = await runtime.app.inject({
    method: options.method ?? 'GET',
    url,
    payload: options.payload as never,
    headers: options.headers
  });
  if (response.statusCode >= 400) {
    throw new Error(`${options.method ?? 'GET'} ${url} -> ${response.statusCode}: ${response.body}`);
  }
  if (options.raw) {
    return response as unknown as T;
  }
  return (response.json() as { data: T }).data;
}

async function createProject(name: string): Promise<string> {
  const project = await call<{ id: string }>('/api/v1/projects', {
    method: 'POST',
    payload: { name },
    headers: { 'idempotency-key': randomUUID() }
  });
  return project.id;
}

async function createSource(projectId: string, name = '质量样本'): Promise<string> {
  const source = await call<{ id: string }>(`/api/v1/projects/${projectId}/data-sources`, {
    method: 'POST',
    payload: { name }
  });
  return source.id;
}

async function importFile(
  projectId: string,
  fileName: string,
  content: Buffer
): Promise<AssetDetail> {
  const sourceId = await createSource(projectId);
  const batch = await call<{ id: string }>(`/api/v1/projects/${projectId}/ingest/batches`, {
    method: 'POST',
    payload: { sourceId }
  });
  const upload = await runtime.app.inject({
    method: 'POST',
    url: `/api/v1/projects/${projectId}/ingest/batches/${batch.id}/files?name=${encodeURIComponent(fileName)}`,
    payload: content,
    headers: { 'content-type': 'application/octet-stream' }
  });
  expect(upload.statusCode).toBe(201);
  const commit = await call<{ assets: Array<{ assetId: string }> }>(
    `/api/v1/projects/${projectId}/ingest/batches/${batch.id}/commit`,
    { method: 'POST', payload: {} }
  );
  return call<AssetDetail>(`/api/v1/projects/${projectId}/assets/${commit.assets[0]!.assetId}`);
}

async function importFiles(
  projectId: string,
  files: Array<{ name: string; content: Buffer }>
): Promise<AssetDetail> {
  const sourceId = await createSource(projectId, `质量样本-${randomUUID().slice(0, 6)}`);
  const batch = await call<{ id: string }>(`/api/v1/projects/${projectId}/ingest/batches`, {
    method: 'POST',
    payload: { sourceId }
  });
  for (const file of files) {
    const upload = await runtime.app.inject({
      method: 'POST',
      url: `/api/v1/projects/${projectId}/ingest/batches/${batch.id}/files?name=${encodeURIComponent(file.name)}`,
      payload: file.content,
      headers: { 'content-type': 'application/octet-stream' }
    });
    expect(upload.statusCode).toBe(201);
  }
  const commit = await call<{ assets: Array<{ assetId: string }> }>(
    `/api/v1/projects/${projectId}/ingest/batches/${batch.id}/commit`,
    { method: 'POST', payload: {} }
  );
  return call<AssetDetail>(`/api/v1/projects/${projectId}/assets/${commit.assets[0]!.assetId}`);
}

async function createRule(
  projectId: string,
  name: string,
  kind: QualityRuleKind,
  args: QualityRuleArgs,
  severity: 'blocking' | 'warning' | 'info' = 'warning'
): Promise<QualityRuleSummary> {
  return call<QualityRuleSummary>(`/api/v1/projects/${projectId}/quality/rules`, {
    method: 'POST',
    payload: { name, kind, args, severity }
  });
}

async function mapRule(projectId: string, ruleId: string, assetVersionId: string): Promise<void> {
  await call(`/api/v1/projects/${projectId}/quality/mappings`, {
    method: 'POST',
    payload: { ruleId, assetVersionId }
  });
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
    if (Date.now() - started > 20000) {
      throw new Error(`批次等待超时：${batch.status}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function startBatch(projectId: string, assetVersionId: string): Promise<QualityBatch> {
  const created = await call<QualityBatch>(`/api/v1/projects/${projectId}/quality/batches`, {
    method: 'POST',
    payload: { assetVersionId }
  });
  return waitBatch(projectId, created.id);
}

async function issues(
  projectId: string,
  batchId: string,
  query = ''
): Promise<QualityIssuePage> {
  return call<QualityIssuePage>(
    `/api/v1/projects/${projectId}/quality/batches/${batchId}/issues?limit=200${query}`
  );
}

async function setupA01Rules(projectId: string, assetVersionId: string): Promise<QualityRuleSummary[]> {
  const rules = [
    await createRule(projectId, '邮箱非空', 'not_null', { fieldKeys: ['col_email'] }, 'warning'),
    await createRule(projectId, '完全重复记录', 'exact_duplicate', { fieldKeys: [], keyFields: ['col_biz_key'] }, 'blocking'),
    await createRule(projectId, '主键缺失', 'primary_key_missing', { fieldKeys: [], keyFields: ['col_biz_key'] }, 'warning'),
    await createRule(projectId, '主键唯一', 'primary_key_unique', { fieldKeys: [], keyFields: ['col_biz_key'] }, 'warning'),
    await createRule(projectId, '同键不同内容', 'conflicting_key', { fieldKeys: [], keyFields: ['col_biz_key'] }, 'blocking'),
    await createRule(projectId, '日期合法性', 'date_check', { fieldKeys: ['col_date'] }, 'blocking'),
    await createRule(projectId, '金额非负可解析', 'numeric_range', { fieldKeys: ['col_amount'], allowNegative: false }, 'blocking'),
    await createRule(projectId, '数量整数', 'type_check', { fieldKeys: ['col_qty'], targetType: 'integer' }, 'warning'),
    await createRule(projectId, '邮箱格式', 'text_pattern', { fieldKeys: ['col_email'], patternPreset: 'email' }, 'warning')
  ];
  for (const rule of rules) {
    await mapRule(projectId, rule.id, assetVersionId);
  }
  return rules;
}

const A01_HEADER = 'biz_key,code,date,amount,qty,email';
const A01_ROWS = [
  'K1,001,2026-06-01,10.00,1,a@example.test',
  'K1,001,2026-06-01,10.00,1,a@example.test',
  'K2,001,2026-02-30,10.00,1,a@example.test',
  'K2,001,2026-06-01,未知,1,a@example.test',
  'K3,001,2026-06-01,-1.00,1,a@example.test',
  'K4,001,2026-06-01,10.00,abc,a@example.test',
  'K5,001,2026-06-01,10.00,1,x',
  'K6,001,2026-06-01,10.00,1,NULL'
];

beforeEach(async () => {
  runtime = await createTestRuntime();
});

afterEach(async () => {
  await runtime.close();
});

describe('T3 质量治理', () => {
  it('A01 黄金样本：异常回源、阻断问题与质量评分符合独立预期', async () => {
    const expected = JSON.parse(
      fixture('expected/a01.json').toString('utf8')
    ) as {
      invalidDateRows: number[];
      placeholderAmountRows: number[];
      negativeAmountRows: number[];
      invalidQtyRows: number[];
      invalidEmailRows: number[];
      nullEmailRows: number[];
      exactDuplicateRow: number;
      conflictingKeyRows: number[];
      keyNotUniqueRows: number[];
      issueCount: number;
      blockingCount: number;
    };
    const projectId = await createProject('A01 治理项目');
    const asset = await importFile(projectId, 'a01.csv', fixture('a01/a01.csv'));
    const versionId = asset.activeVersion!.version.id;
    await setupA01Rules(projectId, versionId);

    const batch = await startBatch(projectId, versionId);
    expect(batch.status).toBe('completed');
    expect(batch.counts.scannedRows).toBe(8);
    expect(batch.counts.issueRows).toBe(7);
    expect(batch.counts.issueCount).toBe(expected.issueCount);
    expect(batch.counts.blockingCount).toBe(expected.blockingCount);
    expect(batch.progress.percent).toBe(100);

    const page = await issues(projectId, batch.id);
    const byCode = (code: string) =>
      page.items.filter((issue) => issue.issueCode === code).map((issue) => issue.recordNumber);
    expect(byCode('EXACT_DUPLICATE')).toEqual([expected.exactDuplicateRow]);
    expect(byCode('INVALID_DATE')).toEqual(expected.invalidDateRows);
    expect(byCode('UNPARSEABLE_VALUE')).toEqual(expected.placeholderAmountRows);
    expect(byCode('NEGATIVE_VALUE')).toEqual(expected.negativeAmountRows);
    expect(byCode('TYPE_MISMATCH')).toEqual(expected.invalidQtyRows);
    expect(byCode('INVALID_FORMAT')).toEqual(expected.invalidEmailRows);
    expect(byCode('MISSING_VALUE')).toEqual(expected.nullEmailRows);
    expect(byCode('KEY_CONFLICT')).toEqual(expected.conflictingKeyRows);
    expect(byCode('KEY_NOT_UNIQUE')).toEqual(expected.keyNotUniqueRows);
    expect(page.total).toBe(expected.issueCount);

    // 阻断问题独立保留，不被总分掩盖。
    const detail = await call<QualityBatchDetail>(
      `/api/v1/projects/${projectId}/quality/batches/${batch.id}/detail`
    );
    expect(detail.issuesBySeverity.blocking).toBe(6);
    expect(detail.issuesByRule.length).toBeGreaterThan(0);

    expect(batch.score?.overall).toBeCloseTo(68.75, 1);
    const dimensions = new Map(batch.score?.dimensions.map((dimension) => [dimension.key, dimension]));
    expect(dimensions.get('completeness')?.score).toBe(87.5);
    expect(dimensions.get('uniqueness')?.score).toBe(75);
    expect(dimensions.get('validity')?.score).toBe(37.5);
    expect(dimensions.get('consistency')?.score).toBe(75);

    // 异常可回源到物理行与原始值。
    const dateIssue = page.items.find((issue) => issue.issueCode === 'INVALID_DATE');
    expect(dateIssue?.sourceRow).toBeGreaterThan(0);
    expect(dateIssue?.rawValue).toBe('2026-02-30');
    const preview = await call<{ items: Array<{ values: Record<string, string> }> }>(
      `/api/v1/projects/${projectId}/assets/${asset.id}/preview?offset=${(dateIssue?.recordNumber ?? 1) - 1}&limit=1`
    );
    expect(preview.items[0]?.values['col_date']).toBe('2026-02-30');

    // 筛选与分页。
    const blocking = await issues(projectId, batch.id, '&severity=blocking');
    expect(blocking.total).toBe(6);
    const pageTwo = await call<QualityIssuePage>(
      `/api/v1/projects/${projectId}/quality/batches/${batch.id}/issues?offset=9&limit=5`
    );
    expect(pageTwo.items).toHaveLength(2);
    expect(pageTwo.hasMore).toBe(false);
  });

  it('质检与清洗归档只重新绑定版本，重备份保留原摘要并拒绝损坏或缺失引用', async () => {
    const projectId=await createProject('质检归档项目'),base='/api/v1/projects/'+projectId;
    const asset=await importFile(projectId,'a01.csv',fixture('a01/a01.csv'));
    const versionId=asset.activeVersion!.version.id;
    await setupA01Rules(projectId,versionId);
    const batch=await startBatch(projectId,versionId);
    expect(batch.status).toBe('completed');
    const options={actions:[],removeExactDuplicates:true};
    const plan=await call<CleaningPlan>(base+'/quality/cleaning-plans',{method:'POST',
      payload:{assetVersionId:versionId,batchId:batch.id,keyFields:['col_biz_key'],options}});
    const executed=await call<CleaningPlan>(base+'/quality/cleaning-plans/'+plan.id+'/execute',
      {method:'POST',payload:{expectedVersionId:versionId}});
    const zpath='history/quality.json';
    async function pack(prefix:string,scope:'project'|'configuration'='project'){
      const record=await call<{id:string}>(prefix+'/backups?scope='+scope,{method:'POST',payload:{}});
      const zip=await runtime.app.inject({url:prefix+'/backups/'+record.id+'/download'});
      expect(zip.statusCode).toBe(200);
      return zip.rawPayload;
    }
    const raw=runtime.db.db.prepare('SELECT counts FROM quality_batches WHERE id=?').get(batch.id)?.counts;
    const legacy={...JSON.parse(String(raw)),truncated:true,blockingCount:0};
    delete legacy.detail;
    const updateCounts=runtime.db.db.prepare('UPDATE quality_batches SET counts=? WHERE id=?');
    updateCounts.run(JSON.stringify(legacy),batch.id);
    const legacyArchive=JSON.parse(new AdmZip(await pack(base)).readAsText(zpath)).items;
    expect(legacyArchive.find((i:{original:{id:string}})=>i.original.id===batch.id).original.report)
      .toMatchObject({affected:null,issues:null,blocking:null});
    updateCounts.run(String(raw),batch.id);
    const payload=await pack(base);
    expect(new AdmZip(await pack(base,'configuration')).getEntry(zpath)).toBeNull();
    const zip=new AdmZip(payload);
    const archived=JSON.parse(zip.readAsText(zpath)).items;
    expect(archived).toHaveLength(3);
    expect(JSON.stringify(archived)).not.toContain('@example.test');
    expect(archived.find((i:{original:{kind:string}})=>i.original.kind==='clean').original)
      .toMatchObject({id:plan.id,input:{versionId,rows:8},output:{versionId:executed.resultVersionId,rows:7},
        afterReport:{scanned:7,blocking:5}});
    const headers={'content-type':'application/zip','idempotency-key':randomUUID()};
    const preview=await call<{warnings:string[]}>('/api/v1/projects/restores/preview',{method:'POST',payload,headers});
    expect(preview.warnings.some(msg=>msg.includes('3 条只读质检与清洗摘要'))).toBe(true);
    const restored=await call<{project:{id:string}}>('/api/v1/projects/restores',{method:'POST',payload,headers});
    const restoredId=restored.project.id,next='/api/v1/projects/'+restoredId;
    expect(restoredId).not.toBe(projectId);
    const histories=await call<{items:typeof archived}>(next+'/backup-quality-history');
    expect(histories.items.map((i:{sha256:string})=>i.sha256)).toEqual(archived.map((i:{sha256:string})=>i.sha256));
    const restoredClean=histories.items.find((i:{original:{kind:string}})=>i.original.kind==='clean');
    expect(restoredClean.mapped.input.versionId).not.toBe(versionId);
    expect(restoredClean.mapped.output.rows).toBe(7);
    expect(await call(base+'/backup-quality-history')).toEqual({items:[]});
    for(const table of ['quality_batches','cleaning_plans','quality_rule_mappings','quality_issues']){
      expect(runtime.db.db.prepare('SELECT count(*) AS n FROM '+table+' WHERE project_id=?').get(restoredId)?.n).toBe(0);
    }
    expect(JSON.parse(new AdmZip(await pack(next)).readAsText(zpath)).items).toEqual(histories.items);
    for(const fault of ['missing','digest','binding']){
      const bad=new AdmZip(payload);
      if(fault==='missing')bad.deleteFile(zpath);
      else if(fault==='digest')bad.updateFile(zpath,Buffer.from('{}'));
      else {
        const docs=JSON.parse(bad.readAsText(zpath));
        docs.items[0].mapped.input.versionId=randomUUID();
        const data=Buffer.from(JSON.stringify(docs));
        const manifest=JSON.parse(bad.readAsText('manifest.json'));
        manifest.qualityHistory.sha256=createHash('sha256').update(data).digest('hex');
        manifest.qualityHistory.sizeBytes=data.length;
        bad.updateFile(zpath,data);
        bad.updateFile('manifest.json',Buffer.from(JSON.stringify(manifest)));
      }
      const denied=await runtime.app.inject({method:'POST',url:'/api/v1/projects/restores/preview',
        payload:bad.toBuffer(),headers});
      expect(denied.statusCode,fault).toBe(400);
      expect(denied.json().error.code).toBe('BACKUP_INVALID');
    }
  });

  it('安全清洗：仅移除精确重复，保留同键争议，复检与行数对账闭合', async () => {
    const projectId = await createProject('清洗项目');
    const asset = await importFile(projectId, 'a01.csv', fixture('a01/a01.csv'));
    const versionId = asset.activeVersion!.version.id;
    const originalSha = asset.activeVersion!.parts[0]!.sha256;
    await setupA01Rules(projectId, versionId);
    const beforeBatch = await startBatch(projectId, versionId);

    const plan = await call<CleaningPlan>(`/api/v1/projects/${projectId}/quality/cleaning-plans`, {
      method: 'POST',
      payload: {
        assetVersionId: versionId,
        batchId: beforeBatch.id,
        keyFields: ['col_biz_key'],
        options: { actions: [], removeExactDuplicates: true }
      }
    });
    expect(plan.preview.rowCount).toBe(8);
    expect(plan.preview.duplicateRows).toBe(1);
    expect(plan.preview.conflicts).toHaveLength(1);
    expect(plan.preview.conflicts[0]?.key).toBe('K2');

    const executed = await call<CleaningPlan>(
      `/api/v1/projects/${projectId}/quality/cleaning-plans/${plan.id}/execute`,
      { method: 'POST', payload: { expectedVersionId: versionId } }
    );
    expect(executed.status).toBe('executed');
    expect(executed.resultVersionId).toBeTruthy();
    const recheck = executed.recheck;
    expect(recheck).toBeTruthy();
    expect(recheck!.before.rowCount).toBe(8);
    expect(recheck!.after.rowCount).toBe(7);
    expect(recheck!.diff.removedRows).toBe(1);
    expect(recheck!.diff.resolved).toBe(2);
    expect(recheck!.diff.remaining).toBe(9);
    expect(recheck!.diff.introduced).toBe(0);
    expect(recheck!.reconciliation.balanced).toBe(true);
    expect(recheck!.reconciliation.statement).toContain('差额 0');
    // 阻断问题仍然存在，不能因清洗而消失。
    expect(recheck!.after.blockingCount).toBe(5);

    const refreshed = await call<AssetDetail>(`/api/v1/projects/${projectId}/assets/${asset.id}`);
    expect(refreshed.versions).toHaveLength(2);
    expect(refreshed.activeVersion?.version.versionNumber).toBe(2);
    expect(refreshed.recordCount).toBe(7);
    // 原始文件与原始版本保持不变。
    const originalVersion = refreshed.versions.find((version) => version.versionNumber === 1);
    expect(originalVersion?.coverage.scannedRows).toBe(8);
    const originalPart = await call<{ items: Array<{ sha256: string }> }>(
      `/api/v1/projects/${projectId}/assets/${asset.id}/preview?versionId=${versionId}&limit=1`
    );
    void originalPart;
    expect(refreshed.activeVersion?.parts[0]?.sha256).toBe(originalSha);

    const changesResponse = await runtime.app.inject({
      method: 'GET',
      url: `/api/v1/projects/${projectId}/quality/exports?kind=changes_csv&batchId=${recheck!.after.batchId}`
    });
    expect(changesResponse.statusCode).toBe(200);
    expect(changesResponse.body).toContain('remove_exact_duplicates');
    expect(changesResponse.body).toContain('完全相同的重复记录');

    const cleanedResponse = await runtime.app.inject({
      method: 'GET',
      url: `/api/v1/projects/${projectId}/quality/exports?kind=cleaned_csv&batchId=${recheck!.after.batchId}`
    });
    expect(cleanedResponse.statusCode).toBe(200);
    const cleanedLines = cleanedResponse.body.trim().split(/\r?\n/);
    expect(cleanedLines).toHaveLength(8);
    expect(cleanedLines[1]).toContain('K1,001,2026-06-01,10.00,1,a@example.test');

    const reportResponse = await runtime.app.inject({
      method: 'GET',
      url: `/api/v1/projects/${projectId}/quality/exports?kind=report_html&batchId=${recheck!.after.batchId}`
    });
    expect(reportResponse.statusCode).toBe(200);
    expect(reportResponse.body).toContain('数据治理报告');
    expect(reportResponse.body).toContain('a01');
    expect(reportResponse.body).toContain('差额 0');
  });

  it('过期清洗计划不能作用于新版本', async () => {
    const projectId = await createProject('过期计划项目');
    const asset = await importFile(projectId, 'a01.csv', fixture('a01/a01.csv'));
    const versionId = asset.activeVersion!.version.id;
    const plan = await call<CleaningPlan>(`/api/v1/projects/${projectId}/quality/cleaning-plans`, {
      method: 'POST',
      payload: {
        assetVersionId: versionId,
        keyFields: ['col_biz_key'],
        options: { actions: [], removeExactDuplicates: true }
      }
    });

    // 追加新版本后，旧计划绑定的版本不再是活动版本。
    const sourceId = (await call<{ items: Array<{ id: string }> }>(
      `/api/v1/projects/${projectId}/data-sources`
    )).items[0]!.id;
    const batch = await call<{ id: string }>(`/api/v1/projects/${projectId}/ingest/batches`, {
      method: 'POST',
      payload: { sourceId }
    });
    const upload = await runtime.app.inject({
      method: 'POST',
      url: `/api/v1/projects/${projectId}/ingest/batches/${batch.id}/files?name=a01_v2.csv`,
      payload: Buffer.from(`${A01_HEADER}\n${A01_ROWS[0]}\n`, 'utf8'),
      headers: { 'content-type': 'application/octet-stream' }
    });
    expect(upload.statusCode).toBe(201);
    const view = await call<{ groups: Array<{ id: string }> }>(
      `/api/v1/projects/${projectId}/ingest/batches/${batch.id}`
    );
    await call(`/api/v1/projects/${projectId}/ingest/batches/${batch.id}/groups`, {
      method: 'PATCH',
      payload: {
        groups: [{ groupId: view.groups[0]!.id, tableName: 'a01', targetAssetId: asset.id }]
      }
    });
    await call(`/api/v1/projects/${projectId}/ingest/batches/${batch.id}/commit`, {
      method: 'POST',
      payload: {}
    });

    const response = await runtime.app.inject({
      method: 'POST',
      url: `/api/v1/projects/${projectId}/quality/cleaning-plans/${plan.id}/execute`,
      payload: { expectedVersionId: versionId }
    });
    expect(response.statusCode).toBe(409);
    expect(response.json().error.code).toBe('CLEANING_PLAN_STALE');
    const stored = await call<CleaningPlan>(
      `/api/v1/projects/${projectId}/quality/cleaning-plans/${plan.id}`
    );
    expect(stored.status).toBe('stale');
  });

  it('同一批数据拆成 1/2/8 分片与乱序接入，归一异常集合一致', async () => {
    const singleProjectId = await createProject('分片治理项目·单文件');
    const twoProjectId = await createProject('分片治理项目·两片');
    const eightProjectId = await createProject('分片治理项目·八片');
    const single = await importFile(singleProjectId, 'sales.csv', fixture('a02/single/sales.csv'));
    await setupA01Rules(singleProjectId, single.activeVersion!.version.id);
    const singleBatch = await startBatch(singleProjectId, single.activeVersion!.version.id);

    const twoFiles = [1, 2].map((index) => ({
      name: `sales_part${index}.csv`,
      content: fixture(`a02/two/sales_part${index}.csv`)
    }));
    const two = await importFiles(twoProjectId, twoFiles);
    await setupA01Rules(twoProjectId, two.activeVersion!.version.id);
    const twoBatch = await startBatch(twoProjectId, two.activeVersion!.version.id);

    const eightFiles = Array.from({ length: 8 }, (_item, index) => ({
      name: `sales_part${8 - index}.csv`,
      content: fixture(`a02/eight/sales_part${8 - index}.csv`)
    }));
    const eight = await importFiles(eightProjectId, eightFiles);
    await setupA01Rules(eightProjectId, eight.activeVersion!.version.id);
    const eightBatch = await startBatch(eightProjectId, eight.activeVersion!.version.id);

    const normalize = async (projectId: string, batchId: string): Promise<string[]> => {
      const page = await issues(projectId, batchId);
      return page.items
        .map(
          (issue) =>
            `${issue.ruleKind}|${issue.businessKey ?? ''}|${issue.fieldKey ?? ''}|${issue.issueCode}`
        )
        .sort();
    };
    const singleSet = await normalize(singleProjectId, singleBatch.id);
    const twoSet = await normalize(twoProjectId, twoBatch.id);
    const eightSet = await normalize(eightProjectId, eightBatch.id);
    expect(twoSet).toEqual(singleSet);
    expect(eightSet).toEqual(singleSet);
    expect(singleBatch.counts.issueCount).toBe(11);
    expect(twoBatch.counts.issueCount).toBe(11);
    expect(eightBatch.counts.issueCount).toBe(11);
    expect(eight.activeVersion?.parts.map((part) => part.ordinal)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
  });

  it('跨分片重复必须全表判断：单文件不误报，跨分片重复被识别', async () => {
    const singleProjectId = await createProject('跨分片重复项目·单文件');
    const eightProjectId = await createProject('跨分片重复项目·八片');
    const single = await importFile(singleProjectId, 'sales.csv', fixture('a02/single/sales.csv'));
    const rule = await createRule(singleProjectId, '跨分片重复', 'cross_part_duplicate', { fieldKeys: [] }, 'blocking');
    await mapRule(singleProjectId, rule.id, single.activeVersion!.version.id);
    const singleBatch = await startBatch(singleProjectId, single.activeVersion!.version.id);
    const singleIssues = await issues(singleProjectId, singleBatch.id);
    expect(singleIssues.items.filter((issue) => issue.issueCode === 'CROSS_PART_DUPLICATE')).toHaveLength(0);

    const eight = await importFiles(
      eightProjectId,
      Array.from({ length: 8 }, (_item, index) => ({
        name: `sales_part${index + 1}.csv`,
        content: fixture(`a02/eight/sales_part${index + 1}.csv`)
      }))
    );
    const eightRule = await createRule(eightProjectId, '跨分片重复', 'cross_part_duplicate', { fieldKeys: [] }, 'blocking');
    await mapRule(eightProjectId, eightRule.id, eight.activeVersion!.version.id);
    const eightBatch = await startBatch(eightProjectId, eight.activeVersion!.version.id);
    const eightIssues = await issues(eightProjectId, eightBatch.id);
    const crossPart = eightIssues.items.filter((issue) => issue.issueCode === 'CROSS_PART_DUPLICATE');
    expect(crossPart).toHaveLength(1);
    expect(crossPart[0]?.message).toContain('跨分片');
  });

  it('规则版本升级保留历史批次快照，过期版本写入被拒绝', async () => {
    const projectId = await createProject('规则版本项目');
    const asset = await importFile(projectId, 'a01.csv', fixture('a01/a01.csv'));
    const versionId = asset.activeVersion!.version.id;
    const rule = await createRule(
      projectId,
      '金额非负',
      'numeric_range',
      { fieldKeys: ['col_amount'], allowNegative: false },
      'blocking'
    );
    await mapRule(projectId, rule.id, versionId);
    const oldBatch = await startBatch(projectId, versionId);

    const updated = await call<QualityRuleSummary>(
      `/api/v1/projects/${projectId}/quality/rules/${rule.id}`,
      {
        method: 'PATCH',
        payload: { expectedVersion: 1, severity: 'warning', args: { fieldKeys: ['col_amount'], allowNegative: false, max: '100' } }
      }
    );
    expect(updated.currentVersion).toBe(2);
    const versions = await call<{ items: Array<{ version: number; status: string }> }>(
      `/api/v1/projects/${projectId}/quality/rules/${rule.id}/versions`
    );
    expect(versions.items.map((item) => item.version)).toEqual([2, 1]);
    expect(versions.items.find((item) => item.version === 1)?.status).toBe('superseded');

    const conflict = await runtime.app.inject({
      method: 'PATCH',
      url: `/api/v1/projects/${projectId}/quality/rules/${rule.id}`,
      payload: { expectedVersion: 1, severity: 'info' }
    });
    expect(conflict.statusCode).toBe(409);
    expect(conflict.json().error.code).toBe('REVISION_CONFLICT');

    // 历史批次仍保留原规则版本快照。
    const oldDetail = await call<QualityBatchDetail>(
      `/api/v1/projects/${projectId}/quality/batches/${oldBatch.id}/detail`
    );
    expect(oldDetail.rules[0]?.ruleVersion).toBe(1);
    const newBatch = await startBatch(projectId, versionId);
    const newDetail = await call<QualityBatchDetail>(
      `/api/v1/projects/${projectId}/quality/batches/${newBatch.id}/detail`
    );
    expect(newDetail.rules[0]?.ruleVersion).toBe(2);
    // 新版本规则增加上限 100，异常数不变（金额均小于 100）。
    expect(newBatch.counts.issueCount).toBe(oldBatch.counts.issueCount);
  });

  it('枚举、正则、占位符与跨字段规则按配置执行', async () => {
    const projectId = await createProject('扩展规则项目');
    const asset = await importFile(projectId, 'a01.csv', fixture('a01/a01.csv'));
    const versionId = asset.activeVersion!.version.id;
    await createRule(projectId, '数量枚举', 'enum_values', { fieldKeys: ['col_qty'], allowedValues: ['1'] }, 'warning');
    await createRule(projectId, '代码正则', 'regex', { fieldKeys: ['col_code'], pattern: '^\\d{3}$' }, 'warning');
    await createRule(projectId, '金额占位符', 'placeholder_value', { fieldKeys: ['col_amount'] }, 'warning');
    await createRule(projectId, '金额跨字段', 'cross_field', {
      fieldKeys: [],
      compare: { left: 'col_amount', op: 'gte', rightField: 'col_qty' }
    }, 'warning');
    const rules = await call<{ items: QualityRuleSummary[] }>(
      `/api/v1/projects/${projectId}/quality/rules`
    );
    for (const rule of rules.items) {
      await mapRule(projectId, rule.id, versionId);
    }
    const batch = await startBatch(projectId, versionId);
    const page = await issues(projectId, batch.id);
    expect(page.items.some((issue) => issue.issueCode === 'NOT_IN_ENUM')).toBe(true);
    expect(page.items.some((issue) => issue.issueCode === 'PATTERN_MISMATCH')).toBe(false);
    expect(page.items.some((issue) => issue.issueCode === 'PLACEHOLDER_VALUE')).toBe(true);
    expect(page.items.some((issue) => issue.issueCode === 'CROSS_FIELD_VIOLATION')).toBe(true);
  });

  it('质量检测可取消，取消后不发布异常结果', async () => {
    const projectId = await createProject('取消检测项目');
    const rows: string[] = [];
    for (let index = 0; index < 40000; index += 1) {
      rows.push(`K${index},001,2026-06-01,10.00,1,a@example.test`);
    }
    const asset = await importFile(
      projectId,
      'large.csv',
      Buffer.from(`${A01_HEADER}\n${rows.join('\n')}\n`, 'utf8')
    );
    const versionId = asset.activeVersion!.version.id;
    await setupA01Rules(projectId, versionId);
    const started = await call<QualityBatch>(`/api/v1/projects/${projectId}/quality/batches`, {
      method: 'POST',
      payload: { assetVersionId: versionId }
    });
    // 等待进入运行态后取消。
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const current = await call<QualityBatch>(
        `/api/v1/projects/${projectId}/quality/batches/${started.id}`
      );
      if (current.status === 'running') {
        break;
      }
      if (current.status === 'completed') {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    const cancelResponse = await runtime.app.inject({
      method: 'POST',
      url: `/api/v1/projects/${projectId}/quality/batches/${started.id}/cancel`
    });
    expect([200, 409]).toContain(cancelResponse.statusCode);
    const final = await waitBatch(projectId, started.id);
    if (final.status === 'cancelled') {
      const page = await issues(projectId, started.id);
      expect(page.total).toBe(0);
    } else {
      // 若数据规模在取消前已完成，则至少验证批次状态真实且结果完整。
      expect(final.status).toBe('completed');
      expect(final.counts.scannedRows).toBe(40000);
    }
  });

  it('跨项目隔离：规则、批次与资产版本不能跨项目使用', async () => {
    const projectA = await createProject('治理隔离A');
    const projectB = await createProject('治理隔离B');
    const assetA = await importFile(projectA, 'a01.csv', fixture('a01/a01.csv'));
    await setupA01Rules(projectA, assetA.activeVersion!.version.id);
    const rulesB = await call<{ items: QualityRuleSummary[] }>(
      `/api/v1/projects/${projectB}/quality/rules`
    );
    expect(rulesB.items).toHaveLength(0);

    const crossStart = await runtime.app.inject({
      method: 'POST',
      url: `/api/v1/projects/${projectB}/quality/batches`,
      payload: { assetVersionId: assetA.activeVersion!.version.id }
    });
    expect(crossStart.statusCode).toBe(404);
    const crossAsset = await runtime.app.inject({
      method: 'GET',
      url: `/api/v1/projects/${projectB}/assets/${assetA.id}`
    });
    expect(crossAsset.statusCode).toBe(404);
  });
});

it('ZIP 只读质检规则版本和字段绑定可恢复；拒绝缺件、重复、外项目和伪造字段',async()=>{
    const p=await createProject('合成质检规则归档'),base='/api/v1/projects/'+p;
    const asset=await importFile(p,'sample.csv',Buffer.from('id,qty\n0007,2\n0012,8\n'));
    const versionId=asset.activeVersion!.version.id;
    const create=(name:string,kind:QualityRuleKind,args:QualityRuleArgs)=>
      call<QualityRuleSummary>(base+'/quality/rules',{method:'POST',payload:{name,kind,args,severity:'warning'}});
    const rule=await create('原名称不外带','not_null',{fieldKeys:['col_qty']});
    await call(base+'/quality/mappings',{method:'POST',payload:{ruleId:rule.id,assetVersionId:versionId,fieldKeys:['col_qty']}});
    await call(base+'/quality/rules/'+rule.id,{method:'PATCH',payload:{expectedVersion:1,severity:'blocking'}});
    const hidden=await create('原枚举不外带','enum_values',{fieldKeys:['col_qty'],allowedValues:['SYNTHETIC_LITERAL_04']});
    await call(base+'/quality/mappings',{method:'POST',payload:{ruleId:hidden.id,assetVersionId:versionId,fieldKeys:['col_qty']}});
    const stored=await call<{id:string}>(base+'/backups',{method:'POST',payload:{}});
    const file=await call<{rawPayload:Buffer}>(base+'/backups/'+stored.id+'/download',{raw:true});
    const entry='history/quality-rules.json';
    const zip=new AdmZip(file.rawPayload),content=zip.readAsText(entry);
    expect(content).not.toMatch(/SYNTHETIC_LITERAL_04|原枚举不外带|原名称不外带/);
    const source=JSON.parse(content).items;
    expect(source).toHaveLength(3);
    const o=source.find((x:any)=>x.original.ruleId===rule.id&&x.original.version===2);
    expect(o.original.args.fieldKeys).toEqual(['col_qty']);
    expect(o.original.bindings[0].input.versionId).toBe(versionId);
    expect(source.find((x:any)=>x.original.ruleId===hidden.id).original.args).toBeNull();
    const restore=(bytes:Buffer,suffix='')=>runtime.app.inject({method:'POST',url:'/api/v1/projects/restores'+suffix,
      headers:{'content-type':'application/zip','idempotency-key':randomUUID()},payload:bytes});
    const restored=await restore(file.rawPayload);
    expect(restored.statusCode,restored.body).toBe(201);
    const target=restored.json().data.project.id,to='/api/v1/projects/'+target;
    const history=(await call<{items:any[]}>(to+'/backup-quality-rules')).items;
    const mapped=history.find(x=>x.original.ruleId===rule.id&&x.original.version===2);
    expect(mapped.original).toEqual(o.original);
    expect(mapped.sha256).toBe(o.sha256);
    expect(mapped.mapped.projectId).toBe(target);
    expect(mapped.mapped.inputs[0].versionId).not.toBe(versionId);
    expect(mapped.mapped.inputs[0].contentHash).toBe(o.original.bindings[0].input.contentHash);
    for(const table of ['quality_rules','quality_rule_versions','quality_rule_mappings','quality_batches'])
      expect(runtime.db.db.prepare('SELECT count(*) n FROM '+table+' WHERE project_id=?').get(target)?.n).toBe(0);
    const second=await call<{id:string}>(to+'/backups',{method:'POST',payload:{}});
    const rezip=new AdmZip((await call<{rawPayload:Buffer}>(to+'/backups/'+second.id+'/download',{raw:true})).rawPayload);
    expect(JSON.parse(rezip.readAsText(entry)).items).toEqual(history);
    const hash=(v:Buffer|string)=>createHash('sha256').update(v).digest('hex');
    async function reject(mutate?: (items:any[])=>void) {
      const z=new AdmZip(file.rawPayload);
      if(!mutate)z.deleteFile(entry);
      else{
        const d=JSON.parse(z.readAsText('manifest.json')),a=JSON.parse(z.readAsText(entry));
        mutate(a.items);
        const bytes=Buffer.from(JSON.stringify(a));
        d.ruleArchive.count=a.items.length;d.ruleArchive.sizeBytes=bytes.length;d.ruleArchive.sha256=hash(bytes);
        z.updateFile(entry,bytes);z.updateFile('manifest.json',Buffer.from(JSON.stringify(d)));
      }
      const response=await restore(z.toBuffer(),'/preview');
      expect(response.statusCode,response.body).toBe(400);
      expect(response.json().error.code).toBe('BACKUP_INVALID');
    }
    await reject();
    await reject(x=>{x.push(x[0]);});
    await reject(x=>{x[0].mapped.projectId=target;});
    await reject(x=>{
      const b=x.find(r=>r.original.bindings.length>0);
      b.original.bindings[0].fieldKeys=['col_not_present'];
      b.sha256=hash(JSON.stringify(b.original));
    });
    await reject(x=>{
      const b=x.find(r=>r.original.ruleId===hidden.id);
      b.original.args={fieldKeys:['col_qty'],allowedValues:['must-not-copy']};
      b.sha256=hash(JSON.stringify(b.original));
    });
});
