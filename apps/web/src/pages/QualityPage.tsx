import { TaskGuide, useRecheckVisible } from '../components/TaskGuide';
import { qualityStep } from '../lib/qualityGuide';
import { navigateTabs } from '../lib/tabNavigation';
import { useSearchField } from '../hooks/useSearchField';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Link, useParams } from 'react-router-dom';
import {
  QUALITY_EXPORT_LABELS,
  RULE_KIND_LABELS,
  type AssetDetail,
  type AssetPreviewPage,
  type AssetSummary,
  type CleaningAction,
  type CleaningPlan,
  type QualityBatch,
  type QualityBatchDetail,
  type QualityExportKind,
  type QualityIssue,
  type QualityIssuePage,
  type QualityRuleArgs,
  type QualityRuleKind,
  type QualityRuleMapping,
  type QualityRuleSummary,
  type QualityScore,
  type RuleSeverity
} from '@datapilot/contracts';
import { useWorkspace } from '../context/workspace';
import {
  apiDelete,
  apiGet,
  apiPatch,
  apiPost,
  apiUrl,
  toApiClientError,
  type ApiClientError
} from '../lib/api';
import { formatDateTime } from '../lib/format';
import { Alert } from '../components/ui/Alert';
import { Badge } from '../components/ui/Badge';
import { Button } from '../components/ui/Button';
import { EmptyState } from '../components/ui/EmptyState';
import { Modal } from '../components/ui/Modal';
import { Skeleton } from '../components/ui/Skeleton';
import { Icon } from '../components/Icon';

type TabKey = 'overview' | 'rules' | 'issues' | 'cleaning' | 'export';

const TABS: Array<{ key: TabKey; label: string }> = [
  { key: 'overview', label: '质量总览' },
  { key: 'rules', label: '规则与映射' },
  { key: 'issues', label: '异常中心' },
  { key: 'cleaning', label: '清洗与复检' },
  { key: 'export', label: '成果导出' }
];

const RULE_KINDS: QualityRuleKind[] = [
  'not_null',
  'exact_duplicate',
  'primary_key_missing',
  'primary_key_unique',
  'conflicting_key',
  'type_check',
  'numeric_range',
  'date_check',
  'text_pattern',
  'regex',
  'enum_values',
  'placeholder_value',
  'cross_field',
  'cross_part_duplicate'
];

const SEVERITY_TONE: Record<RuleSeverity, 'danger' | 'warning' | 'neutral'> = {
  blocking: 'danger',
  warning: 'warning',
  info: 'neutral'
};

const SEVERITY_LABEL: Record<RuleSeverity, string> = {
  blocking: '阻断',
  warning: '警告',
  info: '提示'
};

const ISSUE_STATUS_LABEL: Record<QualityIssue['status'], string> = {
  open: '待处理', accepted: '已接受', ignored: '已忽略', resolved: '已标记解决'
};
interface RuleDraft {
  name: string;
  description: string;
  kind: QualityRuleKind;
  severity: RuleSeverity;
  fieldKeys: string;
  keyFields: string;
  targetType: string;
  min: string;
  max: string;
  allowNegative: boolean;
  patternPreset: string;
  pattern: string;
  allowedValues: string;
  left: string;
  op: 'eq' | 'ne' | 'lt' | 'lte' | 'gt' | 'gte';
  rightField: string;
  rightValue: string;
}

const EMPTY_DRAFT: RuleDraft = {
  name: '',
  description: '',
  kind: 'not_null',
  severity: 'warning',
  fieldKeys: '',
  keyFields: '',
  targetType: 'integer',
  min: '',
  max: '',
  allowNegative: false,
  patternPreset: 'email',
  pattern: '',
  allowedValues: '',
  left: '',
  op: 'gte',
  rightField: '',
  rightValue: ''
};

function splitKeys(raw: string): string[] {
  return raw
    .split(/[,，\s]+/)
    .map((value) => value.trim())
    .filter((value) => value.length > 0);
}

function draftToArgs(draft: RuleDraft): QualityRuleArgs {
  const args: QualityRuleArgs = {
    fieldKeys: splitKeys(draft.fieldKeys),
    keyFields: splitKeys(draft.keyFields)
  };
  if (draft.kind === 'type_check') {
    args.targetType = draft.targetType as QualityRuleArgs['targetType'];
  }
  if (draft.kind === 'numeric_range') {
    if (draft.min.trim()) {
      args.min = draft.min.trim();
    }
    if (draft.max.trim()) {
      args.max = draft.max.trim();
    }
    args.allowNegative = draft.allowNegative === true;
  }
  if (draft.kind === 'text_pattern') {
    args.patternPreset = draft.patternPreset as QualityRuleArgs['patternPreset'];
    if (draft.pattern.trim()) {
      args.pattern = draft.pattern.trim();
    }
  }
  if (draft.kind === 'regex') {
    args.pattern = draft.pattern.trim();
  }
  if (draft.kind === 'enum_values') {
    args.allowedValues = splitKeys(draft.allowedValues);
  }
  if (draft.kind === 'cross_field') {
    args.compare = {
      left: draft.left.trim() || splitKeys(draft.fieldKeys)[0] || '',
      op: draft.op,
      ...(draft.rightField.trim()
        ? { rightField: draft.rightField.trim() }
        : { rightValue: draft.rightValue })
    };
  }
  return args;
}

function scoreTone(score: number | null): 'success' | 'warning' | 'danger' | 'neutral' {
  if (score === null) {
    return 'neutral';
  }
  if (score >= 90) {
    return 'success';
  }
  if (score >= 70) {
    return 'warning';
  }
  return 'danger';
}

export function QualityPage(): ReactNode {
  const { projectId } = useParams<{ projectId: string }>();
  const { mode, currentProject, currentError } = useWorkspace();
  const readOnly = currentProject?.id !== projectId || currentProject?.status !== 'active';
  const [tab, setTab] = useState<TabKey>('overview');
  const [assets, setAssets] = useState<AssetSummary[]>([]);
  const [assetId, setAssetId] = useState('');
  const [asset, setAsset] = useState<AssetDetail | null>(null);
  const [rules, setRules] = useState<QualityRuleSummary[]>([]);
  const [mappings, setMappings] = useState<QualityRuleMapping[]>([]);
  const [batches, setBatches] = useState<QualityBatch[]>([]);
  const [batchId, setBatchId] = useState('');
  const [batch, setBatch] = useState<QualityBatch | null>(null);
  const [detail, setDetail] = useState<QualityBatchDetail | null>(null);
  const [issuesPage, setIssuesPage] = useState<QualityIssuePage | null>(null);
  const [issueOffset, setIssueOffset] = useState(0);
  const [issueSeverity, setIssueSeverity] = useState('');
  const [issueRule, setIssueRule] = useState('');
  const issueSearch = useSearchField('', 120);
  const [issueRevision, setIssueRevision] = useState(0);
  const [issueError, setIssueError] = useState<string | null>(null);
  const [issueStatus, setIssueStatus] = useState('');
  const [selectedIssue, setSelectedIssue] = useState<QualityIssue | null>(null);
  const [locatedRow, setLocatedRow] = useState<Record<string, string> | null>(null);
  const [plans, setPlans] = useState<CleaningPlan[]>([]);
  const [plan, setPlan] = useState<CleaningPlan | null>(null);
  const [cleanActions, setCleanActions] = useState<CleaningAction[]>([
    'trim_whitespace',
    'normalize_date'
  ]);
  const [removeDuplicates, setRemoveDuplicates] = useState(false);
  const [keyFieldsText, setKeyFieldsText] = useState('');
  const [confirmedPlaceholderFieldsText, setConfirmedPlaceholderFieldsText] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<ApiClientError | null>(null);
  const [busy, setBusy] = useState(false);
  const [ruleDialogOpen, setRuleDialogOpen] = useState(false);
  const [draft, setDraft] = useState<RuleDraft>(EMPTY_DRAFT);
  const [ruleError, setRuleError] = useState<string | null>(null);
  const [checkedIssueBatch, setCheckedIssueBatch] = useState('');
  const [rowError, setRowError] = useState('');
  const rowRead = useRef(0);
  const [refreshId, setRefreshId] = useState(0);
  const [checkingVersion, setCheckingVersion] = useState(false);
  const [pollFailed, setPollFailed] = useState(false);
  const writing = useRef(false);
  const pollRef = useRef<number | null>(null);

  const activeVersion = asset?.id === assetId ? asset.activeVersion?.version ?? null : null;
  const score: QualityScore | null = batch?.score ?? null;
  const legacyTruncatedStats = batch?.counts.legacyTruncatedStats === true;

  const loadAssets = useCallback(async () => {
    if (!projectId) {
      return;
    }
    const result = await apiGet<{ items: AssetSummary[] }>(`/projects/${projectId}/assets?limit=100`);
    setAssets(result.data.items);
    setAssetId((current) => current || (result.data.items[0]?.id ?? ''));
  }, [projectId]);

  const loadAsset = useCallback(
    async (id: string, signal?: AbortSignal) => {
      if (!projectId || !id) {
        setAsset(null);
        return;
      }
      const result = await apiGet<AssetDetail>(`/projects/${projectId}/assets/${id}`, { signal });
      if (!signal?.aborted) setAsset(result.data);
    },
    [projectId]
  );

  const loadRules = useCallback(async () => {
    if (!projectId) {
      return;
    }
    const [ruleResult, mappingResult] = await Promise.all([
      apiGet<{ items: QualityRuleSummary[] }>(`/projects/${projectId}/quality/rules`),
      apiGet<{ items: QualityRuleMapping[] }>(`/projects/${projectId}/quality/mappings`)
    ]);
    setRules(ruleResult.data.items);
    setMappings(mappingResult.data.items);
  }, [projectId]);

  const loadBatches = useCallback(
    async (asset: string, signal?: AbortSignal) => {
      if (!projectId || !asset) {
        setBatches([]);
        return;
      }
      const result = await apiGet<{ items: QualityBatch[] }>(
        `/projects/${projectId}/quality/batches?assetId=${asset}&limit=20`, { signal }
      );
      if (signal?.aborted) return;
      setBatches(result.data.items);
      setBatchId((current) => {
        return current && result.data.items.some((item) => item.id === current)
          ? current : (result.data.items[0]?.id ?? '');
      });
    },
    [projectId]
  );

  const loadBatch = useCallback(
    async (id: string, signal?: AbortSignal) => {
      if (!projectId || !id) {
        setBatch(null);
        setDetail(null);
        return;
      }
      const [batchResult, detailResult] = await Promise.all([
        apiGet<QualityBatch>(`/projects/${projectId}/quality/batches/${id}`, { signal }),
        apiGet<QualityBatchDetail>(`/projects/${projectId}/quality/batches/${id}/detail`, { signal })
      ]);
      if (signal?.aborted) return;
      setBatch(batchResult.data);
      setDetail(detailResult.data);
    },
    [projectId]
  );

  const loadPlans = useCallback(
    async (asset: string, signal?: AbortSignal) => {
      if (!projectId || !asset) {
        setPlans([]);
        return;
      }
      const result = await apiGet<{ items: CleaningPlan[] }>(
        `/projects/${projectId}/quality/cleaning-plans?assetId=${asset}&limit=20`, { signal }
      );
      if (signal?.aborted) return;
      setPlans(result.data.items);
    },
    [projectId]
  );

  const refreshAll = useCallback(async () => {
    if (!projectId) {
      return;
    }
    setLoading(true);
    setError(null);
    try {
      await loadAssets();
      await loadRules();
    } catch (loadError) {
      setPollFailed(true);
      setError(toApiClientError(loadError));
    } finally {
      setLoading(false);
    }
  }, [projectId, loadAssets, loadRules]);

  useEffect(() => {
    void refreshAll();
  }, [refreshAll, refreshId]);

  function reRead(): void {
    if (busy || writing.current || ruleDialogOpen) return;
    setCheckingVersion(Boolean(assetId));
    setPollFailed(false);
    setRefreshId(n => n + 1);
    if (selectedIssue) {
      rowRead.current++;
      setLocatedRow(null);
      setRowError('正在复核版本，请关闭后重新打开这一行。');
    }
  }
  useRecheckVisible(reRead);

  useEffect(() => {
    if (!assetId) {
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    setCheckingVersion(true);
    void Promise.all([loadAsset(assetId, signal), loadBatches(assetId, signal), loadPlans(assetId, signal)])
      .catch((failure: unknown) => {
        if (!signal.aborted) { setPollFailed(true); setError(toApiClientError(failure)); }
      }).finally(() => { if (!signal.aborted) setCheckingVersion(false); });
    return () => controller.abort();
  }, [assetId, loadAsset, loadBatches, loadPlans, refreshId]);

  useEffect(() => {
    if (!batchId) {
      return;
    }
    const controller = new AbortController();
    void loadBatch(batchId, controller.signal).catch((failure: unknown) => {
      if (!controller.signal.aborted) { setPollFailed(true); setError(toApiClientError(failure)); }
    });
    return () => controller.abort();
  }, [batchId, loadBatch, refreshId]);

  // 真实进度轮询：以服务端状态为准，不使用模拟进度。
  useEffect(() => {
    if (!projectId || !batch || batch.id !== batchId || (batch.status !== 'queued' && batch.status !== 'running')) {
      return;
    }
    let active = true;
    const timer = window.setInterval(() => {
      void apiGet<QualityBatch>(`/projects/${projectId}/quality/batches/${batch.id}`)
        .then((result) => {
          if (!active) return;
          setPollFailed(false);
          setBatch(result.data);
          if (result.data.status !== 'queued' && result.data.status !== 'running') {
            setRefreshId(n => n + 1);
          }
        })
        .catch(() => {
          if (active) setPollFailed(true); // Keep the last valid frame, not a completion claim.
        });
    }, 400);
    pollRef.current = timer;
    return () => { active = false; window.clearInterval(timer); };
  }, [projectId, batch, batchId]);

  const [insertedSuccess, setInsertedSuccess] = useState<string | null>(null);

  const loadIssues = (): void => setIssueRevision((value) => value + 1);
  useEffect(() => {
    if (!projectId || !batchId || tab !== 'issues' || batch?.id !== batchId ||
        batch.status !== 'completed' || issueSearch.pending) return;
    const controller = new AbortController();
    const params = new URLSearchParams({ offset: String(issueOffset), limit: '20' });
    if (issueSeverity) params.set('severity', issueSeverity);
    if (issueRule) params.set('ruleId', issueRule);
    if (issueStatus) params.set('status', issueStatus);
    if (issueSearch.query) params.set('q', issueSearch.query);
    setIssueError(null);
    setIssuesPage(null);
    void apiGet<QualityIssuePage>(
      `/projects/${projectId}/quality/batches/${batchId}/issues?${params.toString()}`,
      { signal: controller.signal }
    ).then(({ data }) => {
      if (!controller.signal.aborted) setIssuesPage(data);
    }).catch((failure: unknown) => {
      if (!controller.signal.aborted) setIssueError(toApiClientError(failure).message);
    });
    return () => controller.abort();
  }, [projectId, tab, batch?.id, batch?.status, batchId, issueOffset, issueSeverity, issueRule,
    issueStatus, issueSearch.query, issueSearch.pending, issueRevision]);

  const inProgress = (b: QualityBatch) => b.status === 'running' || b.status === 'queued';
  const pendingCheck = Boolean((batch && inProgress(batch)) ||
    batches.some(b => b.id !== batch?.id && b.assetVersionId === activeVersion?.id && inProgress(b)));

  async function startDetection(): Promise<void> {
    if (writing.current || pendingCheck || readOnly || busy || checkingVersion || !projectId || !activeVersion) {
      return;
    }
    writing.current = true;
    setBusy(true);
    setError(null);
    setCheckedIssueBatch('');
    setPollFailed(false);
    setInsertedSuccess(null);
    try {
      const created = await apiPost<QualityBatch>(`/projects/${projectId}/quality/batches`, {
        assetVersionId: activeVersion.id
      });
      if (created.data.projectId !== projectId || created.data.assetId !== assetId ||
          created.data.assetVersionId !== activeVersion.id) throw new Error('无法确认检测范围，请重新读取状态。');
      setBatches(current => [created.data, ...current.filter(b => b.id !== created.data.id)].slice(0,20));
      setBatch(created.data);
      setBatchId(created.data.id);
      setTab('overview');
    } catch (startError) {
      setPollFailed(true);
      setError(toApiClientError(startError));
    } finally {
      writing.current = false;
      setBusy(false);
    }
  }

  async function cancelDetection(): Promise<void> {
    if (writing.current || readOnly || !projectId || !batch) return;
    writing.current = true;
    setBusy(true);
    try {
      const result = await apiPost<QualityBatch>(
        `/projects/${projectId}/quality/batches/${batch.id}/cancel`,
        {}
      );
      setBatch(result.data);
      setRefreshId(n => n + 1);
    } catch (cancelError) {
      setError(toApiClientError(cancelError));
    } finally {
      writing.current = false;
      setBusy(false);
    }
  }

  async function createRule(): Promise<void> {
    if (writing.current || readOnly || !projectId || !activeVersion) {
      return;
    }
    setRuleError(null);
    if (draft.name.trim().length === 0) {
      setRuleError('请填写规则名称');
      return;
    }
    writing.current = true;
    setBusy(true);
    let createdRule = false;
    try {
      const created = await apiPost<QualityRuleSummary>(`/projects/${projectId}/quality/rules`, {
        name: draft.name.trim(),
        description: draft.description.trim() || null,
        kind: draft.kind,
        severity: draft.severity,
        args: draftToArgs(draft)
      });
      createdRule = true;
      setRuleDialogOpen(false);
      setDraft(EMPTY_DRAFT);
      await loadRules();
      if (activeVersion) {
        await apiPost<QualityRuleMapping>(`/projects/${projectId}/quality/mappings`, {
          ruleId: created.data.id,
          assetVersionId: activeVersion.id,
          fieldKeys: created.data.args.fieldKeys
        });
        await loadRules();
      }
      setInsertedSuccess(`规则「${created.data.name}」已创建并映射到当前版本`);
    } catch (createError) {
      if (createdRule) setError(toApiClientError(createError));
      else setRuleError(toApiClientError(createError).message);
    } finally {
      writing.current = false;
      setBusy(false);
    }
  }

  async function mapRule(rule: QualityRuleSummary): Promise<void> {
    if (readOnly || !projectId || !activeVersion) {
      return;
    }
    setBusy(true);
    try {
      await apiPost<QualityRuleMapping>(`/projects/${projectId}/quality/mappings`, {
        ruleId: rule.id,
        assetVersionId: activeVersion.id,
        fieldKeys: rule.args.fieldKeys
      });
      await loadRules();
    } catch (mappingError) {
      setError(toApiClientError(mappingError));
    } finally {
      setBusy(false);
    }
  }

  async function unmapRule(mapping: QualityRuleMapping): Promise<void> {
    if (readOnly || !projectId) {
      return;
    }
    setBusy(true);
    try {
      await apiDelete(`/projects/${projectId}/quality/mappings/${mapping.id}`);
      await loadRules();
    } catch (unmapError) {
      setError(toApiClientError(unmapError));
    } finally {
      setBusy(false);
    }
  }

  async function locateIssue(issue: QualityIssue): Promise<void> {
    const request = ++rowRead.current;
    setSelectedIssue(issue);
    setLocatedRow(null);
    setRowError('');
    if (!projectId || !asset || !activeVersion || issue.projectId !== projectId ||
        issue.batchId !== batch?.id || batch.assetVersionId !== activeVersion.id) {
      setRowError('该问题来自其他版本，未用当前表格替代原始行。');
      return;
    }
    const root = '/projects/' + projectId + '/assets/' + asset.id;
    try {
      const result = await apiGet<AssetPreviewPage>(root + '/preview?offset=' + (issue.recordNumber - 1) + '&limit=1');
      const row = result.data.items[0];
      const current = (await apiGet<AssetDetail>(root)).data;
      if (rowRead.current !== request) return;
      if (current.projectId !== projectId || current.id !== asset.id ||
          current.activeVersionId !== activeVersion.id || row?.recordNumber !== issue.recordNumber ||
          row.sourceRow !== issue.sourceRow || (issue.partOrdinal !== null && row.partOrdinal !== issue.partOrdinal)) {
        setRowError('表格版本或来源位置有变化，请重新读取后再核对。');
        setPollFailed(true);
        return;
      }
      setLocatedRow(row.values);
      setCheckedIssueBatch(issue.batchId);
    } catch {
      if (rowRead.current === request) setRowError('未能读取原始记录，请检查连接后重新打开。');
    }
  }

  async function previewPlan(): Promise<void> {
    if (readOnly || !projectId || !activeVersion) {
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const created = await apiPost<CleaningPlan>(`/projects/${projectId}/quality/cleaning-plans`, {
        assetVersionId: activeVersion.id,
        batchId: batch?.status === 'completed' ? batch.id : undefined,
        keyFields: splitKeys(keyFieldsText),
        options: {
          actions: cleanActions,
          removeExactDuplicates: removeDuplicates,
          confirmedPlaceholderFields: splitKeys(confirmedPlaceholderFieldsText),
          placeholders: ['N/A', 'NA', '-', '--', '未知', '无', '待定']
        }
      });
      setPlan(created.data);
      await loadPlans(assetId);
    } catch (planError) {
      setError(toApiClientError(planError));
    } finally {
      setBusy(false);
    }
  }

  async function executePlan(): Promise<void> {
    if (readOnly || !projectId || !plan || !activeVersion) {
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const executed = await apiPost<CleaningPlan>(
        `/projects/${projectId}/quality/cleaning-plans/${plan.id}/execute`,
        { expectedVersionId: plan.assetVersionId }
      );
      setPlan(executed.data);
      if (executed.data.resultVersionId && executed.data.recheck?.assetVersionId === executed.data.resultVersionId) {
        setBatchId(executed.data.recheck.batchId);
      }
      await loadAsset(assetId);
      await loadBatches(assetId);
      await loadPlans(assetId);
      setInsertedSuccess(executed.data.recheck?.assetVersionId === executed.data.resultVersionId && executed.data.resultVersionId
        ? '清洗已生成新版本，复检范围与结果见「清洗计划」。' : '收到清洗执行记录，尚未核实新版本的复检结果。');
    } catch (executeError) {
      setError(toApiClientError(executeError));
      await loadPlans(assetId);
    } finally {
      setBusy(false);
    }
  }

  const mappedRuleIds = useMemo(() => {
    if (!activeVersion) {
      return new Set<string>();
    }
    return new Set(
      mappings
        .filter((mapping) => mapping.assetVersionId === activeVersion.id)
        .map((mapping) => mapping.ruleId)
    );
  }, [mappings, activeVersion]);

  const mappingIdByRule = useMemo(() => {
    const map = new Map<string, string>();
    if (!activeVersion) {
      return map;
    }
    for (const mapping of mappings) {
      if (mapping.assetVersionId === activeVersion.id) {
        map.set(mapping.ruleId, mapping.id);
      }
    }
    return map;
  }, [mappings, activeVersion]);

  if (!projectId) {
    return (
      <div className="page">
        <EmptyState title="请先选择项目" description="质量治理隶属于具体项目。" />
      </div>
    );
  }

  const guide = qualityStep({ projectId, assetId, asset, batches, batch, batchId,
    loading: loading || checkingVersion || busy, failed: Boolean(error || currentError || pollFailed),
    plans, mapped: mappedRuleIds.size, seenBatch: checkedIssueBatch });
  return (
    <div className="page quality-page">
      <header className="page-header">
        <div>
          <p className="page-eyebrow">
            <Icon name="shield" size={14} /> 质量治理
          </p>
          <h1 className="page-title">数据质量治理</h1>
          <p className="page-description">
            先看哪些记录需要核实，再决定要不要处理。扫描只按选定的规则查错，不修改原表。
          </p>
        </div>
        <div className="page-actions">
          <select
            className="input quality-asset-select"
            value={assetId}
            disabled={busy}
            onChange={(event) => {
              setAssetId(event.target.value);
              setAsset(null);
              setBatchId('');
              setBatches([]);
              setBatch(null);
              setDetail(null);
              setPlan(null);
              setPlans([]);
              setIssuesPage(null);
              setIssueRule('');
              setIssueOffset(0);
            }}
            aria-label="选择数据资产"
            data-testid="quality-asset-select"
          >
            <option value="">选择数据资产</option>
            {assets.map((item) => (
              <option key={item.id} value={item.id}>
                {item.name}
              </option>
            ))}
          </select>
          <Button
            variant="primary"
            disabled={readOnly || busy || loading || checkingVersion || pollFailed || !activeVersion || pendingCheck}
            onClick={() => void startDetection()}
            data-testid="start-detection"
          >
            {batch?.status === 'running' || batch?.status === 'queued' ? '检测进行中…' : '开始检测'}
          </Button>
        </div>
      </header>

      <TaskGuide projectId={projectId} goal="check" {...guide}>
        <button type="button" disabled={busy || loading || checkingVersion} onClick={reRead}>重新读取状态</button>
      </TaskGuide>
      {pollFailed && <Alert tone="warning" title="未能核实最新检测状态"
        action={<Button size="sm" onClick={reRead}>重新读取</Button>}>请先核对已有记录，不要重复提交。</Alert>}
      {currentProject?.status === 'archived' &&
        <Alert tone="warning" title="项目已归档">仅可查看已有记录。恢复项目后才能检测、处理问题或执行清洗。</Alert>}
      {currentError && <Alert tone="danger" title={currentError.message} />}
      {error ? (
        <Alert tone="danger" title="治理操作未完成" action={<Button size="sm" variant="ghost" onClick={() => setError(null)}>关闭</Button>}>
          {error.message}
        </Alert>
      ) : null}
      {insertedSuccess ? (
        <Alert tone="success" title={insertedSuccess} action={<Button size="sm" variant="ghost" onClick={() => setInsertedSuccess(null)}>关闭</Button>} />
      ) : null}

      {loading && !assetId ? <Skeleton lines={5}/> : error && !assetId ? null : !assetId ? (
        <EmptyState
          icon="shield"
          title="还没有可治理的数据资产"
          description={readOnly ? '暂无可查看的检测结果。' : '请先在数据资产中心导入 CSV 或 XLSX，然后回到这里配置规则并检测。'}
          action={!readOnly &&
            <Link className="btn btn-primary btn-md" to={`/projects/${projectId}/assets/import`}>
              <span>去导入数据</span>
            </Link>
          }
        />
      ) : loading ? (
        <Skeleton lines={8} />
      ) : (
        <>
          <div className="tabs" role="tablist" aria-label="治理视图" onKeyDown={navigateTabs}>
            {TABS.map((item) => (
              <button
                key={item.key}
                type="button"
                role="tab"
                tabIndex={tab === item.key ? 0 : -1}
                aria-selected={tab === item.key}
                className={`tab${tab === item.key ? ' is-active' : ''}`}
                onClick={() => setTab(item.key)}
                data-testid={`quality-tab-${item.key}`}
              >
                {item.label}
              </button>
            ))}
          </div>

          {batch && (batch.status === 'running' || batch.status === 'queued') ? (
            <section className="panel batch-progress-panel" data-testid="batch-progress">
              <div className="panel-header">
                <h2 className="panel-title">检测进行中</h2>
                <span className="panel-hint">
                  {batch.progress.scannedRows.toLocaleString('zh-CN')} /{' '}
                  {batch.progress.totalRows.toLocaleString('zh-CN')} 行
                </span>
              </div>
              <div className="progress-track" role="progressbar" aria-valuenow={batch.progress.percent} aria-valuemin={0} aria-valuemax={100}>
                <div className="progress-bar" style={{ width: `${batch.progress.percent}%` }} />
              </div>
              <div className="inline-actions">
                <span className="muted">状态：{batch.status === 'queued' ? '排队中' : '扫描中'} · {batch.progress.percent}%</span>
                <Button size="sm" variant="ghost" disabled={readOnly || busy} onClick={() => void cancelDetection()} data-testid="cancel-detection">
                  取消检测
                </Button>
              </div>
            </section>
          ) : null}

          {tab === 'overview' ? (
            <div className="stack">
              <section className="panel">
                <div className="panel-header">
                  <h2 className="panel-title">质量总览</h2>
                  <span className="panel-hint">
                    {asset && activeVersion ? `${asset.name} · 当前版本 v${activeVersion.versionNumber}` : ''}
                    {batch && batch.assetVersionId !== activeVersion?.id ? ' · 以下为历史版本记录' : ''}
                  </span>
                </div>
                {!batch ? (
                  <EmptyState
                    title="还没有检测批次"
                    description="先映射规则，再点击右上角开始检测。检测会给出真实进度与可取消入口。"
                  />
                ) : batch.status !== 'completed' ? (
                  <div className="quality-status-row">
                    <Badge tone={batch.status === 'failed' ? 'danger' : batch.status === 'cancelled' ? 'neutral' : 'info'}>
                      {batch.status === 'failed' ? '检测失败' : batch.status === 'cancelled' ? '已取消' : '检测进行中'}
                    </Badge>
                    {batch.errorMessage ? <span className="muted">{batch.errorMessage}</span> : null}
                  </div>
                ) : (
                  <>
                    <div className="score-grid">
                      <div className={`score-card tone-${legacyTruncatedStats ? 'danger' : scoreTone(score?.overall ?? null)}`} data-testid="score-overall">
                        <span className="score-label">总体评分</span>
                        <strong>{legacyTruncatedStats ? '不可用' : score?.overall === null || score?.overall === undefined ? '未评估' : score.overall}</strong>
                        <span className="score-note">
                          {legacyTruncatedStats ? '历史截断批次统计不可信，请重新检测' : '仅对已评估维度等权计算'}
                        </span>
                      </div>
                      <div className="kpi-card">
                        <span className="score-label">扫描行数</span>
                        <strong>{batch.counts.scannedRows.toLocaleString('zh-CN')}</strong>
                        <span className="score-note">解析拒绝 {batch.counts.rejectedRows} 行</span>
                      </div>
                      <div className="kpi-card">
                        <span className="score-label">异常记录</span>
                        <strong>{legacyTruncatedStats ? '—' : batch.counts.issueRows.toLocaleString('zh-CN')}</strong>
                        <span className="score-note">异常条目 {batch.counts.issueCount}</span>
                      </div>
                      <div className={`kpi-card${!legacyTruncatedStats && batch.counts.blockingCount > 0 ? ' tone-danger' : ''}`} data-testid="blocking-count">
                        <span className="score-label">阻断问题</span>
                        <strong>{legacyTruncatedStats ? '—' : batch.counts.blockingCount}</strong>
                        <span className="score-note">
                          {legacyTruncatedStats ? '历史截断批次无法确认阻断数' : '阻断问题不会被总分掩盖'}
                        </span>
                      </div>
                    </div>

                    {score && !legacyTruncatedStats ? (
                      <div className="dimension-list">
                        {score.dimensions.map((dimension) => (
                          <div className="dimension-row" key={dimension.key}>
                            <span className="dimension-label">{dimension.label}</span>
                            <div className="dimension-track" aria-hidden="true">
                              <div
                                className={`dimension-bar tone-${scoreTone(dimension.score)}`}
                                style={{ width: `${dimension.score ?? 0}%` }}
                              />
                            </div>
                            <span className="dimension-value">
                              {dimension.applicable
                                ? dimension.score === null
                                  ? '未评估'
                                  : dimension.score
                                : '未评估'}
                            </span>
                            <span className="dimension-evidence muted">{dimension.evidence}</span>
                          </div>
                        ))}
                      </div>
                    ) : null}
                    <p className="panel-footnote">{score?.formula ?? ''}</p>
                    {batch.counts.detail && !batch.counts.detail.complete ? (
                      <Alert tone="warning" title="异常明细只保留一部分">
                        {batch.counts.detail.note}。明细列表、异常导出与规则分布只覆盖已保存部分，
                        本批统计覆盖已扫描的行，不含未扫描或未导入的行。
                      </Alert>
                    ) : null}
                    {legacyTruncatedStats ? (
                      <Alert tone="danger" title="历史截断批次统计不可信">
                        该批次在旧版本中因明细截断而未记录全量聚合，阻断数与评分可能偏低。
                        请重新运行检测后再使用治理结论。
                      </Alert>
                    ) : null}
                  </>
                )}
              </section>

              <section className="panel">
                <div className="panel-header">
                  <h2 className="panel-title">检测批次</h2>
                  <span className="panel-hint">点击批次查看异常；历史批次保留规则版本快照。</span>
                </div>
                {batches.length === 0 ? (
                  <EmptyState title="暂无批次" description="开始检测后会在这里记录每批次的状态与结果。" />
                ) : (
                  <div className="data-table-wrap">
                    <table className="data-table">
                      <thead>
                        <tr>
                          <th scope="col">批次</th>
                          <th scope="col">状态</th>
                          <th scope="col" className="num">异常</th>
                          <th scope="col" className="num">阻断</th>
                          <th scope="col" className="num">评分</th>
                          <th scope="col">创建时间</th>
                          <th scope="col">操作</th>
                        </tr>
                      </thead>
                      <tbody>
                        {batches.map((item) => (
                          <tr key={item.id}>
                            <td className="mono muted">{item.id.slice(0, 8)}</td>
                            <td>
                              <Badge
                                tone={
                                  item.status === 'completed'
                                    ? 'success'
                                    : item.status === 'failed'
                                      ? 'danger'
                                      : item.status === 'cancelled'
                                        ? 'neutral'
                                        : 'info'
                                }
                              >
                                {item.status}
                              </Badge>
                            </td>
                            <td className="num mono">
                              {item.counts.legacyTruncatedStats ? '—' : item.counts.issueRows}
                            </td>
                            <td className="num mono">
                              {item.counts.legacyTruncatedStats ? '—' : item.counts.blockingCount}
                            </td>
                            <td className="num mono">
                              {item.counts.legacyTruncatedStats ? '—' : (item.score?.overall ?? '—')}
                            </td>
                            <td className="muted">{formatDateTime(item.createdAt)}</td>
                            <td>
                              <Button
                                size="sm"
                                variant="ghost"
                                onClick={() => {
                                  setBatchId(item.id);
                                  setIssueOffset(0);
                                  setIssueRule('');
                                  setIssuesPage(null);
                                  setTab('issues');
                                }}
                              >
                                查看异常
                              </Button>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </section>
            </div>
          ) : null}

          {tab === 'rules' ? (
            <section className="panel">
              <div className="panel-header">
                <h2 className="panel-title">规则与映射</h2>
                <div className="inline-actions">
                  <span className="panel-hint">
                    当前版本已映射 {mappedRuleIds.size} / {rules.length} 条规则
                  </span>
                  <Button size="sm" variant="primary" disabled={readOnly} onClick={() => setRuleDialogOpen(true)} data-testid="create-rule">
                    新建规则
                  </Button>
                </div>
              </div>
              {rules.length === 0 ? (
                <EmptyState
                  icon="shield"
                  title="还没有质量规则"
                  description="创建规则并映射到当前资产版本后即可检测。规则参数是配置数据，不是针对样本硬编码。"
                  action={<Button disabled={readOnly} onClick={() => setRuleDialogOpen(true)}>创建第一条规则</Button>}
                />
              ) : (
                <div className="rule-list" data-testid="rule-list">
                  {rules.map((rule) => {
                    const mapped = mappedRuleIds.has(rule.id);
                    return (
                      <article className="rule-card" key={rule.id}>
                        <div className="rule-main">
                          <div className="rule-title-row">
                            <h3>{rule.name}</h3>
                            <Badge tone={SEVERITY_TONE[rule.severity]}>{SEVERITY_LABEL[rule.severity]}</Badge>
                            <Badge tone="info">{RULE_KIND_LABELS[rule.kind]}</Badge>
                            {mapped ? <Badge tone="success">已映射</Badge> : null}
                          </div>
                          <p className="rule-meta">
                            版本 v{rule.currentVersion} · 映射 {rule.mappingCount} 处
                            {rule.args.fieldKeys && rule.args.fieldKeys.length > 0
                              ? ` · 字段 ${rule.args.fieldKeys.join('、')}`
                              : ''}
                            {rule.args.keyFields && rule.args.keyFields.length > 0
                              ? ` · 主键 ${rule.args.keyFields.join('、')}`
                              : ''}
                            {mode === 'professional' ? ` · ID ${rule.id.slice(0, 8)}` : ''}
                          </p>
                        </div>
                        <div className="rule-actions">
                          {mapped ? (
                            <Button
                              size="sm"
                              variant="ghost"
                              disabled={readOnly || busy}
                              onClick={() => {
                                const mappingId = mappingIdByRule.get(rule.id);
                                const mapping = mappings.find((item) => item.id === mappingId);
                                if (mapping) {
                                  void unmapRule(mapping);
                                }
                              }}
                            >
                              取消映射
                            </Button>
                          ) : (
                            <Button size="sm" disabled={readOnly || busy || !activeVersion} onClick={() => void mapRule(rule)}>
                              映射到当前版本
                            </Button>
                          )}
                        </div>
                      </article>
                    );
                  })}
                </div>
              )}
            </section>
          ) : null}

          {tab === 'issues' ? (
            <section className="panel">
              <div className="panel-header">
                <h2 className="panel-title">异常中心</h2>
                <span className="panel-hint">每条异常可回源到分片与物理行；同一记录可命中多条规则。</span>
              </div>
              {!batch || batch.status !== 'completed' ? (
                <EmptyState title="请选择一个已完成的检测批次" description="异常明细来自真实检测结果，不会预填模拟数据。" />
              ) : (
                <>
                  {detail?.coverage && !detail.coverage.complete ? (
                    <Alert tone={legacyTruncatedStats ? 'danger' : 'warning'} title="当前批次异常明细不完整">
                      {detail.coverage.note}。
                      {legacyTruncatedStats
                        ? '该批次统计不可信，请重新检测后再使用异常结论。'
                        : '筛选与分页只针对已保存明细；本批已扫描范围的计数与阻断数见总览。'}
                    </Alert>
                  ) : null}
                  <div className="issue-filters">
                    <select
                      className="input"
                      value={issueSeverity}
                      onChange={(event) => {
                        setIssueSeverity(event.target.value);
                        setIssueOffset(0);
                      }}
                      aria-label="按严重度筛选"
                    >
                      <option value="">全部严重度</option>
                      <option value="blocking">阻断</option>
                      <option value="warning">警告</option>
                      <option value="info">提示</option>
                    </select>
                    <select
                      className="input"
                      value={issueRule}
                      onChange={(event) => {
                        setIssueRule(event.target.value);
                        setIssueOffset(0);
                      }}
                      aria-label="按规则筛选"
                    >
                      <option value="">全部规则</option>
                      {(detail?.rules ?? []).map((rule) => (
                        <option key={rule.ruleId} value={rule.ruleId}>
                          {rule.name}
                        </option>
                      ))}
                    </select>
                    <select
                      className="input"
                      value={issueStatus}
                      onChange={(event) => {
                        setIssueStatus(event.target.value);
                        setIssueOffset(0);
                      }}
                      aria-label="按处理状态筛选"
                    >
                      <option value="">全部状态</option>
                      <option value="open">待处理</option>
                      <option value="accepted">已接受</option>
                      <option value="ignored">已忽略</option>
                      <option value="resolved">已解决</option>
                    </select>
                    <input
                      className="input"
                      placeholder="搜索业务键、原值或说明"
                      type="search"
                      aria-label="搜索异常"
                      ref={issueSearch.inputRef}
                      {...issueSearch.inputProps}
                      onChange={(event) => {
                        issueSearch.inputProps.onChange?.(event);
                        setIssueOffset(0);
                      }}
                    />
                  </div>
                  {issueError ? (
                    <Alert tone="danger" title="异常查询失败" action={<Button size="sm" onClick={loadIssues}>重试</Button>}>
                      {issueError}
                    </Alert>
                  ) : !issuesPage || batch?.id !== batchId ? (
                    <Skeleton lines={6} />
                  ) : issuesPage.items.length === 0 ? (
                    <EmptyState title="没有匹配的异常" description="尝试调整筛选条件，或该批次确实没有命中异常。" />
                  ) : (
                    <>
                      <div className="data-table-wrap issue-table-wrap">
                        <table className="data-table issue-table" data-testid="issue-table">
                          <thead>
                            <tr>
                              <th scope="col">严重度</th>
                              <th scope="col">规则</th>
                              <th scope="col">异常码</th>
                              <th scope="col">字段</th>
                              <th scope="col" className="num">源行</th>
                              <th scope="col">业务键</th>
                              <th scope="col">原始值</th>
                              <th scope="col">说明</th>
                              <th scope="col">状态</th>
                            </tr>
                          </thead>
                          <tbody>
                            {issuesPage.items.map((issue) => (
                              <tr
                                key={issue.id}
                                className="issue-row"
                                onClick={() => void locateIssue(issue)}
                                data-testid={`issue-row-${issue.id}`}
                              >
                                <td>
                                  <Badge tone={SEVERITY_TONE[issue.severity]}>{SEVERITY_LABEL[issue.severity]}</Badge>
                                </td>
                                <td>
                                  <button type="button" aria-label={'查看异常：' + issue.ruleName + '，源行 ' + issue.sourceRow}>
                                    {issue.ruleName}
                                  </button>
                                </td>
                                <td className="mono small">{issue.issueCode}</td>
                                <td className="mono small">{issue.fieldKey ?? '—'}</td>
                                <td className="num mono">
                                  {issue.partOrdinal !== null ? `P${issue.partOrdinal + 1} · ` : ''}
                                  {issue.sourceRow}
                                </td>
                                <td className="mono">{issue.businessKey ?? '—'}</td>
                                <td className="mono small" title={issue.rawValue ?? ''}>
                                  {issue.rawValue ?? '—'}
                                </td>
                                <td className="muted small">{issue.message}</td>
                                <td>
                                  <Badge tone={issue.status === 'open' ? 'warning' : 'neutral'}>{ISSUE_STATUS_LABEL[issue.status]}</Badge>
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                      <div className="table-footer">
                        <span className="muted">
                          共 {issuesPage.total} 条异常，第 {issueOffset + 1}–
                          {Math.min(issueOffset + issuesPage.items.length, issuesPage.total)} 条
                        </span>
                        <div className="inline-actions">
                          <Button
                            size="sm"
                            disabled={issueOffset === 0}
                            onClick={() => setIssueOffset(Math.max(0, issueOffset - 20))}
                          >
                            上一页
                          </Button>
                          <Button
                            size="sm"
                            disabled={!issuesPage.hasMore}
                            onClick={() => setIssueOffset(issueOffset + 20)}
                          >
                            下一页
                          </Button>
                        </div>
                      </div>
                    </>
                  )}
                </>
              )}
            </section>
          ) : null}

          {tab === 'cleaning' ? (
            <div className="stack">
              <section className="panel">
                <div className="panel-header">
                  <h2 className="panel-title">清洗计划</h2>
                  <span className="panel-hint">仅执行确定性修复；同键不同内容保留待复核，原始文件不变。</span>
                </div>
                <div className="cleaning-options">
                  <label className="checkbox-row">
                    <input
                      type="checkbox"
                      checked={cleanActions.includes('trim_whitespace')}
                      onChange={(event) =>
                        setCleanActions((current) =>
                          event.target.checked
                            ? [...current, 'trim_whitespace']
                            : current.filter((action) => action !== 'trim_whitespace')
                        )
                      }
                    />
                    去除首尾空白
                  </label>
                  <label className="checkbox-row">
                    <input
                      type="checkbox"
                      checked={cleanActions.includes('normalize_placeholder')}
                      onChange={(event) =>
                        setCleanActions((current) =>
                          event.target.checked
                            ? [...current, 'normalize_placeholder']
                            : current.filter((action) => action !== 'normalize_placeholder')
                        )
                      }
                    />
                    已确认占位符标准化为空值
                  </label>
                  <label className="checkbox-row">
                    <input
                      type="checkbox"
                      checked={cleanActions.includes('normalize_date')}
                      onChange={(event) =>
                        setCleanActions((current) =>
                          event.target.checked
                            ? [...current, 'normalize_date']
                            : current.filter((action) => action !== 'normalize_date')
                        )
                      }
                    />
                    日期统一为 ISO
                  </label>
                  <label className="checkbox-row">
                    <input
                      type="checkbox"
                      checked={removeDuplicates}
                      onChange={(event) => setRemoveDuplicates(event.target.checked)}
                      data-testid="remove-duplicates"
                    />
                    移除完全相同的重复记录（保留首条）
                  </label>
                </div>
                <label className="field">
                  <span className="field-label">业务主键字段（用于识别同键争议，逗号分隔）</span>
                  <input
                    className="input"
                    placeholder="例如 col_biz_key"
                    value={keyFieldsText}
                    onChange={(event) => setKeyFieldsText(event.target.value)}
                  />
                </label>
                {cleanActions.includes('normalize_placeholder') ? (
                  <label className="field">
                    <span className="field-label">
                      已确认可标准化占位符的字段（稳定键，逗号分隔；未列出的字段保留未知值）
                    </span>
                    <input
                      className="input"
                      placeholder="例如 col_amount；留空则所有未知值保持原样"
                      value={confirmedPlaceholderFieldsText}
                      onChange={(event) => setConfirmedPlaceholderFieldsText(event.target.value)}
                      data-testid="confirmed-placeholder-fields"
                    />
                  </label>
                ) : null}
                <div className="inline-actions">
                  <Button
                    variant="primary"
                    disabled={readOnly || busy || !activeVersion}
                    onClick={() => void previewPlan()}
                    data-testid="preview-cleaning"
                  >
                    预览清洗
                  </Button>
                  {plan && (
                    <Button
                      disabled={readOnly || busy || plan.status !== 'previewed'}
                      onClick={() => void executePlan()}
                      data-testid="execute-cleaning"
                    >
                      确认执行
                    </Button>
                  )}
                </div>

                {plan ? (
                  <div className="cleaning-preview" data-testid="cleaning-preview">
                    <div className="kpi-grid">
                      <div className="kpi-card" data-testid="preview-row-count">
                        <span className="score-label">扫描行数</span>
                        <strong>{plan.preview.rowCount}</strong>
                      </div>
                      <div className="kpi-card" data-testid="preview-duplicates">
                        <span className="score-label">重复记录</span>
                        <strong>{plan.preview.duplicateRows}</strong>
                        <span className="score-note">仅原始字段元组完全相同</span>
                      </div>
                      <div className="kpi-card" data-testid="preview-suspected">
                        <span className="score-label">疑似重复</span>
                        <strong>{plan.preview.suspectedDuplicateRows ?? 0}</strong>
                        <span className="score-note">标准化后相同，保留不删除</span>
                      </div>
                      <div className="kpi-card">
                        <span className="score-label">变更总数</span>
                        <strong>{plan.preview.totalChanges}</strong>
                      </div>
                      <div className="kpi-card">
                        <span className="score-label">同键争议</span>
                        <strong>{plan.preview.conflicts.length}</strong>
                      </div>
                    </div>
                    {plan.preview.conflicts.length > 0 ? (
                      <Alert tone="warning" title="存在同键不同内容，已保留待复核">
                        <ul className="list-inline">
                          {plan.preview.conflicts.slice(0, 5).map((conflict) => (
                            <li key={conflict.key}>
                              {conflict.key}（{conflict.rows} 行）
                            </li>
                          ))}
                        </ul>
                      </Alert>
                    ) : null}
                    {plan.preview.sampleChanges.length > 0 ? (
                      <div className="data-table-wrap">
                        <table className="data-table">
                          <thead>
                            <tr>
                              <th scope="col">源行</th>
                              <th scope="col">字段</th>
                              <th scope="col">原值</th>
                              <th scope="col">修改后</th>
                              <th scope="col">原因</th>
                            </tr>
                          </thead>
                          <tbody>
                            {plan.preview.sampleChanges.map((change, index) => (
                              <tr key={`${change.sourceRow}-${change.fieldKey ?? 'row'}-${index}`}>
                                <td className="mono">{change.sourceRow}</td>
                                <td className="mono small">{change.fieldKey ?? '整行'}</td>
                                <td className="mono small">{change.beforeValue}</td>
                                <td className="mono small">{change.afterValue}</td>
                                <td className="muted small">{change.action}</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    ) : null}
                    {plan.status === 'executed' && plan.recheck ? (
                      <div className="recheck-panel" data-testid="recheck-panel">
                        <h3>复检结果</h3>
                        <div className="kpi-grid">
                          <div className="kpi-card">
                            <span className="score-label">治理前记录</span>
                            <strong>{plan.recheck.before.rowCount}</strong>
                          </div>
                          <div className="kpi-card">
                            <span className="score-label">治理后记录</span>
                            <strong>{plan.recheck.after.rowCount}</strong>
                          </div>
                          <div className="kpi-card">
                            <span className="score-label">已解决 / 剩余</span>
                            <strong>
                              {plan.recheck.coverage?.canConclude === false
                                ? '不完整'
                                : `${plan.recheck.diff.resolved} / ${plan.recheck.diff.remaining}`}
                            </strong>
                          </div>
                          <div className="kpi-card">
                            <span className="score-label">系统移除</span>
                            <strong>{plan.recheck.diff.removedRows}</strong>
                          </div>
                        </div>
                        {plan.recheck.coverage?.canConclude === false ? (
                          <Alert tone="danger" title="复检无法完整对账">
                            {plan.recheck.coverage.note}
                          </Alert>
                        ) : (
                          <p className={plan.recheck.reconciliation.balanced ? 'reconcile-ok' : 'reconcile-bad'}>
                            {plan.recheck.reconciliation.statement}
                          </p>
                        )}
                        <p className="muted">
                          {plan.recheck.coverage?.canConclude === false ? '无法完整核对历史阻断情况' : '治理后阻断问题 ' + plan.recheck.after.blockingCount + ' 条'}
                          {plan.recheck.coverage?.canConclude === false
                            ? '；已解决、剩余与新出现不展示，避免把截断明细误报为全部解决。'
                            : `；新出现异常 ${plan.recheck.diff.introduced}。`}
                        </p>
                        {plan.recheck.ledger ? (
                          <p className="muted">{plan.recheck.ledger.note}</p>
                        ) : null}
                      </div>
                    ) : null}
                    {plan.status === 'stale' ? (
                      <Alert tone="danger" title="清洗计划已过期">
                        {plan.staleReason ?? '资产版本已变化，请重新预览。'}
                      </Alert>
                    ) : null}
                  </div>
                ) : null}
              </section>

              <section className="panel">
                <div className="panel-header">
                  <h2 className="panel-title">清洗历史</h2>
                </div>
                {plans.length === 0 ? (
                  <EmptyState title="暂无清洗计划" />
                ) : (
                  <div className="data-table-wrap">
                    <table className="data-table">
                      <thead>
                        <tr>
                          <th scope="col">计划</th>
                          <th scope="col">状态</th>
                          <th scope="col">基准版本</th>
                          <th scope="col">结果版本</th>
                          <th scope="col" className="num">重复移除</th>
                          <th scope="col">创建时间</th>
                          <th scope="col">操作</th>
                        </tr>
                      </thead>
                      <tbody>
                        {plans.map((item) => (
                          <tr key={item.id}>
                            <td className="mono muted">{item.id.slice(0, 8)}</td>
                            <td>
                              <Badge tone={item.status === 'executed' ? 'success' : item.status === 'stale' ? 'danger' : 'info'}>
                                {item.status}
                              </Badge>
                            </td>
                            <td className="mono">v{item.versionNumber}</td>
                            <td className="mono">{item.resultVersionNumber ? `v${item.resultVersionNumber}` : '—'}</td>
                            <td className="num mono">{item.preview.duplicateRows}</td>
                            <td className="muted">{formatDateTime(item.createdAt)}</td>
                            <td>
                              <Button size="sm" variant="ghost" onClick={() => setPlan(item)}>
                                查看
                              </Button>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </section>
            </div>
          ) : null}

          {tab === 'export' ? (
            <section className="panel">
              <div className="panel-header">
                <h2 className="panel-title">治理成果导出</h2>
                <span className="panel-hint">
                  {batch?.status === 'completed'
                    ? `导出基于批次 ${batch.id.slice(0, 8)}（版本 v${batch.versionNumber}）`
                    : '需要先完成一次检测批次'}
                </span>
              </div>
              {!batch || batch.status !== 'completed' ? (
                <EmptyState title="暂无可导出的治理成果" description="完成检测后可导出异常、复检报告与治理后数据。" />
              ) : (
                <div className="export-grid">
                  {(Object.keys(QUALITY_EXPORT_LABELS) as QualityExportKind[]).map((kind) => (
                    <a
                      key={kind}
                      className="export-card"
                      href={apiUrl(
                        `/projects/${projectId}/quality/exports?kind=${kind}&batchId=${batch.id}`
                      )}
                      target="_blank"
                      rel="noreferrer"
                    >
                      <Icon name={kind.startsWith('report') ? 'file' : 'download'} size={16} />
                      <span>{QUALITY_EXPORT_LABELS[kind]}</span>
                    </a>
                  ))}
                </div>
              )}
              <p className="panel-footnote">
                导出内容带有资产、版本、规则版本与批次信息；统计直接来自实际检测与复检结果。
              </p>
              {batch?.counts.detail && !batch.counts.detail.complete ? (
                <Alert tone="warning" title="导出明细只覆盖已保存部分">
                  {batch.counts.detail.note}。异常与变更台账 CSV 带有覆盖列，明细不完整时不提供待复核清单；
                  报告计数与评分只代表本批已扫描范围。
                </Alert>
              ) : null}
              {legacyTruncatedStats ? (
                <Alert tone="danger" title="历史截断批次不能导出完整结论">
                  该批次未记录全量聚合；报告中阻断数与评分标记为不可用，请重新检测。
                </Alert>
              ) : null}
            </section>
          ) : null}
        </>
      )}

      <Modal
        open={ruleDialogOpen}
        busy={busy}
        title="新建质量规则"
        description="规则参数是配置数据；同一规则可映射到多个资产版本，修改后生成新版本并冻结历史批次。"
        onClose={() => setRuleDialogOpen(false)}
        footer={
          <>
            <Button variant="ghost" onClick={() => setRuleDialogOpen(false)}>
              取消
            </Button>
            <Button variant="primary" disabled={readOnly || busy || !activeVersion} onClick={() => void createRule()} data-testid="submit-rule">
              创建并映射
            </Button>
          </>
        }
      >
        <div className="form-stack">
          <label className="field">
            <span className="field-label">规则名称</span>
            <input
              className="input"
              value={draft.name}
              onChange={(event) => setDraft({ ...draft, name: event.target.value })}
              data-testid="rule-name"
            />
          </label>
          <label className="field">
            <span className="field-label">规则说明（可选）</span>
            <input
              className="input"
              value={draft.description}
              onChange={(event) => setDraft({ ...draft, description: event.target.value })}
              placeholder="说明业务含义、阈值来源或复核要求"
            />
          </label>
          <div className="field-grid">
            <label className="field">
              <span className="field-label">规则类型</span>
              <select
                className="input"
                value={draft.kind}
                onChange={(event) => setDraft({ ...draft, kind: event.target.value as QualityRuleKind })}
              >
                {RULE_KINDS.map((kind) => (
                  <option key={kind} value={kind}>
                    {RULE_KIND_LABELS[kind]}
                  </option>
                ))}
              </select>
            </label>
            <label className="field">
              <span className="field-label">严重度</span>
              <select
                className="input"
                value={draft.severity}
                onChange={(event) => setDraft({ ...draft, severity: event.target.value as RuleSeverity })}
              >
                <option value="blocking">阻断</option>
                <option value="warning">警告</option>
                <option value="info">提示</option>
              </select>
            </label>
          </div>
          {draft.kind === 'not_null' && activeVersion && asset?.fields.length ? (
            <label className="field">
              <span className="field-label">从当前表格添加必填列</span>
              <select className="input" data-testid="rule-column-picker" value="" disabled={readOnly || busy}
                onChange={({ target }) => {
                  const key = target.value;
                  if (!key || !asset.fields.some(field => field.assetId === asset.id && field.stableKey === key)) return;
                  setDraft(old => ({ ...old, fieldKeys: [...new Set([...splitKeys(old.fieldKeys), key])].join(', ') }));
                }}>
                <option value="">选择列名，自动填入下方字段</option>
                {asset.fields.filter(field => field.assetId === asset.id).map(field =>
                  <option key={field.id} value={field.stableKey}>{field.name} · {field.stableKey}</option>)}
              </select>
            </label>
          ) : null}
          {['primary_key_missing', 'primary_key_unique', 'conflicting_key'].includes(draft.kind) ? (
            <label className="field">
              <span className="field-label">业务主键字段（逗号分隔）</span>
              <input
                className="input"
                value={draft.keyFields}
                onChange={(event) => setDraft({ ...draft, keyFields: event.target.value })}
                placeholder="col_biz_key"
              />
            </label>
          ) : (
            <label className="field">
              <span className="field-label">检测字段（逗号分隔的稳定键）</span>
              <input
                className="input"
                value={draft.fieldKeys}
                onChange={(event) => setDraft({ ...draft, fieldKeys: event.target.value })}
                placeholder="col_email"
              />
            </label>
          )}
          {draft.kind === 'type_check' ? (
            <label className="field">
              <span className="field-label">目标类型</span>
              <select
                className="input"
                value={draft.targetType}
                onChange={(event) => setDraft({ ...draft, targetType: event.target.value })}
              >
                {['string', 'integer', 'bigint', 'decimal', 'float', 'boolean', 'date', 'timestamp'].map((type) => (
                  <option key={type} value={type}>
                    {type}
                  </option>
                ))}
              </select>
            </label>
          ) : null}
          {draft.kind === 'numeric_range' ? (
            <div className="field-grid">
              <label className="field">
                <span className="field-label">最小值（可空）</span>
                <input className="input" value={draft.min} onChange={(event) => setDraft({ ...draft, min: event.target.value })} />
              </label>
              <label className="field">
                <span className="field-label">最大值（可空）</span>
                <input className="input" value={draft.max} onChange={(event) => setDraft({ ...draft, max: event.target.value })} />
              </label>
              <label className="checkbox-row">
                <input
                  type="checkbox"
                  checked={draft.allowNegative}
                  onChange={(event) => setDraft({ ...draft, allowNegative: event.target.checked })}
                />
                允许负数
              </label>
            </div>
          ) : null}
          {draft.kind === 'text_pattern' ? (
            <div className="field-grid">
              <label className="field">
                <span className="field-label">格式预设</span>
                <select
                  className="input"
                  value={draft.patternPreset}
                  onChange={(event) => setDraft({ ...draft, patternPreset: event.target.value })}
                >
                  <option value="email">邮箱</option>
                  <option value="phone_cn">手机号</option>
                  <option value="code">编码</option>
                  <option value="uuid">UUID</option>
                </select>
              </label>
            </div>
          ) : null}
          {draft.kind === 'regex' || draft.kind === 'text_pattern' ? (
            <label className="field">
              <span className="field-label">正则表达式（可选覆盖预设）</span>
              <input
                className="input"
                value={draft.pattern}
                onChange={(event) => setDraft({ ...draft, pattern: event.target.value })}
                placeholder="^\\d{3}$"
              />
            </label>
          ) : null}
          {draft.kind === 'enum_values' ? (
            <label className="field">
              <span className="field-label">允许值（逗号分隔）</span>
              <input
                className="input"
                value={draft.allowedValues}
                onChange={(event) => setDraft({ ...draft, allowedValues: event.target.value })}
              />
            </label>
          ) : null}
          {draft.kind === 'cross_field' ? (
            <div className="field-grid">
              <label className="field">
                <span className="field-label">左字段</span>
                <input className="input" value={draft.left} onChange={(event) => setDraft({ ...draft, left: event.target.value })} />
              </label>
              <label className="field">
                <span className="field-label">比较操作</span>
                <select
                  className="input"
                  value={draft.op}
                  onChange={(event) => setDraft({ ...draft, op: event.target.value as RuleDraft['op'] })}
                >
                  <option value="eq">等于</option>
                  <option value="ne">不等于</option>
                  <option value="lt">小于</option>
                  <option value="lte">小于等于</option>
                  <option value="gt">大于</option>
                  <option value="gte">大于等于</option>
                </select>
              </label>
              <label className="field">
                <span className="field-label">右字段（或右值）</span>
                <input
                  className="input"
                  value={draft.rightField}
                  onChange={(event) => setDraft({ ...draft, rightField: event.target.value, rightValue: '' })}
                />
              </label>
              <label className="field">
                <span className="field-label">右值（无右字段时使用）</span>
                <input
                  className="input"
                  value={draft.rightValue}
                  onChange={(event) => setDraft({ ...draft, rightValue: event.target.value, rightField: '' })}
                />
              </label>
            </div>
          ) : null}
          {ruleError ? <p className="field-message is-error">{ruleError}</p> : null}
        </div>
      </Modal>

      <Modal
        open={selectedIssue !== null}
        title={selectedIssue ? `${selectedIssue.ruleName} · ${selectedIssue.issueCode}` : '异常详情'}
        description={selectedIssue?.message}
        onClose={() => {
          rowRead.current++;
          setSelectedIssue(null);
          setLocatedRow(null);
        }}
        footer={
          <>
            {selectedIssue && !readOnly ? (
              <>
                <Button
                  size="sm"
                  onClick={() =>
                    void apiPatch(
                      `/projects/${projectId}/quality/batches/${selectedIssue.batchId}/issues/${selectedIssue.id}`,
                      { status: 'accepted' }
                    ).then(() => {
                      setSelectedIssue({ ...selectedIssue, status: 'accepted' });
                      void loadIssues();
                    })
                  }
                >
                  标记已接受
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() =>
                    void apiPatch(
                      `/projects/${projectId}/quality/batches/${selectedIssue.batchId}/issues/${selectedIssue.id}`,
                      { status: 'ignored' }
                    ).then(() => {
                      setSelectedIssue({ ...selectedIssue, status: 'ignored' });
                      void loadIssues();
                    })
                  }
                >
                  忽略
                </Button>
              </>
            ) : null}
            <Button variant="ghost" onClick={() => setSelectedIssue(null)}>
              关闭
            </Button>
          </>
        }
      >
        {selectedIssue ? (
          <div className="form-stack">
            <dl className="info-grid">
              <div>
                <dt>业务主键</dt>
                <dd className="mono">{selectedIssue.businessKey ?? '—'}</dd>
              </div>
              <div>
                <dt>分片 / 源行</dt>
                <dd className="mono">
                  {selectedIssue.partOrdinal !== null ? `第 ${selectedIssue.partOrdinal + 1} 片` : '—'} ·{' '}
                  {selectedIssue.sourceRow}
                </dd>
              </div>
              <div>
                <dt>逻辑记录号</dt>
                <dd className="mono">{selectedIssue.recordNumber}</dd>
              </div>
              <div>
                <dt>原始值</dt>
                <dd className="mono">{selectedIssue.rawValue ?? '—'}</dd>
              </div>
              <div>
                <dt>规则版本</dt>
                <dd className="mono">v{selectedIssue.ruleVersion}</dd>
              </div>
              <div>
                <dt>处理状态</dt>
                <dd>{ISSUE_STATUS_LABEL[selectedIssue.status]}</dd>
              </div>
            </dl>
            <div>
              <p className="field-label">原始记录定位</p>
              {locatedRow ? (
                <table className="data-table compact">
                  <tbody>
                    {Object.entries(locatedRow).map(([key, value]) => (
                      <tr key={key}>
                        <th scope="row" className="mono small">{key}</th>
                        <td className="mono small">{value === '' ? '（空）' : value}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              ) : (
                <p className="muted">{rowError || '正在读取原始行…'}</p>
              )}
            </div>
          </div>
        ) : null}
      </Modal>
    </div>
  );
}
