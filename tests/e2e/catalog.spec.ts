import {test,expect,type APIRequestContext, type Page} from '@playwright/test';
import {randomUUID} from 'node:crypto';
import {screenshotPath} from './capture.js';
import {seedCatalog} from '../../scripts/catalog-seed.mjs';

const url=(p:string)=>'/projects/'+p+'/metrics?view=catalog';
const row=(page:Page,k:string)=>page.locator('.mc-row[data-kind="'+k+'"]');
async function make(request:APIRequestContext){
  return seedCatalog(async (url:string,payload:object|Buffer|undefined,code?:number)=>{
    const r=payload===undefined?await request.get(url):await request.post(url,{data:payload,headers:{'idempotency-key':randomUUID(),
      'content-type':Buffer.isBuffer(payload)?'application/octet-stream':'application/json'}});
    if(code)expect(r.status(),url).toBe(code);
    expect(r.ok(),url+' '+(await r.text()).slice(0,150)).toBeTruthy();
    return (await r.json()).data;
  },process.cwd());
}
async function shot(page:Page,n:string){
  await page.evaluate(()=>document.fonts.ready);
  expect(await page.evaluate(()=>document.documentElement.scrollWidth-innerWidth)).toBeLessThanOrEqual(1);
  await page.screenshot({path:screenshotPath('catalog-'+n+'.png'),animations:'disabled',fullPage:true});
}

test('统一目录：键盘与三类详情、实际原回执、精确返回各编辑器；列表或浏览无写操作',async({page,request})=>{
  const s=await make(request);
  const writes:string[]=[];
  page.on('request',r=>{if(r.url().includes('/metrics/')&&r.method()!=='GET')writes.push(r.url());});
  await page.goto('/projects/'+s.p+'/metrics');
  await page.getByRole('button',{name:'全部指标'}).click();
  await expect(page.getByTestId('mc-counts').locator('dd')).toHaveText(['3','4','3','0']);
  for(const [kind,label,awaited] of [['group','单表',page.getByTestId('gm-definition')],
      ['pair','双表',page.getByTestId('pair-library')],['triple','三表',page.getByTestId('mr-v1')]] as const) {
    const item=row(page,kind);
    await item.focus();await page.keyboard.press('Enter');
    const detail=page.getByRole('complementary',{name:'指标详情'});
    await expect(detail).toBeFocused();
    await expect(detail).toContainText(s[kind].name);
    if(kind==='group'){
      await page.keyboard.press('Escape');await expect(item).toBeFocused();
      await page.keyboard.press('Enter');
    }
    await detail.getByRole('button',{name:'查看最近回执'}).click();
    await expect(detail.getByRole('region',{name:'原始回执'})).toBeVisible();
    if(kind==='pair')await expect(detail.getByTestId('pair-proof')).toContainText('150.00');
    await shot(page,kind);
    await detail.getByRole('link',{name:'打开'+label+'编辑器'}).click();
    await expect(awaited).toBeVisible();
    if(kind==='pair')await expect(page.getByLabel('选择双表口径')).toHaveValue(s.pair.id);
    await page.getByRole('button',{name:'全部指标'}).click();
  }
  expect(writes).toEqual([]);
  expect((await (await request.get(s.catalog)).json()).data.counts).toEqual(s.result.counts);
});
test('统一目录：筛选、签认漂移、长名称、助手只列三表、390px 窄屏',async({page,request})=>{
  const s=await make(request);
  await page.goto(url(s.p));
  await expect(page.locator('.mc-row')).toHaveCount(3);
  await page.getByLabel('搜索指标名称').fill('没有这个名称');
  await page.getByText('清空筛选').click();
  await page.getByLabel('全部类型').selectOption('pair');
  await expect(page.locator('.mc-row')).toHaveCount(1);
  await page.getByLabel('全部类型').selectOption('');
  await page.getByRole('button',{name:'切换 AI 面板'}).click();
  const agent=page.getByTestId('project-agent');
  await expect(agent.getByTestId('pa-catalog')).toContainText('共 3 个定义，其中 1 个可由助手复算');
  await expect(agent.getByLabel('核对范围').locator('option')).toHaveCount(2);
  await expect(agent.getByLabel('核对范围').locator('option').last()).toHaveAttribute('value',s.triple.id);
  await page.getByRole('button',{name:'切换 AI 面板'}).click();
  await s.change();
  await page.setViewportSize({width:390,height:844});
  await page.getByRole('button',{name:'刷新目录'}).click();
  await expect(row(page,'pair')).toContainText('来源漂移');
  await expect(row(page,'group')).toContainText('来源有效');
  await expect(row(page,'triple')).toContainText('当时核验一致');
  await shot(page,'narrow');
  await row(page,'pair').click();
  const detail=page.getByRole('complementary',{name:'指标详情'});
  await expect(detail).toContainText('签认版本或单位已变化');
  await shot(page,'drift');
  await detail.getByRole('button',{name:'返回列表'}).click();
  await expect(row(page,'pair')).toBeFocused();
  const input={name:'合成'+('试算定义'.repeat(19)),query:s.triple.query,requestId:randomUUID(),
    expectedFingerprint:s.triple.expectedFingerprint,expectedRevision:0};
  const preview=await request.post(s.project+'/metrics/verify',{data:input.query});
  input.expectedFingerprint=(await preview.json()).data.fingerprint;
  expect((await request.post(s.project+'/metrics/definitions',{data:input})).status()).toBe(201);
  await page.getByRole('button',{name:'刷新目录'}).click();
  await expect(page.locator('.mc-row')).toHaveCount(4);
  await shot(page,'long');
});
test('统一目录：无数据与错误可重试，迁入摘要单列不可执行',async({page,request})=>{
  const fresh=await request.post('/api/v1/projects',{data:{name:'目录空项目'},headers:{'idempotency-key':randomUUID()}});
  const id=(await fresh.json()).data.id;
  await page.route('**/metrics/catalog*',r=>r.abort('failed'),{times:1});
  await page.goto(url(id));
  await expect(page.getByText('目录暂不可用')).toBeVisible();
  await shot(page,'error');
  await page.getByRole('button',{name:'重试',exact:true}).click();
  await expect(page.getByText('还没有已保存指标')).toBeVisible();
  await shot(page,'empty');
  const s=await make(request);
  const zip=await request.post(s.project+'/backups',{data:{},headers:{'idempotency-key':randomUUID()}});
  const bytes=await (await request.get(s.project+'/backups/'+(await zip.json()).data.id+'/download')).body();
  const migrated=await request.post('/api/v1/projects/restores',{headers:{'idempotency-key':randomUUID(),'content-type':'application/zip'},data:bytes});
  expect(migrated.status()).toBe(201);
  const p=(await migrated.json()).data.project.id;
  await page.goto(url(p));
  await expect(page.getByTestId('mc-counts').locator('dd')).toHaveText(['0','0','0','4']);
  await expect(row(page,'history')).toHaveCount(4);
  await row(page,'history').filter({hasText:'三表核验摘要'}).click();
  const detail=page.getByRole('complementary',{name:'指标详情'});
  await expect(detail).toContainText('不继承旧授权或签认');
  await expect(detail.getByRole('link',{name:/编辑器/})).toHaveCount(0);
  await shot(page,'history');
});
