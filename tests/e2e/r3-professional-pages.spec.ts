import {randomUUID} from 'node:crypto';
import {writeFileSync} from 'node:fs';
import {expect,test} from '@playwright/test';
import {screenshotPath} from './capture.js';
test('R08 §5 原路径与两宽度真实界面清单（导航及可读性，不替代业务断言）',async({page,request})=>{
 test.setTimeout(180_000);
 await page.addInitScript(()=>localStorage.setItem('datapilot.workspaceMode','professional'));
 const pr=await request.post('/api/v1/projects',{headers:{'idempotency-key':randomUUID()},data:{name:'R08 逐页检查',templateId:'blank'}});expect(pr.status()).toBe(201);
 const pid=(await pr.json()).data.id,root='/projects/'+pid;
 expect((await request.post('/api/v1'+root+'/data-sources',{data:{name:'R08 样例'}})).status()).toBe(201);
 await page.goto(root+'/assets/import');await page.getByTestId('ingest-file-input').setInputFiles({name:'r08-audit.csv',mimeType:'text/csv',buffer:Buffer.from('id,amount,date\nX,10,2026-01-01\nY,15,2026-01-02\n')});await expect(page.getByTestId('upload-list')).toContainText('已上传');
 await page.getByTestId('group-name-0').fill('R08 证据台账');await page.getByTestId('commit-ingest').click();await page.getByRole('link',{name:/查看资产/}).click();await expect(page.getByTestId('asset-title')).toHaveText('R08 证据台账');
 const aid=new URL(page.url()).pathname.split('/').at(-1)!,path=root+'/assets/'+aid;const a=(await (await request.get('/api/v1'+path)).json()).data;
 const routes:Record<string,string>={'professional-home':'/professional','project':root,'assets':root+'/assets','assets-import':root+'/assets/import','assets-detail':path,'statistics-source':path+'/statistics-source?evidenceVersion='+a.activeVersionId,'assets-detail-check':path+'/check','quality':root+'/quality','assets-merge':root+'/assets/merge','assets-compare':root+'/assets/compare','assets-statistics':root+'/assets/statistics','knowledge':root+'/knowledge','wiki':root+'/knowledge?view=wiki','sql':root+'/sql','etl':root+'/etl','metrics':root+'/metrics','workflows':root+'/workflows','assistant':root+'/knowledge?view=trusted','training':root+'/training','-training-a07':'/training/a07','ledger':'/ledger.html','-engineering-a08':'/engineering/a08','-engineering-a08-workflow':'/engineering/a08/workflow','settings':root+'/settings','activity':root+'/activity','backups':root+'/backups','-system':'/system','-connector-lab':'/connector-lab','-design':'/design'};
 const rows=[];for(const width of [1366,390]){await page.setViewportSize({width,height:820});for(const [key,dest] of Object.entries(routes)){
   const r=await page.goto(dest);expect(r?.status(),dest).toBe(200);await page.waitForLoadState('networkidle');await page.evaluate(()=>document.fonts.ready);
   const h=page.locator('h1').first();await expect(h,key).toBeVisible();
   const heading=(await h.innerText()).trim();expect(heading,key).not.toMatch(/不存在|找不到|Not found|加载失败|正在核对|出错了/);
   const meta=await page.evaluate(()=>({rootOverflow:document.documentElement.scrollWidth-innerWidth,buttons:document.querySelectorAll('main button,main a').length,scroll:document.querySelector('main')?.scrollWidth}));expect(meta.rootOverflow,key).toBeLessThanOrEqual(1);
   const file='r08-'+key+width+'.png';await page.screenshot({path:screenshotPath(file),animations:'disabled'});rows.push({key,dest:dest.replaceAll(pid,':projectId').replaceAll(aid,':assetId'),width,heading,...meta,file});
 }}writeFileSync(screenshotPath('r08-pages.json'),JSON.stringify(rows,null,2));
});