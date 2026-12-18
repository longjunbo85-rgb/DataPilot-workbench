import {useState} from 'react';
import type {AssetSummary} from '@datapilot/contracts';
import type {Draft,Field,Suggestion,Template,Unit} from './monthlyAppendModel';
export function MappingCards({s,drafts,assets,template,onChange}:{s:Suggestion;drafts:Draft[];assets:AssetSummary[];template:Template|null;onChange:(idx:number,next:Draft)=>void}){
 const [open,setOpen]=useState(0);
 return <div className="append-mappings">{drafts.map((m,idx)=>{
 const d=s.diagnostics.find(x=>x.assetId===m.assetId)!;const amountIndex=s.fields.findIndex(f=>f.kind==='amount');
 const drift=template&&s.schemas[m.assetId]!==template.slots[idx]?.schema,asset=assets.find(a=>a.id===m.assetId);
 const duplicates=d.headers.length!==new Set(d.headers.map(h=>h.normalize('NFKC').trim().toLowerCase())).size;
 return <div key={m.assetId} className="append-map">
 <button type="button" className="append-map-toggle" aria-expanded={open===idx} aria-controls={'p04-map-body-'+idx} data-testid={'p04-map-toggle-'+idx} onClick={()=>setOpen(open===idx?-1:idx)}><span>{String(idx+1).padStart(2,'0')} · {asset?.name??'来源表'}</span><small>{m.excluded?'人工排除':drift?'模板已变化':d.headers.length+' 列'}　{open===idx?'收起':'展开'}</small></button>
 <div hidden={open!==idx} id={'p04-map-body-'+idx}><p>输入列（原顺序）：{d.headers.map((h,i)=>h+'〔'+(d.types[i]??'未识别')+'〕').join(' · ')}</p>
 {template&&<p>模板中的映射：{template.slots[idx]?.columns.map((c,i)=>(c??'未映射')+' → '+s.fields[i]?.name).join('；')}。原约定单位：{template.slots[idx]?.unit??'未声明'}。</p>}
 {drift&&<p className="append-warning">与此位置的旧模板不一致。请重新核对表头、字段类型、列序与单位，不得直接套用。</p>}
 {d.headers.some((_,k)=>!m.columns.includes(k))&&!m.excluded&&<p className="append-warning">不会追加的输入列：{d.headers.filter((_,i)=>!m.columns.includes(i)).join('、')}。源表仍保留这些列。</p>}
 {duplicates&&<p className="append-warning">有重名表头。请排除整份来源或先修正源表并重新导入。</p>}
 <div className="append-grid">{s.fields.map((f:Field,j)=><label key={j} className="append-field">{f.name} · {f.kind==='amount'?'金额':'文本'}{f.required?'（必填列）':'（可选列）'}
 <select data-testid={'p04-col-'+idx+'-'+j} value={m.columns[j]??''} disabled={m.excluded} onChange={e=>{const cols=[...m.columns];cols[j]=e.target.value===''?null:Number(e.target.value);onChange(idx,{...m,columns:cols,...(j===amountIndex?{amountUnit:null}:{})})}}>
 <option value="">未映射</option>{d.headers.map((h,i)=><option key={i} value={i}>{i+1}. {h}</option>)}</select>
 </label>)}
 <label className="append-field">原表金额单位<select data-testid={'p04-unit-'+idx} value={m.amountUnit??''} disabled={m.excluded} onChange={e=>onChange(idx,{...m,amountUnit:(e.target.value||null) as Unit})}><option value="">未核实</option><option>元</option><option>万元</option></select></label></div>
 <label className="append-check"><input type="checkbox" data-testid={'p04-exclude-'+idx} checked={m.excluded} onChange={e=>onChange(idx,{...m,excluded:e.target.checked})}/>排除整份来源，不向新表追加任何行</label>
 {m.excluded&&<label className="append-field">排除原因（必填）<input value={m.excludeReason??''} maxLength={180} data-testid={'p04-reason-'+idx} onChange={e=>onChange(idx,{...m,excludeReason:e.target.value})}/></label>}
 <small>版本：{m.versionId}</small></div></div>})}</div>
}
