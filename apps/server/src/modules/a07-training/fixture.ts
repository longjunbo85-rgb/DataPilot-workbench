import path from 'node:path';
import {parseCsv} from '@datapilot/ingest';
import {A07_ORDER,type A07File,type A07Material,type A07Table} from '@datapilot/contracts';
import {AppError} from '../../errors.js';
import {digest,sha,smallRead} from '../connector-lab/fixture.js';

export const rootRelative='fixtures/synthetic/a07';
export const manifestHash='2f24229f2ff0c75316d7be3fb5fc4c92517f01f58dbe3e6c852f4824e8da1ce2';
export const tables={
  units:{label:'科研单位',group:'units',columns:['subject_id','subject_name'],rows:2,declared:null},
  funding:{label:'资助合同',group:'funding',columns:['contract_id','subject_id','amount','start_day'],rows:3,declared:null},
  receipts:{label:'资助到账',group:'receipts',columns:['receipt_id','contract_id','amount','paid_day'],rows:4,declared:2}
} as const;
const fixtureNames=['units.csv','funding.csv','receipts_part_001of002.csv','receipts_part_002of002.csv'] as const;
const version='a07-v1',timezone='Asia/Shanghai',encoding='UTF-8';
export const originalLabels=['U001','U002'];
const sourceUnavailable=()=>new AppError(409,'CONFLICT','A07 合成素材缺失或与已核验版本不符；未导入或替换任何文件。');
export function a07Material(root:string){
  try{
    const dir=path.resolve(root,rootRelative);
    const manifest=smallRead(path.join(dir,'manifest.json'));
    if(sha(manifest)!==manifestHash)throw Error('different manifest');
    const m=JSON.parse(manifest.toString('utf8')) as {version:string;encoding:string;timezone:string;files:A07File[]};
    if(m.version!==version||m.encoding!==encoding||m.timezone!==timezone||
      digest(m.files.map(x=>x.name))!==digest(fixtureNames))throw Error('invalid names');
    const files=m.files.map((f,i)=>{
      const table:A07Table=i<2?A07_ORDER[i]!:'receipts';
      if(f.table!==table||f.ordinal!==(i===3?2:1))throw Error('invalid role');
      const bytes=smallRead(path.join(dir,fixtureNames[i]!));
      if(sha(bytes)!==f.sha256||bytes.length!==f.bytes)throw Error('invalid data bytes');
      const csv=parseCsv(new TextDecoder('utf-8',{fatal:true}).decode(bytes),{delimiter:',',maxRecords:12});
      const top=csv.records[0]!,header=top.cells;
      if(csv.truncated||csv.structuralError||digest(header)!==digest(f.columns)||
        digest([...header].sort())!==digest([...tables[table].columns].sort())||csv.records.length-1!==f.rows||
        csv.records.slice(1).some(row=>row.cells.length!==header.length))throw Error('unexpected record');
      return {meta:f,bytes,rows:csv.records.slice(1).map(r=>({line:r.line,values:Object.fromEntries(header.map((k,j)=>[k,r.cells[j]!]))}))};
    });
    const material:A07Material={version,title:'A07 · 科研资助与到账',timezone,encoding,files:m.files,manifestSha256:manifestHash};
    return {material,files};
  }catch{throw sourceUnavailable();}
}
export type LessonFiles=ReturnType<typeof a07Material>;
export const named=(p:LessonFiles,t:A07Table)=>p.files.filter(f=>f.meta.table===t);
