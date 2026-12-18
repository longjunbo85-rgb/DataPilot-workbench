import { request } from 'node:http';
import type { A05LinkMode,A05LinkReport,A05LinkTicket } from '@datapilot/contracts';
import type { Admitter } from './linked-run.js';

type Reply={data:unknown};
const maximum=2048;
/** Workbench transport is local only. No browser cookie, provider key, raw
 * tool response, arbitrary hostname, redirect, proxy or forwarded globals. */
export function localWorkbench(port:number):Admitter {
  if(!Number.isInteger(port)||port<1024||port>65535)throw Error('port');
  const post=(t:A05LinkTicket,operation:'claim'|'return',data:Record<string,unknown>)=>new Promise<unknown>((resolve,reject)=>{
    if(!/^[a-f0-9-]{36}$/.test(t.projectId))return reject(Error('scope'));
    const err=()=>reject(Error('local-workbench'));
    const body=JSON.stringify({ticket:t,...data});
    if(Buffer.byteLength(body)>maximum)return err();
    const req=request({hostname:'127.0.0.1',port,agent:false,method:'POST',
      path:'/api/v1/projects/'+t.projectId+'/agent/a05-rehearsal/bridge/'+operation,
      signal:AbortSignal.timeout(2500),maxHeaderSize:8192,
      headers:{'Content-Type':'application/json','Content-Length':Buffer.byteLength(body),'Accept':'application/json'}},res=>{
        res.once('error',err);res.once('aborted',err);
        if((res.statusCode!==201&&!(operation==='return'&&res.statusCode===200))||
          !/^application\/json\b/i.test(res.headers['content-type']??'')||
          Number(res.headers['content-length']??0)>maximum){res.destroy();err();return;}
        let n=0;const body:Buffer[]=[];
        res.on('data',(chunk:Buffer)=>{n+=chunk.length;if(n>maximum){res.destroy();err();}else body.push(chunk);});
        res.once('end',()=>{
          if(!res.complete||!n||n>maximum)return err();
          try {resolve((JSON.parse(Buffer.concat(body).toString('utf8')) as Reply).data);}catch{err();}
        });
      });
    req.once('error',err);req.end(body);
  });
  return Object.freeze({
    claim:(t:A05LinkTicket,mode:A05LinkMode,holdSha256:string)=>post(t,'claim',{mode,holdSha256}),
    finish:(t:A05LinkTicket,claimSha256:string,report:A05LinkReport)=>post(t,'return',{claimSha256,report})
  });
}
