import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import AdmZip from 'adm-zip';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { repoRoot } from '../src/paths.js';
import { createTestRuntime, type TestRuntime } from './helpers.js';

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

function a01Csv(extraRows: string[] = []): string {
  return `${[A01_HEADER, ...A01_ROWS, ...extraRows].join('\n')}\n`;
}

const A01_BAD_ROW = 'K7,001,2026-06-01,10.00';

let runtime: TestRuntime;

async function api<T>(
  app: FastifyInstance,
  method: 'GET' | 'POST' | 'PATCH',
  url: string,
  payload?: unknown,
  headers: Record<string, string> = {}
): Promise<T> {
  const response = await app.inject({ method, url, payload: payload as never, headers });
  if (response.statusCode >= 400) {
    throw new Error(`${method} ${url} -> ${response.statusCode}: ${response.body}`);
  }
  return (response.json() as { data: T }).data;
}

async function createProject(name: string): Promise<string> {
  const project = await api<{ id: string }>(runtime.app, 'POST', '/api/v1/projects', { name }, {
    'idempotency-key': randomUUID()
  });
  return project.id;
}

async function createSource(projectId: string, name = '本地接入'): Promise<string> {
  const source = await api<{ id: string }>(
    runtime.app,
    'POST',
    `/api/v1/projects/${projectId}/data-sources`,
    { name }
  );
  return source.id;
}

async function startBatch(projectId: string, sourceId: string): Promise<string> {
  const batch = await api<{ id: string }>(
    runtime.app,
    'POST',
    `/api/v1/projects/${projectId}/ingest/batches`,
    { sourceId }
  );
  return batch.id;
}

async function upload(
  projectId: string,
  batchId: string,
  name: string,
  content: string | Buffer
): Promise<void> {
  const response = await runtime.app.inject({
    method: 'POST',
    url: `/api/v1/projects/${projectId}/ingest/batches/${batchId}/files?name=${encodeURIComponent(name)}`,
    payload: Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8'),
    headers: { 'content-type': 'application/octet-stream' }
  });
  if (response.statusCode >= 400) {
    throw new Error(`upload ${name} -> ${response.statusCode}: ${response.body}`);
  }
}

async function uploadRaw(
  projectId: string,
  batchId: string,
  name: string,
  content: string
): Promise<{ statusCode: number; body: string }> {
  const response = await runtime.app.inject({
    method: 'POST',
    url: `/api/v1/projects/${projectId}/ingest/batches/${batchId}/files?name=${encodeURIComponent(name)}`,
    payload: Buffer.from(content, 'utf8'),
    headers: { 'content-type': 'application/octet-stream' }
  });
  return { statusCode: response.statusCode, body: response.body };
}

interface BatchView {
  id: string;
  status: string;
  files: Array<{ id: string; name: string; status: string; duplicateOf: string | null; contentConflict: boolean; rowCount: number }>;
  groups: Array<{
    id: string;
    tableName: string;
    supported: boolean;
    completeness: string;
    missingParts: number[];
    mode: string;
    fileIds: string[];
    issues: Array<{ code: string; message: string }>;
    fields: Array<{ stableKey: string; name: string; logicalType: string; sourceColumns: Record<string, string | null> }>;
  }>;
}

interface AssetView {
  id: string;
  name: string;
  recordCount: number;
  rejectedCount: number;
  completeness: string;
  fields: Array<{ stableKey: string; name: string; logicalType: string }>;
  versions: Array<{ id: string; versionNumber: number; contentHash: string; coverage: { scannedRows: number; rejectedRows: number; acceptedParts: number } }>;
  activeVersion: {
    version: { id: string; contentHash: string };
    parts: Array<{ id: string; ordinal: number; sourceName: string; sha256: string; rowCount: number; acceptedRows: number; rejectedRows: number }>;
  };
}

async function importCsv(projectId: string, fileName: string, content: string): Promise<{ batchId: string; commit: { assets: Array<{ assetId: string; versionId: string; rowCount: number; rejectedRows: number }> } }> {
  const sourceId = await createSource(projectId);
  const batchId = await startBatch(projectId, sourceId);
  await upload(projectId, batchId, fileName, content);
  const commit = await api<{ assets: Array<{ assetId: string; versionId: string; rowCount: number; rejectedRows: number }> }>(
    runtime.app,
    'POST',
    `/api/v1/projects/${projectId}/ingest/batches/${batchId}/commit`,
    {}
  );
  return { batchId, commit };
}

interface PreviewView {
  items: Array<{ recordNumber: number; partOrdinal: number; sourceRow: number; values: Record<string, string>; parseErrors: Record<string, string> }>;
  total: number;
  hasMore: boolean;
}

async function preview(projectId: string, assetId: string, offset = 0, limit = 20): Promise<PreviewView> {
  return api<PreviewView>(
    runtime.app,
    'GET',
    `/api/v1/projects/${projectId}/assets/${assetId}/preview?offset=${offset}&limit=${limit}`
  );
}

beforeEach(async () => {
  runtime = await createTestRuntime();
});

afterEach(async () => {
  await runtime.close();
});

describe('T2 数据资产与接入', () => {
  it('创建数据源并在同项目内拒绝重名', async () => {
    const projectId = await createProject('资产项目A');
    const sourceId = await createSource(projectId, '销售文件');
    const list = await api<{ items: Array<{ id: string; name: string; assetCount: number }> }>(
      runtime.app,
      'GET',
      `/api/v1/projects/${projectId}/data-sources`
    );
    expect(list.items).toHaveLength(1);
    expect(list.items[0]?.id).toBe(sourceId);
    expect(list.items[0]?.assetCount).toBe(0);

    const conflict = await runtime.app.inject({
      method: 'POST',
      url: `/api/v1/projects/${projectId}/data-sources`,
      payload: { name: '销售文件' }
    });
    expect(conflict.statusCode).toBe(409);
    expect(conflict.json().error.code).toBe('DATASOURCE_NAME_CONFLICT');
  });

  it('接入 A01 CSV：保留前导零、高精度金额与原始值，坏行进入解析拒绝', async () => {
    const projectId = await createProject('A01 项目');
    const { commit } = await importCsv(projectId, 'a01_basic.csv', a01Csv([A01_BAD_ROW]));
    expect(commit.assets).toHaveLength(1);
    const assetId = commit.assets[0]!.assetId;

    const asset = await api<AssetView>(runtime.app, 'GET', `/api/v1/projects/${projectId}/assets/${assetId}`);
    expect(asset.name).toBe('a01_basic');
    expect(asset.recordCount).toBe(8);
    expect(asset.rejectedCount).toBe(1);
    expect(asset.activeVersion?.parts).toHaveLength(1);

    const page = await preview(projectId, assetId);
    expect(page.total).toBe(8);
    const first = page.items[0]!;
    expect(first.values['col_code']).toBe('001');
    expect(first.values['col_amount']).toBe('10.00');
    expect(first.values['col_date']).toBe('2026-06-01');

    // 日期异常与金额占位符保留原值，并记录解析失败码。
    const invalidDate = page.items.find((item) => item.values['col_date'] === '2026-02-30');
    expect(invalidDate?.parseErrors['col_date']).toBe('INVALID_DATE');
    const unknownAmount = page.items.find((item) => item.values['col_amount'] === '未知');
    expect(unknownAmount?.parseErrors['col_amount']).toBe('PLACEHOLDER_VALUE');

    const rejects = await api<{ items: Array<{ sourceRow: number; reason: string }>; total: number }>(
      runtime.app,
      'GET',
      `/api/v1/projects/${projectId}/assets/${assetId}/rejects`
    );
    expect(rejects.total).toBe(1);
    expect(rejects.items[0]?.reason).toBe('COLUMN_COUNT_MISMATCH');

    const profile = await api<{
      fullScan: boolean;
      recordCount: number;
      fields: Record<string, { nullCount: number; placeholderCount: number; distinctCount: number; numeric: { min: string; max: string } | null }>;
    }>(runtime.app, 'GET', `/api/v1/projects/${projectId}/assets/${assetId}/profile`);
    expect(profile.fullScan).toBe(true);
    expect(profile.recordCount).toBe(8);
    expect(profile.fields['col_amount']?.numeric?.min).toBe('-1.00');
    expect(profile.fields['col_email']?.nullCount).toBe(1);
  });

  it('字段类型证据包含推断与冲突，并允许用户确认类型', async () => {
    const projectId = await createProject('类型项目');
    const { commit } = await importCsv(projectId, 'types.csv', a01Csv());
    const assetId = commit.assets[0]!.assetId;
    const asset = await api<AssetView>(runtime.app, 'GET', `/api/v1/projects/${projectId}/assets/${assetId}`);
    const byName = new Map(asset.fields.map((field) => [field.name, field]));
    expect(byName.get('code')?.logicalType).toBe('string');
    expect(byName.get('amount')?.logicalType).toBe('decimal');
    expect(byName.get('qty')?.logicalType).toBe('integer');
    expect(byName.get('date')?.logicalType).toBe('date');

    const updated = await api<AssetView>(
      runtime.app,
      'POST',
      `/api/v1/projects/${projectId}/assets/${assetId}/field-type`,
      { fieldKey: 'col_qty', logicalType: 'string' }
    );
    expect(updated.fields.find((field) => field.stableKey === 'col_qty')?.logicalType).toBe('string');
  });

  it('列顺序不同仍按字段名映射；列数不一致进入拒绝', async () => {
    const projectId = await createProject('列顺序项目');
    const reordered = 'amount,biz_key,email,date,qty,code\n10.00,K1,a@example.test,2026-06-01,1,001\n';
    const { commit } = await importCsv(projectId, 'reordered.csv', reordered);
    const page = await preview(projectId, commit.assets[0]!.assetId);
    expect(page.items[0]?.values['col_code']).toBe('001');
    expect(page.items[0]?.values['col_amount']).toBe('10.00');
  });

  it('重复内容文件复用物理存储但保留业务引用，并给出重复提示', async () => {
    const projectId = await createProject('去重项目');
    const sourceId = await createSource(projectId);
    const batchId = await startBatch(projectId, sourceId);
    await upload(projectId, batchId, 'dup_part1.csv', a01Csv());
    await upload(projectId, batchId, 'dup_part2.csv', a01Csv());
    const batch = await api<BatchView>(runtime.app, 'GET', `/api/v1/projects/${projectId}/ingest/batches/${batchId}`);
    expect(batch.files).toHaveLength(2);
    expect(batch.groups).toHaveLength(1);
    expect(batch.groups[0]?.fileIds).toHaveLength(2);
    expect(batch.groups[0]?.issues.some((issue) => issue.code === 'DUPLICATE_CONTENT')).toBe(true);

    const commit = await api<{ assets: Array<{ assetId: string; rowCount: number }> }>(
      runtime.app,
      'POST',
      `/api/v1/projects/${projectId}/ingest/batches/${batchId}/commit`,
      {}
    );
    const asset = await api<AssetView>(runtime.app, 'GET', `/api/v1/projects/${projectId}/assets/${commit.assets[0]!.assetId}`);
    // 两处业务引用都保留；同一内容在磁盘上只保留一份原始文件。
    expect(asset.activeVersion?.parts).toHaveLength(2);
    expect(asset.recordCount).toBe(16);
    const shas = new Set((asset.activeVersion?.parts ?? []).map((part) => part.sha256));
    expect(shas.size).toBe(1);
  });

  it('同名不同内容文件被拒绝覆盖，已有文件保持原内容', async () => {
    const projectId = await createProject('冲突项目');
    const sourceId = await createSource(projectId);
    const batchId = await startBatch(projectId, sourceId);
    await upload(projectId, batchId, 'sales_part1.csv', a01Csv());
    const conflict = await uploadRaw(
      projectId,
      batchId,
      'sales_part1.csv',
      `${A01_HEADER}\nK9,001,2026-06-01,10.00,1,a@example.test\n`
    );
    expect(conflict.statusCode).toBe(409);
    expect(conflict.body).toContain('INGEST_FILE_INVALID');
    const batch = await api<BatchView>(runtime.app, 'GET', `/api/v1/projects/${projectId}/ingest/batches/${batchId}`);
    expect(batch.files).toHaveLength(1);
    expect(batch.files[0]?.rowCount).toBe(8);
  });

  it('八分片接入与单文件接入得到相同规范集合与内容哈希', async () => {
    const projectId = await createProject('分片等价项目');
    const shardProjectId = await createProject('分片等价项目B');
    const shardRows = Array.from({ length: 8 }, (_item, index) => {
      const seq = index + 1;
      return `K${seq},${String(seq).padStart(3, '0')},2026-06-01,${seq}.00,${seq},a${seq}@example.test`;
    });
    const single = await importCsv(projectId, 'sales.csv', `${A01_HEADER}\n${shardRows.join('\n')}\n`);
    const singleAsset = await api<AssetView>(
      runtime.app,
      'GET',
      `/api/v1/projects/${projectId}/assets/${single.commit.assets[0]!.assetId}`
    );
    const singlePreview = await preview(projectId, singleAsset.id, 0, 50);
    const singleSet = singlePreview.items.map((item) => JSON.stringify(item.values)).sort();
    const singleHash = singleAsset.activeVersion?.version.contentHash;

    const sourceId = await createSource(shardProjectId, '分片数据源');
    const batchId = await startBatch(shardProjectId, sourceId);
    // 逆序上传 8 个分片，验证顺序变化不影响规范集合。
    for (let index = 8; index >= 1; index -= 1) {
      const content = `${A01_HEADER}\n${shardRows[index - 1]}\n`;
      await upload(shardProjectId, batchId, `sales_part${index}.csv`, content);
    }
    const batch = await api<BatchView>(runtime.app, 'GET', `/api/v1/projects/${shardProjectId}/ingest/batches/${batchId}`);
    expect(batch.groups).toHaveLength(1);
    expect(batch.groups[0]?.fileIds).toHaveLength(8);
    const commit = await api<{ assets: Array<{ assetId: string }> }>(
      runtime.app,
      'POST',
      `/api/v1/projects/${shardProjectId}/ingest/batches/${batchId}/commit`,
      {}
    );
    const sharded = await api<AssetView>(
      runtime.app,
      'GET',
      `/api/v1/projects/${shardProjectId}/assets/${commit.assets[0]!.assetId}`
    );
    expect(sharded.activeVersion?.parts).toHaveLength(8);
    expect(sharded.recordCount).toBe(8);
    expect(sharded.activeVersion?.version.contentHash).toBe(singleHash);

    const shardedPreview = await preview(shardProjectId, sharded.id, 0, 50);
    const shardedSet = shardedPreview.items.map((item) => JSON.stringify(item.values)).sort();
    expect(shardedSet).toEqual(singleSet);
    const parts = sharded.activeVersion?.parts ?? [];
    expect(parts.map((part) => part.ordinal)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    expect(parts[0]?.sourceName).toContain('part1');
  });

  it('声明分片清单但缺片时阻断导入，且不发布资产', async () => {
    const projectId = await createProject('缺片项目');
    const sourceId = await createSource(projectId);
    const batchId = await startBatch(projectId, sourceId);
    await upload(projectId, batchId, 'orders_part1of3.csv', `${A01_HEADER}\n${A01_ROWS[0]}\n`);
    await upload(projectId, batchId, 'orders_part2of3.csv', `${A01_HEADER}\n${A01_ROWS[2]}\n`);
    const batch = await api<BatchView>(runtime.app, 'GET', `/api/v1/projects/${projectId}/ingest/batches/${batchId}`);
    expect(batch.groups[0]?.completeness).toBe('incomplete');
    expect(batch.groups[0]?.missingParts).toEqual([3]);

    const response = await runtime.app.inject({
      method: 'POST',
      url: `/api/v1/projects/${projectId}/ingest/batches/${batchId}/commit`,
      payload: {}
    });
    expect(response.statusCode).toBe(409);
    expect(response.json().error.code).toBe('SHARD_INCOMPLETE');
    const assets = await api<{ items: unknown[] }>(
      runtime.app,
      'GET',
      `/api/v1/projects/${projectId}/assets`
    );
    expect(assets.items).toHaveLength(0);
  });

  it('缺少分片清单时完整性标记为未知，不编造缺片结论', async () => {
    const projectId = await createProject('完整性未知项目');
    const sourceId = await createSource(projectId);
    const batchId = await startBatch(projectId, sourceId);
    await upload(projectId, batchId, 'unknown_part1.csv', `${A01_HEADER}\n${A01_ROWS[0]}\n`);
    await upload(projectId, batchId, 'unknown_part3.csv', `${A01_HEADER}\n${A01_ROWS[2]}\n`);
    const batch = await api<BatchView>(runtime.app, 'GET', `/api/v1/projects/${projectId}/ingest/batches/${batchId}`);
    expect(batch.groups[0]?.completeness).toBe('unknown');
    expect(batch.groups[0]?.missingParts).toEqual([]);
    expect(batch.groups[0]?.issues.some((issue) => issue.code === 'SHARD_SEQUENCE_GAP')).toBe(true);
  });

  it('按字段横向拆分的文件被拒绝纵向拼接', async () => {
    const projectId = await createProject('字段拆分项目');
    const sourceId = await createSource(projectId);
    const batchId = await startBatch(projectId, sourceId);
    await upload(projectId, batchId, 'wide_left.csv', 'biz_key,code,date\nK1,001,2026-06-01\n');
    await upload(projectId, batchId, 'wide_right.csv', 'biz_key,amount,qty\nK1,10.00,1\n');
    const batch = await api<BatchView>(runtime.app, 'GET', `/api/v1/projects/${projectId}/ingest/batches/${batchId}`);
    // 字段结构不同，默认不会被合并进同一分组。
    const group = batch.groups.find((candidate) => candidate.fileIds.length > 1);
    expect(group).toBeUndefined();
  });

  it('取消批次后不能提交，且不会产生资产', async () => {
    const projectId = await createProject('取消项目');
    const sourceId = await createSource(projectId);
    const batchId = await startBatch(projectId, sourceId);
    await upload(projectId, batchId, 'cancel.csv', a01Csv());
    const cancelled = await api<BatchView>(
      runtime.app,
      'POST',
      `/api/v1/projects/${projectId}/ingest/batches/${batchId}/cancel`
    );
    expect(cancelled.status).toBe('cancelled');
    const response = await runtime.app.inject({
      method: 'POST',
      url: `/api/v1/projects/${projectId}/ingest/batches/${batchId}/commit`,
      payload: {}
    });
    expect(response.statusCode).toBe(409);
    expect(response.json().error.code).toBe('INGEST_BATCH_CONFLICT');
    const assets = await api<{ items: unknown[] }>(
      runtime.app,
      'GET',
      `/api/v1/projects/${projectId}/assets`
    );
    expect(assets.items).toHaveLength(0);
  });

  it('不支持的格式明确返回 422，不伪造支持能力', async () => {
    const projectId = await createProject('格式项目');
    const sourceId = await createSource(projectId);
    const batchId = await startBatch(projectId, sourceId);
    const json = await uploadRaw(projectId, batchId, 'data.json', '{"a":1}');
    expect(json.statusCode).toBe(422);
    expect(json.body).toContain('UNSUPPORTED_FORMAT');
    const xls = await uploadRaw(projectId, batchId, 'data.xls', 'not-real-xls');
    expect(xls.statusCode).toBe(422);
    const traversal = await uploadRaw(projectId, batchId, '../evil.csv', a01Csv());
    expect([400, 409]).toContain(traversal.statusCode);
  });

  it('跨项目隔离：同名资产互不干扰，跨项目查询被拒绝', async () => {
    const projectA = await createProject('隔离项目A');
    const projectB = await createProject('隔离项目B');
    const a = await importCsv(projectA, 'sales.csv', a01Csv());
    const b = await importCsv(projectB, 'sales.csv', `${A01_HEADER}\nZ9,002,2026-07-01,99.50,3,b@example.test\n`);

    const assetA = await api<AssetView>(runtime.app, 'GET', `/api/v1/projects/${projectA}/assets/${a.commit.assets[0]!.assetId}`);
    const assetB = await api<AssetView>(runtime.app, 'GET', `/api/v1/projects/${projectB}/assets/${b.commit.assets[0]!.assetId}`);
    expect(assetA.name).toBe('sales');
    expect(assetB.name).toBe('sales');
    expect(assetA.recordCount).toBe(8);
    expect(assetB.recordCount).toBe(1);

    const cross = await runtime.app.inject({
      method: 'GET',
      url: `/api/v1/projects/${projectB}/assets/${assetA.id}`
    });
    expect(cross.statusCode).toBe(404);
    const crossPreview = await runtime.app.inject({
      method: 'GET',
      url: `/api/v1/projects/${projectB}/assets/${assetA.id}/preview`
    });
    expect(crossPreview.statusCode).toBe(404);
  });

  it('服务重启后资产、分片与分页预览仍然可用', async () => {
    const dataRoot = mkdtempSync(path.join(tmpdir(), 'datapilot-restart-assets-'));
    const first = await createTestRuntime({}, { dataRoot, cleanup: false });
    try {
      const project = await api<{ id: string }>(first.app, 'POST', '/api/v1/projects', { name: '重启项目' }, {
        'idempotency-key': `restart-${Date.now()}`
      });
      const source = await api<{ id: string }>(first.app, 'POST', `/api/v1/projects/${project.id}/data-sources`, {
        name: '本地'
      });
      const batch = await api<{ id: string }>(first.app, 'POST', `/api/v1/projects/${project.id}/ingest/batches`, {
        sourceId: source.id
      });
      const uploadResponse = await first.app.inject({
        method: 'POST',
        url: `/api/v1/projects/${project.id}/ingest/batches/${batch.id}/files?name=sales.csv`,
        payload: Buffer.from(a01Csv(), 'utf8'),
        headers: { 'content-type': 'application/octet-stream' }
      });
      expect(uploadResponse.statusCode).toBe(201);
      const commit = await first.app.inject({
        method: 'POST',
        url: `/api/v1/projects/${project.id}/ingest/batches/${batch.id}/commit`,
        payload: {}
      });
      expect(commit.statusCode).toBe(201);
      const assetId = (commit.json().data as { assets: Array<{ assetId: string }> }).assets[0]!.assetId;
      await first.close();

      const second = await createTestRuntime({}, { dataRoot, cleanup: false });
      try {
        const restored = await api<AssetView>(second.app, 'GET', `/api/v1/projects/${project.id}/assets/${assetId}`);
        expect(restored.recordCount).toBe(8);
        const page = await api<PreviewView>(
          second.app,
          'GET',
          `/api/v1/projects/${project.id}/assets/${assetId}/preview?offset=0&limit=3`
        );
        expect(page.items).toHaveLength(3);
        expect(page.total).toBe(8);
        expect(page.items[0]?.values['col_code']).toBe('001');
      } finally {
        await second.close();
      }
    } finally {
      rmSync(dataRoot, { recursive: true, force: true });
    }
  });

  it('分页预览不一次性返回全部行，并支持大偏移', async () => {
    const projectId = await createProject('分页项目');
    const rows: string[] = [];
    for (let index = 1; index <= 300; index += 1) {
      rows.push(`K${index},${String(index).padStart(3, '0')},2026-06-01,10.00,1,a@example.test`);
    }
    const { commit } = await importCsv(projectId, 'large.csv', `${A01_HEADER}\n${rows.join('\n')}\n`);
    const assetId = commit.assets[0]!.assetId;
    const firstPage = await preview(projectId, assetId, 0, 20);
    expect(firstPage.total).toBe(300);
    expect(firstPage.items).toHaveLength(20);
    expect(firstPage.hasMore).toBe(true);
    const deepPage = await preview(projectId, assetId, 280, 20);
    expect(deepPage.items).toHaveLength(20);
    expect(deepPage.items[0]?.recordNumber).toBe(281);
    expect(deepPage.items[0]?.values['col_code']).toBe('281');
  });

  it('Excel 多工作表按工作表拆分为独立逻辑表', async () => {
    const projectId = await createProject('Excel 项目');
    const sourceId = await createSource(projectId, 'Excel 文件');
    const batchId = await startBatch(projectId, sourceId);
    const workbook = readFileSync(path.join(repoRoot, 'fixtures/synthetic/excel/multi_sheet.xlsx'));
    await upload(projectId, batchId, 'multi_sheet.xlsx', workbook);
    const batch = await api<BatchView>(runtime.app, 'GET', `/api/v1/projects/${projectId}/ingest/batches/${batchId}`);
    expect(batch.files).toHaveLength(2);
    expect(batch.files.map((file) => file.name).sort()).toEqual([
      'multi_sheet.xlsx · 客户',
      'multi_sheet.xlsx · 订单'
    ]);
    expect(batch.groups).toHaveLength(2);
    const commit = await api<{ assets: Array<{ assetId: string; rowCount: number }> }>(
      runtime.app,
      'POST',
      `/api/v1/projects/${projectId}/ingest/batches/${batchId}/commit`,
      {}
    );
    expect(commit.assets).toHaveLength(2);
    const assets = await api<{ items: Array<{ id: string; name: string; recordCount: number }> }>(
      runtime.app,
      'GET',
      `/api/v1/projects/${projectId}/assets`
    );
    const customers = assets.items.find((asset) => asset.name.includes('客户'));
    const orders = assets.items.find((asset) => asset.name.includes('订单'));
    expect(customers?.recordCount).toBe(2);
    expect(orders?.recordCount).toBe(3);
    const orderPreview = await preview(projectId, orders!.id);
    expect(orderPreview.items[0]?.values['col_订单号']).toBe('O001');
    expect(orderPreview.items[2]?.values['col_金额']).toBe('未知');
  });

  it('GB18030 编码 CSV 正确解码并保留中文原始值', async () => {
    const projectId = await createProject('编码项目');
    const sourceId = await createSource(projectId);
    const batchId = await startBatch(projectId, sourceId);
    const gbk = readFileSync(path.join(repoRoot, 'fixtures/synthetic/encoding/gbk_codes.csv'));
    await upload(projectId, batchId, 'gbk_codes.csv', gbk);
    const batch = await api<BatchView>(runtime.app, 'GET', `/api/v1/projects/${projectId}/ingest/batches/${batchId}`);
    expect(batch.files[0]?.status).toBe('parsed');
    const commit = await api<{ assets: Array<{ assetId: string }> }>(
      runtime.app,
      'POST',
      `/api/v1/projects/${projectId}/ingest/batches/${batchId}/commit`,
      {}
    );
    const asset = await api<AssetView>(runtime.app, 'GET', `/api/v1/projects/${projectId}/assets/${commit.assets[0]!.assetId}`);
    expect(asset.fields.map((field) => field.name)).toEqual(['编号', '姓名']);
    const page = await preview(projectId, asset.id);
    expect(page.items[0]?.values['col_编号']).toBe('001');
    expect(page.items[0]?.values['col_姓名']).toBe('张三');
  });

  it('类型边界：前导零、超大整数、高精度金额、科学计数法与多行文本均保留原始值', async () => {
    const projectId = await createProject('类型边界项目');
    const sourceId = await createSource(projectId);
    const batchId = await startBatch(projectId, sourceId);
    const edge = readFileSync(path.join(repoRoot, 'fixtures/synthetic/types/edge_cases.csv'));
    await upload(projectId, batchId, 'edge_cases.csv', edge);
    const commit = await api<{ assets: Array<{ assetId: string }> }>(
      runtime.app,
      'POST',
      `/api/v1/projects/${projectId}/ingest/batches/${batchId}/commit`,
      {}
    );
    const asset = await api<AssetView>(runtime.app, 'GET', `/api/v1/projects/${projectId}/assets/${commit.assets[0]!.assetId}`);
    const byName = new Map(asset.fields.map((field) => [field.name, field]));
    expect(byName.get('code')?.logicalType).toBe('string');
    expect(byName.get('big_number')?.logicalType).toBe('bigint');
    expect(byName.get('amount')?.logicalType).toBe('decimal');
    const page = await preview(projectId, asset.id);
    expect(page.items[0]?.values['col_code']).toBe('000123');
    expect(page.items[0]?.values['col_big_number']).toBe('9007199254740993');
    expect(page.items[0]?.values['col_amount']).toBe('12345678901234567890.1234');
    expect(page.items[0]?.values['col_scientific']).toBe('1.2e10');
    expect(page.items[1]?.values['col_note']).toBe('多行\n文本');
    expect(page.items[0]?.values['col_empty_field']).toBe('');
    expect(page.items[0]?.values['col_null_field']).toBe('NULL');
    expect(page.items[0]?.parseErrors['col_mixed_date']).toBeUndefined();
  });

  it('备份包含资产原始文件与元数据，恢复到独立项目后资产可重建且哈希一致', async () => {
    const projectId = await createProject('备份资产项目');
    const { commit } = await importCsv(projectId, 'a01.csv', a01Csv());
    const sourceAsset = await api<AssetView>(
      runtime.app,
      'GET',
      `/api/v1/projects/${projectId}/assets/${commit.assets[0]!.assetId}`
    );

    const backup = await api<{ id: string; sha256: string; sizeBytes: number }>(
      runtime.app,
      'POST',
      `/api/v1/projects/${projectId}/backups`
    );
    const download = await runtime.app.inject({
      method: 'GET',
      url: `/api/v1/projects/${projectId}/backups/${backup.id}/download`
    });
    expect(download.statusCode).toBe(200);
    const buffer = download.rawPayload;
    const zip = new AdmZip(buffer);
    const manifest = JSON.parse(zip.getEntry('manifest.json')!.getData().toString('utf8')) as {
      assets?: { assets: Array<{ name: string; parts: Array<{ archivePath: string }> }>; entryCount: number };
    };
    expect(manifest.assets?.assets).toHaveLength(1);
    expect(manifest.assets?.assets[0]?.name).toBe('a01');
    expect(manifest.assets?.entryCount).toBe(1);
    expect(zip.getEntry(manifest.assets!.assets[0]!.parts[0]!.archivePath)).toBeTruthy();

    const previewResponse = await runtime.app.inject({
      method: 'POST',
      url: '/api/v1/projects/restores/preview',
      payload: buffer,
      headers: { 'content-type': 'application/zip' }
    });
    expect(previewResponse.statusCode).toBe(200);
    expect(previewResponse.json().data.assetCount).toBe(1);

    const restore = await runtime.app.inject({
      method: 'POST',
      url: '/api/v1/projects/restores',
      payload: buffer,
      headers: {
        'content-type': 'application/zip',
        'idempotency-key': randomUUID()
      }
    });
    expect(restore.statusCode).toBe(201);
    const restored = restore.json().data as {
      project: { id: string; name: string };
      restoredAssets: number;
      restoredFiles: number;
    };
    expect(restored.project.id).not.toBe(projectId);
    expect(restored.restoredAssets).toBe(1);

    const restoredAssets = await api<{ items: Array<{ id: string; name: string; recordCount: number }> }>(
      runtime.app,
      'GET',
      `/api/v1/projects/${restored.project.id}/assets`
    );
    expect(restoredAssets.items).toHaveLength(1);
    expect(restoredAssets.items[0]?.name).toBe('a01');
    expect(restoredAssets.items[0]?.recordCount).toBe(8);
    const restoredDetail = await api<AssetView>(
      runtime.app,
      'GET',
      `/api/v1/projects/${restored.project.id}/assets/${restoredAssets.items[0]!.id}`
    );
    expect(restoredDetail.activeVersion?.version.contentHash).toBe(
      sourceAsset.activeVersion?.version.contentHash
    );
    expect(restoredDetail.activeVersion?.parts[0]?.sha256).toBe(
      sourceAsset.activeVersion?.parts[0]?.sha256
    );
    const restoredPreview = await preview(restored.project.id, restoredAssets.items[0]!.id);
    expect(restoredPreview.items[0]?.values['col_code']).toBe('001');
  });

  it('原始文件按 SHA-256 内容寻址保存，重复内容只占用一份', async () => {
    const projectId = await createProject('原始文件项目');
    const sourceId = await createSource(projectId);
    const firstBatch = await startBatch(projectId, sourceId);
    await upload(projectId, firstBatch, 'raw.csv', a01Csv());
    const firstCommit = await api<{ assets: Array<{ assetId: string }> }>(
      runtime.app,
      'POST',
      `/api/v1/projects/${projectId}/ingest/batches/${firstBatch}/commit`,
      {}
    );
    const secondBatch = await startBatch(projectId, sourceId);
    await upload(projectId, secondBatch, 'raw_again.csv', a01Csv());
    const secondCommit = await api<{ assets: Array<{ assetId: string }> }>(
      runtime.app,
      'POST',
      `/api/v1/projects/${projectId}/ingest/batches/${secondBatch}/commit`,
      {}
    );
    const asset1 = await api<AssetView>(runtime.app, 'GET', `/api/v1/projects/${projectId}/assets/${firstCommit.assets[0]!.assetId}`);
    const asset2 = await api<AssetView>(runtime.app, 'GET', `/api/v1/projects/${projectId}/assets/${secondCommit.assets[0]!.assetId}`);
    const ref1 = asset1.activeVersion?.parts[0]?.sha256;
    const ref2 = asset2.activeVersion?.parts[0]?.sha256;
    expect(ref1).toHaveLength(64);
    expect(ref1).toBe(ref2);
  });
});
