/** Independent A08 acceptance oracle. Never import this from product execution.
 * Does not load the producer, fixtures, packages, SQL, data store or API results.
 * Closed forms derive from 1+...+1000 and the four arithmetic progressions. */
import { mkdirSync,lstatSync,readFileSync,writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath,pathToFileURL } from 'node:url';

export const A08_ORACLE_VERSION='datapilot.a08.series.v1';
const two=n=>String(n).padStart(2,'0');
const keys=['C1','C2','C3','C4'];
const series='Arithmetic-series formulas from A08 specification, not inferred from fixture or DataPilot results';

export function a08ExpectedGroup(k){
  if(!Number.isInteger(k)||k<1||k>6)throw RangeError('A08 group must be 1..6');
  const prefix='A08-G'+two(k);
  const categories=keys.map((key,idx)=>({
    key,count:250,amountFen:12_450_000+25_000*(idx+1)+250*k
  }));
  const rows=1_000,amountFen=50_050_000+1_000*k;
  const parts=k===6?[{
    ordinal:1,partition:'2026-01',rows:500,amountFen:12_525_000+500*k,
    categories:keys.map((key,idx)=>({key,count:125,amountFen:3_100_000+12_500*(idx+1)+125*k}))
  },{
    ordinal:2,partition:'2026-02',rows:500,amountFen:37_525_000+500*k,
    categories:keys.map((key,idx)=>({key,count:125,amountFen:9_350_000+12_500*(idx+1)+125*k}))
  }]:[{ordinal:1,partition:null,rows,amountFen,categories}];
  return {k,countId:prefix+'-COUNT',amountId:prefix+'-AMOUNT',rows,amountFen,categories,parts};
}

export function a08ExpectedAll(){
  return {version:A08_ORACLE_VERSION,method:series,unit:'fen',groups:[1,2,3,4,5,6].map(a08ExpectedGroup),
    total:{rows:6_000,amountFen:300_321_000}};
}

function cli(){
  const action=process.argv[2]??'--check';
  if(process.argv.length>3||!['--check','--write'].includes(action))
    throw Error('Usage: node scripts/a08-oracle.mjs [--check|--write]');
  const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
  const parts=['fixtures','synthetic','a08'];
  let dir=root;
  for(const name of parts){
    dir=path.join(dir,name);
    if(!lstatSync(dir,{throwIfNoEntry:false})&&action==='--write')mkdirSync(dir);
    const info=lstatSync(dir);
    if(!info.isDirectory()||info.isSymbolicLink())throw Error('A08 oracle location is not a normal fixture directory');
  }
  const out=path.join(dir,'expected.json');
  const body=Buffer.from(JSON.stringify(a08ExpectedAll(),null,2)+'\n','utf8');
  const old=lstatSync(out,{throwIfNoEntry:false});
  if(!old&&action==='--write')writeFileSync(out,body,{flag:'wx'});
  else if(!old?.isFile()||old.isSymbolicLink()||!readFileSync(out).equals(body))
    throw Error('A08 independent expected values differ or are missing; no old output was overwritten.');
  console.log('A08 independent oracle verified: 6 groups / 12 metrics / 6,000 rows / 300,321,000 fen.');
}
if(process.argv[1]&&pathToFileURL(path.resolve(process.argv[1])).href===import.meta.url)cli();
