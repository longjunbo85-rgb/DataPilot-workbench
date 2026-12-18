import { useState } from 'react';
import { Icon } from '../components/Icon';
import { Button } from '../components/ui/Button';
import { Modal } from '../components/ui/Modal';

// Quote every cell and defuse spreadsheet formulas, including those after invisible whitespace.
function cell(value: string | null) {
  const v = value ?? '';
  const guarded = /^[\s\p{Cc}\p{Cf}]*[=+\-@＝＋－＠]/u.test(v) || /^[\t\r\n]/.test(v) ? "'" + v : v;
  return '"' + guarded.replaceAll('"', '""') + '"';
}

interface DownloadProps {
  kind: '单表' | '双表' | '三表';
  executionId: string;
  truncated: boolean;
  columns: string[];
  rows: (string | null)[][];
  evidence: object;
}

export function PilotDownload({ kind, executionId, truncated, columns, rows, evidence }: DownloadProps) {
  const [open, setOpen] = useState(false);
  function save(format: 'csv' | 'json') {
    const body = format === 'csv'
      ? '\uFEFF' + [columns, ...rows].map(row => row.map(cell).join(',')).join('\r\n') + '\r\n'
      : JSON.stringify({ scope: 'DataPilot · ' + kind + '试算快照', exportedAt: new Date().toISOString(),
          previewOnly: truncated, exportedRows: rows.length, ...evidence }, null, 2);
    const blob = new Blob([body], { type: format === 'csv' ? 'text/csv;charset=utf-8' : 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'DataPilot-' + kind + (truncated ? '预览-' : '结果-') + executionId.slice(0, 8) + '.' + format;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
    setOpen(false);
  }
  return <>
    <Button size="sm" icon={<Icon name="download" size={14} />} onClick={() => setOpen(true)}>
      {truncated ? '导出预览' : '导出结果'}
    </Button>
    {open && <Modal open title={truncated ? '仅导出预览' : '导出试算结果'} onClose={() => setOpen(false)}
      description={'共 ' + rows.length + ' 行，包含已返回的所有分页。' + (truncated ? '不含超出预览上限的行。' : '')}
      footer={<>
        <Button onClick={() => save('csv')}>下载 CSV</Button>
        <Button variant="primary" onClick={() => save('json')}>下载 JSON</Button>
      </>}>
      <p>JSON 保留文本、空值、来源坐标和执行依据。{kind !== '单表' && '含 SQL 和绑定参数。'}可能含业务数据，请妥善保存。</p>
      <p className="sp-muted">CSV 仅含结果列；空串与 NULL 均留空，可能被当成公式的值会加单引号。用表格软件导入时请把编号列设为文本，保留前导零。</p>
    </Modal>}
  </>;
}
