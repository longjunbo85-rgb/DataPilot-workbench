import {expect,test,type APIRequestContext,type Locator,type Page} from '@playwright/test';
import {createHash,randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {expectedQuestion,freshGroupForTrusted,seedTrustedAssistant} from '../../scripts/check-trusted-assistant-isolated.mjs';
import type {TrustedQaResult,TrustedRepairList,TrustedToolRun} from '@datapilot/contracts';
import {screenshotPath} from './capture.js';

function apiFor(request:APIRequestContext){
  return async(url:string,data?:object|Buffer,status?:number)=>{
    const r=data===undefined?await request.get(url):await request.post(url,{data,headers:{
      'idempotency-key':randomUUID(),'content-type':Buffer.isBuffer(data)?'application/octet-stream':'application/json'}});
    if(status)expect(r.status(),url+' '+(await r.text()).slice(0,240)).toBe(status);
    expect(r.ok(),url+' '+(await r.text()).slice(0,240)).toBeTruthy();
    return (await r.json()).data;
  };
}
const hash=(b:Buffer)=>createHash('sha256').update(b).digest('hex');
const show=(page:Page)=>page.getByTestId('trusted-qa-answer');
const plan=(page:Page)=>page.getByTestId('trusted-tool-run');
const draft=(page:Page)=>page.getByTestId('trusted-tool-draft');
const start=(id:string,tools=false)=>'/projects/'+id+'/knowledge?view=trusted'+(tools?'&pane=tools':'');
async function bytes(page:Page,where:Locator){
  const pending=page.waitForEvent('download');await where.click();return readFile(await (await pending).path());
}
async function shot(page:Page,v:Locator,label:string){
  await page.evaluate(()=>document.fonts.ready);
  await v.evaluate(e=>{
    const s=e.closest('.workspace-scroll');
    if(s&&!e.closest('dialog'))s.scrollTop+=e.getBoundingClientRect().top-s.getBoundingClientRect().top-10;
  });
  const overflow=await page.evaluate(()=>Math.max(document.documentElement.scrollWidth-innerWidth,
    ...Array.from(document.querySelectorAll('.workspace-scroll,.ta-page,.ta-card,.ta-numbers,dialog[open] .modal-body'),
      x=>x.scrollWidth-x.clientWidth)));
  expect(overflow,label+' 横向溢出').toBeLessThanOrEqual(1);
  await page.screenshot({path:screenshotPath('trusted-'+label+'.png'),animations:'disabled'});
}
async function pick(page:Page,name:string,caption:string){
  const field=page.getByLabel(caption,{exact:true});
  const option=field.locator('option').filter({hasText:name});
  await field.selectOption((await option.first().getAttribute('value'))!);
}
function stateApi(id:string,api:ReturnType<typeof apiFor>,page:Page){
  return async():Promise<TrustedToolRun>=>{
    const r=new URL(page.url()).searchParams.get('run');
    return (await api('/api/v1/projects/'+id+'/agent/trusted-tool-runs/'+r)).run;
  };
}
async function grant(page:Page){
  const p=plan(page),button=p.getByRole('button',{name:'授权此步骤',exact:true});
  await expect(button).toBeDisabled();
  await p.getByRole('checkbox',{name:/只授权以上/}).check();
  await button.press('Enter');
  await expect(p).toContainText('已授权，尚未执行');
}
async function confirm(page:Page,write:boolean){
  const p=plan(page);
  const execute=p.getByRole('button',{name:write?'确认复算并留档':'确认读取',exact:true});
  await p.getByRole('button',{name:'生成一次执行确认',exact:true}).press('Enter');
  await expect(p).toContainText('等待本次执行确认');
  await expect(execute).toBeDisabled();
  await p.getByRole('checkbox',{name:write?/确认按原口径复算/:/确认只读/}).check();
  return execute;
}
async function chooseTool(page:Page,tool:string,def:string,limit=1){
  const panel=draft(page);
  await panel.getByLabel('工具动作',{exact:true}).selectOption(tool);
  await panel.getByLabel('工具调用上限').selectOption(String(limit));
  await pick(page,def,tool.startsWith('metric.')?'选择工具目标定义':'选择工具目标回执');
  await panel.getByRole('button',{name:'创建工具计划',exact:true}).press('Enter');
  await expect(plan(page)).toContainText('尚未授权');
}
test('原差异证据明确留存前不回答金额；001 回执、实际来源行、问答下载和四入口',async({page,request})=>{
  test.setTimeout(45000);
  const api=apiFor(request),s=await seedTrustedAssistant(api,process.cwd());
  const base='/projects/'+s.p;
  const errors:string[]=[];page.on('pageerror',e=>errors.push(e.message));
  await page.setViewportSize({width:1440,height:960});
  await page.goto(base);
  await page.getByRole('button',{name:'切换 AI 面板'}).click();
  await page.getByTestId('ai-panel').getByRole('link',{name:'可信助手',exact:true}).press('Enter');
  await expect(page.getByTestId('ai-panel')).toHaveCount(0);
  await page.getByLabel('可信问题',{exact:true}).fill(expectedQuestion);
  await page.getByRole('button',{name:'查找依据',exact:true}).press('Enter');
  await expect(show(page)).toContainText('当前没有足够证据');
  await expect(show(page)).not.toContainText('250.00');
  expect((await api(s.qa+'/repairs')).items).toEqual([]);

  await page.goto(base+'/metrics');
  await page.getByLabel('起始日（含）').fill('2026-06-01');
  await page.getByLabel('截止日（含）').fill('2026-06-30');
  await page.getByLabel('合同生效规则').selectOption('all-effective');
  await page.getByLabel('我确认所有合同均已生效且未撤销').check();
  await page.getByTestId('mt-teach').press('Enter');
  await page.getByRole('button',{name:'改按合同重算'}).press('Enter');
  const m=page.getByRole('dialog',{name:'审阅合同重计修复'});
  const opt=m.getByRole('checkbox',{name:/留存本次差异证据/});
  await expect(opt).not.toBeChecked();
  await opt.check();
  await m.getByRole('button',{name:'确认并同源复算'}).press('Enter');
  await expect(page.getByTestId('trusted-repair-saved')).toBeVisible();
  const {items:[stored]}:TrustedRepairList=await api(s.qa+'/repairs');
  expect(stored!.subjects).toContain('001');
  await page.getByRole('link',{name:'让可信助手解释这份差异'}).press('Enter');
  await expect(page.getByLabel('选择已存修复证据')).toHaveValue(stored!.id);
  await page.getByLabel('核验主体').selectOption('001');
  await page.getByLabel('可信问题',{exact:true}).fill(expectedQuestion);
  const writes:string[]=[];
  page.on('request',r=>{const p=new URL(r.url()).pathname;if(r.method()==='POST'&&/\/(?:metrics\/|agent\/trusted-tool-runs)/.test(p))writes.push(p);});
  const reply=page.waitForResponse(r=>r.url().endsWith('/knowledge/trusted-qa')&&r.request().method()==='POST'&&r.status()===200);
  await page.getByRole('button',{name:'查找依据',exact:true}).press('Enter');
  const expected:TrustedQaResult=(await (await reply).json()).data;
  await expect(show(page)).toContainText('250.00 − 100.00 = 150.00 元');
  await expect(show(page)).toContainText('C001');
  await expect(show(page)).toContainText('C002');
  await expect(show(page)).toContainText('只解释原记录');
  await shot(page,show(page),'answer');
  const json=await bytes(page,show(page).getByRole('button',{name:'下载问答 JSON'}));
  expect(JSON.parse(json.toString('utf8'))).toEqual(expected);

  await page.setViewportSize({width:390,height:844});
  await show(page).getByRole('button',{name:'查看原差异证据',exact:true}).first().press('Enter');
  const proof=page.getByTestId('trusted-repair-proof');
  await expect(proof).toContainText('C002 · 50.00 元');
  await proof.getByText('追溯来源行',{exact:true}).press('Enter');
  await pick(page,'P001','选择差异来源行');
  await proof.getByRole('button',{name:'读取差异原文行',exact:true}).press('Enter');
  await expect(proof.getByTestId('trusted-repair-row')).toContainText('20.00');
  await expect(proof.getByTestId('trusted-repair-row')).toContainText('分片 1 / 行 2');
  await shot(page,proof,'proof-390');
  expect(hash(await bytes(page,proof.getByRole('link',{name:'下载原差异证据 JSON'})))).toBe(stored!.sha256);
  await page.getByRole('button',{name:'返回问答',exact:true}).press('Enter');

  await page.getByRole('tab',{name:'查口径',exact:true}).press('Enter');
  await pick(page,s.triple.name,'选择已存口径');
  await page.getByRole('button',{name:'查找依据'}).press('Enter');
  await expect(show(page)).toContainText('期间：');
  await expect(show(page).getByRole('button',{name:'查看依据',exact:true}).first()).toBeVisible();
  await page.getByRole('tab',{name:'找差异',exact:true}).press('Enter');
  await page.getByLabel('核验主体').selectOption('001');
  await page.getByRole('button',{name:'查找依据'}).press('Enter');
  await expect(show(page)).toContainText('250.00 − 100.00 = 150.00 元');
  await page.getByRole('tab',{name:'看影响',exact:true}).press('Enter');
  await page.getByLabel('影响分析资产').selectOption(s.c.assetId);
  await page.getByLabel('影响分析字段').selectOption('col_amount');
  await page.getByRole('button',{name:'查找影响依据'}).press('Enter');
  await expect(show(page)).toContainText(s.pair.name);
  expect(writes).toEqual([]);expect(errors).toEqual([]);
});

test('v2 授权与确认分开：暂停恢复、撤回旧确认、读证据不新增回执，断线后按原状态对账',async({request,page})=>{
  const api=apiFor(request),s=await seedTrustedAssistant(api,process.cwd());
  const counts=async()=>(await api(s.catalog)).counts;
  const before=await counts();
  await page.goto(start(s.p,true));
  const saved=stateApi(s.p,api,page);
  await chooseTool(page,'evidence.read',s.pair.name);
  await grant(page);
  await confirm(page,false);
  const initial=await saved();
  await plan(page).getByRole('button',{name:'暂停工具'}).press('Enter');
  await expect(plan(page)).toContainText('已暂停');
  await expect(plan(page).getByRole('button',{name:'确认读取',exact:true})).toHaveCount(0);
  await plan(page).getByRole('button',{name:'恢复并重新授权'}).press('Enter');
  await expect(plan(page)).toContainText('尚未授权');
  await grant(page);await confirm(page,false);
  await plan(page).getByRole('button',{name:'撤回工具授权'}).press('Enter');
  await expect(plan(page)).toContainText('授权已撤回');
  expect((await saved()).generation).toBeGreaterThan(initial.generation);
  expect(await counts()).toEqual(before);
  await grant(page);
  const read=await confirm(page,false);
  const posts:string[]=[];
  page.on('request',r=>{if(r.method()==='POST'&&r.url().endsWith('/execute'))posts.push(r.url());});
  await page.route('**/agent/trusted-tool-runs/*/execute',async r=>{
    await r.fetch(); // backend really completed; only the browser response is lost
    await r.abort('failed');
  },{times:1});
  await read.press('Enter');
  await expect(page.getByText('原请求需要先对账',{exact:true})).toBeVisible();
  await expect(plan(page).getByRole('button',{name:'返回新计划'})).toBeDisabled();
  await page.reload();
  const result=page.getByTestId('trusted-tool-result');
  await expect(result).toContainText('已取得只读结果');
  await expect(page.getByText('原请求需要先对账',{exact:true})).toHaveCount(0);
  expect((await saved()).calls).toBe(1);
  expect(posts).toHaveLength(1);
  expect(await counts()).toEqual(before);
  await result.getByRole('button',{name:'查看依据',exact:true}).press('Enter');
  await expect(page.getByTestId('metric-evidence')).toContainText('主从汇总');
});
test('v2 额度阻断、真实单表和双表各留一份、改签后旧计划不执行',async({request,page})=>{
  test.setTimeout(45000);
  const api=apiFor(request),s=await seedTrustedAssistant(api,process.cwd()),g=await freshGroupForTrusted(api,s);
  const counts=async()=>(await api(s.catalog)).counts.receipts as number;
  const before=await counts();
  await page.setViewportSize({width:390,height:844});
  await page.goto(start(s.p,true));
  await chooseTool(page,'metric.pair.verify',s.pair.name,0);
  await grant(page);await (await confirm(page,true)).press('Enter');
  await expect(plan(page)).toContainText('已阻断');
  expect((await stateApi(s.p,api,page)()).block).toBe('budget');
  expect(await counts()).toBe(before);
  const next=()=>plan(page).getByRole('button',{name:'返回新计划'}).press('Enter');
  for(const [i,[t,d]] of [['metric.group.verify',g],['metric.pair.verify',s.pair]].entries()){
    await next();await chooseTool(page,t,d.name);
    await grant(page);
    const run=await confirm(page,true);
    expect(await counts()).toBe(before+i);
    if(i===1)await shot(page,plan(page),'confirm-write-390');
    await run.press('Enter');
    await expect(page.getByTestId('trusted-tool-result')).toContainText('回执');
    expect(await counts()).toBe(before+i+1);
    await page.reload();
    await expect(page.getByTestId('trusted-tool-result')).toBeVisible();
    expect(await counts()).toBe(before+i+1);
  }
  await next();await chooseTool(page,'metric.pair.verify',s.pair.name);
  await grant(page);const execute=await confirm(page,true);
  await s.change();
  await execute.press('Enter');
  await expect(plan(page)).toContainText('已阻断');
  expect(await counts()).toBe(before+2);
});
