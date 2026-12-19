import { randomUUID } from 'node:crypto';
import { expect,test } from '@playwright/test';

test('活动历史：窄屏键盘筛选、分页、刷新和清除；不展示原始事件类型',async({page,request})=>{
  const created=await request.post('/api/v1/projects',{headers:{'idempotency-key':randomUUID()},data:{name:'活动列表合成项目'}});
  expect(created.status()).toBe(201);
  const id=(await created.json()).data.id,api='/api/v1/projects/'+id;
  const hash=(await(await request.get(api+'/training/a03')).json()).data.lesson.lessonHash;
  const add=async()=>{
    const result=await request.post(api+'/training/a03/sessions',{data:{lessonHash:hash,requestId:randomUUID()}});
    expect(result.status()).toBe(201);
  };
  for(let i=0;i<21;i++)await add();
  await page.setViewportSize({width:390,height:800});
  await page.goto('/projects/'+id);
  const link=page.getByRole('link',{name:'查看全部活动',exact:true});
  await link.focus();await page.keyboard.press('Enter');
  await expect(page.getByRole('heading',{name:'项目活动',exact:true})).toBeVisible();
  const list=page.getByRole('list',{name:'活动记录'});
  await expect(list.getByRole('listitem')).toHaveCount(20);
  await page.getByLabel('活动类别').selectOption('training');
  const apply=page.getByRole('button',{name:'应用筛选'});
  const filtered=page.waitForResponse(r=>r.ok()&&r.url().includes('/activity?')&&r.url().includes('category=training'));
  await apply.focus();await page.keyboard.press('Enter');
  await filtered;
  await expect(list.getByRole('listitem')).toHaveCount(20);
  await expect(list).toContainText('实训 · 开始 A03 练习');
  await add(); // The next page should stay inside the same snapshot.
  const more=page.getByRole('button',{name:'加载更早活动'});
  await more.focus();await page.keyboard.press('Enter');
  await expect(list.getByRole('listitem')).toHaveCount(21);
  await expect(page.getByRole('button',{name:'已显示全部匹配活动'})).toBeFocused();
  const refresh=page.getByRole('button',{name:'刷新活动'});
  await refresh.focus();await page.keyboard.press('Enter');
  await expect(list.getByRole('listitem')).toHaveCount(20);
  await expect(more).toBeEnabled();
  await more.focus();await page.keyboard.press('Enter');
  await expect(list.getByRole('listitem')).toHaveCount(22);
  await expect(list).not.toContainText('training.a03.');
  expect(await page.evaluate(()=>document.documentElement.scrollWidth-innerWidth)).toBeLessThanOrEqual(1);
  await page.getByLabel('开始日期').fill('2000-01-01');
  await page.getByLabel('结束日期').fill('2000-01-02');
  await apply.focus();await page.keyboard.press('Enter');
  await expect(page.getByText('没有符合条件的活动',{exact:true})).toBeVisible();
  await page.getByRole('button',{name:'清除筛选'}).click();
  await expect(list.getByRole('listitem')).toHaveCount(20);
  await expect(page.getByLabel('活动类别')).toHaveValue('');
});

