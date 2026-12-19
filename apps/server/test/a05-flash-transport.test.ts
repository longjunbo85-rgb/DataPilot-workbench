import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';

// Replace node:https at module load: all outcomes are simulated in-process.
// Never use a real URL, credential or HTTP server as a test input.
const http=vi.hoisted(()=>({request:vi.fn()}));
vi.mock('node:https',()=>http);
import { liveTransport, linkedTransport, validKey } from '../src/modules/agent-provider/a05-flash/transport.js';
import { BODY, LINKED_BODY, ENDPOINT, MAX_REPLY_BYTES } from '../src/modules/agent-provider/a05-flash/policy.js';
import { assess, assessLinked, simulated } from '../src/modules/agent-provider/a05-flash/response.js';

const dummy=()=>Buffer.from('sk-'+'Z'.repeat(32));
afterEach(()=>{http.request.mockReset();vi.restoreAllMocks();});
describe('Flash r1 / TLS 传输边界替身',()=>{
  it('独立后续选步只发编译期固定匿名 metric.verify 正文，不复用首步的名单',async()=>{
    const key=dummy(),send=linkedTransport(key);
    const reply=simulated(),bytes=Buffer.from(Buffer.from(reply.bytes).toString('utf8').replace('project.counts','metric.verify'));
    let seen='';
    http.request.mockImplementation((endpoint,opts,receive)=>{
      expect(endpoint).toBe(ENDPOINT);expect(opts.agent).toBe(false);
      expect(opts.headers['Content-Length']).toBe(Buffer.byteLength(LINKED_BODY));
      const r=Object.assign(new EventEmitter(),{end:(v:string)=>{
        seen=v;
        const res=Object.assign(new EventEmitter(),{statusCode:200,complete:true,
          headers:{'content-type':'application/json'},destroy:vi.fn()});
        receive(res);res.emit('data',bytes);res.emit('end');
      }});
      return r;
    });
    const a=await send();
    expect(seen).toBe(LINKED_BODY);expect(seen).not.toContain('project.counts');
    expect(assessLinked(a)).toMatchObject({state:'review-only',advice:'metric.verify'});
    expect(assess(a).state).toBe('held');
    expect(key.every(x=>x===0)).toBe(true);
    await expect(send()).rejects.toThrow();expect(http.request).toHaveBeenCalledTimes(1);
  });
  it('密钥格式先拒绝，头注入和超长值不出本机',async()=>{
    for(const x of [Buffer.alloc(0),Buffer.concat([dummy(),Buffer.from('\r\n')]),Buffer.alloc(160,88)]) {
      expect(validKey(x)).toBe(false);
      await expect(liveTransport(x)()).rejects.toThrow('denied');
    }
    expect(http.request).not.toHaveBeenCalled();
  });
  it.each(['ok','redirect','auth','rate','upstream','oversize','other','aborted','socket','partial'] as const)(
    '一次性推送，不跟随、不重试或记录错误正文 %s',async which=>{
      let body='',validOptions=false;
      const status=which==='redirect'?307:which==='auth'?401:which==='rate'?429:which==='upstream'?500:200;
      const key=dummy(),send=liveTransport(key);
      http.request.mockImplementation((endpoint,opts,receive)=>{
        validOptions=endpoint===ENDPOINT && opts.agent===false && opts.rejectUnauthorized===true &&
          opts.method==='POST' && opts.signal instanceof AbortSignal && opts.minVersion==='TLSv1.2' &&
          opts.headers.Authorization==='Bearer '+key.toString('ascii') && opts.headers['Content-Length']===Buffer.byteLength(BODY);
        const response=Object.assign(new EventEmitter(),{
          statusCode:status,headers:{'content-type':which==='other'?'text/html':'application/json',location:'https://invalid.invalid'},
          complete:which!=='partial',destroy:vi.fn()
        });
        const req=Object.assign(new EventEmitter(),{end:(s:string)=>{
          body=s;
          if(which==='socket'){req.emit('error',Error('private-response'));return;}
          receive(response);
          if(which==='aborted'){response.emit('aborted');return;}
          if(response.destroy.mock.calls.length===0){
            response.emit('data',which==='oversize'?Buffer.alloc(MAX_REPLY_BYTES+1):simulated().bytes);
            response.emit('end');
          }
        }});
        return req;
      });
      const result=await send().then(r=>assess(r)).catch(e=>e.message);
      if(which==='ok')expect(result.state).toBe('review-only');
      else if(status!==200)expect(result.reason).toBe('http');
      else expect(result).toBe('transport');
      expect(body).toBe(BODY);expect(validOptions).toBe(true);expect(key.every(x=>x===0)).toBe(true);
      await expect(send()).rejects.toThrow('denied');
      expect(http.request).toHaveBeenCalledTimes(1);
    });
});
