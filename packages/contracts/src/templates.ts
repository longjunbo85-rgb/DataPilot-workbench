import type { ProjectTemplate } from './projects.js';

const BASE_FEATURES = {
  assets: false,
  quality: false,
  sql: false,
  metrics: false,
  agent: false
};

/**
 * T1 内置模板。模板是结构化配置，不是页面分支；
 * 前端通过 /api/v1/project-templates 渲染，后续自定义模板可复用同一结构。
 */
export const PROJECT_TEMPLATES: readonly ProjectTemplate[] = [
  {
    id: 'blank',
    name: '空白数据工程项目',
    description: '从零开始组织项目，可自定义数据分层；不预设业务规则。',
    projectType: 'blank',
    templateVersion: 1,
    layers: [],
    customLayersAllowed: true,
    config: {
      warehouse: { layers: [], custom: true },
      features: { ...BASE_FEATURES }
    },
    implementation: 'config-only',
    notes: '仅建立项目目录与配置元数据；导入、治理与 SQL 能力在后续阶段开放。'
  },
  {
    id: 'quality',
    name: '通用数据质量治理项目',
    description: '面向规则、异常与清洗的项目结构，预设 ODS—DWD 两层。',
    projectType: 'quality',
    templateVersion: 1,
    layers: ['ODS', 'DWD'],
    customLayersAllowed: false,
    config: {
      warehouse: { layers: ['ODS', 'DWD'], custom: false },
      quality: { defaultSeverity: 'warning', requireConfirmation: true },
      features: { ...BASE_FEATURES }
    },
    implementation: 'config-only',
    notes: '质量规则、检测与复检能力将在 T3 接入；当前只保存配置意图。'
  },
  {
    id: 'warehouse',
    name: '离线数据仓库项目',
    description: '面向分层建模与指标交付，预设 ODS—DWD—DWS—ADS 四层。',
    projectType: 'warehouse',
    templateVersion: 1,
    layers: ['ODS', 'DWD', 'DWS', 'ADS'],
    customLayersAllowed: false,
    config: {
      warehouse: { layers: ['ODS', 'DWD', 'DWS', 'ADS'], custom: false },
      features: { ...BASE_FEATURES }
    },
    implementation: 'config-only',
    notes: 'SQL/ETL 与指标能力将在 T5–T6 接入；当前只保存分层配置。'
  },
  {
    id: 'learning',
    name: '数据工程学习实训项目',
    description: '面向教学与练习，预设 ODS—DWD—ADS 三层和分步任务结构。',
    projectType: 'learning',
    templateVersion: 1,
    layers: ['ODS', 'DWD', 'ADS'],
    customLayersAllowed: false,
    config: {
      warehouse: { layers: ['ODS', 'DWD', 'ADS'], custom: false },
      learning: { stepHints: true, teacherReview: true },
      features: { ...BASE_FEATURES }
    },
    implementation: 'config-only',
    notes: '实训任务单与教学材料将在 T10 接入；当前只保存项目结构。'
  }
];

export const DEFAULT_PROJECT_TEMPLATE_ID = 'blank';

export function getProjectTemplate(id: string): ProjectTemplate | undefined {
  return PROJECT_TEMPLATES.find((template) => template.id === id);
}
