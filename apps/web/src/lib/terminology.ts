import type { WorkspaceMode } from '../context/workspace';

// IDs, rather than labels, are the contract between navigation, help and QA.
const label = (professional: string, light = professional) => ({ professional, light });
export const terminology = {
  home: label('工作台'),
  help: label('使用说明'),
  project: label('项目概览', '项目首页'),
  assets: label('数据资产', '我的表格'),
  import: label('导入数据文件', '导入表格'),
  asset: label('资产详情', '表格详情'),
  quickCheck: label('单表快速检查', '检查一张表'),
  statistics: label('统计与报告','统计一张表'),
  statsSource: label('统计依据版本','核对原始版本'),
  monthlyAppend: label('合并多份同类表'),
  tableCompare: label('对比两张表'),
  quality: label('质量治理', '数据检查'),
  knowledge: label('知识与关联', '知识库'),
  sql: label('SQL 试算'),
  etl: label('ETL 数据加工'),
  metrics: label('指标核验', '核对数字'),
  analysis: label('分析与报告'),
  workflows: label('工作流'),
  training: label('实训'),
  settings: label('项目设置'),
  backups: label('备份与恢复'),
  activity: label('项目活动'),
  ledger: label('多表核对'),
  connector: label('连接预演'),
  a07: label('A07 科研实训', '科研数据练习'),
  a08: label('A08 工程验收', '多表工程验收'),
  engineering: label('工程工作流'),
  system: label('启动诊断'),
  design: label('设计基线')
} as const;

export type FeatureId = keyof typeof terminology;
export function featureName(id: FeatureId, mode: WorkspaceMode): string {
  return terminology[id][mode];
}

export const knowledgeTerms = {
  sign: label('字段签认', '确认这一列的含义'),
  oneToMany: label('1:N', '一条主体记录对应多份合同'),
  lineage: label('依赖与血缘', '这个数字从哪里来'),
  changed: label('来源变更', '原表或规则已更新'),
  missing: label('无明细', '没找到对应记录'),
  receipt: label('回执', '本次计算记录'),
  partial: label('仅检查部分来源', '只查了部分资料')
} as const;
