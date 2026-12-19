const el=id=>document.getElementById(id);
const esc=x=>String(x??'').replace(/[&<>"']/g,k=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[k]));
const icons={
 grid:'M3 3h7v7H3z M14 3h7v7h-7z M3 14h7v7H3z M14 14h7v7h-7z',
 book:'M3 4h7l2 2 2-2h7v15h-7l-2 2-2-2H3z M12 6v15',
 link:'M3 3h6v6H3z M15 15h6v6h-6z M6 9v9h9 M15 3h6v6h-6z M9 6h6',
 table:'M3 4h18v16H3z M3 10h18 M10 10v10 M3 15h18',
 clock:'M3 11a9 9 0 1 1 2 7 M3 5v6h6 M12 7v5l4 3',
 arrow:'M4 12h16m-6-6 6 6-6 6',
 export:'M12 3v12m-5-5 5 5 5-5 M4 15v5h16v-5',
 import:'M12 16V4m-5 5 5-5 5 5 M4 15v5h16v-5',
 star:'M10 3Q9 11 2 12Q9 13 10 21Q11 13 18 12Q11 11 10 3 M19 2v6 M16 5h6',
 code:'M8 6l-6 6 6 6 M16 6l6 6-6 6 M14 3l-4 18',
 sun:'M12 2v2 M12 20v2 M2 12h2 M20 12h2 M5 5l1.5 1.5 M17.5 17.5 19 19 M5 19l1.5-1.5 M17.5 6.5 19 5 M17 12a5 5 0 1 1-10 0 5 5 0 0 1 10 0',
 moon:'M20 15A9 9 0 0 1 9 3a9 9 0 1 0 11 12',
 ok:'m5 12 5 5L20 6',warn:'M12 3 2 20h20L12 3 M12 9v4 M12 16v.2'
};
const icon=k=>`<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${icons[k]}"/></svg>`;
const btn=(a,t,k='',cls='')=>`<button class="${cls}" data-a="${a}">${k?icon(k):''}${t}</button>`;
const option=(v,t,current)=>`<option value="${esc(v)}" ${v===current?'selected':''}>${esc(t)}</option>`;
const table=(heads,rows,active=-1)=>`<div class="scroll"><table><thead><tr>${heads.map(h=>'<th>'+h+'</th>').join('')}</tr></thead><tbody>${rows.map((row,i)=>(i===active?'<tr class="is-current">':'<tr>')+row.map(c=>'<td>'+c+'</td>').join('')+'</tr>').join('')}</tbody></table></div>`;
const fmt=n=>{const v=BigInt(Math.abs(n));return (n<0?'−':'')+(v/100n).toLocaleString('en-US')+'.'+String(v%100n).padStart(2,'0')};
const online=import.meta.url.endsWith('/ledger.js') && ['127.0.0.1','localhost','[::1]'].includes(location.hostname)&&location.protocol==='http:';
let s,trial,review,focusIndex=0,token=0,busy=false,provider=null,timer,loadingTimer;
const dialog=document.querySelector('dialog');
const themeButton=document.querySelector('[data-a=theme]');
function theme(dark){
 document.documentElement.classList.toggle('dark',dark);
 themeButton.innerHTML=icon(dark?'sun':'moon');
 themeButton.title=dark?'切换到浅色主题':'切换到深色主题';
 themeButton.setAttribute('aria-pressed',String(dark));
}
function initNavigation(){
 el('nav').innerHTML='<label>工作区</label>'+btn('home','指标核对','grid')+btn('data','原始数据','table')+btn('sql','计算逻辑','code')+btn('history','版本记录','clock')+
 '<label>探索</label>'+btn('assistant','核对助手','star')+btn('learn','实训练习','book')+btn('restore','重载成果','link')+
 (online?'<a class="btn" href="/help.html#ledger" target="_blank" rel="noopener">'+icon('book')+'使用说明</a><a class="btn" href="/professional">'+icon('arrow')+'项目工作台</a>':'');
 for(const b of el('nav').querySelectorAll('button')){
  if(['home','learn','restore'].includes(b.dataset.a))continue;
  b.setAttribute('aria-haspopup','dialog'); b.setAttribute('aria-expanded','false');
 }
}
// Only the fold preference survives a reload. Results are checked afresh in run().
const gKey='dp-guide.v1:ledger';
let folded=false, sourceSeen=0, seenOwner='', blockedDemoSave=false, downloadStamp=null, restorePermit=null;
try {
 const pref=sessionStorage.getItem(gKey);
 folded=pref==='1'||(pref===null&&localStorage.getItem('datapilot.workspaceMode')==='professional');
}catch{}
const originalCase=()=>s.mode==='demo'&&JSON.stringify(s.input)===JSON.stringify({...samples(),month:s.input.month});
function caseGuide(row,expected){
 if(s.mode==='learn'&&!s.predicted)return '';
 const original=originalCase(), custom=s.mode==='imported', june=s.input.month===6;
 const finish=!!(original&&s.selection==='A'&&s.step==='done'&&s.fixed&&review?.passed&&row&&expected&&row.owner==='A'&&expected.owner==='A'&&row.count===2&&expected.count===2&&row.amount===15000&&row.amount===expected.amount&&row.paid===(june?5000:6000)&&row.paid===expected.paid);
 const ready=!!(trial&&review&&row&&expected);
 let step,title,why,evidence,next,action;
 if(!ready){
   step='待核实'; title=busy?'正在核对，先别选报表':'没有本次核对结果';
   why='只有试算和独立复算都返回，才有依据比较。';evidence='当前没有可核实的两组数字。';
   next=busy?'等待结果。':'检查本次输入或本地服务，然后重试。';
 }else if(custom){
   step='导入快照';title='这份数据的报表能交吗？';
   why='只比较本次选中主体和截止月，模板自带的数字不能作为答案。';
   evidence=`${s.selection} · ${period()}；试算合同 ${fmt(row.amount)} 元、到账 ${fmt(row.paid)} 元，逐合同复算 ${fmt(expected.amount)} 元、到账 ${fmt(expected.paid)} 元。`;
   next=review.diffs.includes(s.selection)?'查看差异合同的来源，再决定要不要预览修复。':'打开来源确认范围；需要给别人复核时，先导出再离开。';
 }else if(row.paid!==expected.paid || (s.fixed&&review.diffs.includes(s.selection))){
   step='待核实';title='这个主体的计算仍不一致';why='全体总额相同也不能证明每个主体都分对了。';
   evidence=s.selection+'：合同额试算 '+fmt(row.amount)+' / 复算 '+fmt(expected.amount)+' 元；到账试算 '+fmt(row.paid)+' / 复算 '+fmt(expected.paid)+' 元。';next='检查主体、合同与到账的对应关系，可导出差异诊断；当前不是通过结果。';
 }else if(!original){
   step=s.mode==='learn'?'新情境':'已调整';title='改了金额或拆了流水，原结论还成立吗？';
   why='不同合同可能同额；判断合同看编号，判断收款看流水，不能凭金额相同就删一行。';
   evidence=`${s.selection}，${period()}：独立复算 ${expected.count} 份合同、${fmt(expected.amount)} 元，到账 ${fmt(expected.paid)} 元。旧示例的数字不是本次答案。`;
   next='选一份合同，核对相应流水；要从头练习前可以导出当前结果。';
 }else if(expected.amount===0){
   step='看分母';title='能算回款率吗？';why='回款率是到账额除以合同额，不能除以零。';
   evidence=`当前主体 ${s.selection} 的合同额为 ${fmt(expected.amount)} 元。`;next='读作“不适用”，不是 0%；切换主体查看其他合同。';
 }else if(finish){
   step='5/5';title='本期试算与独立复算相符';why='修正的是统计方式，不是银行实际收到的钱。';
   evidence=`${expected.count} 份合同共 ${fmt(row.amount)} 元，累计到账 ${fmt(row.paid)} 元，回款率 ${percent(row)}。`;
   next='给同事说明合同为何只算一次、哪两笔到账仍需保留。可导出本次练习，不能当作正式项目结论。';
 }else if(s.fixed){
   step='待核实';title='先核实当前结果';why='点击修复并不等于算对。';
   evidence='这次没有得到足以确认原教学结论的状态。';next='回看当前主体、期间和来源行。';
 }else if(sourceSeen===s.revision&&seenOwner===s.selection){
   step='4/5';title='该改的是算法，还是收款记录？';
   why='一份合同可以收到多笔款，每笔真实到账都要留下。';evidence='你刚打开了同一合同及其多笔流水的来源。';
   next='预览两种算法的合同额；确认前不改计算，确认后回看到账是否保持不变。';
   action=btn('previewGuide','预览两种算法','','link');
 }else{
   step='从这里开始';title='月底交回款报表，哪份报表能用？';
   why='两份报表的到账额相同，但不能据此认定合同总额正确。';
   evidence=`你在看企业 ${s.selection}、${period()}：对照合同编号、合同额和同一合同下的流水编号。`;
   next='打开一份有差异的合同，看看它签了几次、钱又到了几次。';
   action=btn('inspectGuide','查看这份合同与到账的关系','','link');
 }
 const label=custom?'我的三表快照':s.mode==='learn'?'迁移练习':'看懂算错的账';
 const helper=online?'<a href="/help.html#ledger" target="_blank" rel="noopener">查看全部步骤 ↗</a>':'';
 return '<section class="case-guide" id="case-guide" aria-label="'+label+'" data-complete="'+finish+'">'+
   '<div class="between"><strong>'+label+' · '+step+'</strong><button class="link" data-a="toggleGuide" aria-controls="case-body" aria-expanded="'+(!folded)+'">'+(folded?'展开引导':'收起引导')+'</button></div>'+
   '<div id="case-body"'+(folded?' hidden':'')+'><h2>'+esc(title)+'</h2><p>'+esc(why)+'</p><p><b>依据：</b>'+esc(evidence)+'</p><p><b>下一步：</b>'+esc(next)+'</p><div class="row">'+(action||'')+helper+btn('skipGuide','跳过说明','','link')+'</div></div>'+
   (custom?'<p class="case-notice">这是导入快照，不是教学案例或已发布结果。只保留在当前页，请先导出再离开。'+(online?'工作台与帮助会在新标签打开。':'')+'</p>':'')+'</section>';
}
function foldGuide(value){
 folded=value;
 try{sessionStorage.setItem(gKey,folded?'1':'0')}catch{}
 const b=document.querySelector('[data-a=toggleGuide]');
 b.setAttribute('aria-expanded',String(!value));b.textContent=folded?'展开引导':'收起引导';
 el('case-body').hidden=value;focusQuietly(b);
}
function setNavState(){
 const projectLink=el('nav').querySelector('a[href="/professional"]');
 if(projectLink){
  projectLink.target=s.mode==='imported'?'_blank':'_self';projectLink.rel='noopener';
  projectLink.title=s.mode==='imported'?'在新标签页打开，保留当前快照':'返回项目工作台';
 }
 const active=s.mode==='learn'?'learn':s.mode==='imported'?'import':'home';
 for(const b of el('nav').querySelectorAll('button')){
  if(b.dataset.a===active)b.setAttribute('aria-current','page');
  else b.removeAttribute('aria-current');
  b.disabled=busy||(!review&&['sql','history'].includes(b.dataset.a));
 }
 el('sectionName').textContent={home:'指标核对',learn:'实训练习',import:'三表核对'}[active];
}
function focusQuietly(node){node?.focus({preventScroll:true})}
function openStep(title){
 el('caption').textContent=title;
 const trigger=document.activeElement;
 if(!dialog.open){
  if(el('nav').contains(trigger)&&trigger.hasAttribute('aria-haspopup'))trigger.setAttribute('aria-expanded','true');
  dialog.showModal();
 }
 dialog.scrollTop=0;
 focusQuietly(el('question')||el('caption'));
}
const notify=t=>{el('toast').textContent=t;clearTimeout(timer);timer=setTimeout(()=>el('toast').textContent='',3800)};
function show(title,html){
 el('body').innerHTML=html+'<p id="error" role="alert" class="bad"></p>';
 openStep(title);
}
function fail(e){
 if(!dialog.open||!el('error'))return notify(e.message);
 el('error').textContent=e.message+(importState?' 本次导入未生效，原有结果不变。':'');
 el('error').scrollIntoView({block:'nearest'});
}
const close=()=>dialog.close();
dialog.addEventListener('close',()=>{
 if(dialog.open)return;
 pendingRestore=null;
 for(const b of el('nav').querySelectorAll('[aria-expanded="true"]'))b.setAttribute('aria-expanded','false');
 el('body').replaceChildren();
 importState=null;
});
async function api(path,data,headers={}){
 const r=await fetch('/api/v1/'+path,{method:data?'POST':'GET',headers:{'Content-Type':'application/json',...headers},body:data?JSON.stringify(data):undefined,signal:AbortSignal.timeout(22000)});
 const j=await r.json();
 if(!r.ok)throw Error(j.error?.message||j.message||'本地服务未返回结果');
 return j.data??j;
}
function save(){if(s.mode==='demo'&&blockedDemoSave)return;try{saveSession(localStorage,s)}catch{notify('浏览器未保存进度，请导出成果包')}}
function start(mode='demo',reset=false){
 let prior;
 if(mode==='demo'&&reset)blockedDemoSave=false;
 if(!reset)try{prior=resume(localStorage,mode,checkLedger)}catch{if(mode==='demo')blockedDemoSave=true}
 s=prior||createSession(mode==='learn'?exercise():samples(),mode);
 if(!s.input.subjects.includes(s.selection))s.selection=s.input.subjects[0];
 focusIndex=0;sourceSeen=0;
 return run();
}
async function run(){
 close();
 const active=document.activeElement;
 const filterId=['month','owner','contract'].includes(active.id)?active.id:'';
 const mainWasActive=el('main').contains(active);
 const op=++token;
 clearTimeout(loadingTimer);
 busy=true;trial=null;review=null;
 if(el('case-guide'))el('case-guide').dataset.complete='false';
 resetDetails();
 const d=s.input;
 if(s.mode==='learn'&&!s.predicted){
   busy=false;el('main').inert=false;save();render();el('main').removeAttribute('aria-busy');focusQuietly(el('guess'));return;
 }
 const interrupted=s.step==='interrupted';
 s.step='running';save();
 el('main').setAttribute('aria-busy','true');
 // Avoid a one-frame empty page on quick SQLite replies. Inert keeps old controls out of reach.
 if(online){
  el('main').inert=true;
  if(!el('main').childElementCount)render();
  else {
   setNavState();
   loadingTimer=setTimeout(()=>{
    if(op===token&&busy){el('summary').textContent='正在核对';render()}
   },180);
  }
 }
 try{
   checkLedger(d);
   const result=online?await api('ledger/run',{input:d,fixed:s.fixed}):{rows:fileTrial(d,s.fixed),id:crypto.randomUUID()};
   if(op!==token)return;
   trial=result;review=reconcileLedger(d,result.rows);
   if(result.review&&result.review.passed!==review.passed)throw Error('本地和服务端核对结果不一致');
   s.step='done';save();
   if(interrupted)notify('上次中断，已从输入快照重新计算');
 }catch(e){
   if(op!==token)return;
   s.step='failed';trial=null;review=null;save();notify(e.message);
 }finally{
  if(op===token){
   const restoreFocus=document.activeElement===active||document.activeElement===document.body;
   clearTimeout(loadingTimer);
   busy=false;el('main').inert=false;
   if(trial)subjectPage=Math.max(0,Math.floor(trial.rows.findIndex(r=>r.owner===s.selection)/pageSize));
   render();el('main').removeAttribute('aria-busy');
   if(restoreFocus&&(filterId||mainWasActive))focusQuietly(el(filterId)||el('main'));
   el('summary').textContent=review?period()+'，'+(review.passed?'全部主体核对通过':review.diffs.length+' 个主体存在差异'):'核对失败，请检查输入或重试';
  }
 }
}
function change(fn,fixed,label){
 const d=structuredClone(s.input);fn(d);checkLedger(d);
 advance(s,d,fixed,label);focusIndex=0;return run();
}
const selected=()=>review.contributions.filter(c=>c.owner===s.selection);
const period=()=> '2026 年 '+s.input.month+' 月末';
function render(){
 el('engine').textContent=online?'本地 SQLite':'离线浏览器计算';
 const custom=s.mode==='imported', split=s.input.payments.some(p=>p.id==='P02a');
 setNavState();
 const title=s.mode==='learn'?'科研资助到账核对':'合同回款核对';
 const head=`<div class="title"><div><div class="row"><h1>${title}</h1><span class="tag">${custom?'导入快照':'合成教学案例'}</span></div>
 <p>${esc(s.input.decision)}　·　版本 ${Number(s.revision)}</p></div>
 <div class="row"><select id="owner" aria-label="主体" ${trial?'':'disabled'}>${s.input.subjects.map(v=>option(v,(s.mode==='demo'?'企业 ':'')+v,s.selection)).join('')}</select>
 <select id="month" aria-label="统计截止月">${[6,7].map(m=>option(m,'2026 年 '+m+' 月末',s.input.month)).join('')}</select>${trial&&review?btn('save','导出','export'):''}</div></div>`;
 const main=el('main');
 if(s.mode==='learn'&&!s.predicted){
  main.innerHTML=head+`<article class="panel exercise"><h2>两份资助协议，三笔到账</h2><p class="sub">科研组 X 签订 80 元、120 元两份协议。第一份分两笔到账 15 元和 25 元。第三笔属于科研组 Y。按流水直接关联后，X 组的协议总额会显示多少元？</p>
  <input id="guess" type="number" aria-label="预计金额" placeholder="请输入预测值"> ${btn('guess','提交预测','','primary')}<p class="sub">${btn('data','先看原始数据','table','link')}</p></article>`;return;
 }
 if(!trial||!review){main.innerHTML=head+caseGuide()+'<section class="panel">'+(busy?'正在核对输入与合同…':'本次未生成结果。请检查本地服务或输入。 '+btn('retry','重试'))+'</section>';return}
 const row=trial.rows.find(m=>m.owner===s.selection),expected=review.expected.find(m=>m.owner===s.selection);
 const delta=row.amount-expected.amount, mismatch=review.diffs.includes(s.selection);
 const metric=(title,v,detail,style)=>`<div class="metric"><span>${title}</span><b class="${style}"><strong>¥</strong>${fmt(v)}</b><span class="minor">${detail}</span></div>`;
 const cs=selected();const c=cs[focusIndex]||cs[0];
 const times=c?(s.fixed?1:Math.max(1,c.receipts.length)):0;
 let diagram='<p class="sub">当前主体在统计期间没有有效合同。</p>';
 if(c){
   const size=Math.max(1,c.receipts.length),h=Math.min(233,size*67);
   const curve=right=>`<svg viewBox="0 0 100 ${h}" preserveAspectRatio="none" aria-hidden="true">${Array.from({length:Math.min(size,4)},(_,i)=>{
     const y=(i+.5)*h/Math.min(size,4);
     return `<path d="M0 ${right?y:h/2} C50 ${right?y:h/2} 50 ${right?h/2:y} 100 ${right?h/2:y}" stroke="${times>1&&right?'#d98560':'currentColor'}" fill="none" stroke-width="1.7" vector-effect="non-scaling-stroke"/>`}).join('')}</svg>`;
   const records=lineage(s.input,c,s.origins);
   diagram=`<div class="flow"><div class="columns"><span>合同原值</span><span></span><span>到账流水</span><span></span><span>试算计入</span></div>
   <div class="diagram"><button class="node focus" data-a="source"><span>${esc(c.id)}</span>¥${fmt(c.amount)}</button>${curve(false)}
   <div class="stack">${records.receipts.slice(0,4).map(r=>`<button data-a="source" class="node"><span>${esc(r.id)}</span>¥${fmt(cents(r.payment.amount,s.input.unit))}</button>`).join('')||'<div class="node">无到账</div>'}</div>${curve(true)}
   <button data-a="source" class="node ${times>1?'warn':'focus'}"><span>计入 ${times} 次</span>¥${fmt(c.amount*times)}</button></div></div>
   <div class="between muted"><span>${c.receipts.length} 笔流水${size>4?'（仅展示前 4 笔）':''} · ${s.fixed?'先汇总，再关联':'直接关联明细'}</span>${btn('source','查看来源行 →','','link')}</div>`;
 }
 const compare=(t,x,y)=>`<div><span class="muted">${t}</span><b>${x}</b><b class="good">${y}</b></div>`;
 const canRepair=!s.fixed&&trial.rows.every((r,i)=>r.paid===review.expected[i]?.paid);
 const note=mismatch?(!s.fixed && row.paid===expected.paid && cs.some(x=>x.receipts.length>1)&&row.amount!==expected.amount?'当前合同与多笔到账关联后，合同额可能被重复累计。请打开来源核实；不要删除真实流水。':'当前主体的结果与独立复算不符，请检查合同、流水和对应主体。'):review.passed?'全部主体的合同份数、合同额和到账额一致。核对只适用于当前输入与统计期间。':'当前主体一致，其他主体存在差异。';
 main.innerHTML=head+
 (s.mode==='learn'?`<div class="tip">你的预测为 ${esc(s.predicted)} 元。${s.predicted==='280'?'判断正确。':'请观察 S01 在关联后被计入几次。'} ${btn('hint','查看提示','','link')}</div><br>`:'')+
 caseGuide(row,expected)+`<section class="metrics">${metric('试算合同总额',row.amount,row.count+' 份 · '+(s.fixed?'汇总后关联':custom?'直接关联试算':'教学错例'),'')}${metric('独立复算总额',expected.amount,expected.count+' 份 · 逐合同核对','good')}${metric('合同额差异',delta,mismatch?btn('locate','定位差异 →','','link'):'当前主体一致',mismatch?'bad':'good')}</section>
 ${s.mode==='demo'&&blockedDemoSave?'<p class="case-notice">无法读取浏览器存档。当前只展示临时合成案例，不会覆盖原存档；请导出成果留存。</p>':''}

 <div class="twocol"><section class="panel"><div class="between"><h2>金额追溯</h2><div class="actions">${cs.length?`<select aria-label="追溯合同" id="contract">${cs.map((r,i)=>option(i,r.id,i===focusIndex?i:-1)).join('')}</select>`:''}${!custom&&s.mode==='demo'&&!split?btn('split','拆分一笔回款','link'):''}</div></div>
 ${diagram}</section>
 <section class="panel inset"><div class="between"><h2>核对结论</h2><span class="tag ${review.passed?'':'warn'}">${icon(review.passed?'ok':'warn')}${review.passed?'核对通过':'存在差异'}</span></div>
 <div class="compare">${compare('指标','试算','复算')}${compare('到账金额',fmt(row.paid),fmt(expected.paid))}${compare('回款率',percent(row),percent(expected))}</div>
 <p class="muted">${expected.amount===0?'分母为零，回款率不适用。':''}${note}</p>
 ${!review.passed?(canRepair?btn('repair','预览修复方案','arrow','primary'):btn('save','导出差异诊断','export','primary')):btn('save','导出核验成果','export','primary')}
 </section></div>
 <section class="panel"><div class="between"><h2>主体核对明细</h2><div class="actions">${btn('sql','查看计算逻辑','code')}${btn('data','原始数据','table')}${s.fixed?btn('wrong','重跑教学错例'):''}</div></div>
 ${trial.rows.length>pageSize?`<div class="between"><input type="search" id="subjectSearch" aria-label="查找主体" placeholder="查找主体编号" maxlength="100" value="${esc(subjectQuery)}"><label><input type="checkbox" id="diffOnly" ${diffOnly?'checked':''}> 只看差异</label></div>`:''}
 <div id="subjectRows"></div></section><section class="panel template-brief" aria-label="合同回款模板详情"><div><h2>合同回款模板</h2><p class="muted">自带示例不需要文件或项目。只有换成自己的回款资料，才需要主体、合同和流水三张表；单表检查在完整工作台。</p></div>${btn('import','用自己的三张表核对回款','import')}</section><p class="footnote">按上海时间统计 2026 年初至 ${s.input.month} 月末 · ${review.excluded.length} 条排除记录　${btn('data','查看依据','','link')}　${s.pending?btn('assistant','继续待确认操作','','link'):''}</p>`;
 renderDetails();
}
// Keep large imports responsive; the source index is stable through filtering and paging.
const pageSize=40;
let subjectPage=0,subjectQuery='',diffOnly=false;
function resetDetails(){subjectPage=0;subjectQuery='';diffOnly=false}
function renderDetails(){
 const out=el('subjectRows');
 if(!out||!trial||!review)return;
 const diffs=new Set(review.diffs), needle=subjectQuery.trim().toLowerCase();
 const indexes=[];
 let current=-1;
 trial.rows.forEach((r,i)=>{
  if(diffOnly&&!diffs.has(r.owner)||needle&&!r.owner.toLowerCase().includes(needle))return;
  if(r.owner===s.selection)current=indexes.length;
  indexes.push(i);
 });
 const last=Math.max(0,Math.ceil(indexes.length/pageSize)-1);
 subjectPage=Math.max(0,Math.min(last,subjectPage));
 const first=subjectPage*pageSize;
 const rows=indexes.slice(first,first+pageSize).map(i=>{
  const r=trial.rows[i],m=review.expected[i],bad=diffs.has(r.owner);
  return [btn('select-'+i,esc(r.owner),'','link'),m.count,fmt(r.amount),fmt(m.amount),fmt(m.paid),percent(m),'<span class="tag '+(bad?'warn':'')+'">'+(bad?'有差异':'一致')+'</span>'];
 });
 out.innerHTML=(rows.length?table(['主体','合同数','试算金额（元）','复算金额（元）','到账（元）','复算回款率','状态'],rows,current-first):'<p class="sub">没有匹配的主体。'+btn('clearFilters','清除筛选','','link')+'</p>')+
 (trial.rows.length>pageSize?`<div class="between"><span class="muted" role="status">${indexes.length?'第 '+(first+1)+'–'+(first+rows.length)+' 条，':''}共 ${indexes.length} 个主体</span>
 <div class="actions"><button data-a="prevPage" ${subjectPage===0?'disabled':''}>上一页</button><button data-a="nextPage" ${subjectPage>=last?'disabled':''}>下一页</button></div></div>`:'');
}
function selectSubject(owner,fromRow=false){
 const scroll=el('subjectRows')?.querySelector('.scroll');
 const top=scroll?.scrollTop||0, left=scroll?.scrollLeft||0;
 if(!fromRow){
  resetDetails();
  subjectPage=Math.floor(trial.rows.findIndex(r=>r.owner===owner)/pageSize);
 }
 s.selection=owner;focusIndex=0;save();render();
 const row=el('subjectRows').querySelector('.is-current button');
 if(fromRow){
  const next=el('subjectRows').querySelector('.scroll');
  if(next){next.scrollTop=top;next.scrollLeft=left}
  focusQuietly(row||el('owner'));
  // Touch and pointer users need to see the changed totals above a long list.
  if(!row?.matches(':focus-visible'))document.querySelector('.metrics').scrollIntoView({block:'nearest'});
 }else focusQuietly(el('owner'));
 el('summary').textContent='当前主体 '+owner+'，'+(review.diffs.includes(owner)?'存在差异':'核对一致');
}

const names=['主体','合同','流水'];
const keys=[{id:'主体编号'},{id:'合同编号',owner:'主体编号',amount:'合同额',date:'生效日期',revoked:'撤销日期'},{id:'流水编号',contract:'合同编号',amount:'到账金额',date:'到账日期'}];
let importState=null;
const currentImport=(state,id)=>state===importState&&state.request===id&&dialog.open;
function importStep(step){
 for(const id of ['inputStep','fieldStep','sampleStep'])el(id).hidden=id!==step;
 el('error').textContent='';
 openStep({inputStep:'用自己的三张表核对回款 · 1 / 2',fieldStep:'映射与口径 · 2 / 2',sampleStep:'示例数据'}[step]);
}
function mapping(){
 importState={request:0,source:'files',assets:[],tables:null};
 show('用自己的三张表核对回款 · 1 / 2',`<div id="inputStep">
 <p class="tip">这是专门核对合同与回款的模板，不是单表体检。主体表说明统计谁，合同表说明每份合同应收多少，流水表说明实际何时收到哪一笔。</p><p class="muted">按角色选择三份 UTF-8 CSV，每份不超过 1.5 MB，每表最多 5,000 行。${online?'也可使用同一项目中的 CSV / XLSX 资产。':'文件仅在本页内存中处理。'}</p>
 ${online?'<div class="row" id="sourcePicker">'+btn('projects','选择工作台项目','grid')+'</div><div id="projectSource" hidden><div id="projects"></div><div id="assetList"></div></div>':''}
 <div id="files">${names.map((n,i)=>`<label for="file${i}">${i+1}. ${n}表</label><input type="file" id="file${i}" accept=".csv">`).join('')}</div>
 <div class="row">${btn('map','下一步 · 映射字段','','primary')}${btn('template','下载示例 CSV')}</div></div>
 <div id="fieldStep" hidden></div><div id="sampleStep" hidden><p>分别下载三个 UTF-8 文件。示例单位为元。</p>
 <div class="row">${names.map((n,i)=>btn('csv'+i,n+'.csv','export')).join('')}</div>
 <div class="row">${btn('backToInput','返回选表')}</div></div>`);
}
function switchSource(source){
 const state=importState;
 state.request++;state.source=source;state.tables=null;state.assets=[];
 el('projectSource').hidden=source==='files';el('files').hidden=source!=='files';
 el('assetList').replaceChildren();el('projects').replaceChildren();el('error').textContent='';
 el('sourcePicker').innerHTML=source==='files'?btn('projects','选择工作台项目','grid'):btn('useFiles','改用本地 CSV','import');
 el('inputStep').querySelector('[data-a="map"]').disabled=source!=='files';
}
async function pickProject(){
 switchSource('project');
 const state=importState, id=state.request;
 el('projects').innerHTML='<p class="sub" role="status">正在读取工作台项目…</p>';
 try{
  const p=await api('projects?limit=100');
  if(!currentImport(state,id))return;
  el('projects').innerHTML=p.items.length?
   '<label for="project">当前项目</label><select id="project">'+option('','请选择','')+p.items.map(x=>option(x.id,x.name)).join('')+'</select>':
   '<p class="sub">还没有可用项目，请改用本地 CSV。</p>';
  focusQuietly(el('project'));
 }catch(e){
  if(!currentImport(state,id))return;
  el('projects').innerHTML=btn('projects','重新读取项目');fail(e);
 }
}
async function pickAssets(project){
 const state=importState, id=++state.request;
 state.assets=[];state.tables=null;
 el('inputStep').querySelector('[data-a="map"]').disabled=true;
 el('error').textContent='';
 el('assetList').innerHTML=project?'<p class="sub" role="status">正在读取项目资产…</p>':'';
 if(!project)return;
 try{
  const response=await api('projects/'+project+'/assets?limit=100');
  if(!currentImport(state,id))return;
  state.assets=response.items.filter(a=>a.activeVersionId);
  if(!state.assets.length){el('assetList').innerHTML='<p class="sub">当前项目还没有可用的资产版本。请选择其他项目，或改用 CSV。</p>';return}
  el('assetList').innerHTML=names.map((n,i)=>`<label for="asset${i}">${i+1}. ${n}表</label><select id="asset${i}">${option(-1,'请按表的用途选择',-1)}${state.assets.map((a,j)=>option(j,a.name,-1)).join('')}</select>`).join('');
  el('inputStep').querySelector('[data-a="map"]').disabled=false;
 }catch(e){
  if(!currentImport(state,id))return;
  el('assetList').replaceChildren();el('project').value='';fail(e);
 }
}
function fieldChoices(table,i){
 return Object.entries(keys[i]).map(([k,title])=>{
   const matched=table.headings.map((h,b)=>h===k||h===title?b:-1).filter(b=>b>=0);
   const optionalAmbiguous=k==='revoked'&&matched.length>1;
   const chosen=matched.length===1?matched[0]:optionalAmbiguous?-2:-1;
   const id='f'+i+k;
   const reason=matched.length===1?'仅此列与字段同名，仍须核对样本。':matched.length>1?'有多个同名候选，必须按列号和样本辨认。':k==='revoked'?'未找到同名列。没有撤销日期时可留空。':'无同名表头，不能根据位置猜测。请手动选择。';
   return `<div class="field-pick"><label for="${id}">${title}${k==='revoked'?'（可选）':''}</label><select data-map="${i}" id="${id}" aria-describedby="${id}-note ${id}-sample">${(optionalAmbiguous?option(-2,'— 请选择来源或明确不使用 —',chosen)+option(-1,'已核实：本次不使用撤销日期列',chosen):option(-1,'— 未选择 —',chosen))}${table.headings.map((h,b)=>option(b,'第 '+(b+1)+' 列 · '+(h||'无表头'),chosen)).join('')}</select><small id="${id}-note">${reason}</small><small id="${id}-sample" class="field-sample"></small></div>`;
 }).join('');
}
function updateFieldSample(picker){
 const i=Number(picker.dataset.map), col=Number(picker.value), t=importState.tables[i], out=el(picker.id+'-sample');
 if(!out)return;
 if(col<0){out.textContent='尚未选择来源列';return;}
 const samples=t.rows.slice(0,2).map((r,j)=>(t.lines?.[j]??('第 '+(j+2)+' 行'))+'：'+(r[col]===''?'（空）':String(r[col]??'（缺列）')).slice(0,48));
 out.textContent='原始样本 · '+(samples.length?samples.join('；'):'此表没有数据行，只能按表头核实');
}
function confirmMapping(){
 const tables=importState.tables;
 const must=(node,msg)=>{node.focus();throw Error(msg)};
 for(const [i,t] of tables.entries()){
   const picks=new Set();
   for(const [k,title] of Object.entries(keys[i])){
     const p=el('f'+i+k),col=Number(p.value);
     if(col<0){if(k!=='revoked'||col===-2)must(p,'请核实'+names[i]+'表的「'+title+'」来源列');continue;}
     if(picks.has(col))must(p,names[i]+'表的多个字段指向同一列，请核实原始样本。');
     picks.add(col);
   }
 }
 if(!el('unit').value)must(el('unit'),'请选择统一金额单位；单位不同请先核实，不能混用');
 if(!el('importPeriod').value)must(el('importPeriod'),'请选择本次核对的统计截止月，不沿用教学示例');
 if(!el('decision').value.trim())must(el('decision'),'请填写口径来源和选择理由');
 if(!el('confirmMap').checked)must(el('confirmMap'),'请先核对编号、金额、日期的来源列、样本、单位和期间，再明确确认。');
 tables.forEach((t,i)=>t.keys=Object.fromEntries(Object.keys(keys[i]).map(k=>[k,Number(el('f'+i+k).value)])));
 const data=mappedLedger(tables,el('unit').value,el('decision').value);
 data.month=Number(el('importPeriod').value);checkLedger(data);
 return data;
}
async function mapTables(){
 const state=importState;
 if(state.tables)return importStep('fieldStep');
 const step=el('inputStep'),map=step.querySelector('[data-a="map"]');
 const controls=Array.from(step.querySelectorAll('button,input,select')).filter(n=>!n.disabled);
 const id=++state.request;
 controls.forEach(n=>n.disabled=true);map.textContent='正在读取三张表…';el('error').textContent='';
 try{
  const list=[];
  for(let i=0;i<3;i++){
   if(state.source==='project'){
    const a=state.assets[Number(el('asset'+i).value)];
    if(!a?.activeVersionId)throw Error('请为'+names[i]+'表选择可用版本');
    const snapshot=await api('ledger/snapshot/'+el('project').value+'/'+a.id+'/'+a.activeVersionId);
    if(!currentImport(state,id))return;
    list.push(snapshot);continue;
   }
   const file=el('file'+i).files[0];
   if(!file)throw Error('缺少'+names[i]+'表：'+['需要主体名单来确定统计谁。','需要合同编号、金额和日期来确定本期应收多少。','需要原始到账记录来核实哪笔款属于哪份合同；确无到账可选只有表头的流水表。'][i]);
   if(file.size>1500000)throw Error(file.name+' 超过 1.5 MB，请拆分后再试');
   const contents=await file.arrayBuffer();
   if(!currentImport(state,id))return;
   let text;
   try{text=new TextDecoder('utf-8',{fatal:true}).decode(contents)}
   catch{throw Error(file.name+' 不是有效的 UTF-8 文件，请按 UTF-8 格式另存为 CSV')}
   const p=parseCsv(text,{maxRecords:5001});
   if(p.truncated||p.structuralError||!p.records.length)throw Error(file.name+' 为空、超限或引号不完整');
   const headings=p.records.shift().cells.map(c=>c.trim());
   list.push({name:file.name,headings,rows:p.records.map(r=>r.cells),lines:p.records.map(r=>'第 '+r.line+' 行')});
  }
  state.tables=list;
  el('fieldStep').innerHTML='<p class="tip">逐项核实：同名不等于同义。先看原始样本，再确认来源列。错列会把钱或时间算到另一个对象上。</p>'+list.map((t,i)=>'<h3>'+names[i]+' · '+esc(t.name)+'　'+t.rows.length+' 行</h3><div class="map-grid">'+fieldChoices(t,i)+'</div>').join('')+
   '<label for="unit">合同额与到账金额的统一单位</label><select id="unit"><option value="">待确认</option><option>元</option><option>万元</option></select><p class="minor">两张表必须采用同一单位；单位不一致请先核实，不要直接试算。</p>'+
   '<label for="importPeriod">统计截止月（年初起累计）</label><select id="importPeriod"><option value="">请选择期间</option><option value="6">2026 年 6 月末</option><option value="7">2026 年 7 月末</option></select>'+
   '<label for="decision">口径来源和选择理由</label><input id="decision" maxlength="180" placeholder="如：两张表的金额说明均为元">'+
   '<label class="map-check"><input id="confirmMap" type="checkbox">我已按原始样本核对字段、金额单位和统计期间</label><div class="row">'+btn('accept','确认关系并试算','','primary')+btn('backToInput','上一步 · 重新选表')+'</div>';
  el('fieldStep').querySelectorAll('[data-map]').forEach(updateFieldSample);
  importStep('fieldStep');
 }catch(e){
  if(currentImport(state,id))fail(e)
 }finally{
  if(currentImport(state,id)){controls.forEach(n=>n.disabled=false);map.textContent='下一步 · 映射字段'}
 }
}
function download(name,content,type='application/json'){
 const a=document.createElement('a'),url=URL.createObjectURL(new Blob([content],{type}));
 a.href=url;a.download=name;a.click();setTimeout(()=>URL.revokeObjectURL(url),3000);
}
async function exportFile(){
 const snapshot=s.revision, report=review;
 if(!trial||!report)throw Error('请先完成试算');
 if(online&&report.passed){
   for(const o of s.origins)if(o.project&&s.mode==='imported'&&s.fromAsset){
    const latest=await api('ledger/snapshot/'+o.project+'/'+o.asset+'/'+o.version);
    if(latest.hash!==o.hash)throw Error('来源已变化，请重新读取');
   }
   const checked=await api('ledger/run',{input:s.input,fixed:s.fixed,publish:true,expectedHash:trial.snapshot});
   if(!checked.verified)throw Error('未通过最终核验');
 }
 if(s.revision!==snapshot||report!==review)throw Error('输入已更新，取消导出');
 const pkg=await pack(s,trial,review);
 download('DataPilot-'+(report.passed?'核验成果':'差异诊断')+'-v'+snapshot+'.json',JSON.stringify(pkg,null,2));
 downloadStamp={session:s,revision:snapshot};
 close();notify('已生成可重载的 JSON，含输入明细，请妥善保存');
}
let pendingRestore=null;
function applyRestore(x){
 s=createSession(x.input,'imported');s.origins=x.origins;s.fixed=x.fixed;
 s.history=[{revision:0,period:x.input.month,reason:'从校验通过的成果包载入'}];
 focusIndex=0;sourceSeen=0;return run();
}
el('restore').onchange=async e=>{
 const file=e.target.files[0], permit=restorePermit;restorePermit=null;e.target.value='';if(!file)return;
 const current=s, rev=s.revision;
 try{
  if(file.size>12000000)throw Error('文件过大');
  const x=await unpack(JSON.parse(await file.text()),checkLedger,fileTrial);
  if(s!==current||rev!==s.revision)throw Error('当前输入已更新，请重新选择文件');
  if(leaveGuard('restore')&&!(permit?.session===s&&permit.revision===rev)){
   pendingRestore={x,session:s,revision:rev};return preserveDialog('replaceRestored');
  }
  await applyRestore(x);
 }catch(err){fail(err)}
};
el('restore').addEventListener('cancel',()=>{restorePermit=null});
window.addEventListener('beforeunload',e=>{
 if(s?.mode==='imported'&&leaveGuard('home')){e.preventDefault();e.returnValue=''}
});
function leaveGuard(a){
 const volatileSnapshot=s.mode==='imported';
 const changing=['home','learn','reset','import','restore'].includes(a);
 const losesDemo=s.mode==='demo'&&a==='reset'&&(s.revision>1||blockedDemoSave);
 const losesExercise=s.mode==='learn'&&a==='learn'&&(s.predicted||s.revision>1);
 return changing&&(volatileSnapshot||losesDemo||losesExercise);
}
function preserveDialog(a){
 const generated=downloadStamp?.session===s&&downloadStamp.revision===s.revision;
 return show('先保留当前快照','<p>继续会离开或替换当前输入和试算。原始 CSV 或工作台表格不会被删除。</p><p class="muted">'+
   (trial&&review?(generated?'本版本已发起下载。请确认 JSON 已保存，再决定是否继续。':'可先导出 JSON，它包含原始输入、计算口径和本次结果；请勿随意转发。'):'尚无可导出的核对结果。留在本页可检查输入或重试。')+
   '</p><div class="row">'+btn('close','留在本页','','primary')+(trial&&review?btn('save','先导出当前结果','export'):'')+btn('leave-'+a,'确认继续')+'</div>');
}
let planAction='',hintIndex=0;
const actions={june:'切换六月末',july:'切换七月末',repair:'改为先汇总后关联',inspect:'展开合同来源',verify:'重新核验'};
function assistant(){
 show('核对助手',`<span class="tag">${provider?.enabled?'可选模型 · '+esc(provider.model):'本地规则 · 未连接模型'}</span>
 <p class="sub">选择需要核验的内容，确认后才会执行。计算结果由工作台生成。</p>
 <input id="question" maxlength="200" aria-label="输入问题" placeholder="例如：改为按合同汇总，再核验">
 <div class="row">${btn('ask','本地建议','','primary')}${provider?.enabled&&s.mode!=='imported'?btn('askmodel','授权发送问题与合成概况 1 次'):''}</div>
 <div class="row">${Object.entries(actions).map(([key,t])=>btn('suggest-'+key,t)).join('')}</div>
 <div id="suggestion"></div><div class="row">${btn('example','查看 DeepSeek 实测记录','clock','link')}</div>`);
 if(Object.hasOwn(actions,s.pending))suggest(s.pending);
}
function suggest(action,source='本地规则'){
 if(!Object.hasOwn(actions,action))throw Error('未知动作');
 el('error').textContent='';
 planAction=action;s.pending=action;save();
 el('suggestion').innerHTML=`<h3>${esc(source)} · 建议操作</h3><p class="tip">${actions[action]}。本次仅读取当前数据快照，不改写源表。</p><div class="row">${btn('approve','确认执行','','primary')}${btn('close','稍后继续')}${btn('cancel','取消建议')}</div>`;
}
async function act(a){
 const d=s.input;
 if(a==='inspectGuide')a='locate';if(a==='previewGuide')a='repair';
 if(a==='close')return close();
 if(a==='theme'){
  const dark=!document.documentElement.classList.contains('dark');
  theme(dark);
  try{localStorage.setItem('dp-ledger-theme',dark?'dark':'light')}catch{}
  return;
 }
 if(busy)return notify('正在核对，请稍候');
 if(a==='toggleGuide'||a==='skipGuide')return foldGuide(a==='skipGuide'||!folded);
 if(leaveGuard(a))return preserveDialog(a);
 if(a.startsWith('leave-')){a=a.slice(6);if(a==='restore')restorePermit={session:s,revision:s.revision};close()}
 if(a==='replaceRestored'){
   const t=pendingRestore;pendingRestore=null;
   if(!t||t.session!==s||t.revision!==s.revision)throw Error('当前页面已变化，请重新选择待重载文件');
   return applyRestore(t.x);
 }
 if(a==='reset'||a==='home')return start('demo',a==='reset');
 if(a==='retry')return run();
 if(a==='learn'){hintIndex=0;return start('learn',true)}
 if(a==='guess'){const v=el('guess').value;if(!v)throw Error('请先填写预测');s.predicted=v;return run()}
 if(a==='hint')return show('实训提示','<p>'+['先看 S01 出现在几行。','S01 的两笔到账都应该保留，但合同额应只计一次。','先将两笔到账合为 40 元，再与两份协议关联。'][Math.min(hintIndex++,2)]+'</p>');
 if(a==='import')return mapping();
 if(a==='projects')return pickProject();
 if(a==='useFiles'){switchSource('files');focusQuietly(el('file0'));return}
 if(a==='backToInput')return importStep('inputStep');
 if(a==='map')return mapTables();
 if(a==='accept'){
  const tables=importState.tables;
  const data=confirmMapping();
  if(online&&JSON.stringify(data).length>600000)throw Error('数据过大，请分批核对');
  sourceSeen=0;s=createSession(data,'imported');s.origins=tables.map(({rows,...meta})=>meta);s.fromAsset=!!tables[0].project;
  focusIndex=0;return run();
 }
 if(a==='example'){
 show('DeepSeek · 已完成的合成测试', '<p class="tip">2026-12-14 保存的真实调用记录。本页只回看结果，不发送请求。</p>'+table(['合成问题','模型选择','经本地计算核验'],[
  ['为何偏高？定位差额','inspect','250 元 · 未通过'],
  ['按合同汇总修复','repair','150 元 · 通过'],
  ['切换七月末','july','到账 60 元 · 通过']
 ])+'<p class="sub">deepseek-flash · 3 次请求 · 346 tokens。模型仅建议动作，SQL 与复算由本地执行。</p>');return;
 }
 if(a==='template')return importStep('sampleStep');
 if(a.startsWith('csv')){
  const i=Number(a.slice(3)),z=samples(),rows=[z.subjects.map(id=>({id})),z.contracts,z.payments][i];
  return download(names[i]+'.csv','\uFEFF'+[Object.values(keys[i]),...rows.map(r=>Object.keys(keys[i]).map(k=>r[k]??''))].map(r=>r.join(',')).join('\r\n'),'text/csv');
 }
 if(a==='restore')return el('restore').click();
 if(a==='data')return show('原始数据 · '+period(),`<p class="tip">${esc(d.decision)} · 每份合同对应零到多笔流水。${checkLedger(d).matched} 笔流水已匹配，${checkLedger(d).unpaid} 份合同无流水。</p>`+
  [d.subjects.map(id=>({id})),d.contracts,d.payments].map((rows,i)=>'<h3>'+names[i]+'表 · '+rows.length+' 条</h3>'+table(Object.values(keys[i]),rows.slice(0,100).map(r=>Object.keys(keys[i]).map(k=>esc(r[k]??'—'))))).join('')+
  '<p class="minor">每表最多预览 100 条。</p>'+(review?.excluded.length?'<h3>排除依据</h3>'+table(['编号','原因'],review.excluded.map(x=>[esc(x.id),x.reason])):'')+
  (s.mode==='demo'?'<label for="amount">修改 C02 合同金额（元）</label><input id="amount" value="'+esc(d.contracts[1].amount)+'"><div class="row">'+btn('amount','按新金额重算','','primary')+'</div>':''));
 if(a==='amount')return change(x=>x.contracts[1].amount=el('amount').value,s.fixed,'调整 C02 合同额');
 if(a==='assistant')return assistant();
 if(a.startsWith('suggest-'))return suggest(a.slice(8));
 if(a==='ask'||a==='askmodel'){
  const q=el('question').value.trim();if(!q)throw Error('请输入问题');
  if(a==='ask')return suggest(localPlan(q));
  const originalQuestion=el('question');
  const response=await api('ledger/assistant',{question:q,meta:{month:d.month,subjects:d.subjects.length,contracts:d.contracts.length,payments:d.payments.length}},{'x-datapilot-confirm':'once'});
  if(d!==s.input||!dialog.open||originalQuestion!==el('question')||q!==originalQuestion.value.trim())return;
  s.trace={id:response.id,model:response.model,action:response.action};
  return suggest(response.action,response.model+' · '+response.id);
 }
 if(a==='cancel'){s.pending=null;save();close();render();return}
 if(a==='approve'){
  const v=planAction;planAction='';s.pending=null;save();close();
  if(v==='june'||v==='july')return change(x=>x.month=v==='june'?6:7,s.fixed,'助手切换期间');
  return act(({repair:'repair',verify:'retry',inspect:'locate'})[v]);
 }
 if(!review)throw Error('请先完成试算');
 if(a==='save')return show('导出'+(review.passed?'核验成果':'差异诊断'),'<p>这是本次回款核对的可重载快照，不是正式项目发布、备份或不含明细的摘要。JSON 包含输入、字段映射、口径、候选结果、复算明细和 SHA-256 校验值。可通过“重载成果”在新会话重算。请勿公开含个人数据的文件。</p><div class="row">'+btn('download','下载 JSON','export','primary')+'</div>');
 if(a==='download')return exportFile();
 if(a==='history')return show('版本与影响范围',`<p class="tip">当前 v${s.revision} · ${period()}。变更后旧试算与报告过期，保留原始数据和其他项目。</p>`+
  table(['过期版本','原截止月','失效原因'],s.history.map(h=>['v'+Number(h.revision),Number(h.period)+'月',esc(h.reason)]))+
  '<p class="sub">合成案例在本浏览器保留最近 20 次变动。导入的快照仅保留在当前页面。</p>');
 if(a==='sql')return show('计算逻辑与核对依据',`<p class="tip">${s.fixed?'每份合同先合并到账流水，合同原值只参与一次求和。':'教学错例直接连接流水，同一份合同可能产生多行。'}</p>
 <h3>${online?'SQLite 实际执行语句':'浏览器本地算法'}</h3><pre>${esc(trial.sql??(s.fixed?'按合同分组流水 → 左关联 → 按主体合计':'合同直接左关联流水 → 按主体合计'))}</pre>
 <p class="muted">${esc(JSON.stringify(trial.params??{}))}　金额按分计算。复算按合同和流水逐键累计，不读取试算中间表。</p><p class="sub">运行编号　${esc(trial.id)}</p>`);
 if(a==='repair'&&(s.fixed||trial.rows.some((r,i)=>r.paid!==review.expected[i]?.paid)))return show('还不能确认修复方式','<p>该主体的差异不能仅用合同重复计入解释。请核实主体分配、原始合同和到账，再决定处理方式；不自动更改输入。</p><div class="row">'+btn('data','查看原始数据')+btn('close','返回')+'</div>');
 if(a==='repair')return show('预览修复方案',`<p class="tip">决定是否只改汇总方式。预览不会改写输入；确认后应改变的是重复计入的合同额，不是到账总额。保留全部 ${d.payments.length} 笔原始流水，不删除或修改合同。</p>
 <h3>当前</h3><p>合同直接连接每一笔回款，再汇总合同金额。</p><h3>修复后</h3><p>先按合同编号汇总流水，再与合同表关联，最后按主体汇总。</p>
 ${table(['主体','原试算（元）','独立预期（元）','到账：试算 / 独立复算（元）'],trial.rows.map((r,i)=>[esc(r.owner),fmt(r.amount),fmt(review.expected[i].amount),fmt(r.paid)+' / '+fmt(review.expected[i].paid)]))}
 <div class="row">${btn('fix','确认修复并复验','ok','primary')}${btn('close','取消')}</div>`);
 if(a==='fix'||a==='wrong'){
  if((a==='fix')===s.fixed)return;
  return change(()=>{},a==='fix',a==='fix'?'先按合同汇总':'教学错例');
 }
 if(a==='split')return change(splitPayment,s.fixed,'将 P02 拆为 10 元与 20 元');
 if(a==='prevPage'||a==='nextPage'){
  subjectPage+=a==='prevPage'?-1:1;renderDetails();
  focusQuietly(el('subjectRows').querySelector('[data-a="'+a+'"]:enabled')||el('subjectRows').querySelector('.actions button:enabled'));
  return;
 }
 if(a==='clearFilters'){
  resetDetails();el('subjectSearch').value='';el('diffOnly').checked=false;renderDetails();focusQuietly(el('subjectSearch'));return;
 }
 if(a.startsWith('select-'))return selectSubject(trial.rows[Number(a.slice(7))].owner,true);
 if(a==='locate'||a==='source'){
  const cs=selected(),c=(a==='locate'?cs.find(x=>x.receipts.length>1):cs[focusIndex])||cs[0];
  if(!c)throw Error('当前主体无有效合同');
  const src=lineage(d,c,s.origins),n=s.fixed?1:Math.max(1,c.receipts.length);
  const showCase=originalCase()&&!s.fixed&&s.selection==='A'&&d.month===6&&c.id==='C01'&&
    src.receipts.length===2&&src.receipts[0].id==='P01'&&src.receipts[1].id==='P02';
  if(showCase){
   sourceSeen=s.revision;seenOwner=s.selection;
   if(el('case-guide'))el('case-guide').outerHTML=caseGuide(trial.rows.find(r=>r.owner==='A'),review.expected.find(r=>r.owner==='A'));
  }
  show('合同 '+c.id+' · 贡献明细',`${showCase&&!folded?'<p class="case-notice">看懂算错的账 · 3/5　判断：这是两份合同，还是同一份合同收了两次钱？依据在下方的合同来源与两笔流水原行。P01 和 P02 都是真实到账；下一步预览改算法会影响哪个数字。</p>':''}<p class="muted">${esc(src.subject)} → ${esc(src.contract)}</p><h3>¥${fmt(c.amount)} × ${n} 次 = ¥${fmt(c.amount*n)}</h3>
  <p class="tip">合同额多计 ¥${fmt(c.amount*(n-1))}。实际到账 ¥${fmt(c.paid)}，回款明细均应保留。</p>
  ${table(['流水','原始位置','到账日','金额（元）'],src.receipts.map(x=>[esc(x.id),esc(x.source),esc(x.payment.date),fmt(cents(x.payment.amount,d.unit))]))}
  <div class="row">${n>1?btn('repair','预览修复方案','arrow','primary'):btn('close','返回')}</div>`);
 }
}
document.addEventListener('click',e=>{const b=e.target.closest('[data-a]');if(b&&!b.disabled){if(b.dataset.busy)return;b.dataset.busy='1';act(b.dataset.a).catch(fail).finally(()=>delete b.dataset.busy)}});
document.addEventListener('keydown',e=>{
 if(e.key!=='Enter'||e.isComposing||e.keyCode===229||e.repeat||e.altKey||e.ctrlKey||e.metaKey||e.shiftKey)return;
 const action={question:'ask',guess:'guess',amount:'amount'}[e.target.id];
 if(!action)return;
 e.preventDefault();
 // Enter only triggers a local action, never a model request or approval.
 e.target.parentElement.querySelector('[data-a="'+action+'"]')?.click();
});
document.addEventListener('input',e=>{
 if(e.target.id==='decision'&&el('confirmMap'))el('confirmMap').checked=false;
 if(e.target.id==='subjectSearch'&&!e.isComposing){subjectQuery=e.target.value;subjectPage=0;renderDetails()}
});
document.addEventListener('change',async e=>{
 const t=e.target;
 try{
 if(t.id==='month')await change(d=>d.month=Number(t.value),s.fixed,'统计期间调整');
 if(t.id==='owner'&&trial)selectSubject(t.value);
 if(t.id==='contract'){focusIndex=Number(t.value);render();focusQuietly(el('contract'));el('summary').textContent='当前合同 '+el('contract').selectedOptions[0].textContent}
 if(t.id==='diffOnly'){diffOnly=t.checked;subjectPage=0;renderDetails()}
 if(dialog.open&&el('error'))el('error').textContent='';
 if(importState && el('fieldStep')?.contains(t) && t.id!=='confirmMap' && el('confirmMap')){
  el('confirmMap').checked=false;
  if(t.hasAttribute('data-map'))updateFieldSample(t);
 }
 if(t.id==='project')await pickAssets(t.value);
 if(importState&&/^(file|asset)[0-2]$/.test(t.id)){
  importState.tables=null;
 }
 }catch(err){fail(err)}
});
initNavigation();
try{theme(localStorage.getItem('dp-ledger-theme')==='dark')}catch{theme(false)}
if(online)api('ledger/assistant').then(x=>provider=x).catch(()=>{});
start();
