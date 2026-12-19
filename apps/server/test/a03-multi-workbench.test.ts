import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';
import type { AssetDetail } from '@datapilot/contracts';
import { repoRoot } from '../src/paths.js';
import { createTestRuntime } from './helpers.js';

it('A03：三个真实导入资产经签认链一次三表试算及两次双表试算，独立复核金额和零分母', async () => {
  const r = await createTestRuntime();
  try {
    async function call<T>(url:string, body?: unknown, status=200, headers?:Record<string,string>):Promise<T>{
      const res=await r.app.inject({method:body===undefined?'GET':'POST',url,headers,payload:body as never});
      expect(res.statusCode,res.body).toBe(status);
      return res.json().data as T;
    }
    const {id} = await call<{id:string}>('/api/v1/projects',{name:'A03 工程验收'},201,{'idempotency-key':randomUUID()});
    const p = '/api/v1/projects/'+id;
    const {id:sourceId} = await call<{id:string}>(p+'/data-sources',{name:'三个独立合成表'},201);
    async function importTable(file:string) {
      const {id:batch} = await call<{id:string}>(p+'/ingest/batches',{sourceId},201);
      const u=p+'/ingest/batches/'+batch;
      await call(u+'/files?name='+file,readFileSync(path.join(repoRoot,'fixtures/synthetic/a03-workbench',file)),201,{'content-type':'text/csv'});
      const saved=await call<{assets:{assetId:string}[]}>(u+'/commit',{},201);
      return call<AssetDetail>(p+'/assets/'+saved.assets[0]!.assetId);
    }
    const hosts=await importTable('hosts.csv'), contracts=await importTable('contracts.csv'), receipts=await importTable('receipts.csv');
    const key=(a:AssetDetail,f:string)=>a.fields.find(x=>x.name===f)!.stableKey;
    const ref=(side:'left'|'right',a:AssetDetail,f:string)=>({side,key:key(a,f)});
    async function approved(l:AssetDetail,lk:string,r:AssetDetail,rk:string) {
      const {id:rel} = await call<{id:string}>(p+'/relationships',{
        leftAssetId:l.id, leftVersionId:l.activeVersionId, leftKeys:[key(l,lk)],
        rightAssetId:r.id,rightVersionId:r.activeVersionId,rightKeys:[key(r,rk)],cardinality:'1:N'
      },201);
      await call(p+'/relationships/'+rel+'/confirm',{reason:'核已知业务粒度和复算样例'});
      return rel;
    }
    const houseRel=await approved(hosts,'subject_id',contracts,'subject_id');
    const receiptRel=await approved(contracts,'contract_id',receipts,'contract_id');
    type Sql = {rows:Array<Array<string|null>>,totalRows:number,source:{left:{versionId:string},right:{versionId:string}},diagnostics:{amount?:Record<string,string>},lineage:Array<{left:unknown,right:unknown}>};
    const writes=r.db.db.prepare('SELECT total_changes() AS n').get();
    const first=await call<Sql>(p+'/sql/multi-pilots',{relationshipId:houseRel,joinType:'LEFT',
      columns:[ref('left',hosts,'subject_id'),ref('right',contracts,'contract_id'),ref('right',contracts,'amount')]});
    const second=await call<Sql>(p+'/sql/multi-pilots',{relationshipId:receiptRel,joinType:'LEFT',
      columns:[ref('left',contracts,'contract_id'),ref('right',receipts,'amount'),ref('right',receipts,'paid_day')],
      amount:ref('left',contracts,'amount')});
    const fullChain = await call<{
      rows: Array<Array<string|null>>; totalRows: number; sql: string;
      lineage: Array<{left:unknown;middle:unknown;right:unknown}>;
      diagnostics: {amount: Record<string,string>};
      source:{left:{versionId:string},middle:{versionId:string},right:{versionId:string}};
    }>(p+'/sql/chain-pilots', {
      relationshipIds:[houseRel,receiptRel],joinType:'LEFT',
      columns:[ref('left',hosts,'subject_id'),{side:'middle',key:key(contracts,'contract_id')},ref('right',receipts,'amount')],
      amount:{side:'middle',key:key(contracts,'amount')}
    });
    expect(fullChain.totalRows).toBe(6);
    expect(fullChain.rows).toContainEqual(['002',null,null]);
    expect(fullChain.diagnostics.amount).toMatchObject({input:'180',joined:'280',extra:'100',uniqueFiltered:'180'});
    expect(fullChain.lineage.some(row=>row.left&&row.middle===null&&row.right===null)).toBe(true);
    expect(fullChain.sql).toMatch(/JOIN[\s\S]*JOIN/i);
    expect([fullChain.source.left.versionId,fullChain.source.middle.versionId,fullChain.source.right.versionId])
      .toEqual([hosts.activeVersionId,contracts.activeVersionId,receipts.activeVersionId]);
    expect(r.db.db.prepare('SELECT total_changes() AS n').get()).toEqual(writes);
    expect(first.totalRows).toBe(5);
    expect(second.totalRows).toBe(5);
    expect(second.lineage.filter(x=>x.right===null)).toHaveLength(1);
    expect(second.diagnostics.amount).toMatchObject({input:'180',joined:'280',uniqueFiltered:'180',extra:'100',dropped:'0'});
    expect([first.source.left.versionId,first.source.right.versionId,second.source.right.versionId])
      .toEqual([hosts.activeVersionId,contracts.activeVersionId,receipts.activeVersionId]);
    const cents=(s:string)=>BigInt(s.replace('.',''));
    // Independent, per-subject and per-contract reduction of the two actual SQL result sets.
    const totals:Record<string,{due:bigint;june:bigint;july:bigint}>={};
    for(const [host,contract,due] of first.rows) {
      const x=totals[host!]??={due:0n,june:0n,july:0n};
      if(!contract || !due) continue;
      x.due+=cents(due);
      for(const [linked,paid,day] of second.rows) {
        if(linked!==contract || !paid || !day) continue;
        if(day<='2026-06-30') x.june+=cents(paid);
        if(day<='2026-07-31') x.july+=cents(paid);
      }
    }
    const basisPoints=(paid:bigint,due:bigint)=>due?(paid*10000n+due/2n)/due:null;
    expect(totals['001']).toEqual({due:15000n,june:5000n,july:6000n});
    expect([basisPoints(totals['001']!.june,totals['001']!.due),basisPoints(totals['001']!.july,totals['001']!.due)]).toEqual([3333n,4000n]);
    expect(basisPoints(totals['002']!.june,totals['002']!.due)).toBeNull();
    expect(totals['003']!.due).toBe(3000n);
  } finally { await r.close(); }
},20000);