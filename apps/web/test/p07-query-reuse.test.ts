import { describe, expect, it } from 'vitest';
import { canLoadQuery, readShelf, reuseState, writeShelf, type QuerySource } from '../src/pages/sqlShelf';

const v1: QuerySource={projectId:'project1',assetId:'asset1',versionId:'version1',versionNumber:1,
  schemaHash:'a'.repeat(64),contentHash:'b'.repeat(64)};
const v2: QuerySource={...v1,versionId:'version2',versionNumber:2,contentHash:'c'.repeat(64)};
const query='SELECT * FROM input WHERE col_code = ? LIMIT 10';
function storage(){const map=new Map<string,string>();return {map,getItem:(k:string)=>map.get(k)??null,setItem:(k:string,v:string)=>{map.set(k,v);}};}
describe('P07 version-aware reuse: draft and read-only history',()=>{
 it.each(['drafts','recent'] as const)('%s stores version facts only; no rows, parameters or extra keys',kind=>{
   const s=storage(),extra={...v1,params:['private-bind'],rows:[['private-row']]};
   expect(writeShelf(s,'project1','asset1',kind,query,'复核',new Date(),extra)).toBe(true);
   expect(readShelf(s,'project1','asset1')[kind][0]?.source).toEqual(v1);
   expect([...s.map.values()][0]).not.toMatch(/private-bind|private-row|"params"|"rows"/);
 });
 it.each(['drafts','recent'] as const)('%s preserves the previous version of a same-name configuration',kind=>{
   const s=storage();for(const pin of [v1,v2,v2])expect(writeShelf(s,'project1','asset1',kind,query,'同名',new Date(),pin)).toBe(true);
   expect(readShelf(s,'project1','asset1')[kind].map(x=>x.source?.versionId)).toEqual(['version2','version1']);
 });
 it.each([{pin:v1,status:'exact',ready:true,reviewed:true},{pin:v2,status:'changed',ready:false,reviewed:true},
   {pin:undefined,status:'legacy',ready:false,reviewed:true},{pin:{...v1,contentHash:'e'.repeat(64)},status:'blocked',ready:false,reviewed:false},
   {pin:{...v1,versionNumber:2},status:'blocked',ready:false,reviewed:false},{pin:{...v1,schemaHash:'e'.repeat(64)},status:'blocked',ready:false,reviewed:false},
   {pin:{...v1,projectId:'project2'},status:'blocked',ready:false,reviewed:false},{pin:{...v1,assetId:'asset2'},status:'blocked',ready:false,reviewed:false}
 ])('reuse state: $status / $pin.versionId',({pin,status,ready,reviewed})=>{
   const state=reuseState(pin,v1);expect(state).toBe(status);expect(canLoadQuery(state,false)).toBe(ready);expect(canLoadQuery(state,true)).toBe(reviewed);
 });
 it('malformed or out-of-scope saved version cannot fall back to a legacy unversioned draft',()=>{
   const s=storage();writeShelf(s,'project1','asset1','drafts',query,'test',new Date(),v1);
   const [key,raw]=[...s.map.entries()][0]!;
   for(const source of [null,{...v1,versionId:''},{...v1,projectId:'project2'},{...v1,schemaHash:'broken'}]){
     const decoded=JSON.parse(raw);decoded.drafts[0].source=source;s.setItem(key,JSON.stringify(decoded));
     expect(readShelf(s,'project1','asset1').drafts).toEqual([]);
   }
   expect(writeShelf(s,'project2','asset1','drafts',query,'no',new Date(),v1)).toBe(false);
 });
 it('legacy drafts remain available but never ride an exact-version approval',()=>{
   const s=storage();writeShelf(s,'project1','asset1','drafts',query,'旧稿');
   const d=readShelf(s,'project1','asset1').drafts[0]!;
   expect(canLoadQuery(reuseState(d.source,v1),false)).toBe(false);
   expect(canLoadQuery(reuseState(d.source,{...v1,schemaHash:''}),true)).toBe(false);
 });
});
