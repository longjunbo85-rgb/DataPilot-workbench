
import {expect,test,type APIRequestContext,type Locator,type Page} from '@playwright/test';
import {createHash,randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import type {A08Workflow,A08WorkflowAction,A08WorkflowEvidence,A08WorkflowMutation,A08WorkflowSelection} from '@datapilot/contracts';
import {screenshotPath} from './capture.js';

// The original labelled shortcuts and original header belong to the professional workbench.
test.beforeEach(async ({ context }) => {
  await context.addInitScript(() => localStorage.setItem('datapilot.workspaceMode', 'professional'));
});

const root='/api/v1/engineering/a08/workflows';
const view='/engineering/a08/workflow';
const cmd=(page:Page,name:string)=>page.getByTestId('awf-'+name);
const hash=(b:Buffer)=>createHash('sha256').update(b).digest('hex');
async function data<T>(req:APIRequestContext,url:string,body?:object){
  const resp=body===undefined?await req.get(url):await req.post(url,{data:body});
  expect(resp.ok(),url+' '+(await resp.text()).slice(0,450)).toBeTruthy();
  return (await resp.json()).data as T;
}
const load=(req:APIRequestContext,id:string)=>data<A08Workflow>(req,root+'/'+id);
const audit=(req:APIRequestContext,id:string)=>data<A08WorkflowEvidence>(req,root+'/'+id+'/evidence');
const id=(p:Page)=>{
  const v=new URL(p.url()).searchParams.get('run');
  if(!v)throw Error('需要固定工作流的真实 URL');
  return v;
};
async function command(page:Page,name:A08WorkflowAction,button:Locator=cmd(page,name)){
  const watch=page.waitForResponse(r=>r.request().method()==='POST'&&r.url().endsWith('/'+id(page)+'/'+name));
  await button.click();
  const r=await watch;
  expect(r.ok(),name+' '+(await r.text()).slice(0,380)).toBeTruthy();
  return ((await r.json()).data as A08WorkflowMutation).workflow;
}
async function action(req:APIRequestContext,w:A08Workflow,op:A08WorkflowAction,extra={}){
  return (await data<A08WorkflowMutation>(req,root+'/'+w.id+'/'+op,{
    requestId:randomUUID(),expectedRevision:w.revision,confirm:true,...extra
  })).workflow;
}
async function buildViaHttp(req:APIRequestContext,selection:A08WorkflowSelection,finish=false){
  let w=(await data<A08WorkflowMutation>(req,root,{requestId:randomUUID(),mode:'batch',selection,confirm:true})).workflow;
  w=await action(req,w,'authorize');
  if(finish)for(let n=0;w.next&&n<24;n++){
    const a=w.next.action;
    w=await action(req,w,a==='approve'?'approve':'advance',a==='approve'?{checkpoint:w.next.checkpoint}:{});
  }
  return w;
}
async function confirmStage(page:Page){
  await expect(cmd(page,'approve')).toBeDisabled();
  await expect(cmd(page,'approval-scope')).toContainText('已封存的表与签认关系');
  await cmd(page,'approve-check').check();
  return command(page,'approve');
}
async function start(page:Page,rootEntry=false){
  if(rootEntry){
    await page.goto('/professional');
    await page.getByRole('main').locator('a[href="/engineering/a08"]').click();
    await expect(page.getByRole('heading',{name:'A08 工程验收',exact:true})).toBeVisible();
    const access=page.getByRole('link',{name:'A08 固定工作流',exact:true});
    await access.focus();await page.keyboard.press('Enter');
  } else await page.goto(view);
  await expect(page.getByRole('heading',{name:'A08 固定工作流',exact:true})).toBeVisible();
}
async function download(page:Page,el:Locator){
  const pending=page.waitForEvent('download');await el.click();
  return readFile(await (await pending).path());
}
async function shot(p:Page,anchor:Locator,label:string){
  await p.evaluate(()=>document.fonts.ready);
  await anchor.evaluate(e=>{
    const s=e.closest('main');
    if(s&&!e.closest('dialog'))s.scrollTop+=e.getBoundingClientRect().top-s.getBoundingClientRect().top-12;
  });
  expect(await p.evaluate(()=>Math.max(document.documentElement.scrollWidth-innerWidth,
    ...Array.from(document.querySelectorAll('.workspace-scroll,.awf,.awf-card,dialog[open] .modal-body'),e=>e.scrollWidth-e.clientWidth))),label).toBeLessThanOrEqual(1);
  await p.screenshot({path:screenshotPath('awf-'+label+'.png'),animations:'disabled'});
}
function select(w:A08Workflow,g:number){
  const x=w.groups.find(x=>x.group===g);
  if(!x)throw Error('没有该组');
  return x;
}
async function reSign(req:APIRequestContext,w:A08Workflow,group:number,unit:string){
  const pin=select(w,group).attempts.at(-1)?.prepared;
  if(!pin)throw Error('试件尚未封存');
  const url='/api/v1/projects/'+w.projectId+'/knowledge',q='?assetId='+pin.fact.assetId+'&assetVersionId='+pin.fact.versionId;
  const items=(await data<{items:{fieldKey:string;revision:number}[]}>(req,url+q)).items;
  const selected=items.find(f=>f.fieldKey===pin.query.amount.key);
  if(!selected)throw Error('没有合成金额字段');
  const scope={assetId:pin.fact.assetId,assetVersionId:pin.fact.versionId,fieldKey:pin.query.amount.key};
  const row=await data<{revision:number;candidates:{id:string}[]}>(req,url+'/candidates',{
    ...scope,expectedRevision:selected.revision,definition:'A08 合成回归专用 '+unit+' '+randomUUID().slice(0,5),unit,
    sourceRef:'固定工作流、原事实表封存版本',
  });
  await data(req,url+'/decisions',{...scope,expectedRevision:row.revision,candidateId:row.candidates.at(-1)!.id,reason:'本地合成用例重新签认'});
}

test('A08 固定模板从空首页可达，范围、授权、人审、暂停、撤权和证据同源',async({page,request})=>{
  test.setTimeout(60_000);
  await page.setViewportSize({width:1440,height:960});
  await start(page,true);
  const ops:string[]=[];
  page.on('request',r=>{if(r.method()==='POST'&&r.url().includes('/engineering/a08/workflows'))ops.push(r.url());});
  await cmd(page,'clear').click();await expect(cmd(page,'create')).toBeDisabled();
  for(const key of ['G01-count','G01-amount','G06-amount']) await cmd(page,'scope-'+key).check();
  await expect(page.getByText('2 组 · 3 项',{exact:true})).toBeVisible();
  await cmd(page,'create-check').focus();await page.keyboard.press('Space');
  await expect(cmd(page,'create-check')).toBeChecked();
  await page.keyboard.press('Tab');await expect(cmd(page,'create')).toBeFocused();await page.keyboard.press('Enter');
  await expect(cmd(page,'progress')).toContainText('0 / 3');
  const workflowId=id(page);
  const startState=await load(request,workflowId);
  expect(startState.state).toBe('waiting-authorization');
  expect(startState.selection).toEqual([{group:1,metrics:['count','amount']},{group:6,metrics:['amount']}]);
  expect(ops).toHaveLength(1);
  await expect(cmd(page,'group-2')).toContainText('未选择');
  await expect(cmd(page,'advance')).toHaveCount(0);
  await expect(cmd(page,'authorize')).toBeDisabled();
  await cmd(page,'authorize-check').check();
  const approvedRange=await command(page,'authorize');
  expect(approvedRange.next).toMatchObject({action:'prepare',group:1});
  expect(approvedRange.scans).toBe(0);
  expect((await command(page,'advance')).next).toMatchObject({action:'approve',group:1});
  await expect(cmd(page,'advance')).toHaveCount(0);
  expect((await confirmStage(page)).scans).toBe(0);
  const first=await command(page,'advance');
  expect(first.passed).toBe(2);expect(first.scans).toBe(1);
  const firstReceipt=select(first,1).attempts[0]?.metrics[1]?.receipt;
  expect(firstReceipt?.result.value).toBe('50051000');
  const g6prepared=await command(page,'advance');
  expect(g6prepared.next?.checkpoint).toMatch(/^[a-f0-9]{64}$/);
  await confirmStage(page);
  const halt=await command(page,'pause');
  expect(halt.state).toBe('paused');
  expect(halt.scans).toBe(1);
  const oldPosts=ops.length;
  await page.reload();await expect(cmd(page,'continue')).toBeEnabled();
  expect(ops.length).toBe(oldPosts);
  await shot(page,page.getByRole('heading',{name:/2 组 · 3 项/}),'paused-desktop');
  await cmd(page,'revoke').click();
  await expect(cmd(page,'revoke-confirm')).toBeDisabled();
  await cmd(page,'revoke-check').check();
  const revoked=await command(page,'revoke',cmd(page,'revoke-confirm'));
  expect(revoked.authority).toBe('revoked');
  await expect(cmd(page,'continue')).toHaveCount(0);
  await cmd(page,'authorize-check').check();
  const renewed=await command(page,'authorize');
  expect(renewed.next).toMatchObject({action:'approve',group:6});
  expect(renewed.next?.checkpoint).not.toBe(g6prepared.next?.checkpoint);
  expect(renewed.scans).toBe(1);
  await confirmStage(page);
  const final=await command(page,'advance');
  expect(final.state).toBe('completed');expect(final.passed).toBe(3);expect(final.scans).toBe(2);
  expect(select(final,6).attempts[0]?.metrics[0]?.receipt?.result.value).toBe('50056000');
  expect(select(final,1).attempts[0]?.metrics[1]?.receipt?.receiptHash).toBe(firstReceipt!.receiptHash);
  const packed=await download(page,cmd(page,'evidence')),r=await request.get(root+'/'+workflowId+'/evidence/download');
  expect(hash(packed)).toBe(r.headers()['x-content-sha256']);
  const proof=JSON.parse(packed.toString()) as A08WorkflowEvidence;
  expect(proof.totals).toEqual({expectedCount:1000,expectedAmountFen:'100107000',currentCount:1000,currentAmountFen:'100107000',independentPass:true});
  expect(proof.timeline.every((event,i)=>event.previousHash===(proof.timeline[i-1]?.eventHash??proof.workflow.scopeHash))).toBeTruthy();
  expect(proof.timeline.at(-1)?.eventHash).toBe(proof.workflow.headHash);
});

test('A08 固定工作流 390px · 变更签认拦截，只重跑重新确认的 G04，原回执与其它组不变',async({page,request})=>{
  test.setTimeout(60_000);
  await page.setViewportSize({width:390,height:860});
  const w=await buildViaHttp(request,[{group:1,metrics:['count']},{group:4,metrics:['amount']},{group:6,metrics:['count']}],true);
  expect(w.passed).toBe(3);
  const snapshot=w.groups.map(g=>g.attempts[0]?.metrics[0]?.receipt?.receiptHash);
  await page.goto(view+'?run='+w.id);await expect(cmd(page,'progress')).toContainText('3 / 3');
  await reSign(request,w,4,'万元');
  await cmd(page,'refresh').click();
  await expect(cmd(page,'group-4')).toContainText('依赖阻断');
  await expect(cmd(page,'group-4')).toContainText('旧回执');
  await expect(cmd(page,'rebind-G04')).toHaveCount(0);
  await expect(cmd(page,'group-1')).toContainText('依赖有效');
  await expect(cmd(page,'group-6')).toContainText('依赖有效');
  await cmd(page,'group-4').getByRole('button',{name:'查看 G04 依赖和回执'}).click();
  await expect(cmd(page,'group-proof')).toContainText(snapshot[1]!);
  await expect(cmd(page,'group-proof')).toContainText('仅解释当时结果');
  await shot(page,cmd(page,'group-proof'),'historical-390');
  await page.getByRole('button',{name:'返回工作流'}).click();

  await reSign(request,w,4,'元');
  await reSign(request,w,6,'元');
  await cmd(page,'refresh').click();
  await expect(cmd(page,'group-4')).toContainText('结果需重跑');
  await expect(cmd(page,'group-6')).toContainText('结果需重跑');
  await expect(cmd(page,'progress')).toContainText('1 / 3');
  const before=await audit(request,w.id);
  await cmd(page,'rebind-G04').check();await cmd(page,'rebind-preview').click();
  const preview=cmd(page,'rebind-summary');
  await expect(preview).toContainText('范围：G04');
  await expect(preview).not.toContainText('G06');
  await expect(preview).toContainText('可建立新尝试');
  await expect(cmd(page,'rebind')).toBeDisabled();
  expect((await audit(request,w.id)).timeline).toEqual(before.timeline);
  await shot(page,preview,'rebind-390');
  await cmd(page,'rebind-check').check();
  const rebound=await command(page,'rebind');
  expect(rebound.scans).toBe(3);
  expect(rebound.next).toMatchObject({action:'approve',group:4,metrics:['amount']});
  expect(select(rebound,4).attempts).toHaveLength(2);
  expect(select(rebound,6).attempts).toHaveLength(1);
  expect(select(rebound,4).attempts[0]?.metrics[0]?.receipt?.receiptHash).toBe(snapshot[1]);
  await expect(cmd(page,'advance')).toHaveCount(0);
  await confirmStage(page);
  const judged=await command(page,'advance');
  expect(judged.state).toBe('completed-with-issues');
  expect(judged.scans).toBe(4);expect(judged.passed).toBe(2);
  expect(select(judged,4).attempts[1]?.metrics[0]?.receipt?.result.value).toBe('50054000');
  expect(select(judged,4).attempts[1]?.metrics[0]?.receipt?.receiptHash).not.toBe(snapshot[1]);
  expect(select(judged,1).attempts[0]?.metrics[0]?.receipt?.receiptHash).toBe(snapshot[0]);
  expect(select(judged,6).attempts[0]?.metrics[0]?.receipt?.receiptHash).toBe(snapshot[2]);
  await expect(cmd(page,'group-4')).toContainText('依赖有效');
  await expect(cmd(page,'group-6')).toContainText('旧回执');
  await shot(page,cmd(page,'group-4'),'reconciled-390');
});
test('A08 固定工作流 · 丢回复后只读保存状态，不重复准备或越过人工审批',async({page,request})=>{
  const w=await buildViaHttp(request,[{group:2,metrics:['count']}]);
  await page.goto(view+'?run='+w.id);
  const calls:number[]=[];
  await page.route('**/engineering/a08/workflows/'+w.id+'/advance',async route=>{
    const did=await route.fetch();
    calls.push(did.status());
    await route.abort('failed');
  },{times:1});
  await cmd(page,'advance').click();
  await expect(page.getByText('已读到更新的保存状态。没有重发命令，请按最新范围继续。')).toBeVisible();
  await expect(cmd(page,'approve')).toBeDisabled();
  expect(calls).toEqual([200]);
  const completed=await audit(request,w.id);
  expect(completed.workflow.next).toMatchObject({action:'approve',group:2});
  expect(completed.workflow.scans).toBe(0);
  expect(completed.timeline.filter(e=>e.group===2&&e.kind==='prepared')).toHaveLength(1);
  await page.reload();await expect(cmd(page,'approve')).toBeDisabled();
  expect((await audit(request,w.id)).timeline).toEqual(completed.timeline);
});

const dg=(p:Page,name:string)=>p.getByTestId('graph-'+name);
const linkPair=async(p:Page,from:number,to:number)=>{
  await dg(p,'from').selectOption(String(from));await dg(p,'to').selectOption(String(to));await dg(p,'add').click();
};
async function openGraph(p:Page,entry=false){
  await start(p,entry);
  await cmd(p,'clear').click();
  await dg(p,'enable').check();
  await expect(cmd(p,'create-check')).toBeDisabled();
  for(const g of [1,2,3,4])for(const m of ['count','amount'])await cmd(p,'scope-G0'+g+'-'+m).check();
}
async function sealGraph(p:Page){
  await cmd(p,'create-check').check();
  await p.keyboard.press('Tab');await expect(cmd(p,'create')).toBeFocused();
  const sent=p.waitForResponse(r=>r.request().method()==='POST'&&r.url().endsWith(root+'/linked'));
  await p.keyboard.press('Enter');
  const resp=await sent;expect(resp.status()).toBe(201);
  const w=(await resp.json()).data.workflow as A08Workflow;
  await expect(dg(p,'frozen')).toBeVisible();
  expect(w.authority).toBe('revoked');expect(w.scans).toBe(0);expect(w.next).toBeNull();
  return w;
}
test('A08 受控连线：键盘编辑、重复和闭环阻断，菱形连线逐个放行，复制不带权限',async({page,request})=>{
  test.setTimeout(60_000);
  await page.setViewportSize({width:1440,height:960});
  await openGraph(page,true);
  await expect(cmd(page,'create')).toBeDisabled();
  await linkPair(page,4,2);await linkPair(page,4,2);
  await expect(page.getByText('这条连线已存在。')).toBeVisible();
  await linkPair(page,4,3);await linkPair(page,3,1);await linkPair(page,2,1);
  await cmd(page,'create-check').check();
  await linkPair(page,1,4);await expect(page.getByText(/这条连线会形成循环/)).toBeVisible();
  await expect(cmd(page,'create-check')).not.toBeChecked();
  await expect(dg(page,'order')).toContainText('G04 → G02 → G03 → G01');
  await shot(page,dg(page,'editor'),'graph-cycle-1440');
  await cmd(page,'create-check').check();
  await dg(page,'remove-4-3').click();await expect(dg(page,'from')).toBeFocused();
  await expect(cmd(page,'create-check')).not.toBeChecked();
  await linkPair(page,4,3);
  await shot(page,dg(page,'editor'),'graph-editor-1440');
  const first=await sealGraph(page);
  expect(first.graph?.order).toEqual([4,2,3,1]);
  await cmd(page,'authorize-check').check();let w=await command(page,'authorize');
  await expect(dg(page,'hold-1')).toContainText('G02、G03');
  for(const k of [4,2,3,1]){
    expect(w.next?.group).toBe(k);
    await command(page,'advance');await confirmStage(page);w=await command(page,'advance');
    if(k===2){
      const paused=await command(page,'pause');await page.reload();
      await expect(cmd(page,'continue')).toBeEnabled();
      expect(await load(request,w.id)).toEqual(paused);
      w=await command(page,'continue');
      await expect(dg(page,'hold-1')).toContainText('G01 等待 G03');
      await shot(page,dg(page,'frozen'),'graph-runtime-1440');
    }
  }
  await expect(cmd(page,'progress')).toContainText('8 / 8');
  const proof=JSON.parse((await download(page,cmd(page,'evidence'))).toString()) as A08WorkflowEvidence;
  expect(proof.workflow.graph).toEqual(first.graph);expect(proof.totals.currentAmountFen).toBe('200210000');
  expect(proof.timeline.filter(s=>s.kind==='verified').map(e=>e.group)).toEqual([4,2,3,1]);
  await dg(page,'fork').click();
  await expect(dg(page,'order')).toContainText('G04 → G02 → G03 → G01');
  await expect(cmd(page,'create-check')).not.toBeChecked();
  await dg(page,'remove-2-1').click();
  const copy=await sealGraph(page);
  expect(copy.id).not.toBe(first.id);expect(copy.scopeHash).not.toBe(first.scopeHash);
  expect(copy.graph?.links).toHaveLength(3);
  expect((await audit(request,first.id)).workflow).toEqual(w);
});
test('A08 受控连线：窄屏与空选择；上游停用只挂起下游，不夸报已通过',async({page,request})=>{
  test.setTimeout(60_000);
  await page.setViewportSize({width:390,height:860});
  await openGraph(page);
  await dg(page,'example').click();
  await cmd(page,'scope-G02-count').uncheck();await cmd(page,'scope-G02-amount').uncheck();
  await expect(dg(page,'remove-2-1')).toHaveCount(0);
  await expect(dg(page,'remove-4-2')).toHaveCount(0);
  await dg(page,'reset').click();await expect(cmd(page,'create-check')).toBeDisabled();
  await cmd(page,'scope-G02-count').check();await cmd(page,'scope-G02-amount').check();
  await dg(page,'example').click();
  for(const width of [320,720,390]){
    await page.setViewportSize({width,height:860});
    await shot(page,dg(page,'editor'),'graph-editor-'+width);
    const canvas=dg(page,'view').getByRole('region');
    expect(await canvas.evaluate(el=>el.scrollWidth<=el.clientWidth)).toBe(true);
  }
  const first=await sealGraph(page);
  let w=await action(request,first,'authorize');
  while(w.next)w=await action(request,w,w.next.action==='approve'?'approve':'advance',{checkpoint:w.next.checkpoint});
  expect(w.passed).toBe(8);
  await reSign(request,w,2,'万元');
  await cmd(page,'refresh').click();await expect(dg(page,'hold-1')).toContainText('G01 等待 G02');
  await expect(cmd(page,'progress')).toContainText('4 / 8');
  await expect(cmd(page,'group-1')).toContainText('旧回执');
  await expect(cmd(page,'group-1')).toContainText('等待上游');
  await expect(cmd(page,'group-3')).not.toContainText('旧回执');
  await shot(page,dg(page,'frozen'),'graph-hold-390');
  const proof=await audit(request,w.id);
  expect(proof.totals.currentCount).toBe(2000);expect(proof.totals.independentPass).toBe(false);
  expect(proof.workflow.scans).toBe(4);
});
