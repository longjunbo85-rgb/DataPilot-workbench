import { lstatSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { AppError } from '../../errors.js';
import { repoRoot } from '../../paths.js';
import { invalid, sha, stale } from '../etl/engine.js';
import { verifyMetrics, type MetricInput, type MetricRow } from '../metrics/engine.js';
import { GOLD_FINGERPRINT, GOLD_VERSION, verifyFixture, type Answer, type Step } from '../training-judge/index.js';

export const VERSION=1;
export const TASK='training.a03.v1';
export const MAX=64;
export const ORDER:readonly Step[]=['grain','june','july','edges'];
const source='fixtures/synthetic/a03-workbench';
const keys=['hosts','contracts','receipts'] as const;
type Input=Record<typeof keys[number],string>;

export function digest(v:unknown) {return sha(JSON.stringify(v));}
export function broken():never {stale('练习材料、操作记录或回执校验不一致');}
export function changed():never {
  throw new AppError(409,'REVISION_CONFLICT','练习进度或题目版本已更新，请刷新当前练习');
}
export function parseStep(v:unknown):Step {
  if (v!=='grain' && v!=='june' && v!=='july' && v!=='edges') invalid('请选择有效的实训步骤');
  return v;
}
export function lessonHash(v:unknown) {
  if (typeof v!=='string' || !/^[a-f0-9]{64}$/.test(v)) invalid('请提供有效的实训版本指纹');
  return v;
}

function compose(input:Input) {
  // Fixed, tiny, validated CSV only. No user paths, no dynamic table names,
  // and never read the teacher's separate answer sheet in this directory.
  verifyFixture(input);
  const files=keys.map(key=>{
    const sourceText=input[key];
    const [head,...lines]=sourceText.replace(/^\uFEFF/,'').replace(/\r\n/g,'\n').trimEnd().split('\n');
    return {name:(key+'.csv') as 'hosts.csv'|'contracts.csv'|'receipts.csv',
      text:sourceText,sha256:sha(sourceText),columns:head!.split(','),rows:lines.map(line=>line.split(','))};
  });
  const steps:{step:Step;title:string;prompt:string;hint:string}[]=[
    {step:'grain',title:'观察重复计入',
      prompt:'仅看主体 001。先取截至 6 月 30 日的回款，合同左连接逐笔回款，再对连接结果的合同金额直接求和，会得到多少元？修正时应先按什么粒度汇总回款？',
      hint:'把每份合同在连接结果中出现的次数写下来。没有六月回款的合同也应保留。'},
    {step:'june',title:'算出六月回款率',
      prompt:'截至 6 月 30 日，主体 001 的合同总额、累计回款和回款率分别是多少？',
      hint:'只计算已生效的合同和截止日内的到账。按业务编号判断同一份合同，不要按金额去重。'},
    {step:'july',title:'移动截止日',
      prompt:'截止日改为 7 月 31 日，重新给出主体 001 的合同总额、累计回款和回款率。',
      hint:'统计起点不变。这是截至七月底的累计值，不是仅七月发生额。'},
    {step:'edges',title:'复核两个特殊主体',
      prompt:'回到 6 月 30 日：主体 002 的回款率应该填什么？主体 003 的合同金额合计是多少元？',
      hint:'区分“没有分母”和“回款恰好为零”。对于不同合同编号，检查按金额去重会不会误删。'}
  ];
  const body={id:'a03' as const,version:VERSION,judgeVersion:GOLD_VERSION,title:'合同与回款：一笔钱算几次？',source,synthetic:true as const,
    files,steps,rules:[
      '三表均为合成数据，编号按文本读取。所有合同有效，金额单位为元。',
      '从 2026 年 1 月 1 日起，按上海自然日累计到题目指定日期，包含起止日。',
      '回款率 = 累计回款 ÷ 合同总额 × 100%。最后保留两位小数，恰逢半分向远离零的方向取舍。',
      '金额和比率输入数字，不带单位、百分号或空格。比率可按题意选择空值。'
    ]};
  return {...body,lessonHash:digest([GOLD_FINGERPRINT,body])};
}
export type Lesson=ReturnType<typeof compose>;

/** Pin the exact source bytes, including line endings. Only this fixed path
 * is authorized, and every component must be a real directory or plain file. */
export function material() {
  try {
    let root=repoRoot;
    for (const part of source.split('/')) {
      root=path.join(root,part);
      const component=lstatSync(root);
      if (!component.isDirectory() || component.isSymbolicLink()) broken();
    }
    function read(key:typeof keys[number]) {
      const file=path.join(root,key+'.csv'),info=lstatSync(file);
      if (!info.isFile() || info.isSymbolicLink() || info.size<1 || info.size>2048) broken();
      const bytes=readFileSync(file),text=bytes.toString('utf8');
      if (bytes.length!==info.size || !bytes.equals(Buffer.from(text))) broken();
      return text;
    }
    const input={hosts:read('hosts'),contracts:read('contracts'),receipts:read('receipts')};
    const lesson=compose(input);
    return {lesson,snapshot:JSON.stringify(lesson)};
  } catch {
    stale('内置 A03 合成素材缺失或与核定版本不符，未开放新练习');
  }
}
export function fromSnapshot(text:string,hash:string):Lesson {
  try {
    const {files}=JSON.parse(text) as Lesson;
    const lesson=compose({hosts:files[0]!.text,contracts:files[1]!.text,receipts:files[2]!.text});
    if (lesson.lessonHash!==hash || JSON.stringify(lesson)!==text) broken();
    return lesson;
  } catch {broken();}
}

/** Corroborate the independent judge only after the last correct submission,
 * or on explicit recheck of an already completed session. These in-memory
 * calculations use no project data and never return SQL, rows or answer keys. */
export function evidence(lesson:Lesson,passed:{step:Step;reference:Answer|null}[]) {
  const rows=(i:number)=>lesson.files[i]!.rows;
  const input:MetricInput={
    subjects:rows(0).map(r=>({subjectId:r[0]!})),
    contracts:rows(1).map(r=>({contractId:r[0]!,subjectId:r[1]!,amount:r[2]!,startDay:r[3]!})),
    receipts:rows(2).map(r=>({receiptId:r[0]!,contractId:r[1]!,amount:r[2]!,paidDay:r[3]!}))
  };
  const calculate=(asOf:string,mode:'contract-grain'|'detail-join')=>
    verifyMetrics(input,{from:'2026-01-01',asOf,mode,activeValue:null});
  const june=calculate('2026-06-30','contract-grain'),july=calculate('2026-07-31','contract-grain');
  const detail=calculate('2026-06-30','detail-join');
  if (!june.verified || !july.verified || detail.status!=='mismatch' || passed.length!==4) broken();
  function row(rows:MetricRow[],id:string) {
    const found=rows.find(r=>r.subjectId===id);
    if (!found) broken();
    return found;
  }
  function amounts(result:MetricRow[]) {
    const {contractAmount,receiptAmount,ratePct}=row(result,'001');
    return {contractAmount,receiptAmount,ratePct};
  }
  const expected=[
    {detailAmount:row(detail.rows,'001').contractAmount,preAggregateBy:'contract'},
    amounts(june.reference),amounts(july.reference),
    {emptyRatePct:row(june.reference,'002').ratePct,equalContractsAmount:row(june.reference,'003').contractAmount}
  ];
  for (let i=0;i<4;i++) {
    const current=passed[i]!,truth=expected[i]!;
    const ref=current.reference as Record<string,unknown>|null;
    if (current.step!==ORDER[i] || !ref || Object.keys(ref).length!==Object.keys(truth).length ||
        Object.entries(truth).some(([key,value])=>ref[key]!==value)) broken();
  }
  return digest({lessonHash:lesson.lessonHash,algorithm:june.algorithm,referenceAlgorithm:june.referenceAlgorithm,
    june:june.reference,july:july.reference,detail:detail.rows,expected});
}
