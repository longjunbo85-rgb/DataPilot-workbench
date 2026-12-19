import { EventEmitter } from 'node:events';
import { afterEach, expect, it, vi } from 'vitest';
import { prompt } from '../src/modules/agent-provider/a05-flash/console.js';

// No stdin access or network. A synthetic console drives only the hidden
// input state machine, including paste/cancellation before the second line.
vi.mock('node:https',()=>({request:()=>{throw Error('unexpected');}}));
afterEach(()=>{vi.unstubAllGlobals();vi.restoreAllMocks();});

function terminal(enabled=true) {
  const input=Object.assign(new EventEmitter(),{isTTY:enabled,isRaw:false,
    pause:vi.fn(),resume:vi.fn(),setRawMode:vi.fn()});
  const fake=Object.create(process);
  Object.defineProperties(fake,{
    stdin:{value:input},platform:{value:'win32'},
    stdout:{value:{isTTY:true}},stderr:{value:{isTTY:true}}
  });
  const log=vi.spyOn(console,'log').mockImplementation(()=>{});
  vi.stubGlobal('process',fake);
  return {input,log};
}
const ack='CNY 1 abc12345';
const marker='sk-'+'J'.repeat(24);
it('交互确认和临时输入均不打印，结束时恢复终端并清空输入块',async()=>{
  const {input,log}=terminal();
  const pending=prompt(ack,Date.now()+30000);
  const a=Buffer.from(ack+'\r'),b=Buffer.from(marker+'\r');
  input.emit('data',a);input.emit('data',b);
  const result=await pending;
  expect(result.toString()).toBe(marker);result.fill(0);
  expect(log.mock.calls.flat().join(' ')).not.toContain(marker);
  expect(input.setRawMode.mock.calls).toEqual([[true],[false]]);
  expect(a.every(x=>!x) && b.every(x=>!x)).toBe(true);
  expect(input.listenerCount('data')).toBe(0);
});
it.each(['escape','ctrl-c','paste','wrong','key-before-approval','bad-key','long'] as const)(
  '终端取消 / 非法输入：%s',async k=>{
    const {input,log}=terminal(),pending=prompt(ack,Date.now()+30000);
    if(k==='bad-key')input.emit('data',Buffer.from(ack+'\r'));
    const cases={escape:'\x1b','ctrl-c':'\x03',paste:ack+'\r'+marker+'\r',wrong:'yes\r',
      'key-before-approval':marker+'\r','bad-key':'invalid\r',long:'x'.repeat(150)};
    const bytes=Buffer.from(cases[k]);
    input.emit('data',bytes);
    await expect(pending).rejects.toThrow('cancel');
    expect(log.mock.calls.flat().join(' ')).not.toContain(marker);
    expect(input.setRawMode.mock.calls).toEqual([[true],[false]]);
    expect(bytes.every(x=>!x)).toBe(true);
  });
it('重定向输入在读取前拒绝',async()=>{
  const {input}=terminal(false);
  await expect(prompt(ack,Date.now()+10000)).rejects.toThrow('tty');
  expect(input.setRawMode).not.toHaveBeenCalled();
});
