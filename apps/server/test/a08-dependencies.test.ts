import {randomUUID} from 'node:crypto';
import {mkdtempSync,readFileSync,writeFileSync} from 'node:fs';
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
import {changeKnowledge} from '../src/modules/knowledge/service.js';
import {confirmRelationship,createCandidate} from '../src/modules/relationships/service.js';
import type {EtlDeps} from '../src/modules/etl/service.js';
import {inspectGroupDependencies,prepareGroup,verifyGuardedGroup,type A08SourcePin} from '../src/modules/local-a08/pipeline.js';
import {createTestRuntime,type TestRuntime} from './helpers.js';

const fixtures=path.join(repoRoot,'fixtures','synthetic','a08');
describe('0.9.5-preview.1 A08 原生依赖：同源重签、封存坐标与独立复算',()=>{
  let rt:TestRuntime,d:EtlDeps & {projects:ProjectRepository};
  function deps() {
    const {db}=rt.db,audit=new AuditRepository(db),events=new TaskEventRepository(db),projects=new ProjectRepository(db,events,audit);
    const storage=new AssetStorage(new ProjectStorage(rt.dataRoot).projectsRoot);
    d={db,audit,events,projects,storage,assets:new AssetService({db,audit,events,projects,storage,repo:new AssetRepository(db)})};
    // Direct module synthetic fixture; integration exercises the real durable
    // dedicated workflow record created by its explicit controller.
    db.exec('CREATE TEMP TABLE engineering_a08_runs(project_id TEXT PRIMARY KEY)');
  }
  beforeEach(async()=>{
    const dataRoot=mkdtempSync(path.join(repoRoot,'evidence','codex','checks','a08-deps-v095-'));
    rt=await createTestRuntime({}, {dataRoot,cleanup:false});deps();
  });
  afterEach(async()=>{vi.restoreAllMocks();await rt.close();});
  const remember=(p:string)=>d.db.prepare('INSERT INTO temp.engineering_a08_runs VALUES(?)').run(p);
  const changes=()=>d.db.prepare('SELECT total_changes() AS n').get()?.n;
  async function project(yes=true){
    const r=await rt.app.inject({url:'/api/v1/projects',method:'POST',payload:{name:'依赖合成隔离 '+randomUUID().slice(0,8)},
      headers:{'idempotency-key':randomUUID()}});
    expect(r.statusCode,r.body).toBe(201);
    const p=r.json().data.id as string;if(yes)remember(p);return p;
  }
  function propose(p:string,a:A08SourcePin,fieldKey:string,expectedRevision:number,unit:string){
    const target={assetId:a.assetId,assetVersionId:a.versionId,fieldKey};
    const next=changeKnowledge(d,p,{...target,kind:'candidate',expectedRevision,definition:'合成口径重新确认 '+unit,
      unit,sourceRef:'A08 明确变更测试 '+expectedRevision});
    const candidateId=next.candidates.at(-1)!.id;
    const sign=()=>changeKnowledge(d,p,{...target,kind:'decision',expectedRevision:expectedRevision+1,candidateId,reason:'式样验证'});
    return {candidateId,sign};
  }

  it('已核验与未执行组都可查依赖；元→万元与未签冻结，仅重新签成元才需人工确认后重跑当组',async()=>{
    const p=await project(),a=prepareGroup(d,p,{group:1,fault:null},fixtures),b=prepareGroup(d,p,{group:6,fault:null},fixtures);
    const left=inspectGroupDependencies(d,p,a),right=inspectGroupDependencies(d,p,b);
    expect(left).toMatchObject({state:'current',reason:null,proposed:null,snapshot:{
      assets:{dimension:{versionId:a.dimension.versionId},fact:{contentHash:a.fact.contentHash,parts:a.fact.parts}},
      fields:{amount:{revision:2,unit:'元',knowledgeId:a.query.amount.knowledgeId}},
      relationship:{id:a.query.relationId}
    }});
    expect(right.snapshot?.assets.fact.parts.map(x=>x.ordinal)).toEqual([1,2]);
    expect(right.snapshot?.assets.fact.coordinateHash).toMatch(/^[0-9a-f]{64}$/);
    const orig=verifyGuardedGroup(d,p,a,['count','amount'],left.fingerprint!);
    expect(orig.dependencyFingerprint).toBe(left.fingerprint);
    const bad=propose(p,a.fact,a.query.amount.key,2,'万元');
    expect(inspectGroupDependencies(d,p,a,{expectedFingerprint:left.fingerprint!})).toMatchObject({state:'blocked',proposed:null});
    bad.sign();
    const held=inspectGroupDependencies(d,p,a,{expectedFingerprint:left.fingerprint!});
    expect(held).toMatchObject({state:'blocked',fingerprint:null,proposed:null});
    expect(held.reason).toMatch(/万元.*不自动换算/);
    expect(()=>verifyGuardedGroup(d,p,a,['count'],left.fingerprint!)).toThrow(expect.objectContaining({code:'CONFLICT'}));
    expect(orig.metrics[1]?.value).toBe('50051000');
    const ret=propose(p,a.fact,a.query.amount.key,4,'元');
    ret.sign();
    const baseline=changes(),scan=vi.spyOn(d.assets,'iterateVersionRows');
    const fix=inspectGroupDependencies(d,p,a,{expectedFingerprint:left.fingerprint!});
    expect(fix).toMatchObject({state:'reconfirm',snapshot:{fields:{amount:{revision:6,unit:'元'}}}});
    expect(fix.fingerprint).not.toBe(left.fingerprint);
    expect(fix.proposed?.dimension).toEqual(a.dimension);
    expect(fix.proposed?.fact).toEqual(a.fact);
    expect(fix.proposed?.query.relationId).toBe(a.query.relationId);
    expect(inspectGroupDependencies(d,p,b,{expectedFingerprint:right.fingerprint!})).toEqual(right);
    expect(changes()).toBe(baseline);
    expect(scan).not.toHaveBeenCalled();
    expect(()=>verifyGuardedGroup(d,p,a,['amount'],fix.fingerprint!)).toThrow(expect.objectContaining({code:'CONFLICT'}));
    const repaired=verifyGuardedGroup(d,p,fix.proposed!,['amount'],fix.fingerprint!);
    expect(repaired.metrics.map(x=>x.value)).toEqual([orig.metrics[1]!.value]);
    expect(repaired.dependencyFingerprint).toBe(fix.fingerprint);
    expect(repaired.fingerprint).not.toBe(orig.fingerprint);
    expect(scan).toHaveBeenCalledTimes(2); // only the two original files, no duplicated scans
    expect(changes()).toBe(baseline);
  });

  it('关联键改签后，不按同名或其他项目自动替换；只有明确重签的同版本、同键 1:N 可作为新待确认范围',async()=>{
    const p=await project(),x=prepareGroup(d,p,{group:1,fault:null},fixtures),other=prepareGroup(d,p,{group:2,fault:null},fixtures);
    const before=inspectGroupDependencies(d,p,x);
    const choice=propose(p,x.dimension,x.query.master.key,2,'');
    choice.sign();
    expect(inspectGroupDependencies(d,p,x)).toMatchObject({state:'blocked',proposed:null});
    expect(inspectGroupDependencies(d,p,x,{replacementRelationId:other.query.relationId})).toMatchObject({state:'blocked',proposed:null});
    const staged=createCandidate(d,p,{leftAssetId:x.dimension.assetId,leftVersionId:x.dimension.versionId,leftKeys:[x.query.master.key],
      rightAssetId:x.fact.assetId,rightVersionId:x.fact.versionId,rightKeys:[x.query.detail.key],cardinality:'1:N',
      knowledgeIds:[choice.candidateId,x.query.detail.knowledgeId]});
    expect(inspectGroupDependencies(d,p,x,{replacementRelationId:staged.id})).toMatchObject({state:'blocked'});
    confirmRelationship(d,p,staged.id,'原封存 A08 精确重新签认');
    const proposal=inspectGroupDependencies(d,p,x,{replacementRelationId:staged.id});
    expect(proposal).toMatchObject({state:'reconfirm',snapshot:{relationship:{id:staged.id}},
      proposed:{query:{relationId:staged.id,master:{revision:4,knowledgeId:choice.candidateId}}}});
    expect(proposal.fingerprint).not.toBe(before.fingerprint);
    expect(verifyGuardedGroup(d,p,proposal.proposed!,['count'],proposal.fingerprint!).metrics[0]?.value).toBe('1000');
    const spoof=await project(false);
    expect(inspectGroupDependencies(d,spoof,proposal.proposed!)).toMatchObject({state:'blocked',snapshot:null,proposed:null});
  });

  it('重启指纹稳定、其他项目不能回放；同长度封存行内容篡改虽属元数据范围之外仍被原生真正执行拒绝',async()=>{
    const p=await project(),x=prepareGroup(d,p,{group:1,fault:null},fixtures),saved=inspectGroupDependencies(d,p,x);
    expect(saved.state).toBe('current');
    const original=rt.dataRoot;await rt.close();rt=await createTestRuntime({}, {dataRoot:original,cleanup:false});
    deps();remember(p);
    expect(inspectGroupDependencies(d,p,JSON.parse(JSON.stringify(x)))).toEqual(saved);
    const dir=d.projects.findById(p)!.directoryName,store=d.storage.rowStorePaths(dir,x.fact.versionId).rows;
    const relative=path.relative(rt.dataRoot,store);
    expect(relative).toMatch(/^projects[\\/]/);
    const bytes=readFileSync(store),edited=Buffer.from(bytes.toString().replace('"1.01"','"9.01"'));
    expect(edited.length).toBe(bytes.length);
    expect(edited).not.toEqual(bytes);
    try{
      writeFileSync(store,edited);
      // This projection only asserts that audited metadata and storage length
      // agree. Native sealed-source calculation is the final content check.
      expect(inspectGroupDependencies(d,p,x).fingerprint).toBe(saved.fingerprint);
      expect(()=>verifyGuardedGroup(d,p,x,['count','amount'],saved.fingerprint!)).toThrow(expect.objectContaining({code:'CONFLICT'}));
    }finally{writeFileSync(store,bytes);}
    expect(verifyGuardedGroup(d,p,x,['count'],saved.fingerprint!).metrics[0]?.value).toBe('1000');
    const source=saved.snapshot!.assets.fact.sourceId;
    d.assets.updateDataSource(p,source,{status:'disabled'});
    expect(inspectGroupDependencies(d,p,x,{expectedFingerprint:saved.fingerprint!})).toMatchObject({state:'blocked',snapshot:null});
  });
});
