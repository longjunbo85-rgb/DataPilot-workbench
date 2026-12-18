import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { AppError } from '../../errors.js';
import type { ChainInput, ChainOutput, ChainReply } from './chain-worker.js';

export function timeout() {
  return new AppError(504,'VALIDATION_FAILED','三表试算超时，请缩小输入范围');
}
export function canceled() {
  return new AppError(409,'VALIDATION_FAILED','本次三表试算已中止');
}
function unavailable() {
  return new AppError(503,'STORAGE_UNAVAILABLE','隔离试算未完成，请稍后重试');
}

export function isolatedChain(input:ChainInput, signal:AbortSignal, deadlineMs:number):Promise<ChainOutput> {
  if (signal.aborted) return Promise.reject(canceled());
  if (deadlineMs <= 0) return Promise.reject(timeout());
  return new Promise((resolve, reject) => {
    const file = import.meta.url.endsWith('.ts') ? './chain-worker.ts' : './chain-worker.js';
    const worker = fileURLToPath(new URL(file, import.meta.url));
    const child = fork(worker, [], {
      env:process.platform === 'win32' ? {SystemRoot:process.env.SystemRoot} : {},
      stdio:['ignore','ignore','ignore','ipc'], serialization:'advanced',
      execArgv:['--permission', '--allow-fs-read=' + worker, '--max-old-space-size=96', '--no-warnings']
    });
    let done = false;
    const finish = (error:AppError|null, result?:ChainOutput) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      if (error) {
        if (child.pid && child.exitCode === null && child.signalCode === null) child.kill();
        reject(error);
      } else resolve(result!);
    };
    const abort = () => finish(canceled());
    const timer = setTimeout(() => finish(timeout()), deadlineMs);
    signal.addEventListener('abort', abort, {once:true});
    child.once('error', () => finish(unavailable()));
    child.once('exit', () => finish(unavailable()));
    child.once('message', (reply:ChainReply) => {
      if (reply.ok) finish(null, reply.output);
      else if (reply.reason === 'size') finish(new AppError(422, 'VALIDATION_FAILED', '预览超过 1 MiB，请减少列或行数'));
      else if (reply.reason === 'fanout') finish(new AppError(422, 'VALIDATION_FAILED', '关联超过 50,000 行，请先按业务粒度汇总'));
      else if (reply.reason === 'decimal') {
        const side = input.plan.amount?.side === 'left' ? '左表' : input.plan.amount?.side === 'middle' ? '中表' : '右表';
        finish(new AppError(422, 'VALIDATION_FAILED', side + '第 ' + (reply.index + 1) +
          ' 条记录金额不合规。只接受普通十进制文本，共至多 38 位数字，其中小数至多 18 位，不能有空值、单位或科学计数'));
      } else finish(unavailable());
    });
    child.send(input, err => { if (err) finish(unavailable()); });
  });
}
