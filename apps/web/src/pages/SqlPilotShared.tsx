import { useEffect, useState, type ReactNode } from 'react';
import type { AssetDetail, AssetPreviewPage } from '@datapilot/contracts';
import { apiGet, toApiClientError } from '../lib/api';
import { Alert } from '../components/ui/Alert';
import { Button } from '../components/ui/Button';
import { Modal } from '../components/ui/Modal';
import { Skeleton } from '../components/ui/Skeleton';

export interface SourceLine {
  part: number;
  row: number;
  recordNumber: number;
}

export const displayValue = (value: string | null | undefined): ReactNode =>
  value == null ? <span className="sp-null">NULL</span> :
    value === '' ? <span className="sp-null">空串</span> : value;

// The request is scoped to an exact URL. Switching an asset never displays the old detail.
export function useRead<T>(url: string | null, refresh: number) {
  const id = String(refresh) + ':' + url;
  const [snapshot, setSnapshot] = useState<{ id: string; data?: T; error?: string } | null>(null);
  useEffect(() => {
    if (!url) return;
    const controller = new AbortController();
    void apiGet<T>(url, { signal: controller.signal }).then(({ data }) => {
      if (!controller.signal.aborted) setSnapshot({ id, data });
    }).catch((error: unknown) => {
      if (!controller.signal.aborted) setSnapshot({ id, error: toApiClientError(error).message });
    });
    return () => controller.abort();
  }, [url, id]);
  return url && snapshot?.id === id ? snapshot : null;
}

export function RowSource({ line, asset, close }: {
  line: SourceLine;
  asset: AssetDetail;
  close: () => void;
}): ReactNode {
  const [refresh, setRefresh] = useState(0);
  const url = '/projects/' + asset.projectId + '/assets/' + asset.id +
    '/preview?versionId=' + encodeURIComponent(asset.activeVersion!.version.id) +
    '&offset=' + (line.recordNumber - 1) + '&limit=1';
  const preview = useRead<AssetPreviewPage>(url, refresh);
  const record = preview?.data?.items[0];
  const matches = record && record.recordNumber === line.recordNumber &&
    record.sourceRow === line.row && record.partOrdinal + 1 === line.part;
  const part = asset.activeVersion?.parts.find((p) => p.ordinal + 1 === line.part);
  return (
    <Modal open title="来源记录" onClose={close}
      description={'版本 v' + asset.activeVersion!.version.versionNumber + ' · 分片 ' + line.part +
        ' · 源行 ' + line.row + ' · 记录 ' + line.recordNumber}>
      <p className="sp-wrap">{part?.sourceName ?? asset.name}{part?.sheetName ? ' / ' + part.sheetName : ''}</p>
      {!preview ? <Skeleton lines={3} /> : !matches ? (
        <Alert tone="danger" title="无法核对来源位置"
          action={<Button size="sm" onClick={() => setRefresh((n) => n + 1)}>重试</Button>}>
          {preview.error ?? '返回的版本记录或行坐标不符，请刷新资产。'}
        </Alert>
      ) : (
        <dl className="sp-record" data-testid="sql-source-row">
          {asset.fields.map((field) => <div key={field.stableKey}>
            <dt>{field.name}</dt>
            <dd>{displayValue(record.values[field.stableKey])}</dd>
          </div>)}
        </dl>
      )}
    </Modal>
  );
}

