import {fork} from 'node:child_process';
import path from 'node:path';
import {once} from 'node:events';
export default async function setup(){
  const root=process.env.DP_ISOLATED_ROOT;
  if (!root || path.dirname(path.dirname(root))!==path.resolve('evidence/codex/checks')) throw Error('未隔离');
  const child=fork(path.resolve('apps/server/dist/index.js'),[],{env:{...process.env,
    DATAPILOT_PORT: process.env.DP_CHECK_PORT || '18787', DATAPILOT_HOST:'127.0.0.1',
    DATAPILOT_DATA_ROOT:root, NODE_ENV:'test',DATAPILOT_LOG_TO_FILE:'false',DATAPILOT_LOG_LEVEL:'warn'}});
  const exited=once(child,'exit');
  const deadline=setTimeout(()=>child.kill(),30000);
  try {
    const ready=await Promise.race([once(child,'message'),exited]);
    if(ready[0]?.type!=='ready')throw Error('测试服务器未启动');
  } finally {clearTimeout(deadline);}
  return async()=>{
    if(child.connected)child.send({type:'shutdown'});
    const timer=setTimeout(()=>child.kill(),5000);
    await exited;
    clearTimeout(timer);
  };
}
