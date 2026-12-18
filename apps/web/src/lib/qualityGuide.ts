import type { AssetDetail, CleaningPlan, QualityBatch } from '@datapilot/contracts';
import type { GuideStep } from '../components/TaskGuide';

// Scope and data are evidence. A visited page or a green result on another
// version must not mark this check complete.
export function qualityStep(input: {
  projectId: string; assetId: string; asset: AssetDetail | null;
  plans?: CleaningPlan[]; batches: QualityBatch[]; batch: QualityBatch | null; batchId: string;
  loading: boolean; failed: boolean; mapped: number; seenBatch: string;
}): GuideStep {
  const { projectId, assetId, asset, batches, batch, batchId, loading, failed, mapped, seenBatch } = input;
  const wait = (title: string, note = '') => ({ step: 5, title, note });
  if (failed) return wait('暂时无法核实结果。', '先检查服务连接，重新读取状态。不要重复提交。');
  if (loading || (assetId && asset?.id !== assetId) || (batchId && batch?.id !== batchId)) {
    return wait('正在核对检查范围…');
  }
  if (!assetId) return { step: 2, title: '选择要检查的表格。', note: '如果列表为空，请先导入文件。' };
  const version = asset?.activeVersion?.version;
  if (!asset || asset.projectId !== projectId || !version || version.assetId !== assetId || asset.activeVersionId !== version.id) {
    return wait('当前版本尚未确认。', '请到表格详情核对来源。');
  }
  const latest = batches.find(b => b.projectId === projectId && b.assetId === assetId && b.assetVersionId === version.id);
  if (batch && (batch.projectId !== projectId || batch.assetId !== assetId || batch.assetVersionId !== version.id ||
      batch.id !== batchId || latest?.id !== batch.id)) {
    return { ...wait('当前显示的是其他批次。', '请在质量总览查看当前版本最近一次检测。'),
      warning: '历史记录仅供回看，不能作为当前检查结论。' };
  }
  const prepare = () => mapped
    ? wait('确认表名、版本和规则。', '点「开始检测」会保存一次检测记录，不会替你修改原表。')
    : wait('先选要检查的表格。', '在「规则与映射」创建或选择一条规则，映射到当前版本。例如检查必填列是否为空。');
  const plans = (input.plans ?? []).filter(p => p.projectId === projectId && p.assetId === assetId);
  const prepared = plans.some(p => p.status === 'previewed' && p.assetVersionId === version.id);
  const trace = plans.find(p => p.status === 'executed' && p.resultVersionId === version.id &&
    p.executedAt && p.recheck?.assetVersionId === version.id && batch && p.recheck.batchId === batch.id &&
    p.recheck.after?.batchId === batch.id && p.recheck.after.issueCount === batch.counts?.issueCount &&
    p.recheck.after.rowCount === batch.counts?.scannedRows);
  const followUp = {
    handled: trace ? '已执行并生成当前版本' : prepared ? '已预览，原表未改' : '未确认问题已处理',
    recheck: trace ? '当前版本有复检记录' : '未见与当前版本和批次匹配的复检记录'
  };
  if (!batch) return {...prepare(), scanLabel:'未取得本次扫描结果', followUp};
  if (batch.status === 'running' || batch.status === 'queued') return wait('正在检查表格。', '可以查看进度或取消，不必再次提交。');
  if (batch.status !== 'completed') return wait(batch.status === 'cancelled' ? '本次检测已取消。' : '本次检测未完成。',
    '先确认版本与规则，再决定是否重新检测。');
  const c = batch.counts;
  if (!c || c.legacyTruncatedStats || !Number.isSafeInteger(c.issueCount) || c.issueCount < 0 ||
    !Number.isSafeInteger(c.issueRows) || c.issueRows < 0 || c.issueRows > c.scannedRows ||
    c.issueRows > c.issueCount || (c.issueRows === 0) !== (c.issueCount === 0) ||
    !Number.isSafeInteger(c.scannedRows) || c.scannedRows < 1 || !Number.isSafeInteger(batch.ruleCount) || batch.ruleCount < 1 ||
    !batch.finishedAt || batch.cancelRequestedAt) {
    return wait('检查范围或统计不足。', '先核实可用记录与本批次实际使用的规则，不能据此判为无问题。');
  }
  const coverage = version.coverage;
  const partial = !coverage || coverage.missingParts !== 0 || !Array.isArray(coverage.unreadRanges) || coverage.unreadRanges.length !== 0 ||
    coverage.rejectedRows !== 0 || c.rejectedRows !== 0 || asset.completeness === 'incomplete' ||
    asset.rejectedCount !== 0 || c.scannedRows !== asset.recordCount || c.scannedRows !== batch.progress.totalRows;
  const truncated = c.truncated || c.detail?.complete === false;
  const scope = 'v' + version.versionNumber + ' · ' + batch.ruleCount + ' 条规则 · 扫描 ' + c.scannedRows + ' 行。';
  const warning = partial ? '扫描范围不完整，不能判断全部记录。' :
    truncated ? '异常明细只保存了部分记录。' :
    asset.completeness === 'unknown' ? '未声明分片总数，结论仅限已导入的记录。' : '';
  const scanLabel = partial ? '仅部分范围已扫描' : '扫描完成';
  if (trace) {
    followUp.recheck = partial || truncated || trace.recheck?.coverage?.canConclude !== true
      ? '已有复检记录，覆盖不足，不能判断全部问题是否解决'
      : c.issueCount ? '复检仍发现 ' + c.issueCount + ' 条异常' : '复检在本次规则与范围内未发现异常';
  }
  if (!c.issueCount) {
    if (partial || truncated) return { ...wait('请先核对数据范围。', scope), scanLabel, followUp, warning };
    return { step: 6, title: '本次检测范围内未发现异常。', note: scope + '不代表未检查的列也没有问题。', complete: true, scanLabel, followUp, warning };
  }
  const viewed = seenBatch === batch.id;
  return { step: 6, title: viewed ? '已查看一条问题的原始记录。' : '查看一条问题。',
    note: scope + '发现 ' + c.issueCount + ' 条异常，涉及 ' + c.issueRows + ' 行。' + (viewed ? '看过原行不表示问题已修复。' : '点「异常中心」，打开一行核对原始值。'),
    complete: false, scanLabel, followUp, warning };
}
