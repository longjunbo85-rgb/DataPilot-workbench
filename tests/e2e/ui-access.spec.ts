import { randomUUID } from 'node:crypto';
import { mkdir,writeFile } from 'node:fs/promises';
import path from 'node:path';
import { test,expect,chromium,type Page,type Locator,type APIRequestContext } from '@playwright/test';
import { screenshotPath } from './capture.js';
import { seedProfessional } from './workspace-mode.js';

// Local synthetic projects only. AXTree is a targeted browser check, NOT an Axe audit.
test.use({reducedMotion:'reduce'});
test.setTimeout(60000);
const btn=(p:Page,name:string)=>p.getByRole('button',{name,exact:true});
const link=(p:Page,name:string)=>p.getByRole('link',{name,exact:true});
const ai=(p:Page)=>btn(p,'切换 AI 面板');
const nav=(p:Page)=>btn(p,'打开主导航');
const main=(p:Page)=>p.getByRole('main');
async function synthetic(request:APIRequestContext,long=false){
  const name=(long?'合成项目 · '+'Z'.repeat(35):'合成检验 · ')+randomUUID().slice(0,6);
  const res=await request.post('/api/v1/projects',{headers:{'idempotency-key':randomUUID()},
    data:{name,templateId:'blank',description:long?'长字段示例 '+('ABC12345'.repeat(35)):'仅用于浏览器合成验证。'}});
  expect(res.status()).toBe(201);
  const id:string=(await res.json()).data.id;
  return {id,name,url:'/projects/'+id,api:'/api/v1/projects/'+id};
}
type Project=Awaited<ReturnType<typeof synthetic>>;
async function enter(p:Page,s:Project){
  await p.goto(s.url);
  await expect(p.getByTestId('project-title')).toHaveText(s.name);
  await expect(p.locator('.event-row').first()).toBeVisible();
}
function watch(p:Page){
  const faults:string[]=[];
  p.on('pageerror',()=>faults.push('页面脚本异常'));
  p.on('request',r=>{
    const u=new URL(r.url());
    if((u.protocol==='http:'||u.protocol==='https:') && u.hostname!=='127.0.0.1') faults.push('非回环请求');
  });
  return faults;
}
async function record(stem:string,data:unknown) {
  const file=screenshotPath('t11-'+stem+'.json');
  await mkdir(path.dirname(file),{recursive:true});
  await writeFile(file,JSON.stringify(data,null,2),'utf8');
}
async function photo(p:Page,stem:string){
  await p.screenshot({path:screenshotPath('t11-'+stem+'.png')});
}
// No locator.focus(), synthetic dispatchEvent or pointer click on the keyboard paths.
async function reach(p:Page,l:Locator,back=false,inside?:Locator) {
  await expect(l).toBeVisible();
  await expect(l).toBeEnabled();
  for(let i=0;i<65;i++){
    if(await l.evaluate(x=>x===document.activeElement)) {
      await expect(l).toBeFocused();
      await expect(l).toBeInViewport();
      expect(await l.evaluate(x=>x.matches(':focus-visible')),'键盘焦点应可见').toBe(true);
      return i;
    }
    await p.keyboard.press(back?'Shift+Tab':'Tab');
    if(inside)expect(await inside.evaluate(x=>x.contains(document.activeElement)),'焦点不能离开模态区域').toBe(true);
  }
  throw Error('无法通过 65 次 Tab 到达 '+l);
}
async function act(p:Page,l:Locator,inside?:Locator,key='Enter'){
  await reach(p,l,false,inside);
  await p.keyboard.press(key);
}
async function noOverflow(p:Page){
  await expect.poll(()=>p.evaluate(()=>{
    const rows=[{selector:'页面',extra:document.documentElement.scrollWidth-innerWidth}];
    for(const selector of ['.topbar','.workspace-scroll','.project-page','.project-heading','.project-detail-grid','.project-header',
      '.tr','.tr-layout','.tr-material','.tr-exercise','.tr-history','.tr-answer','.wf','.wf-layout','.wf-main',
      '.wf-dag','.wf-resource','.ai-panel','.ai-panel-body','.pa','.pa-rights','.pa-log']){
      const el=document.querySelector<HTMLElement>(selector);
      if(el && el.clientWidth)rows.push({selector,extra:el.scrollWidth-el.clientWidth});
    }
    return rows.filter(x=>x.extra>1);
  }),{message:'页面不能横向溢出，宽表只允许在自身区域滚动',timeout:1800}).toEqual([]);
}
async function widths(p:Page){
  const tested=[];
  for(const width of [1920,1440,1280,1024,768,390,320]) {
    await p.setViewportSize({width,height:width>1000?920:740});
    await noOverflow(p);tested.push(width);
  }
  return tested;
}
async function audit(p:Page,stem:string,names:string[],summary:object={}) {
  const session=await p.context().newCDPSession(p);
  try {
    const tree=await session.send('Accessibility.getFullAXTree');
    const active=tree.nodes.filter(n=>!n.ignored);
    const ui=active.filter(n=>['button','link','checkbox','textbox','combobox','searchbox','radio','tab','DisclosureTriangle'].includes(String(n.role?.value)));
    const unnamed=ui.filter(n=>!String(n.name?.value??'').trim()).map(n=>n.role?.value);
    const duplicates=await p.evaluate(()=>{
      const ids=[...document.querySelectorAll('[id]')].map(e=>e.id).filter(Boolean);
      return ids.filter((id,i)=>ids.indexOf(id)!==i).length;
    });
    const measured=await p.evaluate(()=>{
      const ms=(css:string)=>Math.max(...css.split(',').map(v=>parseFloat(v)*(v.endsWith('ms')?1:1000)));
      const elements=[...document.querySelectorAll('body *')].filter(el=>el.getClientRects().length);
      const duration=(e:Element)=>{const s=getComputedStyle(e);return Math.max(ms(s.animationDuration),ms(s.transitionDuration));};
      return {viewport:innerWidth,height:innerHeight,dpr:devicePixelRatio,reduced:matchMedia('(prefers-reduced-motion: reduce)').matches,
        checked:elements.length,maxMotionMs:Math.max(...elements.map(duration))};
    });
    const checks=names.map(name=>({name,found:active.some(n=>String(n.name?.value??'')===name)}));
    await record('ax-'+stem,{kind:'Chrome AXTree targeted checks; not Axe',namedControls:ui.length-unnamed.length,
      unnamedRoles:unnamed,duplicateIDs:duplicates,checks,...measured,...summary});
    expect(duplicates).toBe(0);expect(unnamed).toEqual([]);
    expect(checks.filter(x=>!x.found)).toEqual([]);
    expect(measured.reduced).toBe(true); expect(measured.maxMotionMs).toBeLessThanOrEqual(.02);
  }finally{await session.detach();}
}

test('可达性 · 概览长字段、跳过导航、归档弹窗取消与网络恢复',async({page:p,request})=>{
  const s=await synthetic(request,true);const faults=watch(p);
  await enter(p,s);
  await p.keyboard.press('Tab');
  await expect(link(p,'跳到主内容')).toBeFocused();
  await p.keyboard.press('Enter');
  await expect(main(p)).toBeFocused();
  const archive=p.getByTestId('archive-project');
  await act(p,archive);
  const modal=p.getByRole('dialog',{name:'归档项目'});
  await expect(modal).toBeVisible();
  await expect(btn(p,'关闭弹窗')).toBeFocused();
  await p.keyboard.press('Control+k');
  await expect(p.getByTestId('project-switcher-menu')).toHaveCount(0);
  await p.keyboard.press('Escape');
  await expect(archive).toBeFocused();
  // Native dialog close is queued independently of the Escape default action.
  await p.keyboard.press('Shift+Tab');
  await expect(main(p).getByRole('link',{name:'项目设置',exact:true})).toBeFocused();
  await p.keyboard.press('Tab');await expect(archive).toBeFocused();
  await p.keyboard.press('Enter');
  await act(p,btn(p,'取消'),modal);
  await expect(archive).toBeFocused();
  const refresh=btn(p,'刷新项目事件');
  await reach(p,refresh);
  try{
    await p.context().setOffline(true);await p.keyboard.press('Enter');
    await expect(p.getByRole('alert')).toContainText('事件读取失败');
  }finally{await p.context().setOffline(false);}
  await expect(refresh).toBeFocused();
  await p.keyboard.press('Space');
  await expect(p.locator('.event-row').first()).toBeVisible();
  await expect(p.getByRole('alert')).toHaveCount(0);
  const tested=await widths(p);
  await expect(main(p).getByRole('link',{name:'项目设置',exact:true})).toHaveAttribute('href',new RegExp('/projects/'+s.id+'/settings$'));
  await audit(p,'overview',['归档','刷新项目事件','项目设置'],{tested});
  await photo(p,'overview-320');
  const config=p.getByRole('region',{name:'全部工具'});
  const gotoFlow=config.getByRole('link',{name:'本地核验工作流',exact:true});
  const gotoTraining=config.getByRole('link',{name:'合同与回款实训',exact:true});
  await expect(gotoFlow).toHaveAttribute('href',s.url+'/workflows');
  await expect(gotoTraining).toHaveAttribute('href',s.url+'/training');
  await act(p,gotoFlow);
  await expect(p.getByRole('heading',{name:'本地核验工作流'})).toBeVisible();
  await p.goBack();
  await act(p,gotoTraining);
  await expect(p.getByTestId('tr-exercise')).toBeVisible();
  expect(faults).toEqual([]);
});

test('可达性 · 320px 键盘进实训，断线保留原始草稿，手动重发且只提交一次',async({page:p,request})=>{
  await seedProfessional(p.context());
  const s=await synthetic(request);const faults=watch(p);
  await p.setViewportSize({width:320,height:720});await enter(p,s);
  await act(p,nav(p));
  const drawer=p.getByRole('dialog',{name:'主导航'});
  await expect(btn(p,'关闭主导航')).toBeFocused();
  await p.keyboard.press('Shift+Tab');await expect(link(p,'设计基线')).toBeFocused();
  await p.keyboard.press('Tab');await expect(btn(p,'关闭主导航')).toBeFocused();
  await p.keyboard.press('Escape');await expect(nav(p)).toBeFocused();
  await p.keyboard.press('Enter');
  await act(p,drawer.getByRole('link',{name:'实训',exact:true}),drawer);
  await expect(main(p)).toBeFocused();
  await act(p,btn(p,'开始练习'));
  const amount=p.getByRole('textbox',{name:'错例合同额（元）'});
  await reach(p,amount);
  await p.keyboard.type('00250.0');
  await p.keyboard.press('Tab');
  const by=p.getByRole('combobox',{name:'先汇总回款的粒度'});
  await expect(by).toBeFocused();
  await p.keyboard.press('ArrowDown');await p.keyboard.press('ArrowDown');
  await expect(by).toHaveValue('contract');
  await reach(p,btn(p,'提交本关'));
  const ids:string[]=[];
  p.on('request',r=>{if(r.method()==='POST'&&r.url().endsWith('/submit')) ids.push(r.postDataJSON().requestId);});
  try{
    await p.context().setOffline(true);
    await p.keyboard.press('Enter');
    await expect(p.getByRole('alert')).toContainText('回执未确认');
    await expect(amount).toHaveValue('00250.0');await expect(by).toHaveValue('contract');
    await expect(btn(p,'回执待确认')).toBeDisabled();
    await expect(btn(p,'提交中…')).toHaveCount(0);
    await expect(p.getByTestId('tr-reference')).toHaveCount(0);
  }finally{await p.context().setOffline(false);}
  await act(p,btn(p,'查询提交状态'));
  await expect(p.getByRole('alert')).toContainText('尚未取得回执');
  await expect(amount).toHaveValue('00250.0');
  await photo(p,'training-retry-320');
  const output=p.waitForResponse(r=>r.url().endsWith('/submit')&&r.ok());
  await act(p,btn(p,'重试原请求'));
  const session=(await(await output).json()).data.session;
  expect(session.attemptCount).toBe(1);
  expect(session.attempts[0].answer).toMatchObject({detailAmount:'00250.0',preAggregateBy:'contract'});
  expect(ids).toEqual([session.attempts[0].requestId,session.attempts[0].requestId]);
  await expect(p.getByTestId('tr-reference')).toBeVisible();
  await act(p,btn(p,'继续下一关'));
  await expect(p.getByRole('textbox',{name:'合同总额（元）'})).toBeVisible();
  await expect(p.getByTestId('tr-reference')).toHaveCount(0);
  const tested=await widths(p);
  await audit(p,'training',['合同总额（元）','累计回款（元）','回款率（%）','提交本关','实训关卡'],{tested});
  expect(faults).toEqual([]);
});

test('可达性 · 工作流无指标空态、资源读取失败及键盘重新采样',async({page:p,request})=>{
  await seedProfessional(p.context());
  const s=await synthetic(request);const faults=watch(p);
  await p.setViewportSize({width:1024,height:820});await enter(p,s);
  const sent:string[]=[];
  p.on('request',r=>{if(r.method()==='POST'&&r.url().includes('/workflows')) sent.push('post');});
  await p.route('**'+s.api+'/workflows/gate',r=>r.abort('failed'),{times:1});
  await act(p,p.locator('#app-navigation').getByRole('link',{name:'工作流',exact:true}));
  await expect(main(p)).toBeFocused();
  const gate=p.getByTestId('wf-resources');
  await expect(gate).toContainText('未能读取本机资源');
  await expect(gate).toContainText('读数未知');
  await expect(btn(p,'保存流程')).toBeDisabled();
  await expect(p.getByTestId('wf-dag').getByRole('listitem')).toHaveCount(3);
  await act(p,btn(p,'已存流程'));
  await expect(p.getByText('还没有已保存流程。')).toBeVisible();
  await act(p,btn(p,'运行记录'));
  await expect(p.getByText(/还没有运行记录/)).toBeVisible();
  await photo(p,'workflow-unknown-1024');
  await act(p,btn(p,'重新采样'));
  await expect(gate).toContainText('本机真实');
  await expect(gate).toContainText('外部未授权');
  await expect(gate).not.toContainText('未能读取本机资源');
  await act(p,p.getByText('查看执行门槛',{exact:true}));
  await expect(gate).toContainText('可用磁盘 ≥');
  await expect(gate.locator('details')).toHaveAttribute('open','');
  const tested=await widths(p);
  await audit(p,'workflow',['运行记录','重新采样','各节点资源门','工作流节点依赖'],{tested});
  expect(sent).toEqual([]);expect(faults).toEqual([]);
});

test('可达性 · 助手弹层双向焦点循环、授权暂停与退出后焦点返回',async({page:p,request})=>{
  const s=await synthetic(request);const faults=watch(p);
  await p.setViewportSize({width:390,height:845});await enter(p,s);
  const drawer=p.getByRole('dialog',{name:'AI 助手面板'});
  const close=btn(p,'关闭 AI 面板');
  const sends:string[]=[];
  p.on('request',r=>{if(r.method()==='POST'&&r.url().includes('/agent/'))sends.push(new URL(r.url()).pathname.split('/').at(-1)!);});
  await act(p,ai(p));
  await expect(close).toBeFocused();await expect(p.getByTestId('project-agent')).toBeVisible();
  await p.keyboard.press('Shift+Tab');await expect(link(p,'前往核对助手')).toBeFocused();
  await p.keyboard.press('Tab');await expect(close).toBeFocused();
  await p.keyboard.press('Control+k');await expect(p.getByTestId('project-switcher-menu')).toHaveCount(0);
  await act(p,btn(p,'受控只读'),drawer);
  const consent=p.getByRole('checkbox',{name:/我授权本任务/});
  await expect(btn(p,'创建计划')).toBeDisabled();
  await act(p,consent,drawer,'Space');await expect(consent).toBeChecked();
  await act(p,btn(p,'创建计划'),drawer);
  await expect(p.getByTestId('pa-rights')).toContainText('只读授权有效');
  await act(p,btn(p,'暂停任务'),drawer);
  await expect(p.getByTestId('pa-rights')).toContainText('暂停中');
  await expect(btn(p,'获取建议')).toBeDisabled();
  await act(p,btn(p,'停止任务'),drawer);
  await expect(btn(p,'确认停止')).toBeVisible();
  await act(p,btn(p,'返回'),drawer);
  await expect(btn(p,'恢复任务')).toBeEnabled();
  await audit(p,'assistant',['AI 助手面板','恢复任务','撤回授权','操作时间线','已用建议次数']);
  await photo(p,'assistant-paused-390');
  await p.keyboard.press('Escape');await expect(ai(p)).toBeFocused();
  await expect(drawer).toHaveCount(0);
  expect(sends).toEqual(['control-runs','pause']);expect(faults).toEqual([]);
});

test('可达性 · 临时 Chrome 原生页面缩放 125% 及 200%，验证 DPR 与布局重排',async({request,baseURL})=>{
  const s=await synthetic(request);
  // Empty path -> Playwright creates/disposes its own profile. Never open a user's Chrome profile.
  const ctx=await chromium.launchPersistentContext('',{
    ...(process.env.DP_CHROME?{executablePath:process.env.DP_CHROME}:{channel:'chromium'}),
    // Reset Desktop Chrome emulation; real zoom requires an unmodified native viewport.
    baseURL,headless:true,viewport:null,screen:undefined,deviceScaleFactor:undefined,userAgent:undefined,locale:'zh-CN',timezoneId:'Asia/Shanghai',reducedMotion:'reduce',
    args:['--window-size=1440,980','--disable-background-networking','--disable-sync','--no-first-run']
  });
  try{
    const p=await ctx.newPage();const faults=watch(p);
    await enter(p,s);
    const read=()=>p.evaluate(()=>({width:innerWidth,height:innerHeight,dpr:devicePixelRatio,
      scale:visualViewport?.scale,outer:outerWidth,cssZoom:getComputedStyle(document.documentElement).zoom}));
    const original=await read();
    const settings=await ctx.newPage();
    await settings.goto('chrome://settings/appearance');
    const zoom=settings.locator('select#zoomLevel');
    await expect(zoom).toBeVisible();
    const measures=[];
    for(const pct of [125,200]){
      const ratio=pct/100;
      await settings.bringToFront();
      await zoom.selectOption({label:pct+'%'});
      await p.bringToFront();
      await expect.poll(async()=>Math.abs((await read()).dpr/original.dpr-ratio)).toBeLessThan(.025);
      const measure=await read();
      expect(Math.abs(measure.width*ratio-original.width)).toBeLessThan(3);
      expect(measure.outer).toBe(original.outer);expect(measure.cssZoom).toBe('1');expect(measure.scale).toBe(1);
      const states:string[]=[];
      for(const [route,title] of [['',s.name],['/workflows','本地核验工作流'],['/training','合同与回款：一笔钱算几次？']] as const){
        await p.goto(s.url+route);
        await expect(p.getByRole('heading',{name:title,exact:true})).toBeVisible();
        if(route==='/training'){await btn(p,'开始练习').click();await expect(btn(p,'提交本关')).toBeDisabled();}
        if(route==='/workflows')await expect(p.getByTestId('wf-resources')).toContainText('本机真实');
        const actual=await read();
        expect(Math.abs(actual.width*ratio-original.width)).toBeLessThan(3);
        await noOverflow(p);
        states.push(route.slice(1)||'overview');
        await photo(p,'zoom-'+pct+'-'+states.at(-1));
      }
      await ai(p).click();
      await expect(p.getByTestId('project-agent')).toBeVisible();
      await noOverflow(p);states.push('assistant');
      await photo(p,'zoom-'+pct+'-assistant');
      await p.keyboard.press('Escape');
      await expect(ai(p)).toBeFocused();
      measures.push({pct,...measure,states});
    }
    expect(faults).toEqual([]);
    await record('native-zoom',{method:'Chrome settings > Appearance > Page zoom; temporary browser profile',original,measures});
  } finally{await ctx.close();}
});

test('概览 · 超过 12 条的真实项目事件应取最后 12 条，旧正序游标仍可读取',async({page:p,request})=>{
  const s=await synthetic(request);const faults=watch(p);
  const base=s.api+'/training/a03';
  const lessonHash=(await(await request.get(base)).json()).data.lesson.lessonHash;
  for(let i=0;i<14;i++){
    const out=await request.post(base+'/sessions',{data:{lessonHash,requestId:randomUUID()}});
    expect(out.status()).toBe(201);
  }
  await enter(p,s);
  const events=p.getByRole('region',{name:'最近事件'});
  await expect(events.getByRole('listitem')).toHaveCount(12);
  const refresh=btn(p,'刷新项目事件');
  const fetch=p.waitForResponse(r=>r.url().includes(s.api+'/events')&&r.ok());
  await act(p,refresh);
  const latest=await fetch;
  const everything=await request.get(s.api+'/events?limit=500');
  expect(everything.ok()).toBeTruthy();
  const all:{cursor:number;type:string}[]=(await everything.json()).data.items;
  expect(all.length).toBeGreaterThan(12);
  const tail=all.slice(-12).map(x=>x.cursor);
  const received:{cursor:number}[]=(await latest.json()).data.items;
  expect(received.map(x=>x.cursor)).toEqual(tail);
  expect(new URL(latest.url()).pathname).toBe(s.api+'/events/recent');
  await expect(events.locator('.event-cursor')).toHaveText([...tail].reverse().map(x=>'#'+x));
  await expect(events).toContainText('实训 · 开始 A03 练习');
  await expect(events).not.toContainText('training.a03.');
  await photo(p,'overview-tail');
  await record('recent-events',{total:all.length,tail,displayed:[...tail].reverse()});
  expect(faults).toEqual([]);
});
