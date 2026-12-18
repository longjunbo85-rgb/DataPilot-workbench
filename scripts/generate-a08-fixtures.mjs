/** Purely synthetic A08 CSV/DDL/mapping producer. Independent acceptance is
 * scripts/a08-oracle.mjs, which must not import anything from this generator. */
import { createHash } from 'node:crypto';
import { lstatSync,mkdirSync,readFileSync,writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const relativeRoot=['fixtures','synthetic','a08'];
const generator='datapilot.a08.fixture.v1';
const action=process.argv[2]??'--check';
if(process.argv.length>3||!['--check','--write'].includes(action))
  throw Error('Usage: node scripts/a08-oracle.mjs --write && node scripts/generate-a08-fixtures.mjs [--check|--write]');
let base=root;
for(const child of relativeRoot){
  base=path.join(base,child);
  if(!lstatSync(base,{throwIfNoEntry:false})&&action==='--write')mkdirSync(base);
  const entry=lstatSync(base);
  if(!entry.isDirectory()||entry.isSymbolicLink())throw Error('A08 fixture path must be a regular directory');
}
const expectedFile=path.join(base,'expected.json');
const expectStatus=lstatSync(expectedFile,{throwIfNoEntry:false});
if(!expectStatus?.isFile()||expectStatus.isSymbolicLink()||expectStatus.size>128*1024)
  throw Error('Generate the independent oracle first: node scripts/a08-oracle.mjs --write');
const oracleBytes=readFileSync(expectedFile);
// Independent firm separation: expected.json is only hashed as an artifact,
// never parsed by this producer or used to choose a row/category/amount.
const files=new Map();
const seal=(pathName,body)=>({path:pathName,sha256:createHash('sha256').update(body).digest('hex'),bytes:body.length});
const save=(pathName,body)=>{
  if(files.has(pathName))throw Error('Duplicate generated artifact');
  const b=Buffer.from(body,'utf8');files.set(pathName,b);
  return seal(pathName,b);
};
const json=(pathName,value)=>save(pathName,JSON.stringify(value,null,2)+'\n');
const fixed=(n,width=2)=>String(n).padStart(width,'0');
const dims=['category_id','label'];
const facts=['fact_id','category_id','biz_day','amount'];
const categories=['C1','C2','C3','C4'];
const groups=[],ddl=['-- DataPilot A08 synthetic example, SQLite-compatible offline SQL.',
  '-- A08 imports only the declared CSVs. This DDL documents the tables, not an instruction to run SQL on a business database.',
  '-- The source lexical DECIMAL(12,2) amount is saved as TEXT here to avoid binary floating-point coercion; aggregation uses integer fen.',
  'PRAGMA foreign_keys=ON;',''];
const rules=[],mappings=[],index=['group,table,path,part_ordinal,source_line,logical_ordinal,record_id,biz_day'];

function idx(k,table,source,part,line,i,key,bizDay=''){
  index.push([k,table,source,part,line,i,key,bizDay].join(','));
}
function schema(s,dimension,fact){
  const tm='date(biz_day) IS biz_day AND biz_day BETWEEN \'2026-01-01\' AND \'2026-02-28\'';
  return [
    '-- Group '+s,
    'CREATE TABLE '+dimension+' (',
    "  category_id TEXT PRIMARY KEY NOT NULL CHECK(category_id IN ('C1','C2','C3','C4')),",
    '  label TEXT NOT NULL CHECK(length(trim(label))>0)',
    ') STRICT;',
    'CREATE TABLE '+fact+' (',
    "  fact_id TEXT PRIMARY KEY NOT NULL CHECK(fact_id GLOB 'F"+s+"-[0-9][0-9][0-9][0-9]'),",
    '  category_id TEXT NOT NULL REFERENCES '+dimension+'(category_id),',
    '  biz_day TEXT NOT NULL CHECK('+tm+'),',
    "  amount TEXT NOT NULL CHECK(length(amount) BETWEEN 4 AND 7 AND amount GLOB '*.[0-9][0-9]'",
    "    AND length(amount)-length(replace(amount,'.',''))=1 AND replace(amount,'.','') NOT GLOB '*[^0-9]*'",
    "    AND substr(amount,1,1) BETWEEN '1' AND '9')",
    ') STRICT;',''
  ];
}
for(let k=1;k<=6;k++){
  const s=fixed(k),dimension='dim_g'+s,fact='fact_g'+s;
  const dimPath='dimensions/'+dimension+'.csv',rows=categories.map((c,j)=>[c,'Group '+s+' category '+(j+1)]);
  rows.forEach(([key],j)=>idx(k,dimension,dimPath,1,j+2,j+1,key));
  const dim={table:dimension,...save(dimPath,[dims.join(','),...rows.map(x=>x.join(','))].join('\n')+'\n'),
    rows:4,ordinal:1,firstSourceLine:2,lastSourceLine:5,columns:dims};
  const parts=[],intervals=k===6?[[1,500,'2026-01'],[501,1000,'2026-02']]:[[1,1000,null]];
  for(const [j,[startFact,endFact,partition]] of intervals.entries()){
    const ordinal=j+1;
    const csv='facts/'+fact+(k===6?'_part_'+fixed(ordinal,3)+'of002':'')+'.csv';
    const lines=[facts.join(',')];
    for(let i=startFact;i<=endFact;i++){
      const id='F'+s+'-'+fixed(i,4),category=categories[(i-1)%categories.length];
      const month=i<=500?'2026-01':'2026-02';
      const day=1+Math.floor(((i-1)%500)*28/500);
      const bizDay=month+'-'+fixed(day),fen=100*i+k;
      const amount=Math.floor(fen/100)+'.'+fixed(fen%100);
      idx(k,fact,csv,ordinal,lines.length+1,i,id,bizDay);
      lines.push([id,category,bizDay,amount].join(','));
    }
    parts.push({...save(csv,lines.join('\n')+'\n'),ordinal,startFact,endFact,rows:endFact-startFact+1,
      partition,partitionKey:k===6?String(ordinal):null,firstSourceLine:2,lastSourceLine:lines.length});
  }
  const prefix='A08-G'+s;
  const metrics=[
    {id:prefix+'-COUNT',kind:'count',groupFieldKey:'col_category_id',unit:'行'},
    {id:prefix+'-AMOUNT',kind:'sum',fieldKey:'col_amount',groupFieldKey:'col_category_id',unit:'元',scale:2}
  ];
  groups.push({k,dimension:dim,fact:{table:fact,columns:facts,rows:1000,declaredParts:k===6?2:null,parts},metrics});
  ddl.push(...schema(s,dimension,fact));
  rules.push({table:dimension,grain:'one category',checks:[
    {rule:'not-empty',columns:dims},{rule:'unique',columns:['category_id']},
    {rule:'domain',column:'category_id',allowed:categories},{rule:'coverage',rows:4}
  ]},{table:fact,grain:'one source fact',checks:[
    {rule:'not-empty',columns:facts},{rule:'unique',columns:['fact_id']},
    {rule:'foreign-key',column:'category_id',references:{table:dimension,column:'category_id'}},
    {rule:'business-date',column:'biz_day',format:'YYYY-MM-DD',timezone:'Asia/Shanghai'},
    {rule:'exact-decimal',column:'amount',minimum:'0.01',scale:2,unit:'yuan',rounding:'reject-extra-decimals'},
    {rule:'coverage',rows:1000,declaredParts:k===6?2:null}
  ]});
  mappings.push({table:dimension,fields:[
    {csv:'category_id',stableKey:'col_category_id',semanticType:'business-key',unit:null},
    {csv:'label',stableKey:'col_label',semanticType:'text',unit:null}
  ]},{table:fact,fields:[
    {csv:'fact_id',stableKey:'col_fact_id',semanticType:'business-key',unit:null},
    {csv:'category_id',stableKey:'col_category_id',semanticType:'foreign-key',unit:null},
    {csv:'biz_day',stableKey:'col_biz_day',semanticType:'date',unit:null},
    {csv:'amount',stableKey:'col_amount',semanticType:'decimal-yuan',unit:'元'}
  ],relationship:{cardinality:'1:N',left:{table:dimension,key:'col_category_id'},right:{table:fact,key:'col_category_id'}},metrics});
}

const documentation={
  ddl:save('docs/schema.sql',ddl.join('\n')+'\n'),
  rules:json('docs/rules.json',{format:'datapilot.a08.rules.v1',kind:'reference-only',rules}),
  mapping:json('docs/mapping.json',{format:'datapilot.a08.mapping.v1',kind:'reference-only',tables:mappings}),
  rowIndex:{...save('docs/source-row-index.csv',index.join('\n')+'\n'),rows:index.length-1}
};
documentation.guide=save('README.md',[
  '# DataPilot A08 专业工程｜合成学习包','',
  '仅为本地合成验收。没有业务库、外部接口、密钥、个人身份或真实账款。','',
  '## 导入范围',
  '1. 以 manifest.json 为准，从 dimensions 和 facts 目录导入 13 个 CSV，得到 12 张表。',
  '2. fact_g06 的 _part_001of002 和 _part_002of002 必须同批导入，分别对应 2026 年 1 月、2 月；只上传其一是缺片负例。',
  '3. docs/schema.sql、docs/rules.json、docs/mapping.json 覆盖全部表，供离线确认字段、规则和 1:N 关联，不随数据或权限签发。',
  '4. 不要把 docs/source-row-index.csv 导入为业务表。它记录 24 条维类和 6,000 条事实在物理 CSV 的确切坐标（第 1 行为表头）。',
  '5. 每组有 2 个独立编号：A08-Gkk-COUNT（行）、A08-Gkk-AMOUNT（元，原始 CSV 精确到分）。',
  '6. expected.json 来自独立等差数列公式，单位为分；它是验收金标，不是系统执行结果。','',
  '编码 UTF-8 无 BOM、LF；业务日期是 Asia/Shanghai 自然日；SHA-256 对原始字节。',
  '生成和校验仅需本地 Node.js，可使用项目 scripts/a08-oracle.mjs 和 scripts/generate-a08-fixtures.mjs；历史文件不会被覆盖。',''
].join('\n'));

json('manifest.json',{
  format:'datapilot.a08.synthetic.v1',generator,
  generatedAt:'2026-12-16T00:00:00.000Z',dataClass:'synthetic',
  encoding:'UTF-8',bom:false,newline:'LF',timezone:'Asia/Shanghai',amountUnit:'元',expectedAmountUnit:'分',
  totals:{tables:12,csvFiles:13,dimensionRows:24,factRows:6000,metricDefinitions:12},
  oracle:{...seal('expected.json',oracleBytes),version:'datapilot.a08.series.v1',method:'independent-arithmetic-series'},
  groups,documentation
});

function destination(name){
  const parts=name.split('/');let current=base;
  for(const child of parts.slice(0,-1)){
    current=path.join(current,child);
    if(!lstatSync(current,{throwIfNoEntry:false})){
      if(action==='--check')throw Error('Missing generated A08 folder '+child);
      mkdirSync(current);
    }
    const st=lstatSync(current);
    if(st.isSymbolicLink()||!st.isDirectory())throw Error('Non-local A08 fixture folder '+child);
  }
  return path.join(current,parts.at(-1));
}
// Preflight all pre-existing files before adding any new artifact.
const ready=[...files].map(([name,bytes])=>{
  const dst=destination(name),st=lstatSync(dst,{throwIfNoEntry:false});
  if(st&&(!st.isFile()||st.isSymbolicLink()||!readFileSync(dst).equals(bytes)))
    throw Error('Existing A08 artifact disagrees with the deterministic output; never overwritten: '+name);
  if(!st&&action==='--check')throw Error('Missing generated A08 artifact: '+name);
  return {dst,bytes,exists:!!st};
});
for(const item of ready)if(!item.exists)writeFileSync(item.dst,item.bytes,{flag:'wx'});
console.log('A08 verified '+(ready.length+1)+' artifacts: 12 tables, 6,000 facts, 6×4 dimension keys and 12 stable metric IDs.');
