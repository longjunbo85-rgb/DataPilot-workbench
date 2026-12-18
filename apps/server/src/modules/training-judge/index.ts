import { createHash } from 'node:crypto';
import { AppError } from '../../errors.js';

export type Step='grain'|'june'|'july'|'edges';
type Grain={detailAmount:string;preAggregateBy:'subject'|'contract'|'receipt'};
type Month={contractAmount:string;receiptAmount:string;ratePct:string};
type Edges={emptyRatePct:string|null;equalContractsAmount:string};
export type Answer=Grain|Month|Edges;
export type Verdict=
  | {passed:false;code:string;feedback:string;reference:null}
  | {passed:true;code:'correct';feedback:string;reference:Answer};
type Fixture={hosts:string;contracts:string;receipts:string};

// This is the repository's synthetic a03-workbench variant, not the two-host
// example from the specification. No submitted data, project metric, model,
// report, SQL result or previous score can become the marking standard.
const hosts=[['001','企业 A'],['002','企业 B'],['003','企业 C']] as const;
const contracts=[
  ['C001','001','100.00','2026-06-01'],
  ['C002','001','50.00','2026-06-05'],
  ['C003','003','15.00','2026-06-02'],
  ['C004','003','15.00','2026-06-02']
] as const;
const receipts=[
  ['P001','C001','20.00','2026-06-10'],
  ['P002','C001','30.00','2026-06-18'],
  ['P003','C002','10.00','2026-07-08'],
  ['P004','C003','2.00','2026-06-15']
] as const;
function csv(header:string,rows:readonly (readonly string[])[]) {
  return [header,...rows.map(row=>row.join(','))].join('\n')+'\n';
}
const expected:Fixture={
  hosts:csv('subject_id,subject_name',hosts),
  contracts:csv('contract_id,subject_id,amount,start_day',contracts),
  receipts:csv('receipt_id,contract_id,amount,paid_day',receipts)
};
export const GOLD_VERSION='a03-workbench-fen-v1';
export const GOLD_FINGERPRINT=createHash('sha256').update(JSON.stringify([GOLD_VERSION,expected])).digest('hex');

function record(value:unknown,keys:string[]):value is Record<string,unknown> {
  if (!value || typeof value!=='object' || Array.isArray(value)) return false;
  const proto=Object.getPrototypeOf(value);
  return (proto===null || proto===Object.prototype) && Reflect.ownKeys(value).length===keys.length &&
    keys.every(k=>{
      const d=Object.getOwnPropertyDescriptor(value,k);
      return !!d?.enumerable && Object.hasOwn(d,'value');
    });
}

/** Verify the exact supplied learning material, including all identifiers, dates,
 * amounts and labels. Only UTF-8 BOM and Windows line endings are immaterial. */
export function verifyFixture(input:Fixture):void {
  const keys=['hosts','contracts','receipts'] as const;
  if (!record(input,[...keys]) || !keys.every(key=>{
    const raw=input[key];
    return typeof raw==='string' && raw.length<=2048 &&
      raw.replace(/^\uFEFF/,'').replace(/\r\n/g,'\n')===expected[key];
  })) throw new AppError(409,'CONFLICT','教学材料与内置合成样本不一致，已停止判题');
}

function invalid():never {
  throw new AppError(400,'VALIDATION_FAILED','请按当前题目填写完整答案；金额及百分数使用非负数字文本，最多两位小数，不带空格或单位');
}
function decimal(value:unknown):string {
  if (typeof value!=='string' || value.length>21 || !/^[0-9]{1,18}(?:\.[0-9]{1,2})?$/.test(value)) invalid();
  return value;
}
/** Preserve spelling: e.g. "001.0" remains that exact string in the submission.
 * JSON numbers, implicit conversions, extra fields and an answer to another
 * step are invalid, not a guessed answer or a partially credited attempt. */
export function parseAnswer(step:Step,value:unknown):Answer {
  switch (step) {
    case 'grain': {
      if (!record(value,['detailAmount','preAggregateBy'])) invalid();
      const by=value.preAggregateBy;
      if (by!=='subject' && by!=='contract' && by!=='receipt') invalid();
      return {detailAmount:decimal(value.detailAmount),preAggregateBy:by};
    }
    case 'june':
    case 'july':
      if (!record(value,['contractAmount','receiptAmount','ratePct'])) invalid();
      return {contractAmount:decimal(value.contractAmount),receiptAmount:decimal(value.receiptAmount),
        ratePct:decimal(value.ratePct)};
    case 'edges':
      if (!record(value,['emptyRatePct','equalContractsAmount'])) invalid();
      return {emptyRatePct:value.emptyRatePct===null?null:decimal(value.emptyRatePct),
        equalContractsAmount:decimal(value.equalContractsAmount)};
    default: invalid();
  }
}

// A deliberately separate, tiny longhand ledger. Amounts and percentages
// use scaled integers, with a single rounding step on the final percentage.
function scaled(value:string):bigint {
  const [whole,part='']=value.split('.');
  return BigInt(whole+part.padEnd(2,'0'));
}
function fixed(value:bigint) {
  const digits=value.toString().padStart(3,'0');
  return digits.slice(0,-2)+'.'+digits.slice(-2);
}
function ledger(subject:typeof hosts[number][0],through:'2026-06-30'|'2026-07-31') {
  const inside=(date:string)=>date>='2026-01-01' && date<=through;
  let principal=0n,paid=0n,detail=0n;
  for (const [id,owner,amount,date] of contracts) {
    if (owner!==subject || !inside(date)) continue;
    const price=scaled(amount);
    principal+=price; // count this identity, not each distinct price
    let matches=0;
    for (const [,parent,value,day] of receipts) {
      if (id!==parent || !inside(day)) continue;
      paid+=scaled(value);
      detail+=price;
      matches++;
    }
    if (!matches) detail+=price; // retained LEFT row with no eligible receipt
  }
  const rate=principal===0n?null:fixed((paid*20_000n+principal)/(principal*2n));
  return {principal,paid,detail,rate};
}

const retry=(code:string,feedback:string):Verdict=>({passed:false,code,feedback,reference:null});
const correct=(reference:Answer):Verdict=>({
  passed:true,code:'correct',feedback:'本题与独立逐笔验算一致。',reference
});

/** Server-only. The caller must bind the project and verified fixture, persist
 * the unmodified submission, and only then expose this step's feedback. */
export function grade(step:Step,input:Answer):Verdict {
  const answer=parseAnswer(step,input);
  if ('preAggregateBy' in answer) {
    const june=ledger('001','2026-06-30');
    if (scaled(answer.detailAmount)!==june.detail) {
      return retry('detail-expansion','先还原错例：逐笔连接后，按展开的行累加。别漏掉窗口内没有回款的合同。');
    }
    if (answer.preAggregateBy!=='contract') {
      return retry('aggregation-key','想想在哪一级汇总，既能消除多笔流水造成的重复，又能保留不同合同。');
    }
    return correct({detailAmount:fixed(june.detail),preAggregateBy:'contract'});
  }
  if ('emptyRatePct' in answer) {
    const empty=ledger('002','2026-06-30'),equal=ledger('003','2026-06-30');
    if (answer.emptyRatePct!==empty.rate) {
      return retry('denominator','先区分“比例无法计算”和“有可计算的比例但没有回款”。');
    }
    if (scaled(answer.equalContractsAmount)!==equal.principal) {
      return retry('equal-values','金额相同不等于业务记录相同。请按合同编号检查有没有误删。');
    }
    return correct({emptyRatePct:empty.rate,equalContractsAmount:fixed(equal.principal)});
  }
  const month=ledger('001',step==='june'?'2026-06-30':'2026-07-31');
  if (scaled(answer.contractAmount)!==month.principal) {
    return scaled(answer.contractAmount)===month.detail
      ?retry('detail-recount','逐笔关联放大了合同额。请检查同一合同是否在多条回款行中重复出现。')
      :retry('principal','请以合同生效日判断是否纳入，并检查未到账合同是否保留。');
  }
  if (scaled(answer.receiptAmount)!==month.paid) {
    return retry('receipt-window','按到账日期检查本题的累计窗口，尤其是跨月记录与截止日。');
  }
  if (!month.rate) throw new AppError(409,'CONFLICT','教学样本的计算口径不一致，已停止判题');
  if (scaled(answer.ratePct)!==scaled(month.rate)) {
    return retry('rounding','用累计到账额除以合同总额，换算为百分数后再四舍五入。');
  }
  return correct({contractAmount:fixed(month.principal),receiptAmount:fixed(month.paid),ratePct:month.rate});
}
