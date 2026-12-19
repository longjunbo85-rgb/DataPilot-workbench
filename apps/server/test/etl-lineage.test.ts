import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { createTestRuntime } from './helpers.js';

it('三次真实 ETL 执行的 ADS 产物可沿成功回执追到原始版本，并拒绝跨项目',async()=>{
  const rt=await createTestRuntime();
  try {
    async function q(url:string,payload?:object|Buffer,status=200,headers?:Record<string,string>) {
      const res=await rt.app.inject({method:payload===undefined?'GET':'POST',url,payload,headers});
      expect(res.statusCode,res.body).toBe(status);
      return res.json().data;
    }
    const uid=()=>({'idempotency-key':randomUUID()});
    const pid=(await q('/api/v1/projects',{name:'ODS→ADS 合成回归'},201,uid())).id;
    const other=(await q('/api/v1/projects',{name:'隔离对照'},201,uid())).id;
    const base='/api/v1/projects/'+pid;
    const sourceId=(await q(base+'/data-sources',{name:'ODS 原始文件'},201)).id;
    const batch=(await q(base+'/ingest/batches',{sourceId},201)).id;
    const path=base+'/ingest/batches/'+batch;
    await q(path+'/files?name=ods.csv',Buffer.from('id,amount\n0007,50.00\n0012,50.00\n'),201,{'content-type':'text/csv'});
    const first=(await q(path+'/commit',{},201)).assets[0];
    const actual=[first.versionId];
    let input=first;
    for(const layer of ['DWD','DWS','ADS']) {
      const task=(await q(base+'/etl/tasks',{assetId:input.assetId,assetVersionId:input.versionId,
        name:layer+' 分层合成检验',layer,columns:[{source:'col_id',as:'id'},{source:'col_amount',as:'amount'}]},201)).id;
      const preview=await q(base+'/etl/tasks/'+task+'/preview',{});
      expect(preview.outputRows).toBe(2);
      input=(await q(base+'/etl/tasks/'+task+'/execute',{confirm:true,previewHash:preview.previewHash,requestId:randomUUID()},201)).artifact;
      actual.push(input.versionId);
    }
    const tracePath='/etl/lineage/'+actual.at(-1);
    const changes=rt.db.db.prepare('SELECT total_changes() AS n').get();
    const trace=await q(base+tracePath);
    expect(trace.granularity).toBe('version');
    expect(trace.steps.map((s:{versionId:string})=>s.versionId)).toEqual(actual);
    expect(trace.steps.map((s:{madeBy?:{layer:string}})=>s.madeBy?.layer??'原始')).toEqual(['原始','DWD','DWS','ADS']);
    expect(trace.steps.slice(1).map((s:{madeBy:{inputVersionId:string}})=>s.madeBy.inputVersionId)).toEqual(actual.slice(0,-1));
    await q('/api/v1/projects/'+other+tracePath,undefined,404);
    expect(rt.db.db.prepare('SELECT total_changes() AS n').get()).toEqual(changes);
    const original=await q(base+'/assets/'+first.assetId);
    expect(original.activeVersionId).toBe(first.versionId);
  } finally { await rt.close(); }
},20000);
