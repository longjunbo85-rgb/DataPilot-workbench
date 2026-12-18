import { useState, type ReactNode } from 'react';
import { Button } from '../components/ui/Button';
import { Icon } from '../components/Icon';
import { formatDateTime } from '../lib/format';
import type { Answer, Attempt, Step } from './TrainingModel';

const labels:Record<string,string>={
  detailAmount:'错例合同额（元）',preAggregateBy:'先汇总回款的粒度',
  contractAmount:'合同总额（元）',receiptAmount:'累计回款（元）',ratePct:'回款率（%）',
  emptyRatePct:'主体 002 回款率（%）',equalContractsAmount:'主体 003 合同总额（元）'
};
const by={contract:'合同',subject:'主体',receipt:'回款流水'};
const decimal=(v:string|undefined)=>!!v && /^[0-9]{1,18}(?:\.[0-9]{1,2})?$/.test(v);
type Draft=Record<string,string|null>;
function collect(step:Step,d:Draft):Answer|null {
  const {detailAmount,preAggregateBy,contractAmount,receiptAmount,ratePct,emptyRatePct,equalContractsAmount}=d;
  if(step==='grain') {
    if(!detailAmount || !decimal(detailAmount) ||
      (preAggregateBy!=='subject' && preAggregateBy!=='contract' && preAggregateBy!=='receipt')) return null;
    return {detailAmount,preAggregateBy};
  }
  if(step==='edges') {
    if(!equalContractsAmount || !decimal(equalContractsAmount) ||
      (emptyRatePct!==null && (!emptyRatePct || !decimal(emptyRatePct)))) return null;
    return {emptyRatePct,equalContractsAmount};
  }
  if(!contractAmount || !receiptAmount || !ratePct ||
    ![contractAmount,receiptAmount,ratePct].every(decimal)) return null;
  return {contractAmount,receiptAmount,ratePct};
}

export function AnswerSheet({step,previous,busy,pending,send}:{
  step:Step;previous?:Answer;busy:boolean;pending:boolean;send:(answer:Answer)=>void;
}):ReactNode {
  // Keep original text throughout, including leading zeroes. Never parse or
  // pre-populate a student's work from a reference answer.
  const [d,update]=useState<Draft>(()=>previous?{...previous}:{});
  const [emptyMode,choose]=useState(previous && 'emptyRatePct' in previous?
    previous.emptyRatePct===null?'empty':'number':'');
  const draft=step==='edges' && emptyMode==='empty'?{...d,emptyRatePct:null}:d;
  const answer=collect(step,draft);
  const locked=busy || pending;
  const submitText=busy?(pending?'正在核对…':'提交中…'):pending?'回执待确认':'提交本关';
  const set=(k:string,v:string)=>update(current=>({...current,[k]:v}));
  function numeric(k:string) {
    const value=d[k]??'';
    const bad=value.length>0 && !decimal(value);
    return <label key={k}><span>{labels[k]}</span>
      <input aria-label={labels[k]} type="text" inputMode="decimal" autoComplete="off" spellCheck={false}
        placeholder="请输入数字" required aria-invalid={bad} value={value} onChange={e=>set(k,e.target.value)}/>
      {bad && <small role="alert">仅限非负数字，整数最多 18 位、小数最多两位。</small>}
    </label>;
  }
  return <form className="tr-answer" aria-label="我的作答" onSubmit={e=>{
    e.preventDefault();if(answer && !locked) send(answer);
  }}>
    <h3>我的作答</h3>
    <fieldset disabled={locked}>
      {step==='grain'?<>
        {numeric('detailAmount')}
        <label><span>{labels.preAggregateBy}</span>
          <select required value={d.preAggregateBy??''} onChange={e=>set('preAggregateBy',e.target.value)}>
            <option value="">请选择</option><option value="subject">主体</option>
            <option value="contract">合同</option><option value="receipt">回款流水</option>
          </select>
        </label>
      </>:step==='edges'?<>
        <label><span>主体 002 的回款率</span>
          <select required value={emptyMode} onChange={e=>choose(e.target.value)}>
            <option value="">请选择</option>
            <option value="number">填入数字</option>
            <option value="empty">留空（NULL）</option>
          </select>
        </label>
        {emptyMode==='number' && numeric('emptyRatePct')}
        {numeric('equalContractsAmount')}
      </>:['contractAmount','receiptAmount','ratePct'].map(numeric)}
    </fieldset>
    <div className="tr-row"><p>保留原文，不填单位、百分号或空格。</p>
      <Button type="submit" variant="primary" disabled={!answer || locked}>{submitText}</Button>
    </div>
  </form>;
}

function render(k:string,v:string|null) {
  return v===null?'空值（NULL）':k==='preAggregateBy'?by[v as keyof typeof by]:v;
}

export function Feedback({attempts,selected}:{attempts:Attempt[];selected:Step}):ReactNode {
  const a=attempts.at(-1);
  if(!a || a.step!==selected) return null;
  const reference=a.passed && a.reference?a.reference:null;
  return <div className="tr-feedback" data-pass={a.passed} data-testid="tr-feedback">
    <div role="status"><strong><Icon name={a.passed?'check':'info'} size={15}/>
      {a.passed?'本关通过':'再检查一下'}</strong><p>{a.feedback}</p></div>
    <div className="tr-result" data-compare={!!reference}>
      <div className="tr-line"><span>作答项</span><strong>你的提交</strong>
        {reference && <strong data-testid="tr-reference">本关参考</strong>}</div>
      {Object.entries(a.answer).map(([k,v])=><div className="tr-line" key={k}>
        <span>{labels[k]}</span><span>{render(k,v)}</span>
        {reference && <span>{render(k,(reference as Draft)[k]??null)}</span>}
      </div>)}
    </div>
    <details><summary>本关提交记录（{attempts.length}）</summary>
      {[...attempts].reverse().map(item=><div key={item.revision} className="tr-past">
        <strong>{formatDateTime(item.at)} · {item.passed?'通过':'未通过'} · #{item.cursor}</strong>
        <p>{Object.entries(item.answer).map(([k,v])=>labels[k]+'：'+render(k,v)).join('；')}</p>
        <code>{item.receiptHash}</code>
      </div>)}
    </details>
  </div>;
}
