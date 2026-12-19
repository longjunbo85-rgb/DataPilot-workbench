// Strict path and content checks for this project's Windows demo package.
// There is deliberately no input path, extraction destination or glob from CLI.
import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import AdmZip from 'adm-zip';

export const repo=path.resolve(fileURLToPath(new URL('..',import.meta.url)));
export const hash=b=>createHash('sha256').update(b).digest('hex');
export const rootLabel='DataPilot-Node24';
export const launcher='双击启动.cmd';
export const portableLauncher='独立数据目录.cmd';
export const manual='00-请先阅读-需要Node24.txt';
export function safe(name) {
  assert(typeof name==='string' && name.length>0 && name.length<=180 && !path.isAbsolute(name));
  const parts=name.split('/');
  for (const x of parts) {
    assert(/^[\p{L}\p{N}_.@-]+$/u.test(x) && x!=='.' && x!=='..' && !x.endsWith('.') &&
      !/^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(x),'unsafe package member');
  }
  return name;
}
export function check(p,dir) {
  const st=lstatSync(p);
  assert(!st.isSymbolicLink() && (dir?st.isDirectory():st.isFile()&&st.nlink===1) &&
    path.relative(p,realpathSync.native(p))==='','unexpected link, hardlink or device');
  return st;
}
export function verifyRoot() {
  assert(process.platform==='win32' && process.versions.node.split('.')[0]==='24','Windows with Node.js 24.x required');
  assert(/^[A-Za-z]:[\\/]/.test(repo) && path.relative(repo,process.cwd())==='','run from the project root');
  check(repo,true);
  assert(JSON.parse(readFileSync(path.join(repo,'package.json'),'utf8')).name==='datapilot');
}
export function under(base,name) {
  safe(name);
  const full=path.resolve(base,...name.split('/'));
  assert(path.relative(base,full).split(path.sep).join('/')===name && full.startsWith(base+path.sep));
  return full;
}
export function directory(base,name,create=false) {
  check(base,true);
  let ptr=base;
  for(const part of safe(name).split('/')) {
    ptr=under(ptr,part);
    if(create && !lstatSync(ptr,{throwIfNoEntry:false})) mkdirSync(ptr);
    check(ptr,true);
  }
  return ptr;
}
export function source(name,limit=8*1024*1024) {
  const file=under(repo,name);
  if(name.includes('/')) directory(repo,name.slice(0,name.lastIndexOf('/')));
  const st=check(file,false);assert(st.size<=limit,'source too large');
  const bytes=readFileSync(file);assert(bytes.length===st.size);
  return bytes;
}
export function freshFile(base,name,bytes) {
  const file=under(base,name);
  if(name.includes('/')) directory(base,name.slice(0,name.lastIndexOf('/')),true);
  check(path.dirname(file),true);
  writeFileSync(file,bytes,{flag:'wx'});
  assert(check(file,false).size===bytes.length && hash(readFileSync(file))===hash(bytes));
}

const forbidden=[
  ['private key',/-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/],
  ['token',/\b(?:sk-(?:proj-)?[a-z0-9_-]{20,}|gh[pousr]_[a-z0-9]{24,}|github_pat_[a-z0-9_]{30,}|xox[baprs]-[a-z0-9-]{16,}|AKIA[A-Z0-9]{16})\b/i],
  ['authorization',/\bBearer\s+[a-z0-9._=-]{14,}/i],
  ['credential literal',/(?:["']?(?:password|passwd|secret|api[_-]?key|access[_-]?token|private[_-]?key)["']?)\s*[:=]\s*["'][a-z0-9._=+-]{10,}["']/i],
  ['credential in URL',/\b(?:https?|mysql|postgres(?:ql)?|ssh):\/\/[^\s/:@]{1,64}:[^\s/@]{1,128}@/i],
  ['machine path',/(?:^|[\s"'(=])(?:[a-z]:\\+|[a-z]:\/(?!\/)|\/(?:home|Users|root)\/[^/\s]+\/)|file:\/\/\/[a-z]:[\\/]/i],
  ['source map',/sourceMappingURL\s*=/],
  ['online model adapter',/api\.deepseek\.com|api\.openai\.com|DATAPILOT_LLM_(KEY|URL|MODEL)/i]
];
export function review(name,bytes) {
  safe(name);
  assert(name===launcher || name===portableLauncher || name===manual || name==='package.json' || name==='manifest.json' ||
    name==='THIRD-PARTY-NOTICES.txt' || name==='db/simulation/agent-provider.sql' || /^(?:start|service|pilot-worker|join-worker|chain-worker|cold-backup|portable-layout|portable-chooser)\.mjs$/.test(name) ||
    /^apps\/web\/dist\/(?:index\.html|help\.html|help\.js|ledger\.html|ledger\.js|theme-init\.js|favicon\.svg|assets\/[a-zA-Z0-9_-]+\.(?:js|css))$/.test(name) ||
    /^db\/migrations\/\d{3}_[a-z0-9_]+\.sql$/.test(name) ||
    name==='fixtures/synthetic/group-ratio.csv' || name==='fixtures/synthetic/connector-lab/mysql-orders-v1.csv' ||
    /^fixtures\/synthetic\/a07\/(?:manifest\.json|units\.csv|funding\.csv|receipts_part_00[12]of002\.csv)$/.test(name) ||
    /^fixtures\/synthetic\/a03-workbench\/(?:hosts|contracts|receipts)\.csv$/.test(name) ||
    /^fixtures\/synthetic\/a05\/a03-(?:hosts|contracts|receipts)\.csv$/.test(name) ||
    /^fixtures\/synthetic\/a08\/(?:manifest\.json|expected\.json|README\.md|dimensions\/dim_g0[1-6]\.csv|facts\/fact_g(?:0[1-5]|06_part_00[12]of002)\.csv|docs\/(?:schema\.sql|rules\.json|mapping\.json|source-row-index\.csv))$/.test(name),'not allowlisted: '+name);
  assert(bytes.length>0 && bytes.length<=8*1024*1024);
  const text=bytes.toString('utf8');
  assert(Buffer.from(text).equals(bytes) && !text.includes('\0'),'non-text payload: '+name);
  const baseVariants=[repo,repo.replaceAll('\\','/'),repo.replaceAll('\\','\\\\')];
  for(const root of baseVariants) assert(!text.toLowerCase().includes(root.toLowerCase()),'build path: '+name);
  assert(!text.includes('SQLite format 3'),'database header in '+name);
  for (const [reason,pattern] of forbidden) assert(!pattern.test(text),reason+' in '+name);
}
export function packageFiles(files) {
  const zip=new AdmZip();
  for(const [name,bytes] of files) {
    review(name,bytes);
    const e=zip.addFile(rootLabel+'/'+name,bytes,'',0o644);
    e.header.time=new Date(2020,0,1,0,0,0);
  }
  return zip.toBuffer();
}
export function validateArchive(blob,expected,out) {
  assert(blob.length<=20*1024*1024 && expected.size<600);
  const entries=new AdmZip(blob).getEntries(),seen=new Set();
  assert(entries.length===expected.size);
  let total=0;
  for (const e of entries) {
    safe(e.entryName);
    assert(e.entryName.startsWith(rootLabel+'/') && !e.isDirectory && !e.comment &&
      !seen.has(e.entryName.toLowerCase()) && ((e.attr>>>16)&0xf000)!==0xa000);
    seen.add(e.entryName.toLowerCase());
    const name=e.entryName.slice(rootLabel.length+1);
    const reference=expected.get(name);
    assert(reference && reference.length===e.header.size,'size mismatch or unexpected entry');
    total+=reference.length;
    assert(total<=24*1024*1024);
    const bytes=e.getData();
    assert(hash(reference)===hash(bytes),'archive hash mismatch');
    review(name,bytes);
    if(out) freshFile(out,name,bytes);
  }
  return total;
}
