import {randomUUID} from 'node:crypto';
import {test,expect} from '@playwright/test';
import {screenshotPath} from './capture.js';
test('R08 专业候选只读待复核与来源修订冻结',async({page,request})=>{
 await page.addInitScript(()=>localStorage.setItem('datapilot.workspaceMode','professional'));
 const created=await request.post('/api/v1/projects',{headers:{'idempotency-key':randomUUID()},data:{name:'R08 知识候选 '+randomUUID().slice(0,5),templateId:'blank'}});expect(created.status()).toBe(201);
 const pid=(await created.json()).data.id,obj=randomUUID(),chapter=randomUUID(),base='/api/v1/projects/'+pid;
 const write=async(rev:number,title:string,txt:string)=>{const r=await request.put(base+'/r3/objects/'+obj,{data:{kind:'note',expectedRevision:rev,operationId:randomUUID(),title,body:{folder:'核对',tags:['候选'],chapters:[{id:chapter,heading:'记录',text:txt}],status:'active',candidate:true},refs:[]}});expect(r.ok(),await r.text()).toBeTruthy();};
 await write(0,'合同口径候选','仅限修订1的原文。');await page.goto('/projects/'+pid+'/knowledge');const box=page.getByTestId('r08-candidates');await box.locator('summary').click();await expect(box).toContainText('待复核，未签认');
 const link=box.getByRole('link',{name:'合同口径候选 · 修订 1'});await expect(link).toBeVisible();await expect(link).toHaveAttribute('href',new RegExp('object='+obj+'&revision=1'));
 await write(1,'已更新的候选','修订2的新原文，不可替代旧证据。');await link.click();await expect(page.getByText('固定修订 / 只读',{exact:true})).toBeVisible();await expect(page.getByText('仅限修订1的原文。',{exact:true})).toBeVisible();await expect(page.getByText('修订2的新原文，不可替代旧证据。',{exact:true})).toHaveCount(0);
 await page.screenshot({path:screenshotPath('r08-note-fixed.png'),animations:'disabled'});
 await page.goBack();await page.getByTestId('r08-candidates').locator('summary').click();await expect(page.getByRole('link',{name:'已更新的候选 · 修订 2'})).toBeVisible();
});