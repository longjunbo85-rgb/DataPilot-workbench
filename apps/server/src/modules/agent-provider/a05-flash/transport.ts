import { request } from 'node:https';
import { BODY, DEADLINE, ENDPOINT, LINKED_BODY, MAX_REPLY_BYTES } from './policy.js';
import type { Reply, Transport } from './response.js';

export const validKey = (key:Buffer) => key.length>=23 && key.length<=131 &&
  /^sk-[A-Za-z0-9_-]{20,128}$/.test(key.toString('latin1'));

// One request object, one immutable URL and payload. No SDK retry, tool call,
// redirect handling, proxy discovery, floating timeout or response logging.
// Runtime callbacks retain only the data needed to classify the reply.
export const liveTransport=(key:Buffer)=>fixed(key,BODY);
export const linkedTransport=(key:Buffer)=>fixed(key,LINKED_BODY);
function fixed(key:Buffer,body:string):Transport {
  let spent=false;
  return ()=>new Promise<Reply>((resolve,reject)=>{
    if(spent || !validKey(key)) {reject(Error('denied'));return;}
    spent=true;
    const fail=()=>reject(Error('transport'));
    try {
      const r=request(ENDPOINT,{
        method:'POST',agent:false,rejectUnauthorized:true,minVersion:'TLSv1.2',
        signal:AbortSignal.timeout(DEADLINE),maxHeaderSize:8192,
        headers:{'Content-Type':'application/json','Accept':'application/json','Accept-Encoding':'identity',
          'Content-Length':Buffer.byteLength(body),'Authorization':'Bearer '+key.toString('ascii')}
      },response=>{
        response.once('error',fail);
        response.once('aborted',fail);
        const status=response.statusCode??0;
        if(status!==200) {
          resolve({status,bytes:Buffer.alloc(0)});
          response.destroy();
          return;
        }
        const h=response.headers;
        if(!/^application\/json(?:\s*;.*)?$/i.test(h['content-type']??'') ||
            (h['content-encoding']??'identity')!=='identity' ||
            Number(h['content-length']??0)>MAX_REPLY_BYTES) {
          fail();response.destroy();return;
        }
        const chunks:Buffer[]=[];
        let n=0;
        response.on('data',(chunk:Buffer)=>{
          n+=chunk.length;
          if(n>MAX_REPLY_BYTES) {fail();response.destroy();}
          else chunks.push(chunk);
        });
        response.once('end',()=>{
          if(!response.complete || n>MAX_REPLY_BYTES) {fail();return;}
          resolve({status,bytes:Buffer.concat(chunks)});
        });
      });
      r.once('error',fail);
      r.end(body);
    } catch {fail();}
    finally {key.fill(0);}
  });
}
