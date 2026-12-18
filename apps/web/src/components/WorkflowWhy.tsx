import {Link} from 'react-router-dom';
import './WorkflowWhy.css';

export type EvidenceFlow='P02'|'P03'|'P04'|'P05';
const hints:Record<EvidenceFlow,string>={P02:'可查编号或必填字段的定义。',P03:'可查两张表对同一编号的定义。',P04:'可查月报字段与金额单位的约定。',P05:'可查人数、人次或金额的统计口径。'};
type Why={flow:EvidenceFlow;projectRoot:string;finding:string;impact:string;limit:string;next:string;evidenceLabel:string;onEvidence:(()=>void)|null};
// These are explanations of the result already checked by the parent workspace.
// Never transmit cell values, filenames or query text to search or a model.
export function WorkflowWhy({flow,projectRoot,finding,impact,limit,next,evidenceLabel,onEvidence}:Why){
 const test='p06-why-'+flow.toLowerCase();
 const local=/^\/projects\/[^/?#\\]+$/.test(projectRoot);
 return <details className="workflow-why" data-testid={test}>
  <summary>为什么 / 查看依据</summary>
  <p className="workflow-why-source">本机解释 · 只读，不调用模型</p>
  <dl>{([['发现',finding],['影响',impact],['限制',limit],['下一步',next]] as const).map(([k,v])=><div key={k}><dt>{k}</dt><dd>{v}</dd></div>)}</dl>
  {onEvidence&&<button type="button" data-testid={test+'-rows'} onClick={onEvidence}>{evidenceLabel}</button>}
  <p>{hints[flow]}文档原文和个人备注不等于签认规则；实际回执只记录当时发生的事。找到相关文字时，请核对版本和行号，不据此改数。</p>
  {local&&<Link data-testid={test+'-knowledge'} to={projectRoot+'/knowledge?view=project-search&fromWorkflow='+flow} target="_blank" rel="noopener noreferrer">查本项目的规则与资料（新标签页）</Link>}
 </details>;
}
// Anchor to the evidence control rather than exposing original values.
export function focusEvidence(el:HTMLElement|null){if(el){el.focus({preventScroll:true});el.scrollIntoView({block:'center'});}}
