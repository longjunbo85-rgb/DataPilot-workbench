import {createHash} from 'node:crypto';
import {AppError} from '../../errors.js';

/** Pure engine. Callers must verify project ownership, the immutable version and full physical coverage before calling. */
export type Unit = '元'|'万元';
export type Source = {assetId:string; versionId:string; headers:string[]; rows:{file:string;sheet:string|null;physicalRow:number;cells:string[]}[]};
export type Field = {name:string;kind:'text'|'amount';required:boolean};
export type Mapping = {assetId:string;versionId:string;columns:(number|null)[];amountUnit:Unit|null;excludeReason?:string};
export type AppendSpec = {fields:Field[];mappings:Mapping[];confirmedMixedUnits?:boolean;expectedSchemas?:Record<string,string>;reviewedDrift?:boolean};
export type AppendRow = {assetId:string;versionId:string;file:string;sheet:string|null;physicalRow:number;outputRow:number|null;
  status:'included'|'rejected'|'excluded';reason:string|null;values:(string|null)[]|null;amountCents:string|null};
export const APPEND_LIMITS = Object.freeze({maxSources:8, maxRowsPerSource:5000, maxRowsTotal:10000, maxBytes:4194304,maxHeaders:64,maxFields:32,maxAbsCents:'9007199254740991'});
const limit=BigInt(APPEND_LIMITS.maxAbsCents);
function fail(message:string):never { throw new AppError(422,'VALIDATION_FAILED',message); }
function assert(ok:unknown,message:string):asserts ok { if(!ok) fail(message); }
const hash=(v:unknown)=>createHash('sha256').update(JSON.stringify(v),'utf8').digest('hex');
const norm=(s:string)=>s.normalize('NFKC').trim().toLowerCase();
const idOk=(s:unknown):s is string=>typeof s==='string' && s.trim().length>0 && s.length<=200 && !/[\u0000-\u001f\u007f]/u.test(s)&& !['__proto__','constructor','prototype'].includes(s);
const labelOk=(s:unknown):s is string=>typeof s==='string' && !!s.trim() && s.length<=200 && !/[\u0000-\u001f\u007f]/u.test(s);
/** Deliberately narrow: no unit guessed from values. Reject other currencies, units, scales and competing qualifiers. */
function unitOf(header:string):Unit|null {
  const h=norm(header);
  const suffix=/^(.*)\(\s*(?:人民币)?(万元|元)\s*\)$/.exec(h);
  if(!suffix||!suffix[1]?.trim()||/[()[\]\/（），,]|元|角|分币|币|美元|港元|hkd|usd|eur|gbp|美金|港金|日圆|[€£$¥￥]|万|千|亿/iu.test(suffix[1]))return null;
  return suffix[2] as Unit;
}
const unitlessName=(s:string)=>unitOf(s)?norm(s).replace(/\s*\([^()]+\)$/,'').trim():norm(s);
const format=(n:bigint)=>{const a=n<0n?-n:n;return (n<0n?'-':'')+String(a/100n)+'.'+String(a%100n).padStart(2,'0');};
function parseAmount(raw:string,u:Unit):{cents:bigint|null;error:string|null} {
  const s=raw.trim();
  if(!s)return {cents:null,error:null};
  // An inline unit/currency would override the confirmed column-wide convention: never silently reject or scale just that row.
  if(/万|亿|千元|角|分钱|元|圆|币|美金|[¥￥$€£]|(?:usd|hkd|eur|gbp|cny|rmb|jpy)/iu.test(s))fail('金额单元格含有另一个单位或币种标记，整份文件需要复核或明确排除。');
  if(s.length>128 || !/^[+-]?\d+(?:\.\d+)?$/u.test(s))return {cents:null,error:'金额不是支持的十进制数（不接受分组符或指数）'};
  const neg=s.startsWith('-'), [integer='',fraction='']=s.replace(/^[+-]/,'').split('.');
  const digits=u==='元'?2:6;
  if(/[1-9]/.test(fraction.slice(digits)))return {cents:null,error:'金额无法精确表示到人民币分'};
  const a=BigInt(integer+fraction.slice(0,digits).padEnd(digits,'0'));
  if(a>limit)return {cents:null,error:'金额超出单行有效范围'};
  return {cents:neg?-a:a,error:null};
}
function checkedSources(sources:Source[]) {
  assert(Array.isArray(sources)&&sources.length>=2&&sources.length<=APPEND_LIMITS.maxSources,'请选择 2 至 8 份独立表的版本。');
  const assets=new Set<string>(),versions=new Set<string>();
  let count=0,bytes=0;
  const account=(row:unknown)=>{bytes+=Buffer.byteLength(JSON.stringify(row),'utf8');assert(bytes<=APPEND_LIMITS.maxBytes,'所选文件的表头和完整行数据合计超过 4 MiB；未进行抽样追加。');};
  for(const s of sources){
    assert(s && idOk(s.assetId)&&idOk(s.versionId)&&!assets.has(s.assetId)&&!versions.has(s.versionId),'表或版本无效、重复；请选择独立表。');
    assets.add(s.assetId);versions.add(s.versionId);
    assert(Array.isArray(s.headers)&&s.headers.length>0&&s.headers.length<=APPEND_LIMITS.maxHeaders&&s.headers.every(h=>typeof h==='string'&&h.length<=200),'每份表需有 1 至 64 个源表头，且表头长度不超过 200。');
    account(s.headers);
    assert(Array.isArray(s.rows)&&s.rows.length<=APPEND_LIMITS.maxRowsPerSource,'每份文件最多支持 5000 条数据行；未进行抽样追加。');
    count+=s.rows.length;assert(count<=APPEND_LIMITS.maxRowsTotal,'本次所有文件合计超过 10000 条数据行；未进行抽样追加。');
    const seen=new Set<string>();
    for(const r of s.rows){
      assert(r && typeof r.file==='string' && !!r.file.trim() && r.file.length<=255 && !/[\\/:\u0000-\u001f]/.test(r.file) && !['.','..'].includes(r.file)
        && (r.sheet===null || labelOk(r.sheet)) && Number.isSafeInteger(r.physicalRow) && r.physicalRow>=1,'来源文件、表页或物理行无效，无法完整核对。');
      const coord=JSON.stringify([r.file,r.sheet,r.physicalRow]);assert(!seen.has(coord),'同一来源坐标重复，未进行追加。');seen.add(coord);
      assert(Array.isArray(r.cells)&&r.cells.length===s.headers.length&&r.cells.every(v=>typeof v==='string'&&v.length<=APPEND_LIMITS.maxBytes),'单元格与源表头未对齐，或输入不是原始文本，未进行追加。');
      account([r.file,r.sheet,r.physicalRow,r.cells]);
    }
  }
}
function checkFields(fields:Field[]) {
  assert(Array.isArray(fields)&&fields.length>=1&&fields.length<=APPEND_LIMITS.maxFields,'请选择 1 至 32 个输出字段。');
  const seen=new Set<string>();
  for(const f of fields){
    assert(f&&labelOk(f.name)&&(f.kind==='text'||f.kind==='amount')&&typeof f.required==='boolean','输出字段名、类型或必填状态无效。');
    const key=norm(f.name);assert(!seen.has(key),'输出字段重名，请先修改。');seen.add(key);
  }
  const amounts=fields.filter(f=>f.kind==='amount');
  assert(amounts.length===1&&amounts[0]!.required,'此版须且仅须定义一个必填金额列，空金额单元格另计。');
  const out=norm(amounts[0]!.name);
  assert(unitOf(out)==='元'||(!/[()[\]元币万角分千亿$€£¥￥]|usd|eur|hkd|gbp|cny|rmb/iu.test(out)),'金额输出统一折算为人民币元：请使用不带单位的名称，或明确标注「（元）」。');
}
function inferFields(headers:string[]):Field[]{
  assert(headers.length<=APPEND_LIMITS.maxFields,'首份表超过 32 个输出字段，未自动省略任何列。请整理源表，或明确指定不超过 32 个的输出字段。');
  const amountHeaders=new Set(headers.filter(h=>unitOf(h)!==null).map(norm));
  assert(amountHeaders.size<=1,'首份表有多个带单位的金额候选，未自动选用其中一个。请整理源表，或明确指定要统计的金额字段。');
  const fields:Field[]=[];
  const seen=new Set<string>();
  const used=new Set<string>();
  for(const h of headers){
    if(!labelOk(h)||seen.has(norm(h)))continue;
    seen.add(norm(h));
    const isAmount=unitOf(h)!==null;
    const name=isAmount ? h.normalize('NFKC').trim().replace(/\s*\([^()]+\)$/,'').trim()+'（元）' : h;
    assert(!used.has(norm(name)),'默认字段名在金额单位统一后重名；未自动省略任何列，请明确指定输出字段。');
    fields.push({name,kind:isAmount?'amount':'text',required:true});used.add(norm(name));
  }
  if(!amountHeaders.size){
    assert(fields.length<APPEND_LIMITS.maxFields,'首份表没有明确的金额列，补充金额字段将超过 32 个输出字段；未自动省略任何列。请整理源表，或明确指定输出字段。');
    let name='合计金额（元）';while(used.has(norm(name)))name='总'+name;fields.push({name,kind:'amount',required:true});
  }
  return fields;
}
function observed(s:Source){
  const seen=s.headers.map(()=>new Set<string>());
  for(const r of s.rows) r.cells.forEach((v,i)=>{
    const t=v.trim();if(t)seen[i]!.add(/^[+-]?\d+(?:\.\d+)?$/.test(t)?'数值文本':'普通文本');
  });
  return seen.map(x=>x.size===0?'全空':x.size>1?'混合文本':[...x][0]!);
}
function suggestChecked(sources:Source[],fields:Field[]){
  const schemas:Record<string,string>=Object.create(null) as Record<string,string>;
  const diagnostics=sources.map(s=>{
    const types=observed(s),suggestedColumns=fields.map(f=>{
      const candidates=s.headers.map((h,i)=>({h,i})).filter(({h})=>f.kind==='amount' ?
        unitOf(h)!==null && unitlessName(h)===unitlessName(f.name) : norm(h)===norm(f.name));
      return candidates.length===1?candidates[0]!.i:null;
    });
    const a=suggestedColumns[fields.findIndex(f=>f.kind==='amount')];
    schemas[s.assetId]=hash(['p04-schema-1',s.headers,types,s.headers.map(unitOf)]);
    return {assetId:s.assetId,versionId:s.versionId,headers:[...s.headers],types,suggestedColumns,unit:a==null?null:unitOf(s.headers[a]!)};
  });
  return {fields:fields.map(f=>({name:f.name,kind:f.kind,required:f.required})),diagnostics,schemas};
}
export function suggestAppend(sources:Source[],fields?:Field[]) {
  checkedSources(sources);const targets=fields??inferFields(sources[0]!.headers);checkFields(targets);return suggestChecked(sources,targets);
}
export function previewAppend(sources:Source[],spec:AppendSpec){
  checkedSources(sources);assert(spec&&typeof spec==='object','缺少追加约定。');checkFields(spec.fields);
  assert((spec.confirmedMixedUnits===undefined||typeof spec.confirmedMixedUnits==='boolean')&&(spec.reviewedDrift===undefined||typeof spec.reviewedDrift==='boolean'),'需要明确的单位和模板复核状态。');
  const report=suggestChecked(sources,spec.fields),keys=new Set(sources.map(s=>s.assetId));
  if(spec.expectedSchemas!==undefined){
    const old=spec.expectedSchemas;
    assert(old!==null&&typeof old==='object'&&!Array.isArray(old)&&Object.keys(old).length===sources.length&&Object.keys(old).every(k=>keys.has(k)),'模板必须对应这次选择的每份表。');
    for(const s of sources){
      const digest=old[s.assetId];
      assert(Object.hasOwn(old,s.assetId)&&typeof digest==='string'&&/^[0-9a-f]{64}$/.test(digest),'模板指纹无效；请重新核对映射。');
      assert(spec.reviewedDrift===true||digest===report.schemas[s.assetId],'新文件的表头、类型或金额单位已变化，旧模板需要复核后才能使用。');
    }
  }
  assert(Array.isArray(spec.mappings)&&spec.mappings.length===sources.length,'每份所选版本必须有且仅有一个映射或排除理由。');
  const maps=new Map<string,Mapping>();
  for(const m of spec.mappings){
    assert(m&&keys.has(m.assetId)&&!maps.has(m.assetId)&&idOk(m.versionId),'所选版本映射丢失或重复。');
    assert(Array.isArray(m.columns)&&m.columns.length<=APPEND_LIMITS.maxFields&&m.columns.every(x=>x===null||(Number.isSafeInteger(x)&&x>=0))
      &&(m.amountUnit===null||m.amountUnit==='元'||m.amountUnit==='万元'),'字段序号或金额单位声明无效。');
    if(m.excludeReason!==undefined)assert(typeof m.excludeReason==='string'&&!!m.excludeReason.trim()&&m.excludeReason.length<=500,'排除整份文件必须填写 1 至 500 字的非空原因。');
    maps.set(m.assetId,m);
  }
  const amountIndex=spec.fields.findIndex(f=>f.kind==='amount');
  const rows:AppendRow[]=[];let total=0n;
  const summary={physical:0,included:0,rejected:0,excluded:0,deduplicated:0 as const,missingAmounts:0,amountCents:'0'};
  const orderedMaps:unknown[]=[];
  // Raw-content binding includes unselected columns, exclusions, coordinates, schema, versions and decision options.
  const sourceDigests:string[]=[];
  let acceptedFiles=0;
  const bySource:{assetId:string;versionId:string;excludeReason:string|null;physical:number;included:number;rejected:number;excluded:number;missingAmounts:number;amountCents:string}[]=[];
  for(const s of sources){
    const m=maps.get(s.assetId);assert(m&&m.versionId===s.versionId,'映射版本已变化；请重新预览。');
    const excluded=m.excludeReason!==undefined;
    const before={...summary};const totalBefore=total;
    orderedMaps.push([m.assetId,m.versionId,m.columns,m.amountUnit,m.excludeReason??null]);
    sourceDigests.push(hash([s.assetId,s.versionId,s.headers,s.rows.map(r=>[r.file,r.sheet,r.physicalRow,r.cells])]));
    if(!excluded){
      acceptedFiles++;
      const headers=s.headers.map(norm);
      assert(headers.every((h,i)=>h.length>0&&labelOk(s.headers[i]))&&new Set(headers).size===headers.length,'源表头为空、重名或无效，需修改源表或明确排除整份文件。');
      assert(m.columns.length===spec.fields.length,'映射的列数与输出字段不一致。');
      const selected=m.columns.filter((c):c is number=>c!==null);
      assert(selected.every(c=>c<s.headers.length)&&new Set(selected).size===selected.length,'映射越界或重复使用同一列。');
      assert(m.columns.every((c,i)=>c!==null||!spec.fields[i]!.required),'缺必填列：请补全映射，或明确排除整份文件。');
      const ac=m.columns[amountIndex], detected=ac==null?null:unitOf(s.headers[ac]!);
      assert(detected!==null&&detected===m.amountUnit,'金额列需有唯一明确的人民币单位且与声明一致，例如「金额（元）」或「金额（万元）」。');
      assert(detected==='元'||spec.confirmedMixedUnits===true,'万元换算为元需要明确确认，未自动折算或混合求和。');
    }
    for(const r of s.rows){
      summary.physical++;
      const coord={assetId:s.assetId,versionId:s.versionId,file:r.file,sheet:r.sheet,physicalRow:r.physicalRow};
      if(excluded){rows.push({...coord,outputRow:null,status:'excluded',reason:m.excludeReason!.trim(),values:null,amountCents:null});summary.excluded++;continue;}
      const values:(string|null)[]=m.columns.map(c=>c===null?null:r.cells[c]!);
      const money=parseAmount(values[amountIndex]!,m.amountUnit!);
      const issues:string[]=[];
      for(let i=0;i<spec.fields.length;i++){
        const f=spec.fields[i]!;
        if(f.kind==='text'&&f.required&&!values[i]?.trim())issues.push('必填文本为空：'+f.name);
      }
      if(money.error!==null)issues.push(money.error);
      if(issues.length){
        rows.push({...coord,outputRow:null,status:'rejected',reason:issues.join('；'),values:null,amountCents:null});summary.rejected++;continue;
      }
      if(money.cents===null){summary.missingAmounts++;values[amountIndex]=null;}
      else{total+=money.cents;values[amountIndex]=format(money.cents);}
      rows.push({...coord,outputRow:++summary.included,status:'included',reason:null,values,amountCents:money.cents===null?null:String(money.cents)});
    }
    bySource.push({assetId:s.assetId,versionId:s.versionId,excludeReason:m.excludeReason?.trim()??null,physical:summary.physical-before.physical,
      included:summary.included-before.included,rejected:summary.rejected-before.rejected,excluded:summary.excluded-before.excluded,
      missingAmounts:summary.missingAmounts-before.missingAmounts,amountCents:String(total-totalBefore)});
  }
  assert(acceptedFiles>0,'不能排除全部文件。');
  assert(total>=-limit&&total<=limit,'合计金额超出有效范围，未输出结果。');
  summary.amountCents=String(total);
  if(summary.physical!==summary.included+summary.rejected+summary.excluded)throw new Error('Physical row conservation violated');
  const fingerprint=hash(['p04-preview-1',sourceDigests,report.fields.map(f=>[f.name,f.kind,f.required]),orderedMaps,
    spec.confirmedMixedUnits===true,spec.reviewedDrift===true,spec.expectedSchemas?sources.map(s=>spec.expectedSchemas![s.assetId]):null]);
  return {...report,summary,bySource,rows,fingerprint};
}
