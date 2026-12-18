import { classifyRaw } from '@datapilot/ingest';
import { AppError } from '../../errors.js';

export const METRIC_LIMITS = {
  rowsPerTable: 5000, inputBytesPerTable: 4 * 1024 * 1024, idBytes: 160,
  issues: 100, differences: 200, tracePerTable: 12, responseBytes: 6 * 1024 * 1024
} as const;

export interface MetricInput {
  subjects: {subjectId:string}[];
  contracts: {contractId:string; subjectId:string; startDay:string; amount:string; status?:string}[];
  receipts: {receiptId:string; contractId:string; paidDay:string; amount:string}[];
}
export type Table = keyof MetricInput;
export interface Period {
  from:string;
  asOf:string;
  mode:'contract-grain'|'detail-join';
  // null is a deliberate assertion that the source contains only eligible contracts.
  activeValue:string|null;
}
export interface MetricRow {
  subjectId:string;
  contractCount:number;
  contractAmount:string;
  receiptCount:number;
  receiptAmount:string;
  ratePct:string|null;
}
export interface Issue {
  table:Table;
  /** One-based ordinal in the sealed row store (not a physical CSV line). */
  row:number;
  field:string;
  code:'empty_subjects'|'invalid_id'|'duplicate_id'|'invalid_date'|'invalid_amount'|
    'negative_contract'|'orphan_subject'|'orphan_contract'|'before_contract'|'missing_status';
  id:string;
}

export function reject(message:string):never {
  throw new AppError(422,'VALIDATION_FAILED',message);
}

function present(text:string) {
  return typeof text==='string' && !!text.trim() && classifyRaw(text)==='value' &&
    text===text.trim() && !/[\u0000-\u001f\u007f]/.test(text) &&
    Buffer.byteLength(text)<=METRIC_LIMITS.idBytes && Buffer.from(text).toString()===text;
}
function validDate(text:string) {
  if (typeof text!=='string' || !/^[1-9]\d{3}-\d\d-\d\d$/.test(text)) return false;
  const date=new Date(text+'T00:00:00Z');
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0,10)===text;
}
export function checkPeriod(period:Period) {
  if (!validDate(period.from) || !validDate(period.asOf) || period.from>period.asOf) {
    reject('请按 YYYY-MM-DD 提供有效的上海自然日起止日，起始日不能晚于截止日');
  }
  if (period.mode!=='contract-grain' && period.mode!=='detail-join') reject('请选用合同预汇总或明细错例');
  if (period.activeValue!==null && !present(period.activeValue)) reject('请明确生效状态值或声明输入均为生效合同');
}

/** Validate the entire frozen input BEFORE filtering. A future duplicate ID or
 * unassigned receipt must not be hidden by the current reporting date. */
export function validateInput(input:MetricInput,period:Period) {
  checkPeriod(period);
  const issues:Issue[]=[];
  let issueCount=0;
  function report(table:Table,row:number,field:string,code:Issue['code'],id:string) {
    issueCount++;
    if (issues.length<METRIC_LIMITS.issues) issues.push({table,row,field,code,id:present(id)?id:''});
  }
  for (const table of ['subjects','contracts','receipts'] as const) {
    const rows=input[table];
    if (rows.length>METRIC_LIMITS.rowsPerTable) reject('单表指标试算上限 5,000 行，不接受截断输入');
  }
  function key(table:Table,row:number,field:string,id:string,seen:Set<string>) {
    if (!present(id)) report(table,row,field,'invalid_id',id);
    else if (seen.has(id)) report(table,row,field,'duplicate_id',id);
    else seen.add(id);
  }
  function money(table:Table,row:number,id:string,amount:string) {
    if (typeof amount!=='string' || !/^[+-]?\d{1,36}(?:\.\d{1,2})?$/.test(amount)) {
      report(table,row,'amount','invalid_amount',id);
    } else if (table==='contracts' && amount.startsWith('-') && /[1-9]/.test(amount)) {
      report(table,row,'amount','negative_contract',id);
    }
  }
  const subjects=new Set<string>(), contracts=new Set<string>(), receipts=new Set<string>();
  const dates=new Map<string,string>();
  if (!input.subjects.length) report('subjects',0,'subjectId','empty_subjects','');
  input.subjects.forEach(({subjectId},i)=>key('subjects',i+1,'subjectId',subjectId,subjects));
  input.contracts.forEach(({contractId,subjectId,startDay,amount,status},i)=>{
    key('contracts',i+1,'contractId',contractId,contracts);
    if (!present(subjectId)) report('contracts',i+1,'subjectId','invalid_id',contractId);
    else if (!subjects.has(subjectId)) report('contracts',i+1,'subjectId','orphan_subject',contractId);
    if (!validDate(startDay)) report('contracts',i+1,'startDay','invalid_date',contractId);
    else dates.set(contractId,startDay);
    if (period.activeValue!==null && (!status || !present(status))) {
      report('contracts',i+1,'status','missing_status',contractId);
    }
    money('contracts',i+1,contractId,amount);
  });
  input.receipts.forEach(({receiptId,contractId,amount,paidDay},i)=>{
    key('receipts',i+1,'receiptId',receiptId,receipts);
    if (!present(contractId)) report('receipts',i+1,'contractId','invalid_id',receiptId);
    else if (!contracts.has(contractId)) report('receipts',i+1,'contractId','orphan_contract',receiptId);
    if (!validDate(paidDay)) report('receipts',i+1,'paidDay','invalid_date',receiptId);
    else if (dates.has(contractId) && paidDay<dates.get(contractId)!) {
      report('receipts',i+1,'paidDay','before_contract',receiptId);
    }
    money('receipts',i+1,receiptId,amount);
  });
  return {issues,issueCount,issuesTruncated:issueCount>issues.length};
}
