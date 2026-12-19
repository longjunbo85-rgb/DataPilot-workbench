import type { IconName } from '../components/Icon';
import type { FeatureId } from './terminology';

type HelpTopic = 'start' | 'ledger' | 'home' | 'import' | 'project' | 'health' | 'design' | 'save' | 'quick-check' | 'table-compare' | 'monthly-append' | 'summary-stats';
type Entry = {
  scope: 'global' | 'project';
  path: string;
  icon: IconName;
  hint: string;
  help: HelpTopic;
};

const global = (path: string, icon: IconName, hint: string, help: HelpTopic = 'start'): Entry =>
  ({ scope: 'global', path, icon, hint, help });
const project = (path: string, icon: IconName, hint: string, help: HelpTopic = 'project'): Entry =>
  ({ scope: 'project', path, icon, hint, help });

// R3 shell owns initial /; the professional router also accepts its explicit home alias.
export const professionalAliases: Record<string, FeatureId> = { '/': 'home' };
export const navigation: Record<FeatureId, Entry> = {
  home: global('/professional', 'home', '全部项目'),
  help: global('/help.html', 'book', '使用说明（新标签页）'),
  project: project('', 'projects', '项目概览和最近活动'),
  assets: project('/assets', 'database', '数据资产、来源、分片与版本', 'import'),
  import: project('/assets/import', 'upload', '在当前项目中预览和导入', 'import'),
  asset: project('/assets/:assetId', 'file', '查看字段、来源和版本', 'import'),
  quickCheck: project('/assets/:assetId/check', 'shield', '按所选规则检查单表，查看原行与处理结果', 'quick-check'),
  statistics: project('/assets/statistics','chart','从现有表按组计数、求和或算比率；先定范围再试算','summary-stats'),
  statsSource: project('/assets/:assetId/statistics-source','file','只读回查统计快照指定的来源版本','summary-stats'),
  monthlyAppend: project('/assets/merge', 'layers', '按复核后的映射纵向追加月报，核实每行来源', 'monthly-append'),
  tableCompare: project('/assets/compare', 'database', '只读比较两张表，按匹配键对回各侧原行', 'table-compare'),
  quality: project('/quality', 'shield', '质量治理、问题行与复检'),
  knowledge: project('/knowledge', 'book', '查找字段、规则、文档与项目 Wiki'),
  sql: project('/sql', 'code', '按表和字段只读试算'),
  etl: project('/etl', 'workflow', '设计、预览和复核加工结果'),
  metrics: project('/metrics', 'chart', '指标核验、定义和回执'),
  analysis: project('/metrics?view=analysis', 'activity', '对比不同期间的已存结果'),
  workflows: project('/workflows', 'workflow', '查看本地核验工作流'),
  training: project('/training', 'book', '合同与回款实训'),
  settings: project('/settings', 'settings', '查看或修改项目设置'),
  backups: project('/backups', 'archive', '查看备份与恢复范围', 'save'),
  activity: project('/activity', 'clock', '查看此项目的全部活动'),
  ledger: global('/ledger.html', 'chart', '独立实验室，使用合成样例，不代表项目结果', 'ledger'),
  connector: global('/connector-lab', 'database', '本地合成数据连接预演'),
  a07: global('/training/a07', 'layers', 'A07 科研实训'),
  a08: global('/engineering/a08', 'layers', 'A08 工程验收'),
  engineering: global('/engineering/a08/workflow', 'workflow', 'A08 工程工作流'),
  system: global('/system', 'activity', '查看启动与连接状态', 'health'),
  design: global('/design', 'palette', '查看界面设计基线', 'design')
};

export const professionalProject: FeatureId[] = [
  'project', 'assets', 'quality', 'knowledge', 'sql', 'etl', 'metrics', 'analysis',
  'workflows', 'training', 'settings', 'backups', 'activity'
];
export const lightProject: FeatureId[] = ['project', 'assets', 'quality', 'knowledge', 'metrics', 'analysis'];
export const groups = {
  tools: { title: '更多工具', icon: 'layers', items: ['sql', 'etl', 'workflows', 'training'] },
  manage: { title: '项目管理', icon: 'settings', items: ['settings', 'backups', 'activity'] },
  examples: { title: '案例与练习', icon: 'book', items: ['ledger', 'connector', 'a07', 'a08', 'engineering'] },
  support: { title: '帮助与系统', icon: 'info', items: ['help', 'system', 'design'] }
} as const satisfies Record<string, {title: string; icon: IconName; items: readonly FeatureId[]}>;

export function featurePath(id: FeatureId, projectId?: string | null, assetId?: string): string | null {
  const item = navigation[id];
  if (item.scope === 'global') return item.path;
  const assetScoped = id === 'asset' || id === 'quickCheck' || id === 'statsSource';
  if (!projectId || (assetScoped && !assetId)) return null;
  const suffix = assetScoped ? item.path.replace(':assetId', encodeURIComponent(assetId!)) : item.path;
  return '/projects/' + encodeURIComponent(projectId) + suffix;
}

/** A landing link is not a router redirect: changing mode keeps the active view. */
export function navigationHref(id: FeatureId, mode: 'light' | 'professional', projectId?: string | null): string | null {
  const href = featurePath(id, projectId);
  return href && mode === 'light' && id === 'knowledge' ? href + '?view=project-search' : href;
}

export function activeFeature(pathname: string, search: string): FeatureId | null {
  const path = pathname.replace(/\/+$/, '') || '/';
  if (Object.hasOwn(professionalAliases,path)) return professionalAliases[path]!;
  const match = /^\/projects\/[^/]+(\/.*)?$/.exec(path);
  const local = match ? match[1] ?? '' : path;
  if (match && local === '/metrics') {
    return new URLSearchParams(search).get('view') === 'analysis' ? 'analysis' : 'metrics';
  }
  if (match && /^\/assets\/[^/]+\/check$/.test(local)) return 'quickCheck';
  if (match && /^\/assets\/[^/]+\/statistics-source$/.test(local)) return 'statsSource';
  if (match && local === navigation.statistics.path) return 'statistics';
  if (match && local === navigation.monthlyAppend.path) return 'monthlyAppend';
  if (match && local === navigation.tableCompare.path) return 'tableCompare';
  if (match && /^\/assets\/[^/]+$/.test(local)) return local === '/assets/import' ? 'import' : 'asset';
  return (Object.keys(navigation) as FeatureId[]).find(id => {
    const item = navigation[id];
    return item.scope === (match ? 'project' : 'global') && item.path === local;
  }) ?? null;
}

export function helpHref(active: FeatureId | null): string {
  return navigation.help.path + '#' + (active ? navigation[active].help : 'start');
}

// A bare /knowledge remains the legacy field dictionary. Other pages (Wiki,
// impact and trusted assistant) are dispatched before this six-tab workspace.
export const knowledgeTabs = [
  { view: 'fields', label: '字段字典' }, { view: 'relations', label: '关系核验' },
  { view: 'lineage', label: '依赖与血缘' }, { view: 'search', label: '知识检索' },
  { view: 'project-search', label: '查本项目' }, { view: 'documents', label: '本地文档' }
] as const;

export function knowledgeTab(view: string | null): number {
  return Math.max(0, knowledgeTabs.findIndex(item => item.view === view));
}
export function knowledgeQuery(index: number): Record<string, string> {
  const item = knowledgeTabs[index];
  return item && index !== 0 ? { view: item.view } : {};
}
