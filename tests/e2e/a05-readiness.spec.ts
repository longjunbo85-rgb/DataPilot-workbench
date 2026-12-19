import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { screenshotPath } from './capture.js';

test('A05 离线准备：键盘展开固定合成只读预检，窄屏不把原件核对说成外发授权',async({request,page})=>{
  const created=await request.post('/api/v1/projects',{headers:{'idempotency-key':randomUUID()},
    data:{name:'A05 专用合成验收 '+randomUUID().slice(0,6),templateId:'blank'}});
  expect(created.status()).toBe(201);
  const id:string=(await created.json()).data.id;
  const expected='/api/v1/projects/'+id+'/agent/a05-preflight';
  const traffic:string[]=[], errors:string[]=[];
  const otherOrigins:string[]=[];
  page.on('request',r=>{
    const u=new URL(r.url());
    if(u.pathname.endsWith('/agent/a05-preflight')) traffic.push(r.method()+' '+u.pathname);
    if(u.hostname!=='127.0.0.1') otherOrigins.push(u.origin);
  });
  page.on('pageerror',e=>errors.push(e.message));
  await page.goto('/projects/'+id);
  await page.getByRole('button',{name:'切换 AI 面板'}).click();
  const card=page.getByTestId('a05-readiness'), summary=card.locator('summary');
  await expect(card).toBeVisible();
  await expect(card).not.toHaveAttribute('open','');
  expect(traffic).toEqual([]);
  await summary.focus();
  const response=page.waitForResponse(r=>new URL(r.url()).pathname===expected);
  await page.keyboard.press('Enter');
  const actual=await response;
  expect(actual.status()).toBe(200);
  expect((await actual.json()).data).toMatchObject({canDispatch:false,status:'blocked',realCalls:0,
    fixture:{state:'verified',anonymous:{summary:{assetCount:3,metricCount:1}}}});
  await expect(card.getByText('未开放',{exact:true})).toBeVisible();
  await expect(card.getByTestId('a05-readiness-fixture')).toHaveText('内置 A03 原件摘要一致：3 张合成表，1 项核验指标。');
  await expect(card.getByText(/真实调用 0 次/)).toBeVisible();
  await expect(card.getByRole('textbox')).toHaveCount(0);
  await expect(card.locator('button')).toHaveCount(1);
  await expect(card.getByRole('button',{name:'重新核对内置样例'})).toBeVisible();
  await page.setViewportSize({width:390,height:820});
  await expect.poll(()=>card.evaluate(el=>el.scrollWidth-el.clientWidth)).toBeLessThanOrEqual(1);
  await card.getByText('未开放',{exact:true}).scrollIntoViewIfNeeded();
  await page.screenshot({path:screenshotPath('a05-offline-readiness-390.png'),animations:'disabled'});
  await summary.click();
  await expect(card.getByTestId('a05-readiness-fixture')).toHaveCount(0);
  expect(traffic).toEqual(['GET '+expected]);
  expect(otherOrigins).toEqual([]);
  expect(errors).toEqual([]);
});
