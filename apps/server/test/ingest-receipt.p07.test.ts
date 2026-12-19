import { afterEach, beforeEach, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { createTestRuntime, type TestRuntime } from './helpers.js';

let r:TestRuntime,p:string,source:string;
async function send(method:'GET' | 'POST',url:string,body?:any,status=200) {
  const v=await r.app.inject({method,url,headers:{'idempotency-key':randomUUID(),...(Buffer.isBuffer(body)?{'content-type':'application/octet-stream'}:{})},payload:body});
  expect(v.statusCode,v.body).toBe(status);return v.json().data;
}
beforeEach(async()=>{r=await createTestRuntime({}, {memoryDb:true});p='/api/v1/projects/'+(await send('POST','/api/v1/projects',{name:'合成回执 P07'},201)).id;source=(await send('POST',p+'/data-sources',{name:'合成'},201)).id;});
afterEach(async()=>{await r.close();});
async function batch(csv:string){const b=(await send('POST',p+'/ingest/batches',{sourceId:source},201)).id,uri=p+'/ingest/batches/'+b;
  const up=await send('POST',uri+'/files?name=sample.csv',Buffer.from(csv),201);return {b,uri,g:up.groups[0].id};}
const counts=()=>['assets','asset_versions','project_events','audit_events'].map(t=>r.db.db.prepare('SELECT count(*) n FROM '+t).get()?.n);
it('已完成批次可只读取回原行数和版本；明确再次提交不写第二次',async()=>{
  const b=await batch('id,amount\nA,10\nB,15\n');const v=await send('POST',b.uri+'/commit',{},201),n=counts(),receipt=await send('GET',b.uri+'/receipt');
  expect(receipt).toMatchObject({replayed:true,assets:v.assets,batch:{summary:{importedAssets:1,importedRows:2}}});
  expect((await send('POST',b.uri+'/commit',{})).assets).toEqual(v.assets);expect(counts()).toEqual(n);
});
it('新一批更改当前资产版本后，旧批次回执仍读原版本及行数',async()=>{
  const b=await batch('id\nA\nB\n'),first=await send('POST',b.uri+'/commit',{},201),next=await batch('id\nC\n');
  const changed=await send('POST',next.uri+'/commit',{groups:[{groupId:next.g,targetAssetId:first.assets[0].assetId}]},201);
  expect(changed.assets[0].assetId).toBe(first.assets[0].assetId);expect(changed.assets[0].versionId).not.toBe(first.assets[0].versionId);
  expect((await send('GET',b.uri+'/receipt')).assets).toEqual(first.assets);expect((await send('GET',next.uri+'/receipt')).assets).toEqual(changed.assets);
});
it('没有完成的批次和另一个项目均无回执',async()=>{const b=await batch('id\nA\n');await send('GET',b.uri+'/receipt',undefined,409);await send('POST',b.uri+'/commit',{},201);
  const other=(await send('POST','/api/v1/projects',{name:'另一合成项目'},201)).id;await send('GET','/api/v1/projects/'+other+'/ingest/batches/'+b.b+'/receipt',undefined,404);});
it('遇到不一致的旧批次台账不拼接回执也不再写入',async()=>{const b=await batch('id\nA\n');await send('POST',b.uri+'/commit',{},201);
  r.db.db.prepare("UPDATE ingest_batches SET summary=json_set(summary,'$.importedRows',17) WHERE id=?").run(b.b);
  const n=counts();await send('GET',b.uri+'/receipt',undefined,409);await send('POST',b.uri+'/commit',{},409);expect(counts()).toEqual(n);
});