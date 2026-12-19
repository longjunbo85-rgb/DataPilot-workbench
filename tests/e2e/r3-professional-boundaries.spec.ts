import {writeFileSync} from 'node:fs';
import { screenshotPath } from './capture.js';
import { randomUUID } from 'node:crypto';
import { expect, test, type APIRequestContext } from '@playwright/test';

const HEADER = 'id,warn,block';

async function call<T>(
  request: APIRequestContext,
  url: string,
  method: 'GET' | 'POST' = 'GET',
  data?: unknown,
  headers?: Record<string, string>
): Promise<T> {
  const response = await request.fetch(url, { method, data, headers });
  if (!response.ok()) {
    throw new Error(`${method} ${url} -> ${response.status()}: ${await response.text()}`);
  }
  return ((await response.json()) as { data: T }).data;
}

async function createProject(request: APIRequestContext, name: string): Promise<string> {
  const project = await call<{ id: string }>(request, '/api/v1/projects', 'POST', { name }, {
    'idempotency-key': randomUUID()
  });
  return project.id;
}

async function importRows(
  request: APIRequestContext,
  projectId: string,
  fileName: string,
  content: string
): Promise<{ assetId: string; versionId: string }> {
  const source = await call<{ id: string }>(
    request,
    `/api/v1/projects/${projectId}/data-sources`,
    'POST',
    { name: `C01-${randomUUID().slice(0, 6)}` }
  );
  const batch = await call<{ id: string }>(
    request,
    `/api/v1/projects/${projectId}/ingest/batches`,
    'POST',
    { sourceId: source.id }
  );
  const upload = await request.post(
    `/api/v1/projects/${projectId}/ingest/batches/${batch.id}/files?name=${encodeURIComponent(fileName)}`,
    {
      headers: { 'content-type': 'text/csv' },
      data: Buffer.from(content, 'utf8')
    }
  );
  expect(upload.status()).toBe(201);
  const commit = await call<{ assets: Array<{ assetId: string }> }>(
    request,
    `/api/v1/projects/${projectId}/ingest/batches/${batch.id}/commit`,
    'POST',
    {}
  );
  const assetId = commit.assets[0]!.assetId;
  const asset = await call<{ activeVersionId: string }>(
    request,
    `/api/v1/projects/${projectId}/assets/${assetId}`
  );
  return { assetId, versionId: asset.activeVersionId };
}

async function setupRules(
  request: APIRequestContext,
  projectId: string,
  versionId: string
): Promise<void> {
  const rules = [
    { name: '缺失-警告', fieldKey: 'col_warn', severity: 'warning' },
    { name: '缺失-阻断', fieldKey: 'col_block', severity: 'blocking' }
  ];
  for (const rule of rules) {
    const created = await call<{ id: string; args: { fieldKeys: string[] } }>(
      request,
      `/api/v1/projects/${projectId}/quality/rules`,
      'POST',
      {
        name: rule.name,
        kind: 'not_null',
        severity: rule.severity,
        args: { fieldKeys: [rule.fieldKey] }
      }
    );
    await call(
      request,
      `/api/v1/projects/${projectId}/quality/mappings`,
      'POST',
      { ruleId: created.id, assetVersionId: versionId, fieldKeys: [rule.fieldKey] }
    );
  }
}

async function startAndWaitBatch(
  request: APIRequestContext,
  projectId: string,
  versionId: string
): Promise<{ id: string }> {
  const created = await call<{ id: string; status: string }>(
    request,
    `/api/v1/projects/${projectId}/quality/batches`,
    'POST',
    { assetVersionId: versionId }
  );
  for (let attempt = 0; attempt < 300; attempt += 1) {
    const batch = await call<{ id: string; status: string }>(
      request,
      `/api/v1/projects/${projectId}/quality/batches/${created.id}`
    );
    if (['completed', 'failed', 'cancelled'].includes(batch.status)) {
      return batch;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error('batch timeout');
}

for(const n of [19999,20000,20001])test('R08 警告明细与全量精确界限 '+n,async({page,request})=>{
 test.setTimeout(120_000);
 const pid=await createProject(request,'R08-边界-'+n+'-'+randomUUID().slice(0,6));
 const rows=Array.from({length:n},(_,i)=>i+1===n?'R'+i+',ok,':'R'+i+',,ok');
 const {versionId}=await importRows(request,pid,'r08-'+n+'.csv',HEADER+'\n'+rows.join('\n')+'\n');
 await setupRules(request,pid,versionId);const b=await startAndWaitBatch(request,pid,versionId);
 const x=await call<{counts:{issueCount:number;warningCount:number;blockingCount:number;detail:{complete:boolean;stored:number;limit:number}}}>(request,'/api/v1/projects/'+pid+'/quality/batches/'+b.id);
 expect(x.counts.issueCount).toBe(n);expect(x.counts.warningCount).toBe(n-1);expect(x.counts.blockingCount).toBe(1);expect(x.counts.detail.complete).toBe(n<=20000);
 await page.goto('/projects/'+pid+'/quality');await expect(page.getByTestId('blocking-count')).toContainText('1');
 expect(x.counts.detail.stored).toBe(Math.min(20000,n));expect(x.counts.detail.limit).toBe(20000);
 await page.screenshot({path:screenshotPath('r08-boundary-'+n+'.png'),animations:'disabled'});
 writeFileSync(screenshotPath('r08-boundary-'+n+'.json'),JSON.stringify({project:pid,versionId,batch:b.id,expected:n,actual:x.counts},null,2));
});
