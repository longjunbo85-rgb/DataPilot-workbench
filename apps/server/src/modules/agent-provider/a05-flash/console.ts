import { validKey } from './transport.js';

// Only a real Windows console is accepted. No readline history, echoed lines,
// argv/env key, paste of multiple lines or child process. Raw mode also shields
// the confirmation prompt in case a credential is pasted one step too early.
export async function prompt(ack:string,expiresAtMs:number,mode:'standalone'|'linked'='standalone'):Promise<Buffer> {
  const input=process.stdin;
  if(!input.isTTY || !process.stdout.isTTY || !process.stderr.isTTY || process.platform!=='win32' ||
     input.isRaw || typeof input.setRawMode!=='function') throw Error('tty');
  const left=expiresAtMs-Date.now();
  if(left<1 || left>180000) throw Error('window');
  const line=Buffer.alloc(131);
  let n=0,approved=false;
  input.setRawMode(true);
  try {
    return await new Promise<Buffer>((resolve,reject)=>{
      const timer=setTimeout(abort,left);
      function clear() {
        clearTimeout(timer);
        input.pause();
        input.off('data',data);
        input.off('end',abort);
        input.off('error',abort);
        line.fill(0);
      }
      function abort(){clear();reject(Error('cancel'));}
      function data(chunk:Buffer) {
        try {
          if(!Buffer.isBuffer(chunk)) {abort();return;}
          for(let i=0;i<chunk.length;i++) {
            const c=chunk[i]!;
            if(c===3 || c===27) {abort();return;}
            if(c===8 || c===127) {if(n>0)line[--n]=0;continue;}
            if(c===13 || c===10) {
              if(i+1!==chunk.length && !(c===13 && chunk[i+1]===10 && i+2===chunk.length)) {abort();return;}
              const part=line.subarray(0,n);
              if(!approved && part.equals(Buffer.from(ack,'ascii'))) {
                approved=true;line.fill(0);n=0;
                console.log(mode==='linked'?'请输入本次新密钥并回车（不回显，核对领取后才可能发送）。按 Esc 取消。':
                  '请输入本次新密钥并回车（不回显，回车后发送）。按 Esc 取消。');
                return;
              }
              if(!approved || !validKey(part) || Date.now()>=expiresAtMs) {abort();return;}
              const key=Buffer.from(part);
              clear();resolve(key);return;
            }
            if(c<32 || c>126 || n>=line.length) {abort();return;}
            line[n++]=c;
          }
        } finally {if(Buffer.isBuffer(chunk))chunk.fill(0);}
      }
      input.once('end',abort);
      input.once('error',abort);
      input.on('data',data);
      console.log('只在批准新一笔请求时输入 '+ack+' 并回车。输入不回显，Esc 取消。');
      input.resume();
    });
  } finally {line.fill(0);input.pause();input.setRawMode(false);}
}
