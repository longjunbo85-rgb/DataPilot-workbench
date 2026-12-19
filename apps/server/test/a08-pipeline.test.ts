import {createHash,randomUUID} from 'node:crypto';
import {mkdtempSync,readFileSync} from 'node:fs';
import path from 'node:path';
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {repoRoot} from '../src/paths.js';
import {AssetService} from '../src/modules/assets/service.js';
import {AssetStorage} from '../src/modules/assets/storage.js';
import {AssetRepository} from '../src/modules/assets/repository.js';
import {ProjectRepository} from '../src/modules/projects/repository.js';
import {ProjectStorage} from '../src/modules/projects/storage.js';
import {TaskEventRepository} from '../src/modules/tasks/events.js';
import {AuditRepository} from '../src/modules/audit/repository.js';
import {getKnowledgeSnapshot} from '../src/modules/knowledge/service.js';
import type {EtlDeps} from '../src/modules/etl/service.js';
import {prepareGroup,verifyGroup} from '../src/modules/local-a08/pipeline.js';
import {createTestRuntime,type TestRuntime} from './helpers.js';

const fixtures=path.join(repoRoot,'fixtures','synthetic','a08');
const h=(b:Buffer|string)=>createHash('sha256').update(b).digest('hex');
const golden=JSON.parse(readFileSync(path.join(fixtures,'expected.json'),'utf8')) as {
  groups:{k:number;rows:number;amountFen:number;countId:string;amountId:string;
    categories:{key:string;count:number;amountFen:number}[]}[]
};
describe('A08 原生准备与复算：固定合成输入、完整来源与独立金标',()=>{
  let rt:TestRuntime,d:EtlDeps;
  beforeEach(async()=>{
    const dataRoot=mkdtempSync(path.join(repoRoot,'evidence','codex','checks','a08-pipeline-'));
    rt=await createTestRuntime({}, {dataRoot,cleanup:false});
    const {db}=rt.db,audit=new AuditRepository(db),events=new TaskEventRepository(db),projects=new ProjectRepository(db,events,audit);
    const storage=new AssetStorage(new ProjectStorage(rt.dataRoot).projectsRoot);
    const assets=new AssetService({db,audit,events,projects,storage,repo:new AssetRepository(db)});
    d={db,audit,events,projects,storage,assets};
    // Isolated unit fixture supplies the dedicated marker only; integration
    // exercises the actual controller's durable authorized provisioning.
    db.exec('CREATE TEMP TABLE engineering_a08_runs(project_id TEXT PRIMARY KEY)');
  });
  afterEach(async()=>{vi.restoreAllMocks();if(rt)await rt.close();});
  async function project(marker=true) {
    const r=await rt.app.inject({url:'/api/v1/projects',method:'POST',payload:{name:'A08 合成隔离 '+randomUUID().slice(0,8)},
      headers:{'idempotency-key':randomUUID()}});
    expect(r.statusCode,r.body).toBe(201);
    const id=r.json().data.id as string;
    if(marker)d.db.prepare('INSERT INTO temp.engineering_a08_runs VALUES(?)').run(id);
    return id;
  }
  const shaManifest=()=>h(readFileSync(path.join(fixtures,'manifest.json')));
  const tally=(q:string,p:string)=>Number(d.db.prepare('SELECT count(*) AS n FROM '+q+' WHERE project_id=?').get(p)!.n);

  it('六组组内实际封存和 12 指标对合成数学金标；真分片、来源哈希、审计持久；batch共享一次扫描，逐指标重新读取',async()=>{
    const p=await project(),all=golden.groups.map(({k})=>prepareGroup(d,p,{group:k,fault:null},fixtures));
    expect(all.map(x=>x.fixtureDigest)).toEqual(Array(6).fill(shaManifest()));
    expect(tally('assets',p)).toBe(12);
    expect(tally('t4_relationships',p)).toBe(6);
    expect(all[5]?.fact.parts.map(x=>[x.ordinal,x.partitionKey,x.period,x.rows])).toEqual([
      [1,'1','2026-01',500],[2,'2','2026-02',500]
    ]);
    let rows=0,amount=0n;
    const scan=vi.spyOn(d.assets,'iterateVersionRows');
    for(const [i,x] of all.entries()){
      scan.mockClear();
      const expected=golden.groups[i]!,result=verifyGroup(d,p,x,['count','amount']);
      const independent=expected.categories;
      expect(scan).toHaveBeenCalledTimes(2); // one read of dimension, one read of fact
      expect(result.native.versionPins.left.contentHash).toBe(x.dimension.contentHash);
      expect(result.native.versionPins.right.contentHash).toBe(x.fact.contentHash);
      expect(result.trace).toMatchObject({masterCount:4,detailCount:1000,matchedPositions:1004,digest:result.traceDigest});
      const trace=independent.map((_,j)=>({master:{part:1,row:j+2},details:Array.from({length:250},(_,n)=>{
        const i=j+1+n*4;return expected.k===6&&i>500?{part:2,row:i-499}:{part:1,row:i+1};
      })}));
      expect(result.traceDigest).toBe(h(JSON.stringify(trace)));
      const [count,money]=result.metrics;
      expect(count).toMatchObject({id:expected.countId,unit:'行',value:String(expected.rows),
        byCategory:independent.map(t=>({key:t.key,value:String(t.count)}))});
      expect(money).toMatchObject({id:expected.amountId,unit:'分',value:String(expected.amountFen),
        byCategory:independent.map(t=>({key:t.key,value:String(t.amountFen)}))});
      expect(count?.fingerprint).not.toBe(money?.fingerprint);
      expect(verifyGroup(d,p,x,['count']).metrics).toEqual([count]);
      expect(verifyGroup(d,p,x,['amount']).metrics).toEqual([money]);
      expect(scan).toHaveBeenCalledTimes(6);
      rows+=Number(count?.value);amount+=BigInt(money?.value??'0');
    }
    expect([rows,amount]).toEqual([6000,300321000n]);
    expect(tally('pair_metric_receipts',p)).toBe(0);
  });

  it('实际缺片阻断封存，重复维键阻断原生签认；两类反例不接入普通项目或修改合成原件',async()=>{
    const a=await project(),b=await project(),unrelated=await project(false),before=shaManifest();
    expect(()=>prepareGroup(d,unrelated,{group:1,fault:null},fixtures)).toThrow(expect.objectContaining({code:'FORBIDDEN'}));
    expect(tally('assets',unrelated)).toBe(0);
    expect(()=>prepareGroup(d,a,{group:6,fault:'missing-part'},fixtures)).toThrow(expect.objectContaining({
      code:'SHARD_INCOMPLETE',diagnostic:{group:6,fault:'missing-part',stage:'ingest',nativeCheck:'ingest.seal',nativeCode:'SHARD_INCOMPLETE'}
    }));
    expect(tally('assets',a)).toBe(1); // dimension only, no incomplete fact version
    expect(tally('t4_relationships',a)).toBe(0);
    expect(()=>prepareGroup(d,b,{group:1,fault:'duplicate-dim'},fixtures)).toThrow(expect.objectContaining({
      code:'CONFLICT',diagnostic:expect.objectContaining({stage:'relationship',
        relation:expect.objectContaining({leftDuplicates:1,blocked:true})})
    }));
    expect(d.db.prepare("SELECT count(*) n FROM t4_relationships WHERE project_id=? AND confirmed_at IS NOT NULL").get(b)?.n).toBe(0);
    expect(shaManifest()).toBe(before);
  });

  it('真正重新签认元→万元，旧锁定指纹阻断；同总额同笔数错组由独立坐标和金额拦截，其他组仍可查',async()=>{
    const p=await project(),unit=prepareGroup(d,p,{group:1,fault:'unit-drift'},fixtures),
      wrong=prepareGroup(d,p,{group:2,fault:'wrong-group'},fixtures),ok=prepareGroup(d,p,{group:6,fault:null},fixtures);
    const pin=()=>getKnowledgeSnapshot(d.db,p,unit.fact.assetId,unit.fact.versionId,unit.query.amount.key);
    expect(pin().confirmed?.unit).toBe('元');
    expect(()=>verifyGroup(d,p,unit,['amount'])).toThrow(expect.objectContaining({code:'CONFLICT',
      diagnostic:expect.objectContaining({stage:'verification',fault:'unit-drift',nativeCheck:'metric.pair.independent'})}));
    expect(pin()).toMatchObject({revision:4,confirmed:{unit:'万元'}});
    for(const metric of ['count','amount'] as const)
      expect(()=>verifyGroup(d,p,wrong,[metric])).toThrow(expect.objectContaining({code:'VALIDATION_FAILED',
        diagnostic:{group:2,fault:'wrong-group',stage:'golden',nativeCheck:'metric.pair.and.external-arithmetic',
          nativeCode:'VALIDATION_FAILED',assessment:{nativeMatched:true,actualRows:1000,actualAmountFen:'50052000',
            positionMismatches:2,mismatchedCategories:['C1','C2']}}}));
    expect(verifyGroup(d,p,ok,['count','amount']).metrics.map(x=>x.value)).toEqual(['1000','50056000']);
  });
});
