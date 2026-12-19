import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { screenshotPath } from './capture.js';

for (const [width,height] of [[390,700],[390,844],[1366,768]] as const) {
  test('文件选择首屏可达，暂存不等于发布 · '+width+'×'+height, async ({page,request})=>{
    await page.setViewportSize({width,height});
    const create=await request.post('/api/v1/projects',{data:{name:'合成首屏核查 '+randomUUID().slice(0,8),templateId:'blank'},headers:{'idempotency-key':randomUUID()}});
    expect(create.status()).toBe(201);
    const id=(await create.json()).data.id, base='/api/v1/projects/'+id;
    expect((await request.post(base+'/data-sources',{data:{name:'本机合成 CSV'}})).status()).toBe(201);
    const commits:string[]=[];
    page.on('request',r=>{if(r.method()==='POST' && new URL(r.url()).pathname.endsWith('/commit')) commits.push(r.url());});
    await page.goto('/projects/'+id+'/assets/import');
    const pick=page.getByRole('button',{name:'选择文件',exact:true});
    await expect(pick).toBeEnabled();
    const source=page.getByRole('combobox',{name:'选择数据源'});
    await expect(source.locator('option:checked')).toHaveText('本机合成 CSV');
    await page.evaluate(()=>document.fonts.ready);
    const rect=await pick.evaluate(button=>{
      const {top,bottom,left,right}=button.getBoundingClientRect(), main=document.querySelector('main');
      const hits=[[left+7,top+7],[right-7,top+7],[left+7,bottom-7],[right-7,bottom-7],[(left+right)/2,(top+bottom)/2]]
        .map(([x,y])=>{const target=document.elementFromPoint(x!,y!);return !!target && button.contains(target);});
      return {top,bottom,left,right,unobscured:hits.every(Boolean),hits,windowScroll:window.scrollY,mainScroll:main?.scrollTop,
        overflow:document.documentElement.scrollWidth>document.documentElement.clientWidth+1};
    });
    console.log('PICKER_GEOMETRY',width,height,JSON.stringify(rect));
    await page.screenshot({path:screenshotPath('picker-first-'+width+'x'+height+'.png'),animations:'disabled'});
    expect(rect.windowScroll).toBe(0); expect(rect.mainScroll).toBe(0); expect(rect.overflow).toBe(false);
    expect(rect.unobscured).toBe(true); expect(rect.top).toBeGreaterThanOrEqual(0); expect(rect.bottom).toBeLessThanOrEqual(height);
    expect(rect.left).toBeGreaterThanOrEqual(0); expect(rect.right).toBeLessThanOrEqual(width);
    const chooserPromise=page.waitForEvent('filechooser');
    if(height===700) await pick.click(); else {await pick.focus(); await page.keyboard.press('Enter');}
    const chooser=await chooserPromise;
    await chooser.setFiles({name:'首屏验证.csv',mimeType:'text/csv',buffer:Buffer.from('id,amount\n01,10.00\n02,15.00\n')});
    const commit=page.getByTestId('commit-ingest'); await expect(commit).toBeEnabled();
    const count=async()=>{const r=await request.get(base+'/assets?limit=5'); expect(r.ok()).toBe(true);return (await r.json()).data.total;};
    expect(await count()).toBe(0); expect(commits).toHaveLength(0);
    await commit.click(); await expect(page.getByText('已发布 1 个数据资产')).toBeVisible();
    expect(await count()).toBe(1);expect(commits).toHaveLength(1);
  });
}

test('没有可用来源、多个来源未选、归档时不能通过选文件写入', async({page,request})=>{
  await page.setViewportSize({width:390,height:700});
  const created=await request.post('/api/v1/projects',{data:{name:'合成只读约束 '+randomUUID().slice(0,8),templateId:'blank'},headers:{'idempotency-key':randomUUID()}});
  expect(created.status()).toBe(201);
  const p=(await created.json()).data, base='/api/v1/projects/'+p.id, url='/projects/'+p.id+'/assets/import';
  const writes:string[]=[];page.on('request',r=>{if(r.method()!=='GET'&&new URL(r.url()).pathname.includes('/ingest/')) writes.push(r.url());});
  const button=page.getByRole('button',{name:'选择文件',exact:true}), select=page.getByRole('combobox',{name:'选择数据源'});
  await page.goto(url);
  await expect(select).toBeEnabled();await expect(select).toHaveValue(''); await expect(button).toBeDisabled();
  for(const name of ['合成甲','合成乙']) expect((await request.post(base+'/data-sources',{data:{name}})).status()).toBe(201);
  await page.reload();
  await expect(select.locator('option')).toHaveCount(3);await expect(select).toHaveValue('');await expect(button).toBeDisabled();
  await select.selectOption({label:'合成乙'});await expect(button).toBeEnabled();
  const pr=await request.get(base);expect(pr.ok()).toBe(true);
  const current=(await pr.json()).data;
  const archived=await request.patch(base+'/status',{data:{expectedRevision:current.revision,status:'archived'}});
  expect(archived.ok()).toBe(true);await page.reload();await expect(page.getByText('归档项目不能导入新数据，请先在项目设置中恢复。')).toBeVisible();
  await expect(button).toHaveCount(0);await expect(page.locator('input[type=file]')).toHaveCount(0);expect(writes).toEqual([]);
});