import type { AssetSummary, QualityBatch } from '@datapilot/contracts';

/** In-app intent only. Never accept arbitrary URLs, queries or another project's state. */
export type ProjectGoal = 'check' | 'knowledge';

export function readProjectGoal(state: unknown): ProjectGoal | null {
  if (!state || typeof state !== 'object' || !Object.hasOwn(state, 'projectGoal')) return null;
  const goal = (state as Record<string, unknown>).projectGoal;
  return goal === 'check' || goal === 'knowledge' ? goal : null;
}

export interface ProjectHint {
  title: string;
  note: string;
  action: string;
  where: 'assets' | 'knowledge' | 'quality' | 'activity' | 'metrics';
}

export function nextProjectHint(
  goal: ProjectGoal | null, asset: AssetSummary | undefined, batches: QualityBatch[], recent: string
): ProjectHint {
  const running = batches.find(b => b.status === 'running' || b.status === 'queued');
  if (running) return {
    title: '有一项数据检查正在进行', note: '查看「' + running.assetName + '」的进度，无需再次提交。',
    action: '查看进度', where: 'quality'
  };
  if (goal === 'knowledge' || (!goal && recent.startsWith('knowledge.'))) return {
    title: '整理项目资料', note: '可以先查文档，也可以添加已获授权的 UTF-8 TXT 或 Markdown，不需要先导入表格。',
    action: '查看本地文档', where: 'knowledge'
  };
  if (!goal && recent.startsWith('metric.')) return {
    title: '回看最近的指标工作', note: '先核对来源与适用版本。复算相符不等于已经发布。',
    action: '查看指标记录', where: 'metrics'
  };
  if (!asset) return {
    title: '还没有导入表格', note: '数据源用来说明这批文件来自哪里。选择已有来源或新建一个，再导入第一张表。',
    action: '选择或新建数据源', where: 'assets'
  };
  const name = '「' + asset.name + '」';
  if (!asset.activeVersionId || asset.completeness === 'incomplete') return {
    title: '先核对表格版本', note: name + '缺少可用版本或分片不完整，请先核对来源。',
    action: '查看表格', where: 'assets'
  };
  const batch = batches.find(b => b.assetId === asset.id && b.assetVersionId === asset.activeVersionId);
  if (!batch) return {
    title: '检查最近更新的表格', note: name + '在最近五次检查中未找到当前版本的结果。请先核对规则与版本。',
    action: '去检查表格', where: 'quality'
  };
  if (batch.status !== 'completed' || batch.counts?.legacyTruncatedStats ||
      !Number.isSafeInteger(batch.counts?.issueCount) || batch.counts.issueCount < 0) return {
    title: '检查结果暂不可用', note: name + '最近一次检查未完成或统计不完整，请查看批次记录。',
    action: '查看检查记录', where: 'quality'
  };
  const partial = batch.counts.truncated || batch.counts.detail?.complete === false;
  return {
    title: batch.counts.issueCount ? '核对发现的问题' : '回看最近的检查',
    note: name + '当前版本的检测记录已生成。' + (partial ? '异常明细只保存了部分记录。' : '') +
      (batch.counts.issueCount ? '到异常中心查看问题行，确认后再决定怎么处理。' : '请核对扫描范围和所用规则。'),
    action: '查看检查结果', where: 'quality'
  };
}
