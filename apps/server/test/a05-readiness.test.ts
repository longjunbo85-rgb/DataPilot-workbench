import { randomUUID } from 'node:crypto';
import { copyFileSync, mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { repoRoot } from '../src/paths.js';
import { readA05Readiness } from '../src/modules/agent-provider/a05-readiness.js';
import { createTestRuntime } from './helpers.js';

const endpoint=(id: string)=>'/api/v1/projects/'+id+'/agent/a05-preflight';
const fixturePath=path.join('fixtures','synthetic','a05');
const fixtureFiles=['a03-hosts.csv','a03-contracts.csv','a03-receipts.csv'];
const safeStatus={scope:'built-in-fixture',status:'blocked',evidence:'offline-preflight',provider:'disabled',
  approval:'not-requested',quote:'not-configured',canDispatch:false,realCalls:0};
const fixture={caseId:'A03',state:'verified',anonymous:{allowedTools:['project.counts'],
  summary:{assetCount:3,metricCount:1,completedSteps:0}}};

describe('A05 离线就绪检查 · 按项目路由，只读内置样例',()=>{
  it('同一 A03 预览不取决于当前项目内容，不创建任务/预算/权限，不外发',async()=>{
    const rt=await createTestRuntime();
    try {
      async function project(name:string):Promise<string> {
        const r=await rt.app.inject({method:'POST',url:'/api/v1/projects',
          headers:{'idempotency-key':randomUUID()},payload:{name,templateId:'blank'}});
        expect(r.statusCode,r.body).toBe(201);
        return r.json().data.id as string;
      }
      const a=await project('独立空项目'), b=await project('敏感命名占位，不进入 A05');
      const changes=()=>rt.db.db.prepare('SELECT total_changes() AS n').get()?.n;
      const before=changes();
      for(const id of [a,b,a]) {
        const r=await rt.app.inject({method:'GET',url:endpoint(id),headers:{'sec-fetch-site':'same-origin'}});
        expect(r.statusCode,r.body).toBe(200);
        expect(r.headers).toMatchObject({'cache-control':'no-store','cross-origin-resource-policy':'same-origin'});
        expect(r.json().data).toEqual({projectId:id,...safeStatus,fixture});
        expect(r.body).not.toContain('敏感命名占位');
      }
      expect(changes()).toBe(before);
    } finally {await rt.close();}
  });

  it('拒绝跨源、空项目标识、浏览器声称批准、任意请求字段与 POST 探针',async()=>{
    const rt=await createTestRuntime();
    try {
      const created=await rt.app.inject({method:'POST',url:'/api/v1/projects',
        headers:{'idempotency-key':randomUUID()},payload:{name:'A05 测试项目',templateId:'blank'}});
      expect(created.statusCode,created.body).toBe(201);
      const here=endpoint(created.json().data.id);
      const rejected=[ 
        [{method:'GET',url:here,headers:{'sec-fetch-site':'cross-site'}},403],
        [{method:'GET',url:here,headers:{'sec-fetch-site':'same-site'}},403],
        [{method:'GET',url:here+'?approval=true'},400],
        [{method:'GET',url:here+'?fixture=another'},400],
        [{method:'GET',url:here,headers:{'content-type':'application/json'},payload:'{"approved":true}'},400],
        [{method:'POST',url:here,payload:{seeResults:true}},404],
        [{method:'GET',url:endpoint(randomUUID())},404],
        [{method:'GET',url:endpoint('invalid')},400]
      ] as const;
      const before=rt.db.db.prepare('SELECT total_changes() AS n').get()?.n;
      for(const [req,code] of rejected) {
        const r=await rt.app.inject(req);
        expect(r.statusCode,r.body).toBe(code);
        expect(r.json()).not.toHaveProperty('data.canDispatch',true);
      }
      expect(rt.db.db.prepare('SELECT total_changes() AS n').get()?.n).toBe(before);
    } finally {await rt.close();}
  });

  it('固定原件完整、单份缺失或被替换时，状态有别但均不进入真实审批',()=>{
    const base=realpathSync.native(tmpdir());
    const work=mkdtempSync(path.join(base,'a05-readiness-'));
    const fileDir=path.join(work,fixturePath);
    try {
      expect(readA05Readiness(work,'test-only')).toEqual({projectId:'test-only',...safeStatus,
        fixture:{caseId:'A03',state:'unavailable',anonymous:null}});
      mkdirSync(fileDir,{recursive:true});
      for (const name of fixtureFiles) copyFileSync(path.join(repoRoot,fixturePath,name),path.join(fileDir,name));
      expect(readA05Readiness(work,'test-only')).toMatchObject({fixture});
      writeFileSync(path.join(fileDir,'a03-receipts.csv'),'receipt_id,contract_id\nR9,unknown\n','utf8');
      expect(readA05Readiness(work,'test-only')).toMatchObject({...safeStatus,fixture:{state:'mismatch',anonymous:null}});
      writeFileSync(path.join(fileDir,'a03-receipts.csv'),Buffer.alloc(2_049));
      expect(readA05Readiness(work,'test-only')).toMatchObject({...safeStatus,fixture:{state:'unavailable',anonymous:null}});
    } finally {
      if(path.dirname(realpathSync.native(work))===base && path.basename(work).startsWith('a05-readiness-')){
        rmSync(work,{recursive:true,force:true});
      }
    }
  });

  it('不通过链接读取三份内容，即使链接目标恰好是正确的样例',()=>{
    const tmp=realpathSync.native(tmpdir());
    const work=mkdtempSync(path.join(tmp,'a05-linked-'));
    const linked=path.join(work,fixturePath);
    try {
      mkdirSync(path.dirname(linked),{recursive:true});
      symlinkSync(path.join(repoRoot,fixturePath),linked,process.platform==='win32'?'junction':'dir');
      expect(readA05Readiness(work,'test-only')).toMatchObject({...safeStatus,fixture:{state:'unavailable',anonymous:null}});
    } finally {
      if(path.dirname(realpathSync.native(work))===tmp && path.basename(work).startsWith('a05-linked-')){
        // Never recurse across the test junction.
        rmSync(linked,{recursive:false,force:true});
        rmSync(work,{recursive:true,force:true});
      }
    }
  });
});
