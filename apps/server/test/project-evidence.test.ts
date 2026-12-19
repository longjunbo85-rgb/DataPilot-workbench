import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import AdmZip from 'adm-zip';
import { afterEach,beforeEach,describe,expect,it } from 'vitest';
import type { PairRatioReport } from '@datapilot/contracts';
import { repoRoot } from '../src/paths.js';
import { createTestRuntime,type TestRuntime } from './helpers.js';

const known=(f:string)=>import(pathToFileURL(path.join(repoRoot,'scripts',f)).href);
const e=await known('check-project-knowledge-isolated.mjs');
const ratio=await known('ratio-seed.mjs');
const multi=await known('check-metric-artifact-isolated.mjs');
const hash=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex');
const ids='/api/v1/projects';

describe('preview.9 项目证据：坐标限定、关联确认、隔离、换版和找不到时不补数',()=>{
  let runtime:TestRuntime,root:string;
  beforeEach(async()=>{
    root=mkdtempSync(path.join(repoRoot,'evidence','codex','checks','project-evidence-'));
    runtime=await createTestRuntime({}, {dataRoot:root,cleanup:false});
  });
  afterEach(async()=>{if(runtime)await runtime.close();});

  const packet=(url:string,payload?:object,headers:Record<string,string>={})=>runtime.app.inject({url,
    method:payload===undefined?'GET':'POST',payload,
    headers:{'idempotency-key':randomUUID(),...(Buffer.isBuffer(payload)?
      {'content-type':url.startsWith(ids+'/restores')?'application/zip':'application/octet-stream'}:{}),...headers}});
  async function api(url:string,payload?:object,status?:number,headers:Record<string,string>={}) {
    const r=await packet(url,payload,headers);
    if(status!==undefined)expect(r.statusCode,url+' '+r.body.slice(0,490)).toBe(status);
    else expect(r.statusCode,url+' '+r.body.slice(0,490)).toBeLessThan(300);
    return r.statusCode<400?r.json().data:r.json().error;
  }
  async function upload(url:string,filename:string,body:Buffer,extra:Record<string,string>={},status=201) {
    return api(url,body,status,{'content-type':e.docMime,'x-datapilot-file-name':encodeURIComponent(filename),...extra});
  }
  const seed=()=>e.seedEvidence(api,repoRoot);
  const changes=()=>runtime.db.db.prepare('SELECT total_changes() AS n').get()!.n;
  async function denied(url:string,payload?:object,statuses=[400,404,409],headers:Record<string,string>={}) {
    const r=await packet(url,payload,headers);
    expect(statuses,url+' '+r.body.slice(0,490)).toContain(r.statusCode);
    expect(r.body).not.toMatch(/P001|C001|蓝桥规则：仅纳入/);
    return r.json().error;
  }
  async function reopen(){
    await runtime.close();
    runtime=await createTestRuntime({}, {dataRoot:root,cleanup:false});
  }

  it('试算与封存回执的原始业务坐标逐一核对，合计范围外、外部工作区、伪指纹和伪位置都不能读',async()=>{
    const f=await seed(),base=f.knowledge+'evidence/';
    const foreign=ids+'/'+(await api(ids,{name:'隔离的合成项目'},201)).id+'/knowledge/evidence/';
    const before=changes();
    const proof=await e.verifyParticipation(api,f);
    const trial=await api(base+'resolve',{target:f.draft},200);
    expect(trial.coordinates).toEqual(proof.evidence.coordinates);
    const saved=await api(base+'resolve',{target:f.definition},200);
    expect(saved.coordinates).toEqual([]);
    const selected=proof.selected[1];
    const wrong=[{...selected,row:4}, {...selected,part:2}, {...selected,versionId:randomUUID()},
      {...selected,assetId:f.seed.left.assetId}, {...selected,role:'合成伪造角色'}];
    for(const selection of [...wrong.map(x=>[x]),[selected,selected]])await denied(base+'rows',{target:f.target,selection});
    await denied(base+'rows',{target:f.definition,selection:[selected]});
    await denied(base+'resolve',{target:{...f.target,definitionId:randomUUID()}},[404]);
    await denied(base+'resolve',{target:{...f.target,receiptId:randomUUID()}},[404]);
    await denied(base+'resolve',{target:{...f.target,fingerprint:'a'.repeat(64)}});
    await denied(base+'resolve',{target:{...f.draft,query:{...f.draft.query,asOf:'2026-07-31'}}});
    await denied(foreign+'resolve',{target:f.target},[404]);
    await denied(foreign+'rows',{target:f.target,selection:[selected]},[404]);
    await denied(base+'resolve',{target:f.target},[403],{'sec-fetch-site':'cross-site'});
    expect((await packet(base+'resolve',{target:f.target})).headers['cache-control']).toBe('no-store');
    expect(changes()).toBe(before);
  });

  it('明确的 12 行读取预算，不凭空补更多参与行，也不读入有相同物理行号的其他项目',async()=>{
    const payments=Array.from({length:70},(_,i)=>'PQ'+String(i+1).padStart(3,'0')+',C001,1.00,2026-06-08');
    const s=await ratio.seedRatio(api,repoRoot,{receipts:'receipt_id,contract_id,amount,paid_day\n'+payments.join('\n')+'\n'});
    const trial:PairRatioReport=await api(s.check,s.query);
    expect(trial.total.receipts).toBe(70);
    const target={kind:'ratio',origin:'trial',query:trial.query,fingerprint:trial.fingerprint};
    const base=s.project+'/knowledge/evidence/',start=changes();
    const d=await api(base+'resolve',{target});
    expect(d.coordinates.length).toBeGreaterThan(12);
    expect(d.coordinates.length).toBeLessThanOrEqual(64);
    const selected=d.coordinates.slice(0,12);
    const actual=await api(base+'rows',{target,selection:selected});
    expect(actual.items).toHaveLength(12);
    expect(actual.items.map((r:{coordinate:object})=>r.coordinate)).toEqual(selected);
    expect(actual.items.every((r:{status:string})=>r.status==='present')).toBe(true);
    await denied(base+'rows',{target,selection:d.coordinates.slice(0,13)},[400,413,422]);
    expect(changes()).toBe(start);
  });

  it('换版后继续读封存旧原文；原始封存文件缺失或改变时标明不可用而不是借当前数据',async()=>{
    const f=await seed(),base=f.knowledge+'evidence/',s=f.seed;
    const {selected,rows}=await e.verifyParticipation(api,f);
    const moved=ratio.ratioCsv(repoRoot,'contracts').toString('utf8').replace('100.00','188.88');
    const newInput=await s.asset('ratio-contracts',moved,s.left);
    expect(newInput.versionId).not.toBe(s.left.versionId);
    const afterMove=await e.verifyParticipation(api,f);
    expect(afterMove.evidence.state).not.toBe('current');
    expect(afterMove.rows).toEqual(rows);
    await denied(base+'resolve',{target:f.draft});
    const store=path.join(root,'projects','project-'+f.p,'derived',s.left.versionId,'rows.ndjson');
    expect(path.relative(root,store)).toMatch(/^projects[\\/]project-/);
    const original=readFileSync(store),held=store+'.held-synthetic',prior=changes();
    expect(existsSync(held)).toBe(false);
    renameSync(store,held);
    try{
      const d=await api(base+'rows',{target:f.target,selection:selected},200);
      expect(d.items[0]).toMatchObject({coordinate:selected[0],status:'unavailable',values:[]});
      expect(d.items[0].reason).toBeTruthy();
      expect(d.items.slice(1)).toEqual(rows.slice(1));
    }finally{renameSync(held,store);}
    const altered=original.toString('utf8').replace('100.00','190.00');
    expect(altered).not.toBe(original.toString('utf8'));
    try{
      writeFileSync(store,altered);
      const d=await api(base+'rows',{target:f.target,selection:selected.slice(0,1)},200);
      expect(d.items).toEqual([expect.objectContaining({coordinate:selected[0],status:'unavailable',values:[]})]);
      expect(JSON.stringify(d)).not.toMatch(/190\.00|188\.88/);
    }finally{writeFileSync(store,original);}
    expect(changes()).toBe(prior);
    await reopen();
    expect((await e.verifyParticipation(api,f)).rows).toEqual(rows);
  });

  it('现存单、双、三表回执仍能定位；没有真实坐标的单表旧回执不生成虚构行',async()=>{
    const s=await multi.seedMetricHistory(api,repoRoot),base=s.project+'/knowledge/evidence/';
    const group={kind:'group',origin:'receipt',definitionId:s.group.id,receiptId:s.groupProof.id,fingerprint:s.groupProof.fingerprint};
    const pair={kind:'pair',origin:'receipt',definitionId:s.pair.id,receiptId:s.pairProofs[0].summary.id,
      fingerprint:s.pairProofs[0].summary.fingerprint};
    const t=(await api(s.project+'/metrics/catalog')).items.find((x:{kind:string})=>x.kind==='triple');
    const triple={kind:'triple',origin:'receipt',definitionId:t.id,receiptId:t.latest.id,fingerprint:t.latest.fingerprint};
    const start=changes();
    expect((await api(base+'resolve',{target:group})).coordinates).toEqual([]);
    const d=await api(base+'resolve',{target:pair});
    expect(d.coordinates.length).toBeGreaterThan(0);
    const pr=await api(base+'rows',{target:pair,selection:d.coordinates.slice(0,1)});
    expect(pr.items[0].status).toBe('present');
    const other=await api(base+'resolve',{target:triple});
    // Matched three-table receipts retained only discrepancy traces. The real teaching
    // trial has a discrepancy and can show its attributable subject, contract and receipt rows.
    expect(other.coordinates).toEqual([]);
    expect(other.coordinatesLimited).toBe(true);
    const source=(await api(s.project+'/metrics/definitions/'+t.id)).definition.query;
    const wrong=await api(s.project+'/metrics/verify',{...source,mode:'detail-join'});
    expect(wrong.trace.length).toBeGreaterThan(0);
    const proof={kind:'triple',origin:'trial',query:wrong.query,fingerprint:wrong.fingerprint};
    const teaching=await api(base+'resolve',{target:proof});
    expect(teaching.coordinates.length).toBeGreaterThan(0);
    const rr=await api(base+'rows',{target:proof,selection:teaching.coordinates.slice(0,2)});
    expect(rr.items).toHaveLength(2);
    expect(rr.items.every((x:{status:string})=>x.status==='present')).toBe(true);
    expect(changes()).toBe(start);
  });

  it('人工关联严格绑定档案 SHA 与行号，资料换版只警示，旧文仍可核对且公式不变',async()=>{
    const f=await seed(),d=await e.documentAndLink(api,upload,f);
    const endpoint=f.knowledge+'metric-doc-links',query=e.linkUrl(f.project,f.metric);
    const foreign=ids+'/'+(await api(ids,{name:'同名说明但不同项目'},201)).id;
    const shadow=(await upload(foreign+'/knowledge/documents',e.docName,e.note1)).document;
    expect(shadow.latest.sha256).toBe(d.pointer.sha256);
    expect(shadow.id).not.toBe(d.pointer.id);
    const tag=f.knowledge+'project-search',find={query:e.proofQuery,kind:'document'};
    const result=await api(tag,find,200);
    expect(result.items.length).toBeGreaterThanOrEqual(2);
    const hit=result.items.find((r:{ref:{fromLine:number}})=>r.ref.fromLine===3);
    expect(hit).toMatchObject({state:'current',kind:'document',ref:d.pointer});
    const verified=await api(tag+'/reference',{reference:hit.ref});
    expect(verified.item.ref).toEqual(hit.ref);
    expect(verified.facts.join('\n')).toContain(e.offsets[0]);
    expect(verified.facts.join('\n')).toContain(e.offsets[1]);
    expect(verified.usedForExecution).toBe(false);
    await denied(foreign+'/knowledge/project-search/reference',{reference:hit.ref});
    await denied(tag+'/reference',{reference:{...hit.ref,sha256:'b'.repeat(64)}});
    await denied(e.rangeUrl(f.project,{...d.pointer,sha256:'b'.repeat(64)}));
    await denied(e.rangeUrl(f.project,{...d.pointer,fromLine:1,toLine:14}),undefined,[400,404,409,422]);
    await denied(e.rangeUrl(foreign,d.pointer),undefined,[404]);
    const exact=await api(e.rangeUrl(f.project,d.pointer),undefined,200);
    expect(exact).toMatchObject({revision:{sha256:d.pointer.sha256,revision:1},lines:[
      {number:3,text:e.offsets[0]},{number:4,text:e.offsets[1]}]});
    const original=d.docs+'/'+d.pointer.id+'/revisions/1/original';
    expect((await packet(original)).rawPayload).toEqual(e.note1);
    const before=changes();
    for(const fields of [
      {requestId:randomUUID(),confirm:false}, {requestId:randomUUID(),document:{...d.pointer,id:shadow.id}},
      {requestId:randomUUID(),metric:{...f.metric,definitionHash:'c'.repeat(64)}},
      {requestId:randomUUID(),document:{...d.pointer,sha256:'d'.repeat(64)}},
      {reason:'同一请求不得更改已确认用途'}
    ])await denied(endpoint,{...d.core,...fields});
    expect(changes()).toBe(before);
    expect((await api(query)).items).toHaveLength(1);
    const next=(await upload(d.docs+'/'+d.pointer.id+'/revisions',e.docName,e.note2,
      {'if-match':'"'+d.v1.generation+'"'},201)).document;
    expect(next.latest.revision).toBe(2);
    expect(next.latest.sha256).not.toBe(d.pointer.sha256);
    const current=await api(query);
    expect(current.items).toMatchObject([{id:d.link.id,document:d.pointer,status:'review-needed',usedForExecution:false}]);
    expect((await api(tag,{...find,includeHistory:false})).items).toEqual([]);
    expect((await api(tag,{...find,includeHistory:true})).items.some((x:{state:string;ref:{sha256:string}})=>
      x.state==='history'&&x.ref.sha256===d.pointer.sha256)).toBe(true);
    const historical=await api(tag+'/reference',{reference:hit.ref});
    expect(historical.item.state).toBe('history');
    expect((await packet(original)).rawPayload).toEqual(e.note1);
    const checked=await api(f.seed.archive+'/'+f.metric.definitionId+'/execute',
      {definitionHash:f.metric.definitionHash,requestId:randomUUID()},201);
    expect(checked.receipt.report).toEqual(f.archived.trial);
    const stored=await api(f.seed.archive+'/'+f.metric.definitionId+'/receipts/'+f.target.receiptId);
    expect(stored.receipt).toEqual(f.archived.receipts[0]);
    const annex=path.join(root,'knowledge-documents','library.sqlite'),content=readFileSync(annex);
    await reopen();
    expect(readFileSync(annex)).toEqual(content);
    expect(await api(query)).toEqual(current);
    expect((await packet(original)).rawPayload).toEqual(e.note1);
  });

  it('项目 ZIP 留旧比率回执，不携带关联指针和正文；恢复后搜索不会把相似新文档冒充旧依据',async()=>{
    const f=await seed(),d=await e.documentAndLink(api,upload,f);
    const b=await api(f.project+'/backups',{},201);
    const response=await packet(f.project+'/backups/'+b.id+'/download');
    const bytes=response.rawPayload;
    expect(hash(bytes)).toBe(b.sha256);
    const zipped=new AdmZip(bytes);
    for(const item of zipped.getEntries()){
      expect(item.entryName).not.toMatch(/knowledge-documents|metric-document/);
      if(item.header.size<=128*1024&&/\.(?:json|md|txt)$/.test(item.entryName)){
        const raw=item.getData().toString('utf8');
        expect(raw).not.toContain(d.pointer.id);
        expect(raw).not.toContain(d.pointer.sha256);
        expect(raw).not.toContain(d.core.reason);
      }
    }
    expect((await api(ids+'/restores/preview',bytes)).metricArtifacts).toMatchObject({ratioDefinitions:1,ratioReceipts:2});
    const copy=await api(ids+'/restores',bytes,201),project=ids+'/'+copy.project.id;
    expect((await api(project+'/knowledge/documents')).documents).toEqual([]);
    expect(runtime.db.db.prepare('SELECT count(*) AS n FROM metric_document_links WHERE project_id=?').get(copy.project.id)?.n).toBe(0);
    await denied(e.rangeUrl(project,d.pointer),undefined,[404]);
    await denied(project+'/knowledge/evidence/resolve',{target:f.target},[404]);
    const linkParts=project+'/knowledge/project-search';
    expect((await api(linkParts,{query:e.proofQuery,kind:'document'})).items).toEqual([]);
    const clone=(await upload(project+'/knowledge/documents',e.docName,e.note1)).document;
    expect(clone.latest.sha256).toBe(d.pointer.sha256);
    expect(clone.id).not.toBe(d.pointer.id);
    await denied(e.rangeUrl(project,d.pointer),undefined,[404]);
    const migrated=(await api(project+'/backup-metric-artifacts')).items[0];
    const payload=await packet(project+'/backup-metric-artifacts/'+migrated.id+'/receipts/'+f.target.receiptId+'/download');
    expect(payload.statusCode).toBe(200);
    expect(JSON.parse(payload.rawPayload.toString())).toEqual(f.archived.receipts[0].report);
    expect((await api(e.linkUrl(f.project,f.metric))).items).toHaveLength(1);
  });
});
