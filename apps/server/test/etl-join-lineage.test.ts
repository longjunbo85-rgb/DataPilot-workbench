import { createHash, randomUUID } from 'node:crypto';
import AdmZip from 'adm-zip';
import { mkdtempSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { repoRoot } from '../src/paths.js';
import { upstreamOrder, type readExecutionPath } from '../src/modules/etl/lineage-routes.js';
import { createTestRuntime, type TestRuntime } from './helpers.js';

type Asset={assetId:string; versionId:string};
type Trace=ReturnType<typeof readExecutionPath>;

it('共享祖先去重；环、缓存路径超深和过大的执行图均不能截断后冒充完整血缘',()=>{
  const parents:Record<string,string[]>={root:['a','b'],a:['src'],b:['src'],src:[]};
  expect(upstreamOrder('root',id=>parents[id]!)).toEqual(['src','a','b','root']);
  expect(()=>upstreamOrder('root',id=>id==='src'?['root']:parents[id]!)).toThrow('循环');
  const chain=(id:string)=>Number(id)>0?[String(Number(id)-1)]:[];
  expect(upstreamOrder('40',chain)).toHaveLength(41);
  expect(()=>upstreamOrder('41',chain)).toThrow('40 层');
  expect(()=>upstreamOrder('root',id=>id==='root'?['39','b']:id==='b'?['39']:chain(id))).toThrow('40 层');
  const tree=(n:number)=>(id:string)=>[2*Number(id),2*Number(id)+1].filter(x=>x<=n).map(String);
  expect(upstreamOrder('1',tree(200))).toHaveLength(200);
  expect(()=>upstreamOrder('1',tree(201))).toThrow('200 个版本');
});

describe('执行血缘 · 独立 v7 合成库与实际 HTTP 发布路径',()=>{
  let rt:TestRuntime, pid:string, other:string, base:string;
  async function q(url:string,payload?:object,headers?:Record<string,string>) {
    const res=await rt.app.inject({method:payload===undefined?'GET':'POST',url,payload,
      headers:headers??{'idempotency-key':randomUUID()}});
    expect(res.statusCode,url+': '+res.body.slice(0,350)).toBeLessThan(300);
    if (url.includes('/etl/lineage/')) expect(res.headers['cache-control']).toBe('no-store');
    return res.json().data;
  }
  async function upload(name:string,csv:string,previous?:Asset):Promise<Asset> {
    const sourceId=previous?(await q(base+'/assets/'+previous.assetId)).sourceId:
      (await q(base+'/data-sources',{name})).id;
    const batch=await q(base+'/ingest/batches',{sourceId});
    const prefix=base+'/ingest/batches/'+batch.id;
    const saved=await q(prefix+'/files?name='+name+'.csv',Buffer.from(csv),{'content-type':'application/octet-stream'});
    const body=previous?{groups:[{groupId:saved.groups[0].id,targetAssetId:previous.assetId}]}:{};
    return (await q(prefix+'/commit',body)).assets[0];
  }
  async function project(input:Asset,name:string,layer:string,keys:string[]):Promise<Asset> {
    const task=await q(base+'/etl/tasks',{name,layer,assetId:input.assetId,assetVersionId:input.versionId,
      columns:keys.map((source,i)=>({source,as:i===0?'id':'city'}))});
    const prefix=base+'/etl/tasks/'+task.id;
    const preview=await q(prefix+'/preview',{});
    return (await q(prefix+'/execute',{confirm:true,requestId:randomUUID(),previewHash:preview.previewHash})).artifact;
  }
  async function join(left:Asset,right:Asset) {
    const rel=await q(base+'/relationships',{
      leftAssetId:left.assetId,leftVersionId:left.versionId,leftKeys:['col_id'],
      rightAssetId:right.assetId,rightVersionId:right.versionId,rightKeys:['col_id'],cardinality:'1:1'
    });
    await q(base+'/relationships/'+rel.id+'/confirm',{reason:'合成编号双向核对'});
    const preview=await q(base+'/etl/join-tasks/preview',{name:'核验地区',layer:'DWS',query:{
      relationshipId:rel.id,joinType:'INNER',columns:[{side:'left',key:'col_id'},{side:'right',key:'col_city'}]
    }});
    return q(base+'/etl/join-tasks/'+preview.task.id+'/execute',{
      previewHash:preview.previewHash,confirm:true,acceptedImpact:true,requestId:randomUUID()
    });
  }
  const traceUrl=(out:Asset,projectId=pid)=>'/api/v1/projects/'+projectId+'/etl/lineage/'+out.versionId;
  const trace=(out:Asset):Promise<Trace>=>q(traceUrl(out));
  const denied=async(out:Asset,projectId=pid)=>{
    const res=await rt.app.inject({method:'GET',url:traceUrl(out,projectId)});
    expect(res.statusCode,res.body.slice(0,240)).toBe(projectId===pid?409:404);
    expect(res.json()).not.toHaveProperty('data');
  };
  const pair=async()=>{
    const left=await upload('clients','id,amount\n0007,100\n0012,50\n');
    const right=await upload('cities','id,city\n0007,渝中\n0012,江北\n');
    return {left,right,receipt:await join(left,right)};
  };
  beforeEach(async()=>{
    const dataRoot=mkdtempSync(path.join(repoRoot,'evidence','codex','checks','join-trace-fixture-'));
    rt=await createTestRuntime({},{dataRoot,cleanup:false});
    pid=(await q('/api/v1/projects',{name:'合成执行图'})).id;
    other=(await q('/api/v1/projects',{name:'项目隔离'})).id;
    base='/api/v1/projects/'+pid;
  });
  afterEach(async()=>{if(rt) await rt.close();});

  it('双输入实际回执可追溯；替换右表活动版本不改写历史，跨项目目标拒绝',async()=>{
    const {left,right,receipt}=await pair();
    const out=receipt.artifact;
    const before=rt.db.db.prepare('SELECT total_changes() AS n').get();
    const data=await trace(out);
    expect(data).toMatchObject({projectId:pid,granularity:'version',targetVersionId:out.versionId,branched:true,
      rootVersionIds:[left.versionId,right.versionId],stopsAtPriorNonEtlVersion:false});
    expect(data.steps.map(s=>s.versionId)).toEqual([left.versionId,right.versionId,out.versionId]);
    expect(data.steps[2]!.madeBy).toMatchObject({kind:'join',inputVersionId:null,
      inputVersionIds:[left.versionId,right.versionId],executionId:receipt.executionId,
      taskId:receipt.taskId,artifactId:out.id,attemptId:receipt.id,layer:'DWS',outputRows:2});
    expect(data.edges).toEqual(receipt.lineage.map((e:object)=>({...e,taskId:receipt.taskId,attemptId:receipt.id,artifactId:out.id})));
    await denied(out,other);
    expect(rt.db.db.prepare('SELECT total_changes() AS n').get()).toEqual(before);
    const next=await upload('cities','id,city\n0007,沙坪坝\n0012,江北\n',right);
    expect(next.versionId).not.toBe(right.versionId);
    const old=await trace(out);
    expect(old.edges).toEqual(data.edges);
    expect(old.steps[1]).toMatchObject({versionId:right.versionId,isCurrent:false});
    const boundary=await trace(next);
    expect(boundary).toMatchObject({stopsAtPriorNonEtlVersion:true,branched:false,edges:[],rootVersionIds:[next.versionId]});
  });

  it('同一 ODS 分两路投影，在 DWS 合流后再加工 ADS，5 个版本与 5 条实际依赖均可回查',async()=>{
    const src=await upload('ods','id,city\n0007,渝中\n0012,江北\n');
    const left=await project(src,'企业编号','DWD',['col_id']);
    const right=await project(src,'地区明细','DIM',['col_id','col_city']);
    const joined=(await join(left,right)).artifact;
    const fields=(await q(base+'/assets/'+joined.assetId)).fields;
    const ads=await project(joined,'结果表','ADS',fields.map((f:{stableKey:string})=>f.stableKey));
    const result=await trace(ads);
    expect(result.rootVersionIds).toEqual([src.versionId]);
    expect(result.steps.map(s=>s.versionId)).toEqual([src,left,right,joined,ads].map(s=>s.versionId));
    expect(result.steps.map(s=>s.madeBy?.layer??'ODS')).toEqual(['ODS','DWD','DIM','DWS','ADS']);
    expect(result.edges.map(e=>[e.inputVersionId,e.side,e.outputVersionId])).toEqual([
      [src.versionId,'input',left.versionId],[src.versionId,'input',right.versionId],
      [left.versionId,'left',joined.versionId],[right.versionId,'right',joined.versionId],
      [joined.versionId,'input',ads.versionId]
    ]);
    expect(result.steps[4]!.madeBy?.inputVersionId).toBe(joined.versionId);
  });

  it('单表再到双表的血缘随 ZIP 恢复，映射新版本、保留原证据且不重建任务',async()=>{
    const source=await upload('root','id,city\n0007,渝中\n0012,江北\n');
    const left=await project(source,'抽企业编号','DWD',['col_id']);
    const right=await upload('cities','id,city\n0007,渝中\n0012,江北\n');
    const {artifact:out}=await join(left,right);
    const backup=await q(base+'/backups',{});
    const response=await rt.app.inject({url:base+'/backups/'+backup.id+'/download'});
    expect(response.statusCode).toBe(200);
    const zip=new AdmZip(response.rawPayload), key='history/etl-lineage.json';
    const original=JSON.parse(zip.readAsText(key)).items;
    expect(original).toHaveLength(2);
    const headers={'content-type':'application/zip','idempotency-key':randomUUID()};
    const preview=await q('/api/v1/projects/restores/preview',response.rawPayload,headers);
    expect(preview.warnings).toContain('将恢复 2 个 ETL 产物的版本血缘，仅供查阅；不会恢复可执行任务。');
    const {project:restored}=await q('/api/v1/projects/restores',response.rawPayload,headers);
    expect(restored.id).not.toBe(pid);
    const next='/api/v1/projects/'+restored.id;
    const {items}=await q(next+'/backup-etl-lineage');
    const one=items.find((i:any)=>i.original.kind==='single');
    const two=items.find((i:any)=>i.original.kind==='join');
    expect(one.original.output.versionId).toBe(left.versionId);
    expect(two.original.output.versionId).toBe(out.versionId);
    expect(two.original.inputs.map((p:any)=>p.versionId)).toEqual([left.versionId,right.versionId]);
    expect(two.mapped.inputs[0]).toEqual(one.mapped.output);
    expect(two.mapped.inputs.map((p:any)=>p.versionId)).not.toEqual([left.versionId,right.versionId]);
    expect(two.mapped.output.assetId).not.toBe(out.assetId);
    const detail=await q(next+'/assets/'+two.mapped.output.assetId);
    expect(detail.activeVersionId).toBe(two.mapped.output.versionId);
    expect(detail.activeVersion.version.contentHash).toBe(two.original.output.contentHash);
    expect(await q('/api/v1/projects/'+other+'/backup-etl-lineage')).toEqual({items:[]});
    const db=rt.db.db;
    for(const sql of ['SELECT id FROM tasks WHERE project_id=?','SELECT id FROM etl_artifacts WHERE project_id=?',
      'SELECT id FROM permission_grants WHERE project_id=?']){
      expect(db.prepare(sql).all(restored.id)).toHaveLength(0);
    }
    const reBackup=await q(next+'/backups',{});
    const reResponse=await rt.app.inject({url:next+'/backups/'+reBackup.id+'/download'});
    expect(reResponse.statusCode,reResponse.body.slice(0,150)).toBe(200);
    const historic=JSON.parse(new AdmZip(reResponse.rawPayload).readAsText(key)).items;
    expect(historic).toEqual(items);
    expect(historic.map((r:any)=>r.original)).toEqual(original.map((r:any)=>r.original));

    // The archive checksum alone must not legitimize a missing or mis-bound edge.
    const bad=JSON.parse(zip.readAsText(key));
    bad.items.find((r:any)=>r.original.kind==='join').mapped.inputs[1].versionId=randomUUID();
    const bytes=Buffer.from(JSON.stringify(bad));
    const manifest=JSON.parse(zip.readAsText('manifest.json'));
    manifest.etlHistory.sha256=createHash('sha256').update(bytes).digest('hex');
    manifest.etlHistory.sizeBytes=bytes.byteLength;
    zip.updateFile(key,bytes);
    zip.updateFile('manifest.json',Buffer.from(JSON.stringify(manifest)));
    const rejected=await rt.app.inject({method:'POST',url:'/api/v1/projects/restores/preview',
      payload:zip.toBuffer(),headers});
    expect(rejected.statusCode,rejected.body).toBe(400);

    const before=db.prepare('SELECT count(*) n FROM projects').get();
    db.exec("CREATE TEMP TRIGGER broken_history BEFORE INSERT ON main.evidence_records WHEN NEW.kind='backup.etl-lineage.v1' BEGIN SELECT RAISE(ABORT,'test rollback'); END");
    const failed=await rt.app.inject({method:'POST',url:'/api/v1/projects/restores',payload:response.rawPayload,
      headers:{...headers,'idempotency-key':randomUUID()}});
    expect(failed.statusCode,failed.body).toBeGreaterThanOrEqual(400);
    expect(db.prepare('SELECT count(*) n FROM projects').get()).toEqual(before);
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  });

  it('右表归属异常、执行指纹不符或只剩左边时，整图拒绝，不可退化成单输入',async()=>{
    const {right,receipt}=await pair();
    const out=receipt.artifact;
    const db=rt.db.db;
    const owner=db.prepare('UPDATE asset_versions SET project_id=? WHERE id=?');
    owner.run(other,right.versionId);
    try {await denied(out);} finally {owner.run(pid,right.versionId);}
    const setHash=db.prepare('UPDATE etl_join_runs SET fingerprint=? WHERE artifact_id=?');
    setHash.run('0'.repeat(64),out.id);
    try {await denied(out);} finally {setHash.run(receipt.fingerprint,out.id);}
    expect((await trace(out)).edges).toHaveLength(2);
    // Temporary, connection-local test double: leave the stored design and real receipt intact.
    db.exec("CREATE TEMP VIEW etl_join_lineage_edges AS SELECT * FROM main.etl_join_lineage_edges WHERE side='left'");
    await denied(out);
  });
});
