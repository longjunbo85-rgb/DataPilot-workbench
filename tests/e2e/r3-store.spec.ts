import {test,expect,type Page} from '@playwright/test';
import {randomUUID} from 'node:crypto';
import {mkdirSync,readFileSync} from 'node:fs';
import path from 'node:path';
const evidence=process.env.R3_BROWSER_EVIDENCE||process.env.DP_CAPTURE_ROOT!;
const snap=async(p:Page,name:string)=>{mkdirSync(evidence,{recursive:true});await p.screenshot({path:path.join(evidence,name+'.png'),fullPage:true})};
test('R02 real Chrome: two independent pages, offline edits, retry, conflict comparison, fork and refresh',async({browser,request,baseURL})=>{
 const p=await request.post('/api/v1/projects',{headers:{'idempotency-key':randomUUID()},data:{name:'浏览器草稿 '+randomUUID().slice(0,6),templateId:'blank'}});expect(p.status()).toBe(201);
 const pid=(await p.json()).data.id,oid=randomUUID();const api='/api/v1/projects/'+pid+'/r3/objects/'+oid;
 expect((await request.put(api,{data:{kind:'note',title:'复核记录',operationId:randomUUID(),expectedRevision:0,body:{text:'共同初稿'},refs:[]}})).status()).toBe(200);
 const a=await browser.newContext({baseURL,viewport:{width:1440,height:900}}),b=await browser.newContext({baseURL,viewport:{width:390,height:844}});
 try{const pa=await a.newPage(),pb=await b.newPage(),url='/studio?project='+pid+'&tab=records&object='+oid;
 await Promise.all([pa.goto(url),pb.goto(url)]);
 const ta=pa.getByLabel('记录内容'),tb=pb.getByLabel('记录内容');await expect(ta).toHaveValue('共同初稿');await expect(tb).toHaveValue('共同初稿');
 await b.setOffline(true);await tb.fill('窗口乙暂离线；仍可编辑');await expect(pb.getByText(/本地草稿已保留。 保存失败/)).toBeVisible();
 await tb.fill('窗口乙保留的不同内容');await expect(pb.getByText(/本地草稿已保留。 保存失败/)).toBeVisible();
 await ta.fill('窗口甲已存档');await expect(pa.getByText('已保存至项目 · v2')).toBeVisible();await b.setOffline(false);
 await pb.getByRole('button',{name:'重试保存'}).click();await expect(pb.getByRole('heading',{name:'比较修改'})).toBeVisible();await expect(tb).toHaveValue('窗口乙保留的不同内容');
 await snap(pa,'records-desktop-saved');await snap(pb,'records-phone-conflict');
 await pb.getByRole('button',{name:'保留双方，另存本地副本'}).click();await expect(pb.getByLabel('记录标题')).toHaveValue('复核记录（本地副本）');
 const list=(await (await request.get('/api/v1/projects/'+pid+'/r3/objects?kind=note')).json()).data.items;expect(list).toHaveLength(2);expect((await (await request.get(api)).json()).data.body.text).toBe('窗口甲已存档');
 const clone=list.find((x:{id:string})=>x.id!==oid);expect((await (await request.get('/api/v1/projects/'+pid+'/r3/objects/'+clone.id)).json()).data.body.text).toBe('窗口乙保留的不同内容');
 await pa.reload();await expect(ta).toHaveValue('窗口甲已存档');await pa.getByRole('button',{name:'查看版本记录'}).click();await pa.getByRole('button',{name:'查看 v1'}).click();await expect(pa.getByText('共同初稿',{exact:true})).toBeVisible();
 }finally{await a.close();await b.close()}
});
test('R09 real browser uses downloaded ZIP, preview without writes and confirms into new project',async({page,request})=>{
 const p=await request.post('/api/v1/projects',{headers:{'idempotency-key':randomUUID()},data:{name:'离线备份 '+randomUUID().slice(0,6),templateId:'blank'}});const pid=(await p.json()).data.id;
 await request.put('/api/v1/projects/'+pid+'/r3/objects/'+randomUUID(),{data:{kind:'note',title:'备份样例',operationId:randomUUID(),expectedRevision:0,body:{text:'本地合成'},refs:[]}});
 await page.goto('/studio?project='+pid+'&tab=backup');await page.getByRole('button',{name:'生成完整项目包'}).click();
 const download=page.waitForEvent('download');await page.getByRole('link',{name:'下载已校验的 ZIP'}).click();const f=await(await download).path();expect(f).toBeTruthy();
 await page.getByLabel('选择项目 ZIP 或旧版 JSON').setInputFiles({name:'R3-synthetic.zip',mimeType:'application/zip',buffer:readFileSync(f!)});
 await page.getByRole('button',{name:'预览与校验'}).click();await expect(page.getByText(/包含 Studio 对象 1 个/)).toBeVisible();await snap(page,'backup-preview');
 await page.getByRole('button',{name:'确认恢复到新项目'}).click();await expect(page.getByRole('link',{name:'打开恢复后的项目'})).toBeVisible();const href=await page.getByRole('link',{name:'打开恢复后的项目'}).getAttribute('href');expect(href).not.toContain(pid);await snap(page,'backup-restored');
});
