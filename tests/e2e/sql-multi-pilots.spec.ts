import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { screenshotPath } from './capture.js';
import { seedProfessional } from './workspace-mode.js';

async function fixture(request: APIRequestContext, variant:'standard'|'unmatched'|'many'='standard') {
  const project = await request.post('/api/v1/projects', {
    data: { name: '合同与回款 · ' + randomUUID().slice(0, 6), templateId: 'blank' },
    headers: { 'idempotency-key': randomUUID() }
  });
  expect(project.status()).toBe(201);
  const id:string = (await project.json()).data.id;
  const base = '/api/v1/projects/' + id;
  const source = await request.post(base + '/data-sources', { data: { name: '合成账簿' } });
  const sourceId:string = (await source.json()).data.id;
  async function add(file:string, csv:string) {
    const create = await request.post(base + '/ingest/batches', { data:{sourceId} });
    const batch = base + '/ingest/batches/' + (await create.json()).data.id;
    const upload = await request.post(batch + '/files?name=' + encodeURIComponent(file + '.csv'), {
      headers:{'content-type':'text/csv'}, data:Buffer.from(csv)
    });
    expect(upload.status()).toBe(201);
    const commit = await request.post(batch + '/commit',{ data:{} });
    expect(commit.status()).toBe(201);
    const assetId:string = (await commit.json()).data.assets[0].assetId;
    const versionId:string = (await (await request.get(base + '/assets/' + assetId)).json()).data.activeVersionId;
    return {assetId,versionId};
  }
  const left = await add('合同台账','code,amount,region,day\n0007,100.00,南岸,2026-07-01\n0012,50.00,渝中,2026-07-01\n' +
    (variant === 'unmatched' ? '0021,50.00,江北,2026-07-01\n' : ''));
  const right = await add('回款明细','code,paid,memo,day\n0007,40.00,+分期,2026-07-02\n0007,60.00,尾款,2026-07-03\n0012,50.00,全款,2026-07-02\n' +
    (variant === 'many' ? Array.from({length:25},(_,i) => '0007,0.01,补款' + i + ',2026-07-03\n').join('') : ''));
  const body = {
    leftAssetId:left.assetId, leftVersionId:left.versionId, leftKeys:['col_code'],
    rightAssetId:right.assetId, rightVersionId:right.versionId, rightKeys:['col_code'],
    cardinality:'1:N', window:{leftKey:'col_day',rightKey:'col_day',minDays:0,maxDays:3}
  };
  const create = await request.post(base + '/relationships', { data:body });
  expect(create.status()).toBe(201);
  const relation:string = (await create.json()).data.id;
  async function confirm() {
    const resp = await request.post(base + '/relationships/' + relation + '/confirm',
      {data:{reason:'按合同编号匹配三日内的分次回款，合同以编号为唯一键'}});
    expect(resp.status()).toBe(200);
  }
  return {id,base,relation,left,right,confirm,sourceId};
}

async function open(page:Page, id:string) {
  await page.goto('/projects/' + id + '/sql');
  await page.getByRole('tab',{name:'单表查询'}).focus();
  await page.keyboard.press('ArrowRight');
  await expect(page.getByRole('tab',{name:'双表关联'})).toHaveAttribute('aria-selected','true');
}
async function download(page:Page, format:'CSV'|'JSON') {
  await page.getByRole('button',{name:/导出预览|导出结果/}).click();
  const file = page.waitForEvent('download');
  await page.getByRole('button',{name:'下载 ' + format}).click();
  const path = await (await file).path();
  return readFile(path!,'utf8');
}
async function fit(page:Page,width:number,height:number) {
  await page.setViewportSize({width,height});
  const dims = await page.evaluate(() => {
    const main = document.querySelector<HTMLElement>('.workspace-scroll')!;
    return [document.documentElement.scrollWidth-innerWidth, main.scrollWidth-main.clientWidth];
  });
  expect(Math.max(...dims),'viewport ' + width).toBeLessThanOrEqual(1);
}

test('双表关联：未签认不能执行，150 与 250 重计、回源、受控 SQL 和导出',async ({page,request}) => {
  const errors:string[] = [];
  page.on('pageerror',e=>errors.push(e.message));
  const f = await fixture(request);
  await page.setViewportSize({width:1440,height:900});
  await open(page,f.id);
  await expect(page.getByText('还没有可用的签认关系')).toBeVisible();
  await expect(page.getByTestId('mp-run')).toHaveCount(0);
  await f.confirm();
  await page.getByRole('button',{name:'刷新关系'}).click();
  await expect(page.getByTestId('mp-relation')).toHaveValue(f.relation);
  await page.getByTestId('mp-amount').selectOption('left.col_amount');
  await page.getByTestId('mp-run').click();
  const result = page.getByTestId('mp-results');
  await expect(result.locator('dd').first()).toHaveText('150');
  await expect(result.locator('.mp-measures dd')).toHaveText(['150','250','250','150']);
  await expect(result).toContainText('重复计入 100');
  await expect(result.getByRole('row')).toHaveCount(4);
  await expect(result.getByRole('row').nth(1)).toContainText('0007');
  await page.screenshot({path:screenshotPath('t6-join-1440.png'),animations:'disabled'});
  await result.scrollIntoViewIfNeeded();
  await page.screenshot({path:screenshotPath('t6-join-result.png'),animations:'disabled'});
  await result.getByRole('button',{name:'查看右表分片 1 第 3 行'}).click();
  await expect(page.getByTestId('sql-source-row')).toContainText('尾款');
  await page.keyboard.press('Escape');
  await result.getByRole('button',{name:'查看左表分片 1 第 2 行'}).first().click();
  await expect(page.getByTestId('sql-source-row')).toContainText('100.00');
  await page.keyboard.press('Escape');
  await result.getByText(/查看执行 SQL/).click();
  await expect(page.getByTestId('mp-sql')).toContainText('LEFT JOIN');
  await expect(result).toContainText(f.right.versionId);
  const report = JSON.parse(await download(page,'JSON'));
  expect(report.previewOnly).toBe(false);
  expect(report.result.params).toEqual(['0','3']);
  expect(report.result.diagnostics.amount).toMatchObject({input:'150',joined:'250',extra:'100',uniqueFiltered:'150'});
  expect(report.result.lineage[1]).toEqual({left:{part:1,row:2,recordNumber:1},right:{part:1,row:3,recordNumber:2}});
  expect(report.result.source.left.versionId).toBe(f.left.versionId);
  const csv = await download(page,'CSV');
  expect(csv).toContain('"0007"');
  expect(csv).toContain('"\'+分期"');
  expect(errors).toEqual([]);
});

test('双表关联：漏计与重计独立、参数绑定、预览边界、选列和明暗布局',async ({page,request}) => {
  const f = await fixture(request,'unmatched');
  await f.confirm();
  await open(page,f.id);
  const result = page.getByTestId('mp-results');
  const run = page.getByTestId('mp-run');
  await page.getByTestId('mp-amount').selectOption('left.col_amount');
  await run.click();
  await expect(result.locator('.mp-measures dd')).toHaveText(['200','300','300','200']);
  await expect(result).toContainText('右表未匹配');
  await page.getByLabel('连接方式').selectOption('INNER');
  await expect(result).toHaveCount(0);
  await page.getByTestId('mp-filter').selectOption('left.col_code');
  await page.getByLabel('绑定参数').fill('0007');
  await page.getByLabel('预览行数').fill('201');
  await expect(run).toBeDisabled();
  await page.getByLabel('预览行数').fill('1');
  await page.getByText(/输出字段 ·/).click();
  await page.getByRole('button',{name:'清空',exact:true}).click();
  await expect(run).toBeDisabled();
  await page.getByRole('checkbox',{name:'输出左表 code'}).check();
  await page.getByRole('checkbox',{name:'输出右表 paid'}).check();
  await page.getByText(/输出字段 ·/).click();
  await page.getByLabel('绑定参数').press('Control+Enter');
  await expect(result.locator('.mp-measures dd')).toHaveText(['200','250','200','100']);
  await expect(result).toContainText('未进入关联的金额为 50');
  await expect(result).toContainText('仅预览前 1 行，共匹配 2 行');
  await expect(result.getByRole('row')).toHaveCount(2);
  const report = JSON.parse(await download(page,'JSON'));
  expect(report.previewOnly).toBe(true);
  expect(report.result.columns).toEqual(['left.col_code','right.col_paid']);
  expect(report.result.params).toEqual(['0','3','0007']);
  expect(report.result.rows).toEqual([['0007','40.00']]);
  expect(report.result.totalRows).toBe(2);
  for (const [width,height] of [[1920,1080],[1440,900],[1366,768],[1280,720],[768,960],[390,844],[320,760]] as const) {
    await fit(page,width,height);
    await page.evaluate(() => document.querySelector('.workspace-scroll')?.scrollTo(0,0));
    await page.screenshot({path:screenshotPath('t6-filter-'+width+'.png'),animations:'disabled'});
  }
  await page.evaluate(() => document.documentElement.setAttribute('data-theme','dark'));
  await fit(page,390,844);
  await result.scrollIntoViewIfNeeded();
  await page.screenshot({path:screenshotPath('t6-join-390-dark.png'),animations:'disabled'});
  await page.getByLabel('绑定参数').fill('7');
  await run.click();
  await expect(result).toContainText('没有符合条件的记录');
  await page.getByTestId('mp-amount').selectOption('left.col_region');
  await run.click();
  await expect(page.getByRole('alert')).toContainText('关联试算未通过');
  await expect(result).toHaveCount(0);
});

test('双表关联：翻页回源，停止等待不显示延迟响应',async ({page,request}) => {
  const f = await fixture(request,'many');
  await f.confirm();
  await open(page,f.id);
  const run = page.getByTestId('mp-run');
  const result = page.getByTestId('mp-results');
  await run.click();
  await expect(result.getByRole('row')).toHaveCount(26);
  await result.getByRole('button',{name:'下一页'}).click();
  await expect(result.getByRole('row')).toHaveCount(4);
  await result.getByRole('button',{name:'查看右表分片 1 第 29 行'}).click();
  await expect(page.getByTestId('sql-source-row')).toContainText('补款24');
  await page.keyboard.press('Escape');
  let release!:()=>void;
  const hold = new Promise<void>(resolve=>{release=resolve;});
  await page.route('**/sql/multi-pilots', async route=>{
    const response = await route.fetch();
    await hold;
    await route.fulfill({response}).catch(()=>undefined);
  },{times:1});
  try {
    await run.click();
    await page.getByRole('button',{name:'停止等待'}).click();
    await expect(page.getByText('已停止等待本次结果')).toBeVisible();
  } finally { release(); }
  await expect(result).toHaveCount(0);
  await page.getByLabel('预览行数').fill('1');
  await run.click();
  await expect(result.getByRole('row')).toHaveCount(2);
});

test('单表编辑：格式化、行号、草稿和历史不保存参数、恢复与导出', async ({page,request}) => {
  const f = await fixture(request);
  await page.goto('/projects/' + f.id + '/sql');
  await page.getByTestId('sql-asset').selectOption(f.left.assetId);
  const editor = page.getByTestId('sql-editor');
  const query = 'select col_code,col_amount from input where col_code = ? limit 25';
  await expect(page.getByRole('button',{name:'插入字段 amount',exact:true})).toBeVisible();
  await editor.fill(query);
  await page.getByRole('button',{name:'格式化'}).click();
  const formatted = 'SELECT col_code, col_amount\nFROM input\nWHERE col_code = ?\nLIMIT 25';
  await expect(editor).toHaveValue(formatted);
  await expect(page.locator('.sp-gutter span')).toHaveCount(4);
  await expect(page.locator('.sp-overlay .sql-word').first()).toHaveText('SELECT');
  await page.getByLabel('参数 1').fill('0007');
  await page.getByTestId('sql-run').click();
  const result = page.getByTestId('sql-results');
  await expect(result).toContainText('100.00');
  await page.screenshot({path:screenshotPath('t6-sql-editor.png'),animations:'disabled'});
  const exported = JSON.parse(await download(page,'JSON'));
  expect(exported.result.rows).toEqual([['0007','100.00']]);
  await page.getByText('草稿和最近查询').click();
  await page.getByLabel('草稿名称').fill('合同筛选');
  await page.getByRole('button',{name:'保存草稿'}).click();
  await expect(page.getByText('已保存草稿，参数未保存。')).toBeVisible();
  const shelf = await page.evaluate(({id,asset})=>JSON.parse(localStorage.getItem('dp:sql-shelf:1:'+id+':'+asset)!),
    {id:f.id,asset:f.left.assetId});
  expect(shelf.recent[0].sql).toBe(formatted);
  expect(shelf.drafts[0].sql).toBe(formatted);
  expect(shelf.drafts[0]).not.toHaveProperty('params');
  expect(shelf.recent[0]).not.toHaveProperty('params');
  await page.reload();
  await page.getByTestId('sql-asset').selectOption(f.left.assetId);
  await expect(page.getByRole('button',{name:'插入字段 amount',exact:true})).toBeVisible();
  await page.getByText('草稿和最近查询').click();
  await page.getByLabel('选择查询',{exact:true}).selectOption({label:'合同筛选'});
  await page.getByRole('button',{name:'载入编辑器'}).click();
  await expect(editor).toHaveValue(formatted);
  await expect(page.getByLabel('参数 1')).toHaveValue('');
  await page.getByRole('tab',{name:'双表关联'}).click();
  await page.getByRole('tab',{name:'单表查询'}).click();
  await expect(editor).toHaveValue(formatted);
  await fit(page,320,760);
});

test('三表串联：真实导入、两次签认、合同重计、等额异单、缺合同和缺回款，三侧可追溯',async ({page,request}) => {
  await seedProfessional(page.context());
  const errors:string[] = [];
  page.on('pageerror',e=>errors.push(e.message));
  await page.setViewportSize({width:1440,height:900});
  const create=await request.post('/api/v1/projects',{
    data:{name:'客户合同回款 · '+randomUUID().slice(0,6),templateId:'blank'},headers:{'idempotency-key':randomUUID()}
  });
  const base='/projects/'+(await create.json()).data.id;
  expect((await request.post('/api/v1'+base+'/data-sources',{data:{name:'三表合成数据'}})).status()).toBe(201);
  async function upload(name:string,csv:string) {
    await page.goto(base+'/assets/import');
    await expect(page.getByTestId('ingest-source-select')).toHaveValue(/.+/);
    await page.getByTestId('ingest-file-input').setInputFiles({
      name:name+'.csv',mimeType:'text/csv',buffer:Buffer.from(csv)
    });
    await page.getByTestId('group-name-0').fill(name);
    await page.getByTestId('commit-ingest').click();
    await expect(page.getByText('已发布 1 个数据资产')).toBeVisible();
  }
  await upload('客户名册','client,name\nC-A,南岸商贸\nC-B,两江文创\nC-D,江北物流\n');
  await upload('合同台账','client,code,amount\nC-A,0007,100.00\nC-A,0012,50.00\nC-D,0021,50.00\n');
  await upload('回款明细','code,paid,memo\n0007,40.00,首款\n0007,60.00,尾款\n0012,50.00,全款\n');
  await page.goto(base+'/knowledge');
  async function sign(a:string,b:string,key:string,reason:string) {
    await page.getByRole('tab',{name:'关系核验'}).click();
    await page.getByLabel('左表',{exact:true}).selectOption({label:a});
    await page.getByLabel('右表',{exact:true}).selectOption({label:b});
    await page.getByLabel('左表关联键 1').selectOption(key);
    await page.getByLabel('右表关联键 1').selectOption(key);
    await page.getByRole('button',{name:'运行核验'}).click();
    await expect(page.getByTestId('relation-diagnostic')).toContainText('无阻断');
    await page.getByRole('button',{name:'保存关系候选'}).click();
    await page.getByLabel('关联签认理由').fill(reason);
    await page.getByRole('button',{name:'确认签认关系'}).click();
    await expect(page.getByText('已签认关联。新版本或口径变更后，请重新核验。')).toBeVisible();
  }
  await sign('客户名册','合同台账','col_client','一名客户可以有多份合同，保留没有合同的客户。');
  await sign('合同台账','回款明细','col_code','一份合同可分次回款，保留未到账合同。');
  await page.locator('#app-navigation').getByRole('link',{name:'SQL 试算',exact:true}).click();
  await page.getByRole('tab',{name:'三表串联'}).click();
  await expect(page.getByTestId('mp-first')).toHaveValue(/.+/);
  await expect(page.getByTestId('mp-second')).toHaveValue(/.+/);
  await expect(page.getByTestId('mp-filter')).toHaveCount(0);
  await page.getByTestId('mp-amount').selectOption('middle.col_amount');
  await page.getByTestId('mp-run').click();
  const result=page.getByTestId('mp-results');
  await expect(result.locator('.mp-measures dd')).toHaveText(['200','300','100','200']);
  await expect(result).toContainText('第一段 4 行');
  await expect(result).toContainText('第二段 5 行');
  await expect(result.getByRole('row')).toHaveCount(6);
  await expect(result.getByText('中表未匹配')).toHaveCount(1);
  await expect(result.getByText('右表未匹配')).toHaveCount(2);
  await page.evaluate(()=>document.querySelector('.workspace-scroll')?.scrollTo(0,0));
  await page.screenshot({path:screenshotPath('t6-chain-1440.png'),animations:'disabled'});
  await result.evaluate(el=>el.scrollIntoView({block:'start'}));
  await page.screenshot({path:screenshotPath('t6-chain-result.png'),animations:'disabled'});
  for (const [label,cell] of [['左表','南岸商贸'],['中表','100.00'],['右表','首款']]) {
    await result.getByRole('button',{name:'查看'+label+'分片 1 第 2 行'}).first().click();
    await expect(page.getByTestId('sql-source-row')).toContainText(cell!);
    await page.keyboard.press('Escape');
  }
  const report = JSON.parse(await download(page,'JSON'));
  expect(report.result.relationshipIds).toHaveLength(2);
  expect(report.result.lineage[3]).toMatchObject({left:{recordNumber:2},middle:null,right:null});
  expect(report.result.lineage[4]).toMatchObject({left:{recordNumber:3},middle:{recordNumber:3},right:null});
  expect(report.result.sql).toContain('LEFT JOIN mid');
  expect(report.result.rows[0]).toContain('0007');
  await result.getByText(/查看执行 SQL/).click();
  await expect(page.getByTestId('mp-sql')).toContainText('LEFT JOIN rhs');
  for(const width of [1920,1440,1366,1280,768,390,320]) {
    await fit(page,width,844);
    if(width===390){
      await page.evaluate(()=>document.querySelector('.workspace-scroll')?.scrollTo(0,0));
      await page.screenshot({path:screenshotPath('t6-chain-390.png'),animations:'disabled'});
    }
  }
  await page.getByLabel('连接方式').selectOption('INNER');
  await page.getByTestId('mp-run').click();
  await expect(result.locator('.mp-measures dd')).toHaveText(['200','250','100','150']);
  await expect(result).toContainText('未进入关联的金额为 50');
  await expect(result.getByRole('row')).toHaveCount(4);
  expect(errors).toEqual([]);
});
