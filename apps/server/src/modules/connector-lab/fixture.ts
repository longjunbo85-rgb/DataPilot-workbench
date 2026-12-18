import {createHash} from 'node:crypto';
import {closeSync,fstatSync,lstatSync,openSync,readSync,realpathSync,constants} from 'node:fs';
import path from 'node:path';
import {parseCsv} from '@datapilot/ingest';
import {
  CONNECTOR_REHEARSAL_SOURCE,type ConnectorCatalogue,type ConnectorFixture,type ConnectorProbe,type ConnectorRehearsalCase
} from '@datapilot/contracts';

export const relativeFixture='fixtures/synthetic/connector-lab/mysql-orders-v1.csv';
// T2 expects an explicit ordinal when a declared partition count is pinned.
export const fixtureName='mysql-orders-v1_part_001of001.csv';
export const maxRows=50, maxBytes=16*1024, probeMs=250, confirmationMs=5*60*1000;
export const sha=(b:Buffer|string)=>createHash('sha256').update(b).digest('hex');
export const digest=(x:unknown)=>sha(JSON.stringify(x));
const columns=[{key:'order_code',sqlType:'VARCHAR(12)'},{key:'paid_yuan',sqlType:'DECIMAL(12,2)'},
  {key:'settled_day',sqlType:'DATE'},{key:'channel',sqlType:'VARCHAR(32)'}];
const keys=columns.map(c=>c.key);
const canonical={sourceId:CONNECTOR_REHEARSAL_SOURCE,family:'mysql',mode:'synthetic-read-only',
  table:'demo.orders',revision:'orders-1',columns,orderKey:'order_code',schemaSha256:digest(columns),
  bytesSha256:'2c2e98f7e11023e67acb8eb16111a79e9c99b291810c6f01e94fe1c953b23c92',byteLength:150,expectedRows:3} as const satisfies ConnectorFixture;
export const catalogue=():ConnectorCatalogue=>({mode:'offline',fixture:canonical,
  limits:{rows:maxRows,bytes:maxBytes,probeMs,confirmationMs},realConnection:'authorization-required',externalWrites:false});
type Sample={rows:Array<{line:number;cells:string[]}>;totalFen:string};
export function fen(amount:string):bigint {
  if(!/^[0-9]{1,10}(?:\.[0-9]{1,2})?$/.test(amount))throw Error('invalid fixed decimal');
  const [int,dec='']=amount.split('.');
  return BigInt(int!)*100n+BigInt(dec.padEnd(2,'0'));
}

/** Only fixed fixture and content-addressed local copy are read. A bounded fd read cannot follow a swapped pathname
 * into an unbounded file. Opening as O_RDONLY, never writes/truncates even if the caller uses this helper incorrectly. */
export function smallRead(file:string):Buffer {
  const pre=lstatSync(file);
  if(!pre.isFile()||pre.isSymbolicLink()||pre.nlink!==1||pre.size<1||pre.size>maxBytes||
    path.relative(file,realpathSync.native(file)))throw Error('non-canonical source');
  const fd=openSync(file,constants.O_RDONLY);
  try{
    const before=fstatSync(fd);
    if(before.size!==pre.size||before.dev!==pre.dev||before.ino!==pre.ino||!before.isFile()||before.nlink!==1)throw Error('source moved');
    const bytes=Buffer.alloc(before.size+1);let filled=0;
    while(filled<bytes.length){
      const n=readSync(fd,bytes,filled,bytes.length-filled,filled);
      if(!n)break;
      filled+=n;
    }
    const after=fstatSync(fd);
    if(filled!==pre.size||after.size!==pre.size||after.mtimeMs!==before.mtimeMs)throw Error('source drift');
    return bytes.subarray(0,filled);
  }finally{closeSync(fd);}
}

export function parseSample(bytes:Buffer):Sample {
  const decoded=new TextDecoder('utf-8',{fatal:true}).decode(bytes);
  const parsed=parseCsv(decoded,{delimiter:',',maxRecords:maxRows+1});
  const header=parsed.records[0];
  if(!header||digest(header.cells)!==digest(keys)||parsed.structuralError||parsed.truncated)throw Error('invalid sample');
  const rows=parsed.records.slice(1).map(({line,cells})=>({line,cells}));
  let total=0n,last='';
  for(const {cells} of rows){
    const [code,amount,day,name]=cells;
    if(cells.length!==4||!code||!/^[A-Z][0-9]{4}$/.test(code)||last>=code||!amount||!day||
      !/^2026-(?:05|06)-[0-3][0-9]$/.test(day)||!name||name.length>32)throw Error('invalid sample keys');
    total+=fen(amount);last=code;
  }
  return {rows,totalFen:total.toString()};
}

type Unconfirmed=Omit<Extract<ConnectorProbe,{status:'ready'}>,'confirmation'>;
type ReadResult={probe:Unconfirmed;bytes:Buffer}|{probe:Exclude<ConnectorProbe,{status:'ready'}>;bytes:null};

/** Closed, in-process adapter. Scenarios alter adapter observations, not the gate result.
 * There is no network client, socket, supplied endpoint, shell command or arbitrary SQL. */
export function localProbe(root:string,scenario:ConnectorRehearsalCase):ReadResult|Promise<ReadResult>{
  const started=performance.now();
  const observed=()=>Math.max(0,Math.round(performance.now()-started));
  const fail=(status:Exclude<ConnectorProbe,{status:'ready'}>['status'],readRows=0):ReadResult=>
    ({probe:{status,fixture:canonical,readRows,elapsedMs:observed(),confirmation:null},bytes:null});
  const observedAccess=scenario==='denied'?'none':'select-only';
  if(observedAccess!=='select-only')return fail('denied');
  const observedColumns=scenario==='schema-drift'?columns.slice(0,-1):columns;
  if(digest(observedColumns)!==canonical.schemaSha256)return fail('schema-drift');
  if(scenario==='timeout')return new Promise(resolve=>setTimeout(()=>resolve(fail('timeout')),probeMs));
  try{
    const bytes=smallRead(path.resolve(root,relativeFixture));
    // Check the whole file before producing any preview (including a simulated short fetch).
    if(bytes.length!==canonical.byteLength||sha(bytes)!==canonical.bytesSha256)return fail('fixture-unavailable');
    const transport=scenario==='short-read'?bytes.subarray(0,bytes.indexOf(10,bytes.indexOf(10)+1)+1):bytes;
    const {rows,totalFen}=parseSample(transport);
    if(rows.length!==canonical.expectedRows||sha(transport)!==canonical.bytesSha256)return fail('short-read',rows.length);
    if(observed()>probeMs)return fail('timeout');
    return {probe:{status:'ready',fixture:canonical,readRows:rows.length,totalFen,rows,elapsedMs:observed()},bytes};
  }catch{return fail('fixture-unavailable');}
}

export function syncReady(root:string) {
  // Always a synchronous fresh read of the concrete bundled fixture at commit time.
  const out=localProbe(root,'ready');
  if(out instanceof Promise||!out.bytes||out.probe.status!=='ready')return null;
  return out as {bytes:Buffer;probe:Unconfirmed};
}
