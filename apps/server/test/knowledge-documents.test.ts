import { createHash,randomUUID } from 'node:crypto';
import { existsSync,mkdtempSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import AdmZip from 'adm-zip';
import { KNOWLEDGE_DOCUMENT_LIMITS as limit,KNOWLEDGE_DOCUMENT_MIME as MIME } from '@datapilot/contracts';
import { afterEach,beforeEach,describe,expect,it } from 'vitest';
import { repoRoot } from '../src/paths.js';
import { createTestRuntime,type TestRuntime } from './helpers.js';

const needle='蓝桥回款参考单位';
const note=Buffer.from('\uFEFF# 合成业务说明\r\n\r\n## 第一期\r\n'+needle+'：人民币元\r\n<b>只是原文</b>\r\n');
const improved=Buffer.from('# 第 2 期\n蓝桥月度批次使用元\n');

describe('本地文档库：项目隔离、字节版本和只读定位',()=>{
  let rt:TestRuntime,root:string,p:string,q:string;
  const base=(id=p)=>'/api/v1/projects/'+id+'/knowledge/documents';
  const file=()=>path.join(root,'knowledge-documents','library.sqlite');
  const scoped={source:'local-document-library',usedForExecution:false,includedInProjectBackup:false,includedInColdBackup:false};
  async function post(url:string,body:object,status=200) {
    const r=await rt.app.inject({url,method:'POST',payload:body,headers:{'idempotency-key':randomUUID()}});
    expect(r.statusCode,url+' '+r.body.slice(0,450)).toBe(status);
    return r.json().data??r.json().error;
  }
  async function get(url:string,status=200) {
    const r=await rt.app.inject({url});
    expect(r.statusCode,url+' '+r.body.slice(0,500)).toBe(status);
    if(url.startsWith(base())) {
      expect(r.headers['cache-control']).toBe('no-store');
      expect(r.headers['cross-origin-resource-policy']).toBe('same-origin');
    }
    return r;
  }
  async function upload(filename:string,content:Buffer,url=base(),status=201,extra:Record<string,string>={}) {
    const r=await rt.app.inject({url,method:'POST',payload:content,
      headers:{'content-type':MIME,'x-datapilot-file-name':encodeURIComponent(filename),...extra}});
    expect(r.statusCode,url+' '+r.body.slice(0,400)).toBe(status);
    return r.json().data??r.json().error;
  }
  async function project(name:string) {
    return (await post('/api/v1/projects',{name,templateId:'blank'},201)).id as string;
  }
  beforeEach(async()=>{
    root=mkdtempSync(path.join(repoRoot,'evidence','codex','checks','knowledge-documents-'));
    rt=await createTestRuntime({},{dataRoot:root,cleanup:false});
    p=await project('合成文档隔离甲');q=await project('合成文档隔离乙');
  });
  afterEach(async()=>{if(rt)await rt.close();});

  it('真字节导入，支持 BOM/CRLF、Markdown 章节、断行和 SHA，源版本重启不变，不进入已签知识/主库',async()=>{
    const before=rt.db.db.prepare('SELECT total_changes() AS n').get();
    const empty=(await get(base())).json().data;
    expect(empty).toMatchObject({...scoped,projectId:p,documents:[],retainedRevisions:0});
    expect(existsSync(file())).toBe(false);
    const doc=(await upload('蓝桥说明.md',note)).document, id=doc.id;
    const hash=createHash('sha256').update(note).digest('hex');
    expect(doc.latest).toMatchObject({filename:'蓝桥说明.md',bytes:note.length,revision:1,sha256:hash,lineCount:5});
    const match=await post(base()+'/search',{query:'蓝桥 人民币元'});
    expect(match).toMatchObject({...scoped,inspected:1,unavailable:0,items:[{id,section:'第一期',line:4,
      excerpt:needle+'：人民币元',revision:{sha256:hash}}]});
    // Terms must occur on the same physical line, and title-only guesses do not create evidence.
    expect((await post(base()+'/search',{query:'第一期 人民币元'})).items).toEqual([]);
    const exact=base()+'/'+id+'/revisions/1/lines/4', raw=base()+'/'+id+'/revisions/1/original';
    const citation=(await get(exact)).json().data;
    expect(citation.lines).toMatchObject([{number:1,text:'# 合成业务说明'},{number:2,text:''},{number:3,text:'## 第一期'},
      {number:4,text:needle+'：人民币元'},{number:5,text:'<b>只是原文</b>'}]);
    const download=await get(raw);
    expect(download.rawPayload).toEqual(note);
    expect(download.headers).toMatchObject({'content-type':'application/octet-stream','x-content-type-options':'nosniff'});
    expect(download.headers['content-disposition']).toBe("attachment; filename*=UTF-8''"+encodeURIComponent('蓝桥说明.md'));
    expect((await post('/api/v1/projects/'+p+'/knowledge/search',{query:needle})).items).toEqual([]);
    expect(rt.db.db.prepare('SELECT total_changes() AS n').get()).toEqual(before);
    expect(rt.db.db.prepare('PRAGMA user_version').get()?.user_version).toBe(23);
    expect(rt.db.db.prepare("SELECT name FROM sqlite_schema WHERE name='documents'").get()).toBeUndefined();
    await rt.close();rt=await createTestRuntime({},{dataRoot:root,cleanup:false});
    expect((await get(exact)).json().data).toEqual(citation);
    expect((await get(raw)).rawPayload).toEqual(note);
  });

  it('换版、归档、恢复检索与状态漂移，旧引用仍在原项目可追溯',async()=>{
    const {id,generation}=(await upload('蓝桥说明.md',note)).document;
    const revisions=base()+'/'+id+'/revisions', arch=base()+'/'+id+'/archive';
    const guard={'if-match':'"'+generation+'"'};
    await upload('蓝桥说明.MD',note,base(),409);
    await upload('蓝桥说明.md',note,revisions,409,guard);
    const version=(await upload('蓝桥说明.txt',improved,revisions,201,guard)).document;
    expect(version.generation).toBe(2);
    expect(version.revisions.map((r:{revision:number})=>r.revision)).toEqual([2,1]);
    expect((await get(revisions+'/1/lines/4')).json().data).toMatchObject({line:4,revision:{revision:1},
      document:{latest:{revision:2}}});
    expect((await post(base()+'/search',{query:needle})).items).toEqual([]);
    expect((await post(base()+'/search',{query:'月度批次'})).items).toMatchObject([{line:2,revision:{revision:2}}]);
    await upload('蓝桥说明.txt',note,revisions,409,guard);
    await post(arch,{archived:true,expectedGeneration:1},409);
    await post(arch,{archived:true,expectedGeneration:2});
    expect((await post(base()+'/search',{query:'月度批次'})).items).toEqual([]);
    expect((await get(revisions+'/1/lines/4')).json().data.document.state).toBe('archived');
    await upload('蓝桥说明.txt',note,revisions,409,{'if-match':'"3"'});
    await post(arch,{archived:false,expectedGeneration:3});
    expect((await post(base()+'/search',{query:'月度批次'})).items).toMatchObject([{revision:{revision:2}}]);
    const status=await rt.app.inject({url:'/api/v1/projects/'+p+'/status',method:'PATCH',payload:{status:'archived',expectedRevision:1}});
    expect(status.statusCode,status.body).toBe(200);
    expect((await get(base())).json().data.readOnly).toBe(true);
    await upload('不得新增.txt',note,base(),409);
    await post(arch,{archived:true,expectedGeneration:4},409);
    expect((await get(revisions+'/1/original')).rawPayload).toEqual(note);
  });

  it('空文件、编码、超限、非法名称、异项目与跨站来源隔离；拒绝后不创建或改动版本',async()=>{
    for(const [filename,content,status] of [
      ['不支持.csv',note,400],['C:\\说明.txt',note,400],['断字节.md',Buffer.from([0xc3,0x28]),400],
      ['零字节.md',Buffer.alloc(0),400],['边界外.txt',Buffer.alloc(limit.bytes+1,0x78),413],
      ['控制字符.txt',Buffer.from('abc\u0000def'),400],['太多行.txt',Buffer.from('a\n'.repeat(limit.lines+1)),413]
    ] as const) await upload(filename,content,base(),status);
    expect(existsSync(file())).toBe(false);
    const {document:{id}}=await upload('保留.txt',note);
    const f=base(q)+'/'+id+'/revisions';
    expect((await post(base(q)+'/search',{query:needle})).items).toEqual([]);
    await get(f+'/1/lines/4',404);await get(f+'/1/original',404);
    await upload('保留.txt',improved,f,404,{'if-match':'"1"'});
    await post(base(q)+'/'+id+'/archive',{archived:true,expectedGeneration:1},404);
    const other=(await upload('保留.txt',improved,base(q))).document;
    expect(other.id).not.toBe(id);
    for(const payload of [{query:'x'.repeat(121)},{query:'a b c d e f g'},{query:'工作\n手册'},{query:needle,execute:true}]) {
      await post(base()+'/search',payload,400);
    }
    const cross=await rt.app.inject({url:base()+'/'+id+'/revisions/1/lines/4',headers:{'sec-fetch-site':'cross-site'}});
    expect(cross.statusCode).toBe(403);
    expect(cross.body).not.toContain(needle);
    expect((await get(base())).json().data.retainedRevisions).toBe(1);
  });

  it('当前版本检索有显式结果上限，损坏原文不能作为已验证引用返回',async()=>{
    for(let i=1;i<=13;i++) await upload('说明 '+i+'.txt',Buffer.from(needle+' '+i));
    const a=await post(base()+'/search',{query:needle});
    expect(a).toMatchObject({limited:true,inspected:13,unavailable:0});
    expect(a.items).toHaveLength(12);
    const id=a.items[0].id;
    const side=new DatabaseSync(file());
    try {
      const changed=side.prepare('UPDATE revisions SET content=? WHERE project=? AND doc=?')
        .run(Buffer.alloc(a.items[0].revision.bytes,0x58),p,id);
      expect(changed.changes).toBe(1);
    } finally {side.close();}
    const b=await post(base()+'/search',{query:needle});
    expect(b).toMatchObject({limited:false,inspected:13,unavailable:1});
    expect(b.items).toHaveLength(12);
    expect(b.items.some((x:{id:string})=>x.id===id)).toBe(false);
    await get(base()+'/'+id+'/revisions/1/lines/1',503);
    await get(base()+'/'+id+'/revisions/1/original',503);
  });

  it('项目与配置 ZIP 可还原，但不包含文档名称、原文字节或侧库；恢复项目不见旧引用',async()=>{
    const {id}=(await upload('蓝桥说明.md',note)).document;
    for(const scope of ['project','configuration']){
      const b=await post('/api/v1/projects/'+p+'/backups?scope='+scope,{},201);
      const url='/api/v1/projects/'+p+'/backups/'+b.id;
      const archive=new AdmZip((await get(url+'/download')).rawPayload);
      for(const entry of archive.getEntries()) {
        expect(entry.entryName).not.toMatch(/蓝桥|knowledge-documents/);
        expect(entry.getData().toString()).not.toMatch(/蓝桥回款参考单位|蓝桥说明|library\.sqlite/);
      }
      const restored=await post(url+'/restore',{},201);
      expect(restored.project.id).not.toBe(p);
      expect((await get(base(restored.project.id))).json().data.documents).toEqual([]);
      await get(base(restored.project.id)+'/'+id+'/revisions/1/lines/4',404);
    }
    expect((await get(base()+'/'+id+'/revisions/1/original')).rawPayload).toEqual(note);
  });
});
