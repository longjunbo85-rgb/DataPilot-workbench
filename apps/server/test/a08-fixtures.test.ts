import { createHash } from 'node:crypto';
import { lstatSync,readFileSync,readdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { suggestShardGroups } from '@datapilot/ingest';
import { describe,expect,it } from 'vitest';
import { repoRoot } from '../src/paths.js';

type FilePin={path:string;sha256:string;bytes:number};
type DataPin=FilePin&{rows:number;ordinal:number;firstSourceLine:number;lastSourceLine:number};
type Part=DataPin&{startFact:number;endFact:number;partition:string|null;partitionKey:string|null};
type Group={
  k:number;dimension:DataPin&{table:string;columns:string[]};
  fact:{table:string;columns:string[];rows:number;declaredParts:number|null;parts:Part[]};
  metrics:{id:string;kind:'count'|'sum';unit:string}[];
};
type Cat={key:string;count:number;amountFen:number};
type GoldenGroup={k:number;rows:number;amountFen:number;categories:Cat[];countId:string;amountId:string;
  parts:{ordinal:number;partition:string|null;rows:number;amountFen:number;categories:Cat[]}[]};
type Manifest={
  format:string;generator:string;encoding:string;bom:boolean;newline:string;timezone:string;
  totals:{tables:number;csvFiles:number;dimensionRows:number;factRows:number;metricDefinitions:number};
  oracle:FilePin;groups:Group[];documentation:{ddl:FilePin;rules:FilePin;mapping:FilePin;guide:FilePin;rowIndex:FilePin&{rows:number}};
};
const root=path.join(repoRoot,'fixtures','synthetic','a08');
const read=(name:string)=>readFileSync(path.join(root,name));
const digest=(buffer:Buffer)=>createHash('sha256').update(buffer).digest('hex');
const manifest=JSON.parse(read('manifest.json').toString()) as Manifest;
const golden=JSON.parse(read('expected.json').toString()) as {groups:GoldenGroup[];total:{rows:number;amountFen:number}};
const csv=(pin:FilePin)=>read(pin.path).toString().trimEnd().split('\n').map(line=>line.split(','));
const assertSeal=(pin:FilePin)=>{
  expect(pin.path).toMatch(/^(?:[a-z0-9_.-]+\/)*[a-zA-Z0-9_.-]+$/);
  expect(pin.path.split('/')).not.toContain('..');
  const f=path.join(root,pin.path),b=read(pin.path);
  expect(lstatSync(f).isSymbolicLink(),pin.path).toBe(false);
  expect([b.length,digest(b)],pin.path).toEqual([pin.bytes,pin.sha256]);
  expect(b.at(-1),pin.path).toBe(10);
  expect(b.includes(13),pin.path).toBe(false);
  expect(b.subarray(0,3).equals(Buffer.from([0xef,0xbb,0xbf])),pin.path).toBe(false);
};

describe('A08 确定性合成输入、独立金标及原始坐标',()=>{
  it('全体 20 个文件仅为列出的本地样本/说明，19 项原字节摘要逐一校验；独立预期可再现',async()=>{
    const oracle=await import(pathToFileURL(path.join(repoRoot,'scripts','a08-oracle.mjs')).href);
    expect(oracle.a08ExpectedAll()).toEqual(golden);
    expect(manifest).toMatchObject({format:'datapilot.a08.synthetic.v1',encoding:'UTF-8',newline:'LF',
      timezone:'Asia/Shanghai',bom:false,totals:{tables:12,csvFiles:13,dimensionRows:24,factRows:6000,metricDefinitions:12}});
    const pins=[manifest.oracle,...Object.values(manifest.documentation),...manifest.groups.flatMap(g=>[g.dimension,...g.fact.parts])];
    expect(pins).toHaveLength(19);
    for(const pin of pins)assertSeal(pin);
    const observed=readdirSync(root,{recursive:true,withFileTypes:true}).filter(e=>e.isFile())
      .map(e=>path.relative(root,path.join(e.parentPath,e.name)).replaceAll('\\','/')).sort();
    expect(observed).toEqual(['manifest.json',...pins.map(p=>p.path)].sort());
    expect(new Set(manifest.groups.flatMap(g=>g.metrics.map(m=>m.id))).size).toBe(12);
  });

  it('独立 SQLite 装入 12 个 DDL 表，4 类逐组计数和整分对照，所有外键及 6,000 行闭合',()=>{
    const db=new DatabaseSync(':memory:');
    try{
      db.exec(read(manifest.documentation.ddl.path).toString('utf8'));
      const counters={rows:0,amountFen:0};
      for(const g of manifest.groups){
        const expected=golden.groups[g.k-1]!;
        expect(g.dimension.table).toMatch(/^dim_g0[1-6]$/);
        expect(g.fact.table).toMatch(/^fact_g0[1-6]$/);
        expect(g.metrics.map(m=>m.id)).toEqual([expected.countId,expected.amountId]);
        const [dimHead,...dimRows]=csv(g.dimension);
        expect(dimHead).toEqual(['category_id','label']);
        expect(dimRows.map(x=>x[0])).toEqual(['C1','C2','C3','C4']);
        const insDim=db.prepare('INSERT INTO '+g.dimension.table+' VALUES(?,?)');
        for(const row of dimRows)insDim.run(...row);
        const insFact=db.prepare('INSERT INTO '+g.fact.table+' VALUES(?,?,?,?)');
        for(const pin of g.fact.parts){
          const [head,...rows]=csv(pin);
          expect(head).toEqual(['fact_id','category_id','biz_day','amount']);
          expect(rows).toHaveLength(pin.rows);
          const byPart=new Map<string,Cat>();
          for(const [j,row] of rows.entries()){
            const [id,key,day,amount]=row as [string,string,string,string],i=pin.startFact+j;
            expect(id.endsWith(String(i).padStart(4,'0'))).toBe(true);
            if(pin.partition)expect(day.startsWith(pin.partition+'-')).toBe(true);
            const fen=Number(amount.replace('.',''));
            expect(fen).toBe(i*100+g.k);
            const old=byPart.get(key)??{key,count:0,amountFen:0};
            old.count++;
            old.amountFen+=fen;
            byPart.set(key,old);
            insFact.run(...row);
          }
          const classified=[...byPart.values()].sort((a,b)=>a.key.localeCompare(b.key));
          expect(classified).toEqual(expected.parts[pin.ordinal-1]!.categories);
        }
        const base=' FROM '+g.fact.table;
        const check='count(*) AS count,sum(CAST(REPLACE(amount,\'.\',\'\') AS INTEGER)) AS amountFen';
        expect(db.prepare('SELECT category_id AS key,'+check+base+' GROUP BY category_id ORDER BY category_id').all())
          .toEqual(expected.categories);
        const {count,amountFen}=db.prepare('SELECT '+check+base).get() as unknown as {count:number;amountFen:number};
        expect([count,amountFen]).toEqual([expected.rows,expected.amountFen]);
        counters.rows+=count;counters.amountFen+=amountFen;
      }
      expect(counters).toEqual(golden.total);
      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
      expect(db.prepare("SELECT count(*) n FROM sqlite_schema WHERE type='table'").get()).toEqual({n:12});
      expect(()=>db.prepare('INSERT INTO dim_g01 VALUES(?,?)').run('C1','duplicate')).toThrow();
      const amount="sum(CAST(REPLACE(amount,'.','') AS INTEGER))";
      const total=db.prepare("SELECT count(*) n,"+amount+" AS f FROM fact_g01");
      const byGroup=db.prepare("SELECT category_id AS key,count(*) AS count,"+amount+" AS amountFen "+
        'FROM fact_g01 GROUP BY category_id ORDER BY category_id');
      const before=total.get(),all=byGroup.all();
      db.exec("UPDATE fact_g01 SET category_id=CASE fact_id WHEN 'F01-0001' THEN 'C2' ELSE 'C1' END "+
        "WHERE fact_id IN ('F01-0001','F01-0002')");
      expect(total.get()).toEqual(before);
      expect(byGroup.all()).not.toEqual(all);
    }finally{db.close();}
  });

  it('6,024 个记录均可由分片和物理行校验，单传 1/2 片时原生导入识别缺片，不伪作完整',()=>{
    const pinned=new Map(manifest.groups.flatMap(g=>[g.dimension,...g.fact.parts]).map(p=>[p.path,{p,lines:csv(p)}]));
    const [head,...coords]=csv(manifest.documentation.rowIndex);
    expect(head).toEqual(['group','table','path','part_ordinal','source_line','logical_ordinal','record_id','biz_day']);
    expect(coords).toHaveLength(6024);
    const seen=new Set<string>();
    for(const x of coords){
      const [k,table,ref,ord,line,logical,id,day]=x as [string,string,string,string,string,string,string,string];
      const source=pinned.get(ref),part=source?.p;
      expect(source,ref).toBeDefined();
      const g=manifest.groups[Number(k)-1];
      expect(table).toBe(ref.startsWith('dimensions/')?g?.dimension.table:g?.fact.table);
      expect(Number(ord)).toBe(part?.ordinal);
      expect(Number(line)).toBeGreaterThanOrEqual(part!.firstSourceLine);
      expect(Number(line)).toBeLessThanOrEqual(part!.lastSourceLine);
      const actual=source?.lines[Number(line)-1];
      expect(actual?.[0]).toBe(id);
      if(day){
        expect(actual?.[2]).toBe(day);
        expect(id.slice(-4)).toBe(String(Number(logical)).padStart(4,'0'));
      }
      const key=ref+':'+line;
      expect(seen.has(key)).toBe(false);seen.add(key);
    }
    const g6=manifest.groups[5]!;
    const files=g6.fact.parts.map(p=>{
      const [header,...rows]=csv(p);
      return {id:'test'+p.ordinal,name:path.basename(p.path),relativePath:p.path,sha256:p.sha256,
        sizeBytes:p.bytes,sheetName:null,header:header!,rowCount:p.rows,sampleRows:rows.slice(0,16)};
    });
    expect(suggestShardGroups(files)).toMatchObject([{tableName:'fact_g06',completeness:'complete',
      declaredParts:2,missingParts:[],supported:true}]);
    expect(suggestShardGroups([files[0]!])).toMatchObject([{tableName:'fact_g06',completeness:'incomplete',
      declaredParts:2,missingParts:[2],supported:false,issues:[{code:'SHARD_MISSING'}]}]);
  });
});
