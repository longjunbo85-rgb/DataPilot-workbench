import {test,expect,type Page,type APIRequestContext} from '@playwright/test';
import {randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {screenshotPath} from './capture.js';
const by=(p:Page,n:string)=>p.getByRole('button',{name:n,exact:true});
async function fixture(r:APIRequestContext,p:Page,rows:string[][]) {
 const project=await r.post('/api/v1/projects',{headers:{'idempotency-key':randomUUID()},data:{name:'R3 图表边界合成 '+randomUUID().slice(0,6),templateId:'blank'}});expect(project.status()).toBe(201);
 const pid=(await project.json()).data.id,url='/api/v1/projects/'+pid+'/r3/data',csv=[['分组','数值','横轴'],...rows].map(c=>c.join(',')).join('\r\n'),preview=await r.post(url+'/preview',{data:{files:[{name:'边界.csv',data:Buffer.from(csv).toString('base64')}]}});expect(preview.ok()).toBe(true);
 const doc=(await preview.json()).data,confirm=await r.post(url+'/confirm',{data:{id:doc.id,title:'边界',chosen:doc.sheets.map((s:{fid:string,sheet:string,header:string[]})=>({fid:s.fid,sheet:s.sheet,mapping:s.header}))}});expect(confirm.ok()).toBe(true);const a=(await confirm.json()).data.assets[0];await p.goto('/studio?project='+pid+'&tab=analysis&asset='+a.assetId+'&version='+a.versionId);await p.getByLabel('计算方式').selectOption('sum');await p.getByLabel('数值 / 去重字段').selectOption({label:'数值'});await p.getByLabel(/^分组字段/).selectOption({label:'分组'});await p.getByLabel('分析名称').fill('图表边界');
}
async function run(p:Page){const [response]=await Promise.all([p.waitForResponse(r=>r.url().endsWith('/data/run')&&r.request().method()==='POST'),by(p,'运行并保存快照').click()]);expect(response.status()).toBe(200);return(await response.json()).data.run.body.result}
const chart=(p:Page)=>p.locator('.r3d-stage .r3d-chart');
test('R3 T08 单组全零、环形禁止伪占比，黑底可读标签及离线SVG独立于网站CSS',async({page:p,request:r})=>{
 await fixture(r,p,[['唯一分组','0','10'],['唯一分组','0','20']]);const result=await run(p);expect(Number(result.total.value)).toBe(0);expect(result.groups).toHaveLength(1);await p.getByLabel('图表类型').selectOption('donut');await expect(chart(p)).toContainText('环形图需要非负、可相加且合计大于零');await expect(chart(p).locator('svg')).toHaveCount(0);
 await p.getByLabel('图表类型').selectOption('bar');await expect(chart(p).locator('svg g[role=button]')).toHaveCount(1);const th=p.getByRole('button',{name:'切换深色'}).first();await th.click();await expect(chart(p).locator('.r3d-plot-surface')).toHaveCSS('fill','rgb(23, 46, 50)');await expect(chart(p).locator('svg text').first()).toHaveCSS('fill','rgb(232, 242, 239)');await chart(p).screenshot({path:screenshotPath('r3-chart-dark-single-zero.png')});
 const [dl]=await Promise.all([p.waitForEvent('download'),by(p,'导出 SVG 图').click()]);const file=await dl.path();expect(file).toBeTruthy();const xml=await readFile(file!,'utf8');expect(xml).toContain('rgb(23, 46, 50)');expect(xml).toContain('rgb(232, 242, 239)');expect(xml).toContain('唯一分组');
});
test('R3 T08 纯文字或缺失时直方和散点有明确回退，不伪造轴或条',async({page:p,request:r})=>{
 await fixture(r,p,[['A','缺测','未知'],['B','','无']]);const result=await run(p);expect(result.total.valid).toBe(0);await p.getByLabel('图表类型').selectOption('hist');await expect(chart(p)).toContainText('没有有效数值');await expect(chart(p).locator('svg')).toHaveCount(0);await p.getByLabel('图表类型').selectOption('scatter');await p.getByLabel('横轴数值列').selectOption({label:'横轴'});await expect(chart(p)).toContainText('两列同时有效的数值');await expect(chart(p).locator('svg')).toHaveCount(0);
});
test('R3 T08 并列且超长名称仍可键盘查其余分组，图示截取不改CSV全量和精确总数',async({page:p,request:r})=>{
 const labels=Array.from({length:17},(_,i)=>'相同前缀的合成实验组·'+String(i+1).padStart(2,'0')+'甲乙丙丁');await fixture(r,p,labels.map(k=>[k,'5','1']));await p.locator('summary').filter({hasText:'更多分析设置'}).click();await p.getByLabel('展示前 N 组',{exact:false}).fill('3');const result=await run(p);expect(Number(result.total.value)).toBe(85);expect(result.groups).toHaveLength(17);const other=result.display.find((x:{label:string})=>x.label.includes('其他'));expect(other.rowIds).toHaveLength(14);expect(Number(other.value)).toBe(70);const point=chart(p).locator('svg g[role=button]').filter({has:p.locator('title').filter({hasText:'其他'})});await point.focus();await p.keyboard.press('Enter');await expect(p.locator('summary').filter({hasText:/其他.*14 条来源/})).toBeVisible();await by(p,'返回全部分组').click();const [dl]=await Promise.all([p.waitForEvent('download'),by(p,'导出全部 17 组汇总').click()]);const raw=await readFile((await dl.path())!,'utf8');for(const name of labels)expect(raw).toContain(name);expect(raw).not.toMatch(/其他.*70/);await expect(p.locator('.r3d-result')).toContainText('85');
});
