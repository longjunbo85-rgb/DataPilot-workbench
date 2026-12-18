import type {PairLocation, PairRatioDefinition, PairRatioQuery, PairRatioReceipt,
  PairRatioReceiptSummary, PairRatioReport, PairRatioRow, PairSource} from '@datapilot/contracts';

const mask=/^[a-f0-9]{64}$/;
const uuid=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const money=/^-?(?:0|[1-9]\d{0,43})\.\d\d$/;
const dates=/^[1-9]\d{3}-\d{2}-\d{2}$/;
const status=['empty','all-missing','partial','zero','offset','positive','negative','no-receipts','confirmed-zero'];
const bounded=(n:number)=>Number.isSafeInteger(n)&&n>=0&&n<=5000;
const amount=(n:string|null)=>n===null||money.test(n)&&n!=='-0.00';
const bad=():never=>{throw Error('回款率结果与所选来源、口径或双路证据不符。请刷新后重试。');};
export const ratioUrl=(base:string)=>base+'/metrics/pair-ratio-definitions';
export const ratioPolicy=(q:PairRatioQuery)=>q.noReceipts==='confirmed-zero'?'显式确认无流水即未到账':'无流水保留缺失';
export const ratioProject=(projectId:string)=>'/projects/'+projectId;

export function ratioSame(left:unknown,right:unknown):boolean{
  if(left===right)return true;
  if(!left||!right||typeof left!=='object'||typeof right!=='object'||Array.isArray(left)!==Array.isArray(right))return false;
  if(Array.isArray(left))return Array.isArray(right)&&left.length===right.length&&left.every((v,i)=>ratioSame(v,right[i]));
  const a=Object.entries(left),b=right as Record<string,unknown>;
  return a.length===Object.keys(b).length&&a.every(([k,v])=>Object.hasOwn(b,k)&&ratioSame(v,b[k]));
}
const location=(p:PairLocation)=>p&&Number.isSafeInteger(p.part)&&p.part>0&&Number.isSafeInteger(p.row)&&p.row>0;
const keyOf=(p:PairLocation)=>p.part+':'+p.row;
const presentDate=(s:string)=>Number.isFinite(Date.parse(s));
function source(s:PairSource,id:string){
  return !!s&&uuid.test(s.assetId)&&uuid.test(s.versionId)&&s.versionId===id&&bounded(s.scannedRows)&&
    [s.contentHash,s.schemaHash,s.coordinateHash].every(h=>mask.test(h));
}
function queryOK(q:PairRatioQuery){
  return q?.rule==='pair-ratio-v1'&&uuid.test(q.relationId)&&uuid.test(q.leftVersionId)&&uuid.test(q.rightVersionId)&&
    q.leftVersionId!==q.rightVersionId&&[q.from,q.asOf].every(x=>dates.test(x)&&presentDate(x))&&q.from<=q.asOf&&
    (q.noReceipts==='missing'||q.noReceipts==='confirmed-zero')&&
    [q.contractKey,q.contractAmount,q.contractDate,q.receiptKey,q.receiptAmount,q.receiptId,q.receiptDate,...(q.group?[q.group]:[])]
      .every(p=>p&&typeof p.key==='string'&&p.key.length>0&&Number.isSafeInteger(p.revision)&&p.revision>0&&uuid.test(p.knowledgeId));
}
function rowOK(r:PairRatioRow){
  return r&&typeof r.key==='string'&&[r.contracts,r.receipts,r.refunds,r.missingContracts,r.missingReceipts,r.withoutReceipts].every(bounded)&&
    r.missingContracts<=r.contracts&&r.withoutReceipts<=r.contracts&&r.missingReceipts<=r.receipts&&r.refunds<=r.receipts&&
    status.includes(r.denominatorStatus)&&status.includes(r.numeratorStatus)&&
    amount(r.contractYuan)&&amount(r.receiptYuan)&&amount(r.percent)&&typeof r.coverageComplete==='boolean'&&
    (r.percent===null||r.coverageComplete&&r.contractYuan!==null&&r.contractYuan!=='0.00'&&r.receiptYuan!==null);
}
async function digest(o:unknown){
  const bytes=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(JSON.stringify(o)));
  return Array.from(new Uint8Array(bytes),v=>v.toString(16).padStart(2,'0')).join('');
}

export async function assertRatioReport(r:PairRatioReport,base:string,q:PairRatioQuery){
  if(!r)bad();
  const {fingerprint,...body}=r;
  const {rows,groups,total,reference,trace,source:s,excluded}=body;
  if(base!==ratioProject(r.projectId)||r.verified!==true||r.published!==false||r.zone!=='Asia/Shanghai'||
    r.rule!=='pair-ratio-v1'||!queryOK(q)||!ratioSame(q,r.query)||!mask.test(fingerprint)||!mask.test(body.relationshipHash)||
    !presentDate(body.confirmedAt)||!source(s?.left,q.leftVersionId)||!source(s?.right,q.rightVersionId)||
    s.left.assetId===s.right.assetId||!Array.isArray(rows)||!Array.isArray(groups)||!Array.isArray(trace)||
    !rowOK(total)||total.key!=='合计'||rows.length!==total.contracts||trace.length!==rows.length||groups.length>rows.length||
    (!q.group&&groups.length!==0)||!!q.group&&rows.length>0&&!groups.length||
    !excluded||![excluded.contracts,excluded.receiptsOutOfPeriod,excluded.receiptsOutsideCohort].every(bounded)||
    total.contracts+excluded.contracts!==s.left.scannedRows||
    total.receipts+excluded.receiptsOutOfPeriod+excluded.receiptsOutsideCohort!==s.right.scannedRows||
    total.coverageComplete!==r.coverageComplete||!reference||
    !ratioSame(rows,reference.rows)||!ratioSame(groups,reference.groups)||!ratioSame(total,reference.total))bad();
  const by=new Map(rows.map(x=>[x.key,x])),groupKeys=new Set(groups.map(g=>g.key));
  if(by.size!==rows.length||groupKeys.size!==groups.length||!rows.every(x=>rowOK(x)&&x.contracts===1)||!groups.every(rowOK))bad();
  const provenanceKeys=new Set<string>(),contractRows=new Set<string>(),receiptRows=new Set<string>(),receiptIds=new Set<string>();
  for(const t of trace){
    const x=by.get(t.key);
    if(!x||provenanceKeys.has(t.key)||!location(t.contract)||contractRows.has(keyOf(t.contract))||
      (q.group?t.group===null||!groupKeys.has(t.group):t.group!==null)||!Array.isArray(t.receipts)||t.receipts.length!==x.receipts)bad();
    contractRows.add(keyOf(t.contract));provenanceKeys.add(t.key);
    for(const v of t.receipts){
      if(typeof v.id!=='string'||!v.id||receiptIds.has(v.id)||!location(v.coordinate)||receiptRows.has(keyOf(v.coordinate)))bad();
      receiptIds.add(v.id);receiptRows.add(keyOf(v.coordinate));
    }
  }
  if(receiptRows.size!==total.receipts||await digest(body)!==fingerprint)bad();
}

export async function assertRatioDefinition(d:PairRatioDefinition,base:string,q?:PairRatioQuery){
  if(!d)bad();
  const {definitionHash,...body}=d;
  if(base!==ratioProject(d.projectId)||d.rule!=='pair-ratio-v1'||!queryOK(d.query)||q&&!ratioSame(q,d.query)||
    !mask.test(definitionHash)||!mask.test(d.expectedFingerprint)||!mask.test(d.relationshipHash)||
    !uuid.test(d.id)||!uuid.test(d.originAuditId)||!presentDate(d.createdAt)||!presentDate(d.confirmedAt)||
    typeof d.name!=='string'||!d.name.trim()||d.name.length>80||
    !source(d.source?.left,d.query.leftVersionId)||!source(d.source?.right,d.query.rightVersionId)||
    await digest(body)!==definitionHash)bad();
}
export async function assertRatioSummary(s:PairRatioReceiptSummary,d:PairRatioDefinition){
  if(!s)bad();
  const {receiptHash,...body}=s;
  if(s.definitionId!==d.id||s.projectId!==d.projectId||s.definitionHash!==d.definitionHash||s.fingerprint!==d.expectedFingerprint||
    !uuid.test(s.id)||!uuid.test(s.auditId)||!presentDate(s.createdAt)||typeof s.coverageComplete!=='boolean'||
    !mask.test(receiptHash)||await digest(body)!==receiptHash)bad();
}
export async function assertRatioReceipt(x:PairRatioReceipt,d:PairRatioDefinition,base:string,expected?:PairRatioReceiptSummary){
  if(!x||!ratioSame(x.definition,d)||expected&&!ratioSame(x.summary,expected)||x.report?.fingerprint!==d.expectedFingerprint||
    x.report.confirmedAt!==d.confirmedAt||x.report.relationshipHash!==d.relationshipHash||!ratioSame(x.report.source,d.source)||
    x.summary.coverageComplete!==x.report.coverageComplete)bad();
  await assertRatioSummary(x.summary,d);
  await assertRatioReport(x.report,base,d.query);
}
