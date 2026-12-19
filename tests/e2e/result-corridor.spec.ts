import {chromium,expect,test,type APIRequestContext,type Locator,type Page} from '@playwright/test';
import {randomUUID} from 'node:crypto';
import {seedRepaymentAnalysis} from '../../scripts/repayment-seed.mjs';
import {seedTripleAnalysis} from '../../scripts/triple-repayment-seed.mjs';
import {screenshotPath} from './capture.js';
import {seedProfessional} from './workspace-mode.js';

const activityPath=(p:string)=>'/api/v1/projects/'+p+'/activity';
const btn=(p:Page,name:string)=>p.getByRole('button',{name,exact:true});
const aid=(p:Page)=>p.getByRole('button',{name:'切换 AI 面板',exact:true});
const nav=(p:Page)=>p.locator('#app-navigation');
const navLink=(p:Page,name:string)=>nav(p).getByRole('link',{name,exact:true});
const menu=(p:Page)=>p.locator('button[aria-controls="app-navigation"]');
const size=[320,390,720,960,1024,1366,1440] as const;

function apiFor(request:APIRequestContext){
  return async(url:string,data?:object|Buffer,status?:number)=>{
    const response=data===undefined?await request.get(url):await request.post(url,{data,headers:{'idempotency-key':randomUUID(),
      'content-type':Buffer.isBuffer(data)?'application/octet-stream':'application/json'}});
    const message=url+' '+(await response.text()).slice(0,240);
    if(status!==undefined)expect(response.status(),message).toBe(status);else expect(response.ok(),message).toBeTruthy();
    return (await response.json()).data;
  };
}
async function entry(page:Page,project:string){
  await page.goto('/projects/'+project);
  const link=navLink(page,'分析与报告');
  if(await menu(page).isVisible())await menu(page).press('Enter');
  await link.press('Enter');
  await expect(page).toHaveURL(new RegExp('/projects/'+project+'/metrics\\?view=analysis$'));
  await expect(page.getByRole('heading',{name:'分析与报告',exact:true})).toBeVisible();
}
async function chooseDual(page:Page){
  await page.getByRole('checkbox',{name:/选择截止日 2026-06-30/}).press('Space');
  await page.getByRole('checkbox',{name:/选择截止日 2026-07-31/}).press('Space');
  await btn(page,'生成分析').press('Enter');
  await expect(page.getByTestId('ra-last-percent')).toHaveText('34.44%');
}
async function chooseTriple(page:Page){
  await page.getByRole('link',{name:'三表累计分析',exact:true}).press('Enter');
  await page.getByRole('checkbox',{name:/选择三表截止日 2026-06-30 v1/}).press('Space');
  await page.getByRole('checkbox',{name:/选择三表截止日 2026-07-31 v2/}).press('Space');
  await btn(page,'核对口径并选主体').press('Enter');
  await page.getByLabel('查看主体',{exact:true}).selectOption({label:'001'});
  await btn(page,'应用主体').press('Enter');
  await expect(page.getByTestId('ta-last-percent')).toHaveText('40.00%');
}
async function noOverflow(page:Page){
  const delta=await page.evaluate(()=>Math.max(document.documentElement.scrollWidth-innerWidth,
    ...Array.from(document.querySelectorAll('.workspace-scroll,.ra-panel,.rc-activity,.rc-basis,.modal[open]'),el=>el.scrollWidth-el.clientWidth)));
  expect(delta).toBeLessThanOrEqual(1);
}
async function photo(page:Page,target:Locator,name:string){
  await target.evaluate(el=>el.scrollIntoView({block:'nearest'}));
  await page.evaluate(()=>document.fonts.ready);await noOverflow(page);
  await page.screenshot({path:screenshotPath('corridor-'+name+'.png'),animations:'disabled'});
}

test('分析导航独立高亮；真实脱敏活动从本项目读、延迟响应和错误不能把 A 项目活动带给 B',async({page,request})=>{
  await seedProfessional(page.context());
  test.setTimeout(45000);
  await page.setViewportSize({width:1440,height:900});
  const api=apiFor(request),a=await seedTripleAnalysis(api,process.cwd());
  const b=(await api('/api/v1/projects',{name:'独立项目 · 用于活动隔离的'+('长名称'.repeat(18))},201)).id;
  await page.goto('/projects/'+a.p);
  const open=page.getByTestId('bottom-panel-toggle');
  await expect(open).toContainText('项目活动');
  await open.press('Enter');
  const panel=page.getByTestId('recent-project-activity');
  const rows=panel.getByTestId('recent-project-event');
  await expect(rows.filter({hasText:'执行指标核验'})).not.toHaveCount(0);
  const origin=await api(a.project+'/activity?limit=4');
  expect(await rows.allTextContents()).toHaveLength(origin.items.length);
  for(const [i,r] of origin.items.entries())await expect(rows.nth(i)).toContainText(r.label);
  await expect(panel.getByRole('link',{name:'完整时间线'})).toHaveAttribute('href','/projects/'+a.p+'/activity');
  await expect(panel).not.toContainText(a.july.receipt.fingerprint);
  await navLink(page,'分析与报告').press('Enter');
  await expect(navLink(page,'分析与报告')).toHaveAttribute('aria-current','page');
  await expect(navLink(page,'指标核验')).not.toHaveAttribute('aria-current','page');
  await expect(page.locator('#main-content')).toBeFocused();
  await photo(page,panel,'activity-1440');

  let captured!:()=>void,released!:()=>void;
  const seen=new Promise<void>(resolve=>{captured=resolve;}),gate=new Promise<void>(resolve=>{released=resolve;});
  await page.route('**'+activityPath(a.p)+'?limit=4',async r=>{
    const response=await r.fetch();
    captured();await gate;
    await r.fulfill({response}).catch(()=>{});
  });
  try{
    await panel.getByRole('button',{name:'刷新摘要'}).click();
    await seen;
    await page.getByTestId('project-switcher').click();
    await page.getByTestId('switch-project-'+b).click();
    await expect(page.getByTestId('project-switcher')).toContainText('用于活动隔离');
    await expect(panel.getByRole('link',{name:'完整时间线'})).toHaveAttribute('href','/projects/'+b+'/activity');
    await expect(panel.getByText('创建项目',{exact:true})).toBeVisible();
    released();
    await expect(panel).not.toContainText('执行指标核验');
  }finally{released();}
  await page.route('**'+activityPath(b)+'?limit=4',r=>r.abort());
  await panel.getByRole('button',{name:'刷新摘要'}).click();
  await expect(panel.getByRole('alert')).toBeVisible();
  await expect(panel.getByTestId('recent-project-event')).toHaveCount(0);
  await page.unroute('**'+activityPath(b)+'?limit=4');
  await panel.getByRole('button',{name:'刷新摘要'}).press('Enter');
  await expect(panel.getByText('创建项目',{exact:true})).toBeVisible();
  await page.setViewportSize({width:390,height:860});await photo(page,panel,'activity-390');
});

test('双表查证切到原依据只有一个弹层，返回保留真实原行、选期和焦点，不触发复算',async({page,request})=>{
  test.setTimeout(45000);
  const api=apiFor(request),s=await seedRepaymentAnalysis(api,process.cwd());
  const paths:string[]=[];
  page.on('request',r=>{if(r.method()==='POST')paths.push(new URL(r.url()).pathname);});
  await page.setViewportSize({width:390,height:860});
  await entry(page,s.p);await chooseDual(page);
  await page.getByLabel('查看范围',{exact:true}).selectOption({label:'001'});
  await btn(page,'应用范围').press('Enter');
  await expect(page.getByTestId('ra-last-percent')).toHaveText('40.00%');
  const row=page.getByTestId('ra-point').nth(1),trigger=row.getByRole('button',{name:'下钻'});
  await trigger.press('Enter');
  const drill=page.getByTestId('ra-drill'),contract=drill.getByTestId('ra-contract').filter({hasText:'C002'});
  await contract.locator('summary').press('Enter');
  await contract.getByRole('button',{name:'到账流水 · P003 · 分片 1 / 行 4',exact:true}).press('Enter');
  const raw=drill.getByTestId('ra-raw');
  await expect(raw).toContainText('col_amount10.00');
  // Invalidate only the current binding; the historical raw receipt is still exact.
  await s.sign(s.left,'col_amount','万元',2);
  const to=drill.getByRole('button',{name:'查看原回执与口径'});
  await to.evaluate((e:HTMLElement)=>e.focus({preventScroll:true}));
  const scroller=page.locator('dialog[open] .modal-body');
  const scroll=await scroller.evaluate(e=>{e.scrollTop=Math.min(110,e.scrollHeight-e.clientHeight);return e.scrollTop;});
  await page.keyboard.press('Enter');
  const basis=page.getByTestId('result-inline-evidence');
  await expect(basis.getByRole('heading',{name:'原回执依据',exact:true})).toBeFocused();
  await expect(basis.getByTestId('metric-evidence')).toContainText('待复核');
  await expect(basis.getByTestId('metric-evidence')).toContainText('34.44%');
  await expect(basis.getByText('下方按原回执范围展示，筛选后的数值可能不同。查看不会重新核验。',{exact:true})).toBeVisible();
  await expect(page.locator('dialog[open]')).toHaveCount(1);
  await expect(drill).toBeHidden();
  await photo(page,basis,'basis-390');
  await page.keyboard.press('Escape');
  await expect(to).toBeFocused();
  await expect(raw).toContainText('col_amount10.00');
  expect(await scroller.evaluate(e=>e.scrollTop)).toBe(scroll);
  await expect(contract).toHaveAttribute('open','');
  await expect(page.locator('dialog[open]')).toHaveCount(1);
  await page.keyboard.press('Escape');
  await expect(trigger).toBeFocused();
  await expect(page.getByTestId('ra-last-percent')).toHaveText('40.00%');
  expect(paths.filter(x=>x.endsWith('/knowledge/evidence/rows'))).toEqual([]);
  expect(paths.filter(x=>x.endsWith('/knowledge/evidence/resolve'))).toHaveLength(1);
  expect(paths.filter(x=>x.endsWith('/execute')||x.endsWith('/verify')||x.endsWith('/review'))).toEqual([]);
});

test('三表证据跨七个宽度并复核移动导航、AI 停靠边界，旧路由仍保持独立焦点',async({page,request})=>{
  await seedProfessional(page.context());
  test.setTimeout(55000);
  const s=await seedTripleAnalysis(apiFor(request),process.cwd());
  await entry(page,s.p);await chooseTriple(page);
  await expect(navLink(page,'分析与报告')).toHaveAttribute('aria-current','page');
  const result=page.getByTestId('ta-result');
  for(const width of size){
    await page.setViewportSize({width,height:900});
    await expect(page.getByTestId('ta-last-percent')).toHaveText('40.00%');
    await photo(page,result,'result-'+width);
  }
  await page.setViewportSize({width:900,height:900});
  await menu(page).press('Enter');
  await expect(nav(page)).toHaveAttribute('aria-modal','true');
  await navLink(page,'分析与报告').focus();
  await page.setViewportSize({width:901,height:900});
  await expect(nav(page)).not.toHaveAttribute('aria-modal','true');
  await expect(navLink(page,'分析与报告')).toBeFocused();
  await page.setViewportSize({width:1199,height:900});
  await aid(page).press('Enter');
  const close=page.getByRole('button',{name:'关闭 AI 面板',exact:true});
  await expect(close).toBeFocused();
  await expect(page.getByTestId('ai-panel')).toHaveAttribute('aria-modal','true');
  await page.setViewportSize({width:1200,height:900});
  await expect(page.getByTestId('ai-panel')).not.toHaveAttribute('aria-modal','true');
  await expect(close).toBeFocused();
  await page.setViewportSize({width:1199,height:900});
  await expect(page.getByTestId('ai-panel')).toHaveAttribute('aria-modal','true');
  await page.keyboard.press('Escape');
  await expect(aid(page)).toBeFocused();
  const current=page.getByTestId('ta-point').nth(1).getByRole('button',{name:'主体下钻'});
  await current.press('Enter');
  await btn(page,'查看业务与原回执依据').press('Enter');
  await expect(page.getByTestId('result-inline-evidence').getByTestId('metric-evidence')).toBeVisible();
  await expect(page.locator('dialog[open]')).toHaveCount(1);
  await expect(page.getByTestId('result-inline-evidence')).toContainText('不能据此还原业务行');
  await btn(page,'返回核验明细').press('Enter');
  await expect(btn(page,'查看业务与原回执依据')).toBeFocused();
  await btn(page,'关闭主体下钻').press('Enter');
  await expect(current).toBeFocused();
  await page.goto('/projects/'+s.p+'/metrics?view=ratio');
  await expect(navLink(page,'指标核验')).toHaveAttribute('aria-current','page');
  await expect(page.getByRole('heading',{name:'双表回款率',exact:true})).toBeVisible();
});

test('干净 Chrome 原生 200% 缩放下可完成带来源的同一期查看，实际 DPR 变化而非页面模拟',async({request,baseURL})=>{
  test.setTimeout(45000);
  const s=await seedTripleAnalysis(apiFor(request),process.cwd());
  const ctx=await chromium.launchPersistentContext('',{
    ...(process.env.DP_CHROME?{executablePath:process.env.DP_CHROME}:{channel:'chromium'}),
    baseURL,headless:true,viewport:null,screen:undefined,deviceScaleFactor:undefined,userAgent:undefined,
    locale:'zh-CN',timezoneId:'Asia/Shanghai',reducedMotion:'reduce',
    args:['--window-size=1440,980','--disable-background-networking','--disable-sync','--no-first-run',
      '--disable-component-update','--no-proxy-server','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']
  });
  try{
    const p=await ctx.newPage();
    await entry(p,s.p);await chooseTriple(p);
    const dimensions=()=>p.evaluate(()=>({width:innerWidth,dpr:devicePixelRatio,outer:outerWidth,css:getComputedStyle(document.documentElement).zoom}));
    const before=await dimensions(),settings=await ctx.newPage();
    await settings.goto('chrome://settings/appearance');
    const zoom=settings.locator('select#zoomLevel');
    await expect(zoom).toBeVisible();await settings.bringToFront();
    await zoom.selectOption({label:'200%'});await p.bringToFront();
    await expect.poll(async()=>Math.abs((await dimensions()).dpr/before.dpr-2)).toBeLessThan(.025);
    const after=await dimensions();
    expect(after.outer).toBe(before.outer);expect(after.css).toBe('1');expect(Math.abs(after.width*2-before.width)).toBeLessThan(3);
    await expect(p.getByTestId('ta-last-percent')).toHaveText('40.00%');await noOverflow(p);
    await p.getByTestId('ta-point').nth(1).getByRole('button',{name:'主体下钻'}).press('Enter');
    await btn(p,'查看业务与原回执依据').press('Enter');
    const proof=p.getByTestId('result-inline-evidence');
    await expect(proof.getByTestId('metric-evidence')).toBeVisible();
    await photo(p,proof,'native-zoom-200');
    await p.keyboard.press('Escape');await expect(btn(p,'查看业务与原回执依据')).toBeFocused();
    await p.keyboard.press('Escape');
    await expect(p.getByTestId('ta-point').nth(1).getByRole('button',{name:'主体下钻'})).toBeFocused();
  }finally{await ctx.close();}
});
