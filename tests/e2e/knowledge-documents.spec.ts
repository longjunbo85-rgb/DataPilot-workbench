import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { expect,test } from '@playwright/test';
import { screenshotPath } from './capture.js';

test('本地文档入口：选择不上传、行号引用、换版、归档、同源下载与项目隔离',async({page,request})=>{
  test.setTimeout(55000);
  await page.addInitScript(() => localStorage.setItem('datapilot.workspaceMode', 'professional'));
  const external:string[]=[],errors:string[]=[];
  page.on('request',r=>{if(/^https?:/i.test(r.url()) && new URL(r.url()).hostname!=='127.0.0.1') external.push(r.url());});
  page.on('pageerror',e=>errors.push(e.message));
  let writes=0;
  page.on('request',r=>{if(r.method()==='POST' && /\/knowledge\/documents(?:$|\/.*(?:revisions|archive)$)/u.test(r.url())) writes++;});
  async function project(name:string) {
    const r=await request.post('/api/v1/projects',{headers:{'idempotency-key':randomUUID()},data:{name,templateId:'blank'}});
    expect(r.status()).toBe(201);
    return (await r.json()).data.id as string;
  }
  const id=await project('文档岸线 · 合成识别'),other=await project('文档 · 隔离空白项目');
  await page.goto('/projects/'+id);
  await page.locator('#app-navigation').getByRole('link',{name:'知识与关联',exact:true}).click();
  await page.getByRole('tab',{name:'知识检索',exact:true}).focus();
  await page.keyboard.press('End');
  const pane=page.getByTestId('knowledge-documents');
  await expect(page.getByRole('tab',{name:'本地文档'})).toHaveAttribute('aria-selected','true');
  await expect(pane).toContainText('普通项目 ZIP 默认不带本地文档');
  await expect(pane).toContainText('导出所选资料');
  await expect(pane).toContainText('受限冷恢复不迁移本地文档库和手册备注');
  const sample=Buffer.from('\uFEFF# 合成业务记录\r\n\r\n## 计量口径\r\n合同额统一按人民币元记录。\r\n<strong>原文标记</strong>\r\n补充说明一\r\n补充说明二\r\n补充说明三\r\n');
  const filename='岸线合成口径.md';
  await pane.getByRole('button',{name:'导入本机文档'}).click();
  const dialog=page.getByRole('dialog');
  const picker=dialog.getByLabel('选择 UTF-8 TXT 或 Markdown');
  await picker.setInputFiles({name:filename,mimeType:'text/markdown',buffer:sample});
  await expect(dialog.getByText(/岸线合成口径\.md · /)).toBeVisible();
  expect(writes).toBe(0); // file chosen locally; explicit confirmation has not occurred
  await dialog.getByRole('button',{name:'取消'}).click();
  await expect(pane).toContainText('没有未归档文档');
  await pane.getByRole('button',{name:'导入本机文档'}).click();
  await picker.setInputFiles({name:filename,mimeType:'text/markdown',buffer:sample});
  await dialog.getByRole('button',{name:'导入本机文档'}).click();
  await expect(pane.getByRole('heading',{name:filename})).toBeVisible();
  expect(writes).toBe(1);

  async function find(query:string,count:number) {
    await pane.getByRole('searchbox',{name:'文档关键词'}).fill(query);
    await pane.getByRole('button',{name:'检索文档'}).click();
    await expect(page.getByTestId('local-document-hits').getByRole('status')).toHaveText(count+' 条引用');
  }
  await find('合同额 人民币元',1);
  const hit=page.getByTestId('local-document-hits');
  await expect(hit).toContainText('v1 · 第 4 行');
  await expect(hit).toContainText('计量口径');
  await page.screenshot({path:screenshotPath('093-documents-1440.png'),animations:'disabled'});
  await hit.getByRole('link',{name:'查阅原文行'}).click();
  const source=page.getByTestId('local-document-reference');
  const direct=new URL(page.url()).pathname+new URL(page.url()).search;
  await expect(source.locator('[aria-current=true]')).toContainText('合同额统一按人民币元记录。');
  await expect(source.getByText('<strong>原文标记</strong>',{exact:true})).toBeVisible();
  await expect(source.locator('.kdocs-lines strong')).toHaveCount(0);
  const awaiting=page.waitForEvent('download');
  await source.getByRole('link',{name:'下载此版本的原始文件'}).click();
  const downloaded=await awaiting;
  expect(downloaded.suggestedFilename()).toBe(filename);
  expect(await readFile((await downloaded.path())!)).toEqual(sample);
  await source.getByRole('link',{name:'下一段原文'}).click();
  await expect(source.locator('[aria-current=true]')).toContainText('补充说明三');
  await source.getByRole('link',{name:'上一段原文'}).click();
  await expect(source.locator('[aria-current=true]')).toContainText('合成业务记录');
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await pane.getByRole('button',{name:'上传新版本'}).click();
  await picker.setInputFiles({name:filename,mimeType:'text/markdown',
    buffer:Buffer.from('# 第二期\n期末合同额保留万元。\n')});
  await dialog.getByRole('button',{name:'上传新版本'}).click();
  await expect(pane.getByText('已保存版本 2。')).toBeVisible();
  await find('人民币元',0);
  await find('期末 万元',1);
  await page.goto(direct);
  await expect(source).toContainText('历史版本 · 仅供追溯');
  await expect(source.locator('[aria-current=true]')).toContainText('人民币元');
  await source.getByRole('link',{name:'查看当前版本'}).click();
  await expect(source).toContainText('版本 2 · 第 1 行');
  await page.keyboard.press('Escape');

  await pane.getByRole('button',{name:'归档',exact:true}).click();
  await dialog.getByRole('button',{name:'归档文档'}).click();
  await expect(pane).toContainText('已归档，历史引用仍可查看。');
  await find('期末 万元',0);
  await pane.getByText('已归档文档（1）',{exact:true}).click();
  await pane.getByRole('button',{name:'恢复检索'}).click();
  await dialog.getByRole('button',{name:'恢复文档检索'}).click();
  await expect(pane).toContainText('已恢复最新版本的检索。');

  await page.setViewportSize({width:390,height:844});
  await find('期末 万元',1);
  await page.screenshot({path:screenshotPath('093-documents-390.png'),animations:'disabled'});
  await page.setViewportSize({width:320,height:760});
  await hit.getByRole('link',{name:'查阅原文行'}).click();
  await expect(source).toContainText('第 2 行');
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth &&
    document.querySelector('dialog')!.scrollWidth<=document.querySelector('dialog')!.clientWidth+1)).toBe(true);
  await page.screenshot({path:screenshotPath('093-documents-reference-320.png'),animations:'disabled'});

  await page.goto(direct.replace(id,other));
  await expect(dialog).toContainText('本项目无法核对这条文档引用。');
  await expect(dialog).not.toContainText('人民币元');
  await page.keyboard.press('Escape');
  await expect(pane).toContainText('没有未归档文档');
  expect(writes).toBe(4);
  expect(errors).toEqual([]);expect(external).toEqual([]);
});
