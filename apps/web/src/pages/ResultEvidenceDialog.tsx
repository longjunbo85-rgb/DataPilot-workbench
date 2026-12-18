import {useLayoutEffect,useRef,useState,type MouseEvent,type ReactNode} from 'react';
import type {MetricEvidenceTarget} from '@datapilot/contracts';
import {Icon} from '../components/Icon';
import {Button} from '../components/ui/Button';
import {Modal} from '../components/ui/Modal';
import {MetricEvidencePanel} from './MetricEvidence';
import '../components/ResultCorridor.css';

interface ViewProps {
  projectId:string;target:Extract<MetricEvidenceTarget,{origin:'receipt'}>;
  title:string;description:string;action:string;closeLabel:string;onClose:()=>void;
  children:(button:ReactNode)=>ReactNode;
}

/** One native dialog for a result and its pinned evidence. The result stays
 * mounted so the chosen contract, raw row, page and scroll are not reset. */
export function ResultEvidenceDialog({projectId,target,title,description,action,closeLabel,onClose,children}:ViewProps){
  const [basis,select]=useState(false);
  const previous=useRef<{trigger:HTMLButtonElement;area:HTMLElement|null;scroll:number}|null>(null);
  const head=useRef<HTMLHeadingElement>(null);
  function enter(e:MouseEvent<HTMLButtonElement>){
    const trigger=e.currentTarget,area=trigger.closest<HTMLElement>('.modal-body');
    previous.current={trigger,area,scroll:area?.scrollTop??0};
    select(true);
  }
  function back(){select(false);}
  useLayoutEffect(()=>{
    const keep=previous.current;
    if(!keep)return;
    if(basis){
      keep.area?.scrollTo(0,0);
      head.current?.focus({preventScroll:true});
    }else{
      keep.area?.scrollTo(0,keep.scroll);
      if(keep.trigger.isConnected)keep.trigger.focus({preventScroll:true});
    }
  },[basis]);
  return <Modal open title={title} description={description} onClose={onClose} onBack={basis?back:undefined}
    footer={basis?<Button size="sm" onClick={back}>返回核验明细</Button>:
      <Button size="sm" data-initial-focus onClick={onClose}>{closeLabel}</Button>}>
    <div className="rc-pane" hidden={basis}>{children(<Button size="sm" icon={<Icon name="book" size={14}/>}
      onClick={enter}>{action}</Button>)}</div>
    {basis&&<section className="rc-basis" aria-label="原回执依据" data-testid="result-inline-evidence">
      <div className="rc-basis-header">
        <div><h3 ref={head} tabIndex={-1}>原回执依据</h3><p>下方按原回执范围展示，筛选后的数值可能不同。查看不会重新核验。</p></div>
      </div>
      <MetricEvidencePanel projectId={projectId} target={target} allowLinks={false}/>
    </section>}
  </Modal>;
}
