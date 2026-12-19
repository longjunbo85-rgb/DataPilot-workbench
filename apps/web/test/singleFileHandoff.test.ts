import { describe,expect,it } from 'vitest';
import { prepareSingleFile,readSingleFile,forgetSingleFile,singleFileError,expireFileOnNavigation } from '../src/lib/singleFileHandoff';
const file = (name:string, size=128) => ({ name,size }) as File;
describe('只在浏览器内保留单文件，须先确认项目/来源',()=>{
 it('accepts the two declared kinds and exact byte limit, not empty or disguised suffixes',()=>{
   for (const n of ['预约.csv','表.XLSX']) expect(singleFileError(file(n,10*1024*1024))).toBeNull();
   for(const f of [file('表.csv.exe'),file('空.csv',0),file('超.xlsx',10*1024*1024+1)])expect(singleFileError(f)).toBeTruthy();
 });
 it('binds one opaque ticket to one destination; no filename nor bytes in history',()=>{
   const f=file('私有编号.csv'), q=prepareSingleFile('projectA',f); const t=q.state.singleFileTicket;
   expect(JSON.stringify(q)).not.toContain('私有');expect(q.pathname).toBe('/projects/projectA/assets/import');
   expect(readSingleFile('projectA',t)).toBe(f);expect(readSingleFile('projectB',t)).toBeNull();expect(readSingleFile('projectA',{})).toBeNull();
   forgetSingleFile('projectB',t);expect(readSingleFile('projectA',t)).toBe(f);
   forgetSingleFile('projectA',t);expect(readSingleFile('projectA',t)).toBeNull();
 });
 it('new selection or departure invalidates the previous ticket; returning does not reupload',()=>{
   const f=file('1.csv'),first=prepareSingleFile('p',f),second=prepareSingleFile('p',f);
   expect(readSingleFile('p',first.state.singleFileTicket)).toBeNull();
   expireFileOnNavigation(second.pathname);expect(readSingleFile('p',second.state.singleFileTicket)).toBe(f);
   expireFileOnNavigation('/projects/other/assets/import');expect(readSingleFile('p',second.state.singleFileTicket)).toBeNull();
 });
});