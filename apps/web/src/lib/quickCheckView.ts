import type { CleaningPlan, QuickCheckApply, QuickCheckPreview, QuickCheckReport, QuickCheckSettings } from '@datapilot/contracts';

export type ExportKind = 'issues' | 'copy' | 'summary';
export const exportLabel = {issues:'下载问题清单',copy:'另存处理后副本',summary:'下载检查摘要'} as const;
export const exportFile = {issues:'DataPilot-问题清单.csv',copy:'DataPilot-处理后副本.csv',summary:'DataPilot-检查摘要.json'} as const;
export const ruleLabel = {exact:'完全重复',conflict:'同号异值',missing:'必填值缺失','missing-key':'编号缺失'} as const;
export const statusLabel = {keep:'保留对照行',candidate:'重复副本，待确认',review:'需人工核实'} as const;
export function sameRules(a:QuickCheckSettings,b:QuickCheckSettings):boolean {
  return a.versionId===b.versionId && a.keyField===b.keyField && a.requiredField===b.requiredField && a.rowMeaning===b.rowMeaning;
}
export function belongs(r:QuickCheckReport, project:string, asset:string, rules:QuickCheckSettings) {
  return r.projectId===project && r.assetId===asset && r.versionId===rules.versionId && !!r.stamp && sameRules(r.settings,rules);
}
export function matchesPreview(p:QuickCheckPreview,r:Pick<QuickCheckReport,'versionId'|'stamp'|'canClean'|'rows'|'removableRows'|'rowsAfter'>) {
  return r.canClean&&!!p.planId&&p.stamp===r.stamp&&p.versionId===r.versionId&&p.rowsBefore===r.rows&&
    Number.isSafeInteger(p.removeRows)&&p.removeRows>0&&p.removeRows===r.removableRows&&p.rowsAfter===r.rowsAfter&&p.rowsAfter===p.rowsBefore-p.removeRows&&p.rowsAfter>=1;
}
export function matchesApply(a:QuickCheckApply,t:{planId:string;baseVersionId:string}) {
  return a.planId===t.planId&&a.baseVersionId===t.baseVersionId&&!!a.resultVersionId&&a.resultVersionId!==t.baseVersionId;
}
export function knownPlan(p:CleaningPlan,t:{planId:string;baseVersionId:string},project:string,asset:string){
  return p.projectId===project&&p.assetId===asset&&p.id===t.planId&&p.assetVersionId===t.baseVersionId&&
    !!p.options?.quickCheck&&p.options.removeExactDuplicates&&p.options.actions.length===0&&
    (p.status!=='executed'||(!!p.resultVersionId&&p.resultVersionId!==t.baseVersionId&&p.recheck?.assetVersionId===p.resultVersionId));
}
export function conclusion(r: Pick<QuickCheckReport,'scope'|'rows'|'issueHits'|'affectedRows'>) {
  if(r.scope!=='complete') return '只检查了部分数据，不能判断整张表';
  if(!r.rows) return '没有可供检查的数据行';
  if(!r.issueHits) return '所选规则没有发现问题';
  return '有 '+r.affectedRows+' 行需要核实';
}
export function exportScope(kind:ExportKind,r:Pick<QuickCheckReport,'scope'|'detailsTruncated'|'detailTotal'>) {
  if(kind==='summary') return '保存规则、版本、检查范围和数量，不含原始行内容。';
  if(kind==='copy') return '保存已确认的新版本表格（CSV）。含原始业务字段，不回写旧文件；不保留 Excel 格式、公式或其他表页。';
  return '清单包含文件、表页、原行位置、规则、原值与处理状态，可能含姓名等业务信息。'+
    (r.scope==='partial'?'仅含已检查范围，不能当作整表清单。':'覆盖本次检查识别的问题。')+
    (r.detailsTruncated?'不以屏幕当前显示的条数当作总量；实际下载范围以导出说明为准。':'');
}
export const safeVersion=(value:string|undefined|null)=>value?value.slice(0,12):'未知';