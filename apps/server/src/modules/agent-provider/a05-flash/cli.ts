import { userInfo } from 'node:os';
import path from 'node:path';
import { BODY, ENDPOINT, MODEL, QUOTE_URL, wireHash, quoteCurrent, verifyFixture, offer } from './policy.js';
import { inspect, once, slotName } from './ledger.js';
import { simulated, type Verdict } from './response.js';
import { liveTransport } from './transport.js';
import { prompt } from './console.js';

function show(v:Verdict,live:boolean) {
  if(v.state==='held') {
    console.log('回执未通过（'+v.reason+'）。保留全额预留，实际计费未知。不会重发。');
    return 2;
  }
  const u=v.usage;
  console.log('建议：project.counts（盘点项目）。仅供人工审核，没有执行工具。');
  console.log('用量：输入 '+u.prompt+'（缓存命中 '+u.cached+'）+ 输出 '+u.completion+' = '+u.total+' tokens。');
  if(live) console.log('按未命中峰值价估算 ¥'+(u.peakUncachedMicros/1e6).toFixed(6)+'，不是实扣金额。');
  return 0;
}

// No workbench/server code path imports this entry point. Only explicit live
// mode with a fresh confirmed TTY can construct the one-use network transport.
export async function main(root:string,args:string[]) {
  const flag=args[0]??'--offline';
  if(args.length>1 || !['--offline','--once','--status'].includes(flag) ||
     process.platform!=='win32' || !process.versions.node.startsWith('24.')) {
    console.log('只接受 Windows + Node.js 24.x 和内置入口，不接受其它参数。');return 2;
  }
  const mode=flag==='--offline'?'rehearsal':'live';
  const live=mode==='live';
  console.log('数智清源  /  A05 · Flash r1');
  console.log(live?'独立单次联调，和工作台权限无关。':'离线演练 · 仅模拟响应，真实调用 0 次，不收费。');
  if(flag==='--once' && (!process.stdin.isTTY || !process.stdout.isTTY || !process.stderr.isTTY ||
     ['NODE_OPTIONS','NODE_DEBUG','NODE_DEBUG_NATIVE','SSLKEYLOGFILE','NODE_TLS_REJECT_UNAUTHORIZED',
       'NODE_EXTRA_CA_CERTS','NODE_USE_ENV_PROXY','NODE_V8_COVERAGE','NODE_REDIRECT_WARNINGS']
       .some(k=>Boolean(process.env[k])) ||
     process.execArgv.some(x=>!['--no-global-search-paths','--no-addons','--no-warnings'].includes(x)))) {
    console.log('真实模式只允许原版启动器和本地交互终端，拒绝重定向或调试。');return 2;
  }
  const base=live ? path.join(userInfo().homedir,'AppData','Local') : root;
  const state=inspect(base,mode);
  if(state.status==='unknown') {console.log('账本不可核对。禁止发送；请保留文件并核对用量。');return 2;}
  if(state.status==='recorded') {
    console.log(live?'仅重看已有回执，本次未发送，剩余次数 0。':'仅重看已有回执，模拟结果不占用单次联调名额。');
    return show(state.verdict,live);
  }
  if(flag==='--status') {console.log('未发现本机单次回执。此状态不代表已授权。');return 0;}
  try {verifyFixture(root);} catch {console.log('原始 A03 三份合成样例不全或字节不符，已阻断。');return 2;}
  console.log('已核对原件。范围：3 张合成表、1 项指标；首步只允许建议 project.counts。');
  if(live && !quoteCurrent(Date.now())) {console.log('本地报价已过期或时钟不符，拒绝输入密钥。');return 2;}
  const draft=offer(mode);
  let key:Buffer|undefined;
  try {
    if(live) {
      console.log('目标：POST '+ENDPOINT+' · '+MODEL+'，以下为完整请求体：\n'+BODY+'\nSHA-256：'+wireHash);
      console.log('只发 1 次，不重试，不跟随重定向。输入预留 512，输出上限 48，超时 15 秒。');
      console.log('请核对人民币计价与当前报价（未命中峰值每百万输入 ¥2、输出 ¥8）。\n'+QUOTE_URL);
      console.log('本地预留 ¥0.001408，不是服务端硬限额。计价不符、未获新授权或账本丢失请退出。');
      console.log('输入确认即声明这是新的一次，不沿用此前探针授权。3 分钟内有效。');
      console.log('占位目录：当前用户 AppData\\Local\\'+slotName(mode)+'。中断、失败也不重发。');
      try {key=await prompt(draft.ack,draft.approval.expiresAtMs);}
      catch {console.log('未完成确认，未发送。');return 2;}
    }
    const send=live ? liveTransport(key!) : async()=>simulated();
    const result=await once(root,base,mode,draft,draft.ack,send);
    if(result.status==='blocked') {console.log('未获唯一新占位或复核失败。本进程未发送。');return 2;}
    if(result.status==='unknown') {console.log('占位后中断，结果未知。禁止重发，请人工核账。');return 2;}
    console.log(live?'本次已占用 1 次，剩余次数 0。已保存脱敏回执。':'已保存演练回执，未占用单次联调名额。');
    return show(result.verdict,live);
  } finally {key?.fill(0);}
}
