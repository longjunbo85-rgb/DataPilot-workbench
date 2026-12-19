import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import AdmZip from 'adm-zip';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { verificationRoot } from '../../../scripts/check-root.mjs';
import { createTestRuntime, type TestRuntime } from './helpers.js';

// Regression for the T12 200001 -> HTTP 201 / 200000 silent-loss reproduction.
const LIMIT = 200_000;
const summary: Array<Record<string, unknown>> = [];
let rt: TestRuntime;
let proof: string;
beforeAll(async () => {
  proof = verificationRoot('t12-row-limit');
  const dataRoot = path.join(proof,'synthetic');
  mkdirSync(dataRoot);
  const config = path.join(proof,'empty.json');
  writeFileSync(config,'{}',{flag:'wx'});
  rt = await createTestRuntime({
    DATAPILOT_DB_FILE:path.join(dataRoot,'db','datapilot.db'),
    DATAPILOT_CONFIG:config
  },{dataRoot,cleanup:false});
});
afterAll(async () => {
  if (!rt) return;
  await rt.close();
  writeFileSync(path.join(proof,'row-limit-cases.json'),
    JSON.stringify({version:rt.ctx.version,cases:summary},null,2)+'\n',{flag:'wx'});
});

async function post(url: string,body: object | Buffer) {
  return rt.app.inject({method:'POST',url,payload:body as never,headers:{
    'idempotency-key':randomUUID(),
    'content-type':Buffer.isBuffer(body)?'application/octet-stream':'application/json'
  }});
}
async function ok<T>(url: string,body?: object | Buffer): Promise<T> {
  const r=body===undefined?await rt.app.inject({method:'GET',url}):await post(url,body);
  expect(r.statusCode,r.body.slice(0,360)).toBeLessThan(300);
  return (r.json() as {data:T}).data;
}
async function newBatch() {
  const p = await ok<{id:string}>('/api/v1/projects',{name:'行数上限 '+randomUUID().slice(0,8)});
  const project='/api/v1/projects/'+p.id;
  const source=await ok<{id:string}>(project+'/data-sources',{name:'隔离的合成样本'});
  const batch=await ok<{id:string}>(project+'/ingest/batches',{sourceId:source.id});
  const dir=path.join(rt.dataRoot,'projects','project-'+p.id);
  const url=project+'/ingest/batches/'+batch.id;
  return {project,id:batch.id,dir,url,upload:url+'/files?name='};
}
function workbook(rows: number,smallFirst=false) {
  const zip=new AdmZip();
  const names=smallFirst?['small','facts']:['facts'];
  zip.addFile('xl/workbook.xml',Buffer.from('<workbook><sheets>'+names.map((n,i)=>
    '<sheet name="'+n+'" sheetId="'+(i+1)+'" r:id="rId'+(i+1)+'"/>').join('')+'</sheets></workbook>'));
  zip.addFile('xl/_rels/workbook.xml.rels',Buffer.from('<Relationships>'+names.map((_,i)=>
    '<Relationship Id="rId'+(i+1)+'" Target="worksheets/sheet'+(i+1)+'.xml"/>').join('')+'</Relationships>'));
  for (const [i,n] of names.entries()) {
    const count=n==='small'?1:rows;
    const xml='<worksheet><sheetData><row><c t="str"><v>code</v></c></row><row/>'+
      '<row><c><v>1</v></c></row>'.repeat(count-1)+
      '<row><c><v>98765</v></c></row><row/><row><c/></row></sheetData></worksheet>';
    zip.addFile('xl/worksheets/sheet'+(i+1)+'.xml',Buffer.from(xml));
  }
  return zip.toBuffer();
}
function csv(count: number,tail: string) {
  return Buffer.from('code,note\r\n'+'1,ok\r\n'.repeat(count-2)+
    '2,"quoted\r\nline"\r\n98765,last'+tail);
}
type Commit={assets:Array<{rowCount:number;rejectedRows:number;assetId:string}>};
type Preview={total:number;items:Array<{values:Record<string,string>;sourceRow:number}>};
describe('T12 单片行数边界与历史暂存复核',()=>{
  for (const format of ['csv','xlsx'] as const) {
    it(format+' 表头另计，恰好 200000 行、尾空行与分页不误拒',async()=>{
      const b=await newBatch();
      const bytes=format==='csv'?csv(LIMIT,'\r\n\r\n,\r\n'):workbook(LIMIT);
      const upload=await ok<{files:Array<{rowCount:number}>}>(b.upload+'facts.'+format,bytes);
      expect(upload.files[0]?.rowCount).toBe(LIMIT);
      const commit=await ok<Commit>(b.url+'/commit',{});
      expect(commit.assets).toHaveLength(1);
      const asset=commit.assets[0]!;
      expect(asset).toMatchObject({rowCount:LIMIT,rejectedRows:0});
      const page=b.project+'/assets/'+asset.assetId+'/preview?limit=2&offset=';
      const first=await ok<Preview>(page+'0');
      expect(first.items).toHaveLength(2);
      const last=await ok<Preview>(page+(LIMIT-2));
      expect(last.total).toBe(LIMIT);
      expect(last.items[1]?.values['col_code']).toBe('98765');
      expect(last.items[1]?.sourceRow).toBe(LIMIT+2);
      if(format==='csv') expect(last.items[0]?.values['col_note']).toBe('quoted\r\nline');
      summary.push({format,rows:LIMIT,status:'accepted',returned:last.total,lastValue:last.items[1]?.values['col_code']});
    },60000);
    it(format+' 200001 行上传即拒绝，不保存半张表或同工作簿其他表',async()=>{
      const b=await newBatch();
      const bytes=format==='csv'?csv(LIMIT+1,''):workbook(LIMIT+1,true);
      const response=await post(b.upload+'facts.'+format,bytes);
      expect(response.statusCode).toBe(413);
      expect(response.json().error.code).toBe('FILE_TOO_LARGE');
      expect(response.json().error.message).toContain('200000');
      expect((await ok<{files:unknown[]}>(b.url)).files).toHaveLength(0);
      expect((await ok<{total:number}>(b.project+'/assets')).total).toBe(0);
      for(const name of ['original','derived',path.join('staging',b.id)]) expect(readdirSync(path.join(b.dir,name))).toHaveLength(0);
      summary.push({format,rows:LIMIT+1,status:response.statusCode,staged:0,assets:0});
    },60000);
  }
  it('CSV 无末尾换行恰好 200000 行可暂存，额外完整 CRLF 记录拒绝',async()=>{
    const b=await newBatch();
    expect((await post(b.upload+'valid.csv',csv(LIMIT,''))).statusCode).toBe(201);
    expect((await post(b.upload+'invalid.csv',csv(LIMIT+1,'\r\n'))).statusCode).toBe(413);
    expect((await ok<{files:unknown[]}>(b.url)).files).toHaveLength(1);
  });
  it('CSV 未闭合引号与列数错误仍按原解析/拒绝规则处理',async()=>{
    const b=await newBatch();
    const error=await post(b.upload+'bad.csv',Buffer.from('a,b\n1,"broken'));
    expect(error.statusCode).toBe(400);
    expect(error.json().error.code).toBe('PARSE_FAILED');
    await ok(b.upload+'ok.csv',Buffer.from('a,b\n1,2\n3\n4,5\n'));
    const commit=await ok<Commit>(b.url+'/commit',{});
    expect(commit.assets[0]).toMatchObject({rowCount:2,rejectedRows:1});
  });
  for(const format of ['csv','xlsx'] as const) {
    it(format+' 旧暂存提交重解析，后片超限不提升前片',async()=>{
      const b=await newBatch();
      await ok(b.upload+'first.csv',Buffer.from('code,note\n1,ok\n'));
      const seed=format==='csv'?csv(3,''):workbook(3);
      await ok(b.upload+'later.'+format,seed);
      // Reconstruct a pre-fix staged upload using only this fresh fixture's DB.
      const bytes=format==='csv'?csv(LIMIT+1,''):workbook(LIMIT+1);
      const hash=createHash('sha256').update(bytes).digest('hex');
      const staged='staging/'+b.id+'/'+hash+'.'+format;
      writeFileSync(path.join(b.dir,staged),bytes,{flag:'wx'});
      const db=rt.db.db;
      const old=db.prepare("SELECT id,meta FROM ingest_files WHERE batch_id=? AND name LIKE 'later.%'").get(b.id) as {id:string;meta:string};
      const meta=JSON.parse(old.meta) as Record<string,unknown>;
      meta['stagingPath']=staged;
      if (format==='csv') meta['truncated']=true;
      else delete meta['truncated'];
      db.prepare('UPDATE ingest_files SET sha256=?,size_bytes=?,row_count=?,meta=? WHERE id=?')
        .run(hash,bytes.length,LIMIT,JSON.stringify(meta),old.id);
      const response=await post(b.url+'/commit',{});
      expect(response.statusCode,response.body.slice(0,200)).toBe(413);
      expect(response.json().error.code).toBe('FILE_TOO_LARGE');
      expect((await ok<{status:string}>(b.url)).status).toBe('failed');
      expect((await ok<{total:number}>(b.project+'/assets')).total).toBe(0);
      for(const name of ['original','derived']) expect(readdirSync(path.join(b.dir,name))).toHaveLength(0);
      summary.push({format,historicalStage:true,truncatedFlag:format==='csv'?'true':'absent',status:response.statusCode,assets:0});
    },60000);
  }
});
