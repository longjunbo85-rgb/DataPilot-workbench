const EVENT_LABELS: Record<string, string> = {
  'project.created': '创建项目',
  'project.opened': '打开项目',
  'project.updated': '更新项目信息',
  'project.archived': '归档项目',
  'project.unarchived': '恢复项目',
  'project.backup.created': '创建项目备份',
  'project.restored': '从备份恢复项目',
  'asset.imported': '导入数据资产',
  'knowledge.proposed': '提出字段口径',
  'knowledge.confirmed': '签认字段口径',
  'relationship.created': '创建表间关联',
  'relationship.confirmed': '签认表间关联',
  'quality.batch.cancel_requested': '申请停止质量检查',
  'quality.batch.cancelled': '取消质量检查',
  'quality.batch.failed': '质量检查失败',
  'quality.batch.completed': '完成质量检查',
  'etl.saved': '保存加工计划',
  'etl.succeeded': '完成数据加工',
  'etl.failed': '数据加工失败',
  'etl.join.saved': '保存双表加工计划',
  'etl.join.succeeded': '完成双表加工',
  'etl.join.failed': '双表加工失败',
  'metric.registry.save': '保存指标定义',
  'metric.registry.execute': '执行指标核验',
  'metric.registry.review': '人工签认指标回执',
  'metric.group.save': '保存分组指标定义',
  'metric.group.execute': '独立复算分组指标',
  'metric.pair.save': '保存双表核对口径',
  'metric.pair.execute': '按原口径复算并留档',
  'metric.local.published': '在项目内发布指标快照',
  'agent.local.planned': '助手 · 创建核对计划',
  'agent.local.selecting': '助手 · 请求建议',
  'agent.local.suggested': '助手 · 已给出建议',
  'agent.local.executed': '助手 · 执行只读步骤',
  'agent.local.blocked': '助手 · 步骤已阻断',
  'agent.local.stopped': '助手 · 手动停止任务',
  'agent.control.planned': '受控助手 · 创建只读计划',
  'agent.control.selecting': '受控助手 · 请求建议',
  'agent.control.suggested': '受控助手 · 已给出建议',
  'agent.control.executed': '受控助手 · 执行只读步骤',
  'agent.control.paused': '受控助手 · 暂停任务',
  'agent.control.resumed': '受控助手 · 恢复任务',
  'agent.control.revoked': '受控助手 · 撤回本次授权',
  'agent.control.granted': '受控助手 · 重新授权',
  'agent.control.blocked': '受控助手 · 步骤已阻断',
  'agent.control.stopped': '受控助手 · 手动停止任务',
  'agent.trusted.v2.create': '可信工具 · 创建本地计划',
  'agent.trusted.v2.grant': '可信工具 · 明确授权',
  'agent.trusted.v2.prepare': '可信工具 · 待确认',
  'agent.trusted.v2.execute': '可信工具 · 提交确认的步骤',
  'agent.trusted.v2.pause': '可信工具 · 暂停',
  'agent.trusted.v2.resume': '可信工具 · 恢复待授权',
  'agent.trusted.v2.revoke': '可信工具 · 撤回授权',
  'agent.trusted.v2.stop': '可信工具 · 停止本次计划',
  'agent.lab.configured': '模型配置 · 更新离线预设',
  'agent.lab.checked': '模型配置 · 完成模拟验证',
  'workflow.local.saved': '工作流 · 保存三步模板',
  'workflow.local.expanded': '工作流 · 展开只读运行',
  'workflow.local.executed': '工作流 · 执行节点',
  'workflow.local.waiting': '工作流 · 等待本机资源',
  'workflow.local.blocked': '工作流 · 已阻断',
  'workflow.local.stopped': '工作流 · 手动停止运行',
  'training.a03.opened': '实训 · 开始 A03 练习',
  'training.a03.submitted': '实训 · 提交本关作答',
  'training.a03.completed': '实训 · 完成四关'
};

export const ACTIVITY_GROUPS={
  project:'项目与备份', data:'数据与质量', knowledge:'知识与关联', compute:'加工与指标',
  workflow:'工作流与助手', training:'实训', other:'其他'
} as const;
export type ActivityGroup=keyof typeof ACTIVITY_GROUPS;
const groupsByPrefix:Record<string,ActivityGroup>={
  project:'project',asset:'data',quality:'data',knowledge:'knowledge',relationship:'knowledge',
  etl:'compute',metric:'compute',agent:'workflow',workflow:'workflow',training:'training'
};
export const PROJECT_ACTIVITY_TYPES=Object.freeze(Object.keys(EVENT_LABELS));
export function describeProjectActivity(type:string):{category:ActivityGroup;label:string} {
  if(!Object.hasOwn(EVENT_LABELS,type))return {category:'other',label:'其他项目操作'};
  return {category:groupsByPrefix[type.split('.')[0]!]??'other',label:EVENT_LABELS[type]!};
}
export type ProjectActivityRow={cursor:number;occurredAt:string;category:ActivityGroup;label:string};
export type ProjectActivityPage={items:ProjectActivityRow[];nextCursor:string|null};
