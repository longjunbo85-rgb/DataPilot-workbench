/** Optional v1 extension: when present amount is the numerator. Never reinterpret a legacy sum. */
export const GROUP_RATIO_RULE='paired-sums-percent-2dp-half-away-v1' as const;
export interface GroupMetricField { key:string; revision:number }
export interface GroupMetricQuery {
  assetId:string; versionId:string; group:GroupMetricField; amount:GroupMetricField|null;
  ratio?:{denominator:GroupMetricField;rule:typeof GROUP_RATIO_RULE};
}
export interface GroupMetricRow {
  key:string; count:number; measured:number|null; sumYuan:string|null;
  ratio?:{denominatorYuan:string|null;percent:string|null;status:'ok'|'no-pairs'|'zero-denominator'};
}

// Check the rounding interval, not a floating-point approximation. A forged pair
// of equal outputs must still represent a valid ratio of the displayed totals.
export function validRatioRow(r:GroupMetricRow,expected:boolean):boolean {
  if(!expected) return r.ratio===undefined;
  const ratio=r.ratio;
  if(!ratio || Object.keys(ratio).length!==3 || r.measured===null) return false;
  const {denominatorYuan:d,percent:p,status}=ratio;
  if(r.measured===0) return status==='no-pairs'&&r.sumYuan===null&&d===null&&p===null;
  const decimal=(v:unknown):v is string=>typeof v==='string'&&v!=='-0.00'&&/^-?(?:0|[1-9]\d{0,46})\.\d{2}$/.test(v);
  if(!decimal(r.sumYuan)||!decimal(d)) return false;
  if(d==='0.00') return status==='zero-denominator'&&p===null;
  if(status!=='ok'||!decimal(p)) return false;
  const absolute=(s:string)=>BigInt(s.replace('-','').replace('.',''));
  const n=absolute(r.sumYuan)*20000n,den=absolute(d),pct=absolute(p);
  return p.startsWith('-')===(pct!==0n&&r.sumYuan.startsWith('-')!==d.startsWith('-'))&&
    (2n*pct-1n)*den<=n&&n<(2n*pct+1n)*den;
}
export interface GroupMetricReport {
  projectId:string; query:GroupMetricQuery; version:'group-check-v1'; published:false;
  scope:'sealed-version'; method:'sqlite-and-ledger'; verified:boolean;
  source:{
    contentHash:string; schemaHash:string; inputRows:number; parts:number; declaredParts:number|null;
    bindings:{key:string; name:string; knowledgeId:string|null; revision:number; unit:string|null}[];
  };
  rows:GroupMetricRow[]; reference:GroupMetricRow[];
  differences:number; fingerprint:string;
}

export interface GroupMetricDefinition {
  id:string; projectId:string; revision:number; name:string; meaning:string;
  query:GroupMetricQuery; source:GroupMetricReport['source']; expectedFingerprint:string;
  createdAt:string; definitionHash:string;
}
export interface GroupMetricReceiptSummary {
  id:string; definitionId:string; revision:number; createdAt:string; fingerprint:string;
}
export interface GroupMetricReceipt extends GroupMetricReceiptSummary {
  definition:GroupMetricDefinition; report:GroupMetricReport; published:false;
}
export interface GroupMetricRegistryList {
  items:GroupMetricDefinition[]; nextOffset:number|null; snapshotOnly:true;
}
export interface GroupMetricRegistryHistory {
  definition:GroupMetricDefinition; versions:GroupMetricDefinition[]; receipts:GroupMetricReceiptSummary[];
  snapshotOnly:true;
}
