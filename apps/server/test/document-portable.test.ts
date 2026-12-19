import { createHash,randomUUID } from 'node:crypto';
import { existsSync,mkdtempSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { LocalKnowledgeDocument, PortableDocumentIdentity } from '@datapilot/contracts';
import { afterEach,beforeEach,describe,expect,it } from 'vitest';
import { withTransaction } from '../src/db/transaction.js';
import {
  parsePortableDocumentSelections,planPortableRestore,validatePortableDocuments
} from '../src/modules/knowledge/document-portable.js';
import { DocumentLibrary } from '../src/modules/knowledge/documents-store.js';
import { repoRoot } from '../src/paths.js';

const digest=(data:Buffer)=>createHash('sha256').update(data).digest('hex');
const pick=(d:LocalKnowledgeDocument,n=d.latest.revision):PortableDocumentIdentity=>{
  const version=d.revisions.find(x=>x.revision===n)!;
  return {id:d.id,revision:n,sha256:version.sha256};
};
const first=Buffer.from('\uFEFF# 版本一\r\n合成规则：每份合同计一次。\r\n');
const second=Buffer.from('# 中间版本\n这一版只用于测试缺失引用。\n');

describe('preview.10 明确选择的便携文档：独立附库 v1、原字节与崩溃补偿',()=>{
  let main:DatabaseSync,library:DocumentLibrary,root:string;
  const file=()=>path.join(root,'knowledge-documents','library.sqlite');
  const add=(p=randomUUID())=>{main.prepare('INSERT INTO projects VALUES(?,?)').run(p,'active');return p;};
  const annexCount=(p:string)=>{
    if(!existsSync(file()))return [0,0];
    const db=new DatabaseSync(file(),{readOnly:true});
    try{return ['documents','revisions'].map(t=>Number(db.prepare('SELECT count(*) n FROM '+t+' WHERE project=?').get(p)?.n));}
    finally{db.close();}
  };
  beforeEach(()=>{
    root=mkdtempSync(path.join(repoRoot,'evidence','codex','checks','portable-documents-'));
    // This suite asserts on the physical annex; a RAM main must intentionally keep its annex in RAM.
    main=new DatabaseSync(path.join(root,'projects.sqlite'));
    main.exec('CREATE TABLE projects(id TEXT PRIMARY KEY,status TEXT NOT NULL) STRICT');
    library=new DocumentLibrary(main,root);
  });
  afterEach(()=>{library.close();main.close();});

  it('原范围浏览为空不创建附库；捕获只取明确选中的版本和字节，跨项目、假 SHA 或重复版本拒绝',()=>{
    const p=add(),q=add();
    expect(library.capture(p,[])).toEqual([]);
    expect(existsSync(file())).toBe(false);
    const v1=library.import(p,'规则.md',first).document;
    const v2=library.import(p,'讲义.md',second,v1).document;
    const foreign=library.import(q,'规则.md',first).document;
    const select=pick(v1);
    expect(library.capture(p,[select])).toEqual([{...select,filename:'规则.md',bytes:first.length,lineCount:2,
      importedAt:v1.latest.importedAt,content:first}]);
    expect(()=>library.capture(p,[pick(foreign)])).toThrow(/找不到/);
    expect(()=>library.capture(p,[{...select,sha256:'0'.repeat(64)}])).toThrow(/SHA-256/);
    expect(()=>library.capture(p,[select,select])).toThrow(/重复/);
    expect(()=>library.capture(p,[{...select,revision:3}])).toThrow(/找不到/);
    library.archive(p,v1.id,v2.generation,true);
    expect(library.capture(p,[select])[0]?.content).toEqual(first);
    expect(annexCount(p)).toEqual([1,2]);
    expect(annexCount(q)).toEqual([1,1]);
  });

  it('稀疏版本带新 ID 和同 SHA，映射后准确回原行；同字节的遗漏原版本仍不能偷换为新版',()=>{
    const p=add(),target=randomUUID();
    const original=library.import(p,'规则.md',first).document;
    const v2=library.import(p,'规则.md',second,original).document;
    const v3=library.import(p,'规则.md',first,v2).document;
    expect(v3.revisions.map(x=>x.revision)).toEqual([3,2,1]);
    const selections=[pick(v3,3),pick(v3,2)],plan=planPortableRestore(library.capture(p,selections));
    const targets=withTransaction(main,()=>{
      add(target);
      return library.restoreNew(target,plan);
    });
    expect(targets.map(x=>[x.source.revision,x.target.revision])).toEqual([[2,1],[3,2]]);
    expect(targets[0]?.target.id).toBe(targets[1]?.target.id);
    expect(targets[0]?.target.id).not.toBe(original.id);
    expect(targets[1]?.target.sha256).toBe(pick(original).sha256);
    expect(annexCount(p)).toEqual([1,3]);expect(annexCount(target)).toEqual([1,2]);
    const copied=library.list(target).documents[0]!;
    expect(copied).toMatchObject({state:'archived',latest:{filename:'规则.md',importedAt:v3.latest.importedAt}});
    expect(library.searchRanges(target,'计一次',false).items).toEqual([]);
    expect(library.searchRanges(target,'计一次',true,true).items).toMatchObject([{state:'history',revision:{revision:2}}]);
    const ref={...targets[1]!.target,fromLine:1,toLine:2};
    expect(library.range(target,ref).lines).toEqual([
      {number:1,text:'# 版本一'},{number:2,text:'合成规则：每份合同计一次。'}
    ]);
    expect(()=>library.range(target,{...pick(original),fromLine:1,toLine:2})).toThrow(/找不到/);
    library.close();library=new DocumentLibrary(main,root);
    expect(library.download(target,ref.id,ref.revision).content).toEqual(first);
    expect(library.download(p,original.id,2).content).toEqual(second);
    expect(()=>library.purgeRestoredProject(target,targets.map(x=>x.target))).toThrow(/已存在/);
    expect(()=>withTransaction(main,()=>library.restoreNew(target,plan))).toThrow(/不会合并或覆盖/);
    const db=new DatabaseSync(file(),{readOnly:true});
    try{expect(db.prepare('PRAGMA user_version').get()?.user_version).toBe(1);}finally{db.close();}
  });

  it('拒绝伪内容、路径、可疑凭据、清单扩展、重复旧名称和超过容量；不更改本地原件',()=>{
    const p=add(),a=library.import(p,'旧名.md',first).document;
    const v=library.capture(p,[pick(a)])[0]!;
    for(const raw of [
      [{...v,extra:true}],[{...v,lineCount:3}],[{...v,bytes:1}],[{...v,filename:'../逃逸.txt'}],
      [{...v,filename:'C:\\假目录\\资料.md'}],[{...v,filename:'\\\\离线示例\\资料.md'}],
      [{...v,filename:'Ｃ：／伪路径.md'},{...v,filename:'./同名.md'}],[{...v,filename:'CON.txt'}],[{...v,filename:'secrets-example.md'}],
      [{...v,content:Buffer.alloc(v.bytes,0x41)}],[{...v,importedAt:'2026-02-31T00:00:00.000Z'}]
    ])expect(()=>validatePortableDocuments(raw)).toThrow();
    for(const sample of ['示例本机路径 E:\\synthetic\\fixture',
      '路径：/home/synthetic/fixture','地址 file:///fake/root',
      '本机 \\\\synthetic\\example','api_key = fake_value_for_rejection_test','Authorization: Bearer fake_test_only']) {
      const raw=Buffer.from(sample);
      expect(()=>validatePortableDocuments([{...v,content:raw,sha256:digest(raw),bytes:raw.length,lineCount:1}]),sample)
        .toThrow(/凭据或本机绝对路径/);
    }
    const lexical=library.import(p,'敏感路径仅用于合成测试.txt',Buffer.from('位置 C:\\synthetic\\fixture')).document;
    expect(()=>library.capture(p,[pick(lexical)])).toThrow(/凭据或本机绝对路径/);
    expect(library.download(p,lexical.id,1).content.toString()).toBe('位置 C:\\synthetic\\fixture');
    library.import(p,'改名.md',second,a);
    const b=library.import(p,'Ｏld.md',first).document;
    library.import(p,'旧名.MD',second,b);
    expect(()=>library.capture(p,[pick(a),{...pick(b),revision:2,sha256:digest(second)}])).toThrow(/文档名称相同/);
    expect(()=>parsePortableDocumentSelections(Array.from({length:33},(_,i)=>({id:randomUUID(),revision:1,sha256:String(i).padStart(64,'0')}))))
      .toThrow(/32 个/);
    expect(()=>parsePortableDocumentSelections(Array(1))).toThrow(/空白版本/);
    expect(annexCount(p)).toEqual([3,5]);
  });

  it('主库失败可在重启用精确暂存标记补偿；拒绝多删或删其他项目；未写入和重复恢复可安全重试',()=>{
    const p=add(),target=randomUUID(),base=library.import(p,'原件.md',first).document;
    const v2=library.import(p,'原件.md',second,base).document;
    const plan=planPortableRestore(library.capture(p,[pick(base),pick(v2)]));
    const expected=plan.mappings.map(x=>x.target);
    expect(library.purgeRestoredProject(target,expected)).toBe(false);
    expect(()=>library.restoreNew(p,plan)).toThrow(/事务/);
    expect(()=>withTransaction(main,()=>{add(target);library.restoreNew(target,plan);throw new Error('synthetic-main-abort');}))
      .toThrow('synthetic-main-abort');
    expect(annexCount(target)).toEqual([1,2]);
    expect(()=>library.list(target)).toThrow(/项目不存在/);
    library.close();library=new DocumentLibrary(main,root);
    expect(()=>library.purgeRestoredProject(target,[expected[0]!])).toThrow(/范围/);
    expect(()=>library.purgeRestoredProject(target,[expected[0]!,{...expected[1]!,sha256:'a'.repeat(64)}])).toThrow(/范围/);
    expect(annexCount(target)).toEqual([1,2]);
    expect(withTransaction(main,()=>library.purgeRestoredProject(target,expected))).toBe(true);
    expect(library.purgeRestoredProject(target,expected)).toBe(false);
    expect(annexCount(target)).toEqual([0,0]);
    expect(library.download(p,base.id,1).content).toEqual(first);
    expect(withTransaction(main,()=>{add(target);return library.restoreNew(target,plan);})).toEqual(plan.mappings);
    expect(annexCount(target)).toEqual([1,2]);
  });

  it('在有持久业务文档的附库中复核映射并回滚任何失败的部分写入；不创建旧 ID 指向',()=>{
    const p=add(),target=randomUUID(),base=library.import(p,'说明.md',first).document;
    const v2=library.import(p,'说明.md',second,base).document;
    const plan=planPortableRestore(library.capture(p,[pick(base),pick(v2)]));
    expect(()=>withTransaction(main,()=>{
      add(target);
      const m0=plan.mappings[0]!,m1=plan.mappings[1]!;
      library.restoreNew(target,{...plan,mappings:[{...m0,target:{...m0.target,id:base.id}},
        {...m1,target:{...m1.target,id:base.id}}]});
    })).toThrow(/独立的新文档 ID/);
    expect(annexCount(target)).toEqual([0,0]);
    const handle=(library as unknown as {handle:DatabaseSync}).handle;
    handle.exec("CREATE TEMP TRIGGER reject_copy BEFORE INSERT ON revisions WHEN NEW.revision=2 BEGIN SELECT RAISE(ABORT,'test-annex-rollback'); END;");
    expect(()=>withTransaction(main,()=>{add(target);library.restoreNew(target,plan);})).toThrow(/本地文档库不可用/);
    expect(annexCount(target)).toEqual([0,0]);
    expect(annexCount(p)).toEqual([1,2]);
    expect(main.prepare('SELECT id FROM projects WHERE id=?').get(target)).toBeUndefined();
    handle.exec('DROP TRIGGER reject_copy');
  });
});
