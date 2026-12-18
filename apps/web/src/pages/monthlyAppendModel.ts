export type Field = {name:string; kind:'text'|'amount'; required:boolean};
export type Unit = '元'|'万元'|null;
export type Input = {assetId:string;versionId:string};
export type Diagnostic = Input & {headers:string[];types:string[];suggestedColumns:(number|null)[];unit:Unit};
export type Suggestion = {fields:Field[];diagnostics:Diagnostic[];schemas:Record<string,string>};
export type Mapping = Input & {columns:(number|null)[];amountUnit:Unit;excludeReason?:string};
export type Draft = Mapping & {excluded:boolean};
export type Summary = {physical:number;included:number;rejected:number;excluded:number;deduplicated:number;missingAmounts:number;amountCents:string};
export type RecordRow = Input & {file:string;sheet:string|null;physicalRow:number;outputRow:number|null;status:'included'|'excluded'|'rejected';reason:string|null;values:unknown;amountCents:string|null};
export type SourceStats = Input & Omit<Summary,'deduplicated'> & {excludeReason:string|null};
export type Preview = {fields?:Field[];diagnostics?:Diagnostic[];appliedMapping?:Spec;summary:Summary;bySource:SourceStats[];rows:RecordRow[];stamp:string};
export type Receipt = {assetId:string;versionId:string;outputName:string;receiptId:string;stamp:string;replayed:boolean;summary:Summary};
export type Spec = {fields:Field[];mappings:Mapping[];confirmedMixedUnits:boolean;reviewedDrift:boolean;expectedSchemas?:Record<string,string>};
export type Frozen = {inputs:Input[];outputName:string;spec:Spec};
export type Template = {format:1;fields:Field[];slots:{schema:string;columns:(string|null)[];unit:Unit}[]};

// Only the allowlisted mapping convention is persisted. No original values, versions,
// evidence rows, project names, exclusions, paths, file names or request IDs.
export function templateOf(s:Suggestion,drafts:Draft[]):Template {
 return {format:1,fields:s.fields.map(({name,kind,required})=>({name,kind,required})),slots:drafts.map(m=>{
   const d=s.diagnostics.find(x=>x.assetId===m.assetId)!;
   return {schema:s.schemas[m.assetId]!,columns:m.columns.map(i=>i===null?null:d.headers[i]??null),unit:m.amountUnit}
 })};
}
export function readTemplate(raw:string|null):Template|null{
 if(!raw)return null;
 try{const v:unknown=JSON.parse(raw);if(!v||typeof v!=='object')return null;
 const t=v as Template;
 if(t.format!==1||!Array.isArray(t.fields)||!t.fields.length||t.fields.length>64||!t.fields.every(f=>f&&typeof f.name==='string'&&f.name.length>0&&f.name.length<=256&&['text','amount'].includes(f.kind)&&typeof f.required==='boolean')||t.fields.filter(f=>f.kind==='amount').length!==1||
 !Array.isArray(t.slots)||t.slots.length<2||t.slots.length>8||!t.slots.every(slot=>slot&&/^[0-9a-f]{64}$/i.test(slot.schema)&&Array.isArray(slot.columns)&&slot.columns.length===t.fields.length&&slot.columns.every(c=>c===null||(typeof c==='string'&&c.length<=256))&&(slot.unit===null||slot.unit==='元'||slot.unit==='万元')))return null;
 return {format:1,fields:t.fields.map(({name,kind,required})=>({name,kind,required})),slots:t.slots.map(({schema,columns,unit})=>({schema,columns,unit}))};
 }catch{return null}
}
export function verifySuggestion(s:Suggestion,inputs:Input[]){
 if(!Array.isArray(s.fields)||!s.fields.length||!Array.isArray(s.diagnostics)||s.diagnostics.length!==inputs.length||
 !inputs.every(i=>{const d=s.diagnostics.find(x=>x.assetId===i.assetId&&x.versionId===i.versionId);return d&&Array.isArray(d.headers)&&Array.isArray(d.types)&&d.suggestedColumns?.length===s.fields.length&&typeof s.schemas?.[i.assetId]==='string'}))throw Error('字段建议与所选版本不符，请重新选择。');
}
export function draftsOf(s:Suggestion,inputs:Input[],t:Template|null):Draft[]{return inputs.map((i,k)=>{
 const d=s.diagnostics.find(x=>x.assetId===i.assetId)!;const slot=t?.slots[k];
 return {...i,columns:slot?slot.columns.map(c=>{if(c===null)return null;const ix=d.headers.indexOf(c);return ix!==-1&&ix===d.headers.lastIndexOf(c)?ix:null}):[...d.suggestedColumns],amountUnit:slot?(s.schemas[i.assetId]===slot.schema?slot.unit:null):d.unit,excluded:false,excludeReason:''};
})}
export function specOf(s:Suggestion,drafts:Draft[],units:boolean,t:Template|null,reviewedDrift:boolean):Spec{
 return {fields:s.fields,mappings:drafts.map(({assetId,versionId,columns,amountUnit,excluded,excludeReason})=>({assetId,versionId,columns,amountUnit,...(excluded?{excludeReason:excludeReason?.trim()??''}:{})})),confirmedMixedUnits:units,reviewedDrift,...(t?{expectedSchemas:Object.fromEntries(drafts.map((d,k)=>[d.assetId,t.slots[k]!.schema]))}:{})}
}
export function yuan(cents:string):string{if(!/^-?\d+$/.test(cents))return '未核实';const n=BigInt(cents),v=n<0n?-n:n;return (n<0n?'−':'')+(v/100n).toLocaleString('zh-CN')+'.'+String(v%100n).padStart(2,'0')}
export function verifyPreview(p:Preview,inputs:Input[]){const s=p?.summary;
 if(!s||!p.stamp||!Array.isArray(p.rows)||!Array.isArray(p.bySource)||p.bySource.length!==inputs.length||!inputs.every(i=>p.bySource.some(a=>a.assetId===i.assetId&&a.versionId===i.versionId))||![s.physical,s.included,s.rejected,s.excluded,s.deduplicated,s.missingAmounts].every(n=>Number.isSafeInteger(n)&&n>=0)||s.deduplicated!==0||s.physical!==s.included+s.rejected+s.excluded||s.physical!==p.rows.length||s.missingAmounts>s.included||typeof s.amountCents!=='string'||!/^-?\d+$/.test(s.amountCents)||!p.rows.every(r=>inputs.some(i=>i.assetId===r.assetId&&i.versionId===r.versionId)))throw Error('服务端行数、来源版本或金额无法核实，未开放写入。');
}
