import { randomUUID } from 'node:crypto';
import { expect, test, type APIRequestContext, type Page, type Locator } from '@playwright/test';
import { screenshotPath } from './capture.js';

async function scenario(request:APIRequestContext,page:Page,kind:'repeat'|'null'|'single') {
  const project=await request.post('/api/v1/projects',{
    data:{name:'双表加工 · '+randomUUID().slice(0,6),templateId:'blank'},
    headers:{'idempotency-key':randomUUID()}
  });
  expect(project.status()).toBe(201);
  const id:string=(await project.json()).data.id;
  const base='/api/v1/projects/'+id;
  const sourceId=(await (await request.post(base+'/data-sources',{data:{name:'合成合同与回款'}})).json()).data.id;
  async function add(name:string,rows:string) {
    const batch=(await (await request.post(base+'/ingest/batches',{data:{sourceId}})).json()).data.id;
    const path=base+'/ingest/batches/'+batch;
    expect((await request.post(path+'/files?name='+encodeURIComponent(name+'.csv'),{
      data:Buffer.from(rows),headers:{'content-type':'text/csv'}
    })).status()).toBe(201);
    const commit=await request.post(path+'/commit',{data:{}});
    expect(commit.status()).toBe(201);
    const asset=(await commit.json()).data.assets[0];
    return {id:asset.assetId,version:asset.versionId};
  }
  const left=await add('合同台账','code,amount\n0007,100.00\n0012,50.00\n'+(kind==='null'?'0023,20.00\n':''));
  const right=await add('回款明细','code,paid\n'+(kind==='repeat'?'0007,40.00\n0007,60.00\n':'0007,100.00\n')+'0012,50.00\n');
  const candidate=await request.post(base+'/relationships',{data:{
    leftAssetId:left.id,leftVersionId:left.version,leftKeys:['col_code'],
    rightAssetId:right.id,rightVersionId:right.version,rightKeys:['col_code'],
    cardinality:kind==='single'?'1:1':'1:N'
  }});
  expect(candidate.status()).toBe(201);
  const relation=(await candidate.json()).data.id;
  expect((await request.post(base+'/relationships/'+relation+'/confirm',{
    data:{reason:'合成试算，按合同编号登记回款，回款按明细保留。'}
  })).status()).toBe(200);
  await page.goto('/projects/'+id+'/sql');
  await page.getByRole('tab',{name:'双表关联'}).click();
  await page.getByTestId('mp-amount').selectOption('left.col_amount');
  const run=page.getByTestId('mp-run');
  const preview=page.getByTestId('jp-preview');
  const execute=page.getByTestId('jp-execute');
  const panel=page.getByTestId('jp-panel');
  const getAsset=async (assetId:string)=>(await (await request.get(base+'/assets/'+assetId)).json()).data;
  return {id,base,left,right,run,preview,execute,panel,getAsset};
}
async function graph(scope:Locator,versions:string[]) {
  const tree=scope.getByTestId('etl-lineage-chain');
  await tree.getByRole('button',{name:'查看完整上游'}).click();
  await expect(tree.getByRole('list',{name:'执行版本链'}).getByRole('listitem')).toHaveCount(3);
  const parents=tree.getByTestId('etl-lineage-parents').getByRole('link');
  await expect(parents).toHaveCount(2);
  await expect(parents.nth(0)).toContainText('左表 · 合同台账');
  await expect(parents.nth(1)).toContainText('右表 · 回款明细');
  for (let i=0;i<2;i++) await expect(parents.nth(i)).toHaveAttribute('data-version-id',versions[i]!);
}

test('签认双表 → 完整复算、主动接受重计 → 新资产与两个父版本、加工记录均可回看',async({request,page})=>{
  const errors:string[]=[];
  page.on('pageerror',e=>errors.push(e.message));
  await page.setViewportSize({width:1440,height:900});
  const s=await scenario(request,page,'repeat');
  const sql=page.waitForResponse(r=>r.url().endsWith('/sql/multi-pilots'));
  await s.run.click();
  const pilot=(await (await sql).json()).data;
  await s.panel.getByLabel('加工任务名称').fill('回款登记');
  const sent=page.waitForRequest(r=>r.url().endsWith('/join-tasks/preview'));
  await s.preview.click();
  expect((await sent).postDataJSON()).toEqual({
    name:'回款登记',layer:'DWD',query:pilot.query,expectedFingerprint:pilot.fingerprint
  });
  await expect(s.panel.getByRole('row')).toHaveCount(4);
  await expect(s.panel).toContainText('输出明细合计 250，按源行只计一次为 150');
  await expect(s.execute).toBeDisabled();
  const accept=s.panel.getByRole('checkbox');
  await accept.check();
  await expect(s.execute).toBeEnabled();
  await s.panel.getByLabel('输出层级').selectOption('DWS');
  await expect(s.execute).toHaveCount(0);
  await s.preview.click();
  await expect(accept).not.toBeChecked();
  await expect(s.execute).toBeDisabled();
  for (const width of [320,390,768,1366,1440]) {
    await page.setViewportSize({width,height:width<500?844:900});
    await s.panel.evaluate(el=>el.scrollIntoView({block:'end'}));
    expect(await page.evaluate(()=>{
      const el=document.querySelector('.workspace-scroll')!;
      return Math.max(el.scrollWidth-el.clientWidth,document.documentElement.scrollWidth-innerWidth);
    })).toBeLessThanOrEqual(1);
    if (width===1440 || width===390) await page.screenshot({
      path:screenshotPath('join-etl-preview-'+width+'.png'),animations:'disabled'
    });
  }
  await accept.check();
  const execute=page.waitForResponse(r=>r.url().endsWith('/execute'));
  await s.execute.click();
  const response=await execute;
  expect(response.status()).toBe(201);
  expect(response.request().postDataJSON()).toMatchObject({acceptedImpact:true,confirm:true});
  const receipt=(await response.json()).data;
  await expect(s.panel).toContainText('新资产已生成');
  const output=await s.getAsset(receipt.artifact.assetId);
  expect(output.name).toContain('DWS_回款登记');
  expect(output.activeVersion.version.coverage.scannedRows).toBe(3);
  for(const src of [s.left,s.right]) expect((await s.getAsset(src.id)).activeVersionId).toBe(src.version);
  const versions=[s.left.version,s.right.version];
  await graph(s.panel,versions);
  await s.panel.evaluate(el=>el.scrollIntoView({block:'end'}));
  await page.screenshot({path:screenshotPath('join-etl-receipt.png'),animations:'disabled'});
  await s.panel.getByRole('link',{name:'查看加工记录'}).click();
  const history=page.getByTestId('join-etl-history');
  if(!await history.evaluate(el=>el.hasAttribute('open'))) await history.locator('summary').first().click();
  await history.getByLabel('选择双表任务').selectOption(receipt.taskId);
  const link=history.getByRole('link',{name:output.name+' ↗',exact:true});
  await expect(link).toHaveAttribute('href','/projects/'+s.id+'/assets/'+receipt.artifact.assetId);
  await graph(history,versions);
  await history.evaluate(el=>el.scrollIntoView({block:'start'}));
  await page.screenshot({path:screenshotPath('join-etl-history.png'),animations:'disabled'});
  await link.click();
  await expect(page).toHaveURL(new RegExp('/assets/'+receipt.artifact.assetId+'$'));
  expect(errors).toEqual([]);
});

test('不为 SQL NULL、截断、空查询保存任务，旧预览被替换后不可生成',async({request,page})=>{
  const s=await scenario(request,page,'null');
  await s.run.click();
  await expect(s.panel).toContainText('结果含 SQL NULL');
  await expect(s.preview).toHaveCount(0);
  await page.getByLabel('预览行数').fill('1');
  await s.run.click();
  await expect(s.panel).toContainText('结果已截断');
  await expect(s.preview).toHaveCount(0);
  await page.getByTestId('mp-filter').selectOption('left.col_code');
  await page.getByLabel('绑定参数').fill('unknown');
  await s.run.click();
  await expect(s.panel).toContainText('没有输出记录');
  await expect(s.preview).toHaveCount(0);
  const url=s.base+'/etl/join-tasks';
  expect((await (await request.get(url)).json()).data.items).toEqual([]);
  await page.getByLabel('绑定参数').fill('0007');
  await s.run.click();
  // The UI must reject a mismatched payload even when the response still has the old fingerprint.
  await page.route('**/join-tasks/preview',async route=>{
    const response=await route.fetch();
    const json=await response.json();
    json.data.rows[0][0]='changed';
    await route.fulfill({response,json});
  },{times:1});
  await s.preview.click();
  await expect(s.panel).toContainText('预览与原试算不一致');
  await expect(s.execute).toHaveCount(0);
  const pending=page.waitForResponse(r=>r.url().endsWith('/join-tasks/preview'));
  await s.preview.click();
  const task=(await (await pending).json()).data.task;
  await s.panel.getByRole('checkbox').check();
  expect((await request.post(url+'/'+task.id+'/preview',{data:{}})).status()).toBe(200);
  await s.execute.click();
  await expect(s.panel).toContainText('预览已过期');
  await expect(s.execute).toHaveCount(0);
  expect((await (await request.get(url+'/'+task.id+'/attempts')).json()).data.items).toEqual([]);
});

test('无风险不代签；已提交但回执丢失时以同一请求重取，不重复生成',async({request,page})=>{
  const s=await scenario(request,page,'single');
  await s.run.click();
  await s.preview.click();
  await expect(s.execute).toBeEnabled();
  await expect(s.panel.getByRole('checkbox')).toHaveCount(0);
  let body:unknown;
  await page.route('**/join-tasks/*/execute',async route=>{
    body=route.request().postDataJSON();
    const committed=await route.fetch();
    expect(committed.status()).toBe(201);
    await route.abort('failed');
  },{times:1});
  await s.execute.click();
  await expect(s.panel).toContainText('用原请求重试');
  expect(body).not.toHaveProperty('acceptedImpact');
  const replay=page.waitForResponse(r=>r.url().endsWith('/execute'));
  await s.execute.click();
  const response=await replay;
  expect(response.request().postDataJSON()).toEqual(body);
  expect(response.status()).toBe(200);
  await expect(s.panel).toContainText('已取回生成回执');
  const record=(await response.json()).data;
  const path=s.base+'/etl/join-tasks/'+record.taskId+'/attempts';
  expect((await (await request.get(path)).json()).data.items).toHaveLength(1);
  expect((await (await request.get(s.base+'/assets')).json()).data.total).toBe(3);
});

test('项目 ZIP 恢复双表血缘，可看原版本到新版本且不重跑 ETL',async({request,page})=>{
  const s=await scenario(request,page,'single');
  await s.run.click();
  await s.panel.getByLabel('加工任务名称').fill('合成血缘往返');
  await s.preview.click();
  await expect(s.execute).toBeEnabled();
  await s.execute.click();
  await expect(s.panel).toContainText('新资产已生成');
  await page.goto('/projects/'+s.id+'/backups');
  await page.getByTestId('create-backup').click();
  const row=page.locator('[data-testid^="backup-row-"]').first();
  const href=await row.locator('a[download]').getAttribute('href');
  const zip=await request.get(href!);
  expect(zip.ok()).toBeTruthy();
  await page.getByTestId('backup-file-input').setInputFiles({
    name:'ETL-workspace.zip',mimeType:'application/zip',buffer:await zip.body()
  });
  await expect(page.getByTestId('restore-preview')).toContainText('将恢复 1 个 ETL 产物的版本血缘');
  await page.getByTestId('confirm-restore-upload').click();
  await expect(page).toHaveURL(/\/projects\/[a-f0-9-]{36}$/);
  const restored=new URL(page.url()).pathname.split('/').at(-1)!;
  expect(restored).not.toBe(s.id);
  await page.setViewportSize({width:390,height:820});
  await page.goto('/projects/'+restored+'/backups');
  const card=page.getByTestId('backup-etl-history');
  await expect(card).toContainText('不会重新执行加工任务');
  await card.locator('summary').first().click();
  await expect(card.getByRole('link',{name:'打开资产'})).toHaveCount(3);
  await expect(card.getByText('左表版本')).toBeVisible();
  await expect(card.getByText('右表版本')).toBeVisible();
  await card.scrollIntoViewIfNeeded();
  await page.screenshot({path:screenshotPath('backup-etl-390.png'),animations:'disabled'});
  await card.getByRole('link',{name:'打开资产'}).last().click();
  await expect(page).toHaveURL(new RegExp('/projects/'+restored+'/assets/'));
});