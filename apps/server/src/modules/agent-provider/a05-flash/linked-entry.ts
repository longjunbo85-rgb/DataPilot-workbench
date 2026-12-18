import { userInfo } from 'node:os';
import path from 'node:path';
import { bounded } from './ledger.js';
import { DEADLINE, ENDPOINT, LINKED_BODY, linkedWireHash, MAX_INPUT,
  MAX_MICROS, MAX_OUTPUT, MODEL, QUOTE_URL, verifyFixture } from './policy.js';
import { linkedOffer } from './linked-policy.js';
import { localWorkbench } from './linked-local.js';
import { home,isVirgin,parseBox,recoverLinked,runLinked } from './linked-run.js';
import { linkedTransport } from './transport.js';
import { prompt } from './console.js';

function consoleOnly(){
  return process.platform==='win32'&&process.versions.node.startsWith('24.')&&
    process.stdin.isTTY&&process.stdout.isTTY&&process.stderr.isTTY&&
    !['NODE_OPTIONS','NODE_DEBUG','NODE_DEBUG_NATIVE','SSLKEYLOGFILE','NODE_TLS_REJECT_UNAUTHORIZED',
      'NODE_EXTRA_CA_CERTS','NODE_USE_ENV_PROXY','NODE_V8_COVERAGE','NODE_REDIRECT_WARNINGS']
      .some(k=>Boolean(process.env[k]))&&
    process.execArgv.every(a=>['--no-global-search-paths','--no-addons','--no-warnings'].includes(a));
}
async function entry(root:string,args:string[]) {
  const [arg,file]=args;
  if(process.platform!=='win32'||!process.versions.node.startsWith('24.')||args.length!==2||!file||
    !['--simulate','--recover-simulation','--approved-once','--recover-receipt'].includes(arg!)||
    !/^[A-Za-z]:[\\/]/.test(file)||!/^A05-本机票据-[a-f0-9]{8}\.json$/.test(path.basename(file)))
    throw Error('usage');
  const {ticket,port}=parseBox(JSON.parse(bounded(path.dirname(path.resolve(file)),path.basename(file))));
  const a=localWorkbench(port),live=arg==='--approved-once'||arg==='--recover-receipt';
  const base=live?path.join(userInfo().homedir,'AppData','Local'):root;
  const kind=live?'companion-attested':'simulated';
  if(arg==='--recover-receipt'||arg==='--recover-simulation')return recoverLinked(base,ticket,kind,a);
  verifyFixture(root);
  if(!live)return runLinked(root,base,ticket,{kind:'simulated'},a);
  if(!consoleOnly()||!isVirgin(home(base,kind)))throw Error('console');
  const review=linkedOffer(ticket);
  console.log('仅限当前工作台固定 A03 的已盘点样例。工作台不读取你的密钥。此操作可能收费。');
  console.log('项目 '+ticket.projectId+' / 运行 '+ticket.runId+' / 代次 '+ticket.generation+'；仅建议 metric.verify，不执行。');
  console.log('POST '+ENDPOINT+' / '+MODEL+'。下列是全部发送正文，无项目标识或任何行值：\n'+LINKED_BODY);
  console.log('请求摘要 '+linkedWireHash+'；只领取一次，不重发，不跟随跳转。'+DEADLINE/1000+' 秒超时。');
  console.log('预留输入 '+MAX_INPUT+' / 输出上限 '+MAX_OUTPUT+' tokens，约 ¥'+(MAX_MICROS/1e6).toFixed(6)+'，不是硬支付上限。');
  console.log('使用独立新的授权，不沿用之前探针或联调。请先核对当前人民币计价 '+QUOTE_URL+'；不符或未获新授权请退出。');
  const key=await prompt(review.ack,review.approval.expiresAtMs,'linked');
  let approved=true;
  try{
    return await runLinked(root,base,ticket,{kind:'companion-attested',review,freshApproval:()=>approved,
      one:linkedTransport(key)},a);
  }finally{approved=false;key.fill(0);}
}
try {
  const result=await entry(import.meta.dirname,process.argv.slice(2));
  console.log('本机交接状态：'+result+'。是否真实收费不能从工作台判断。未知时不要重发。');
  process.exitCode=result==='registered'?0:2;
}catch{
  console.log('未执行新选步。只用新建的本机票据。真实请求必须在独立本机终端另获授权；状态未知请先核账。');
  process.exitCode=2;
}
