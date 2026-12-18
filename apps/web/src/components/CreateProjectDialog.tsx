import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';

import { Button } from './ui/Button';
import { Modal } from './ui/Modal';
import { TextField } from './ui/TextField';
import { Alert } from './ui/Alert';
import { Icon } from './Icon';
import { useWorkspace } from '../context/workspace';
import { toApiClientError, type ApiClientError } from '../lib/api';

export function CreateProjectDialog(): ReactNode {
  const {
    createOpen,
    createGoal,
    closeCreateDialog,
    templates,
    templatesLoading,
    templatesError,
    createProject
  } = useWorkspace();
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [templateId, setTemplateId] = useState('blank');
  const [layersInput, setLayersInput] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<ApiClientError | null>(null);
  const idempotencyKey = useRef<string>(crypto.randomUUID());

  useEffect(() => {
    if (!createOpen) {
      return;
    }
    setName('');
    setDescription('');
    setTemplateId('blank');
    setLayersInput('');
    setError(null);
    setSubmitting(false);
    idempotencyKey.current = crypto.randomUUID();
  }, [createOpen]);

  useEffect(() => {
    if (createOpen && error) {
      document.querySelector('#create-project-form .alert')?.scrollIntoView({ block: 'nearest' });
    }
  }, [createOpen, error]);

  const selectedTemplate = templates.find((template) => template.id === templateId);
  const customLayers =
    selectedTemplate?.customLayersAllowed === true
      ? layersInput
          .split(/[,，\n]/)
          .map((item) => item.trim())
          .filter((item) => item.length > 0)
      : undefined;

  const handleSubmit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    if (submitting || !name.trim() || templatesLoading || !selectedTemplate) {
      return;
    }
    setError(null);
    setSubmitting(true);
    try {
      await createProject({
        name: name.trim(),
        description: description.trim() || undefined,
        templateId,
        layers: customLayers,
        idempotencyKey: idempotencyKey.current
      });
    } catch (caught) {
      setError(toApiClientError(caught));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Modal
      open={createOpen}
      busy={submitting}
      title="新建项目"
      description={createGoal ? `确认后在本机保存项目，再${createGoal === 'check' ? '选择表格来源' : '整理项目资料'}。不会自动导入文件。` :
        '模板只预设项目配置，不会导入文件。点「创建项目」后才会在本机建立独立项目。'}
      onClose={closeCreateDialog}
      footer={
        <>
          <Button variant="ghost" onClick={closeCreateDialog} disabled={submitting}>
            取消
          </Button>
          <Button
            variant="primary"
            type="submit"
            form="create-project-form"
            disabled={submitting || !name.trim() || templatesLoading || !selectedTemplate}
            data-testid="submit-create-project"
          >
            {submitting ? '创建中…' : '创建项目'}
          </Button>
        </>
      }
    >
      <form id="create-project-form" className="create-form" onSubmit={handleSubmit}>
        {error ? (
          <Alert tone="danger" title="项目创建失败">
            <p>{error.message}</p>
            <p className="mono text-xs">
              code={error.code} · traceId={error.traceId}
            </p>
          </Alert>
        ) : null}

        <TextField
          label="项目名称"
          data-initial-focus
          disabled={submitting}
          error={name && !name.trim() ? '项目名称不能全是空格' : undefined}
          placeholder="例如：科研资助数据治理"
          value={name}
          onChange={(event) => setName(event.target.value)}
          maxLength={120}
          required
          data-testid="project-name-input"
          hint="允许中文、英文与常用特殊字符；同一工作区内名称不能重复。"
        />

        <div className="field">
          <label className="field-label" htmlFor="project-description">
            项目描述
          </label>
          <textarea
            id="project-description"
            disabled={submitting}
            className="input textarea"
            rows={3}
            maxLength={1000}
            placeholder="说明项目目标、数据范围或业务口径（可选）"
            value={description}
            onChange={(event) => setDescription(event.target.value)}
            data-testid="project-description-input"
          />
          <p className="field-message">{description.length}/1000</p>
        </div>

        <div className="field">
          <span className="field-label">项目模板</span>
          {templatesError ? (
            <Alert tone="warning" title="模板读取失败">
              <p>{templatesError.message}</p>
            </Alert>
          ) : null}
          <div className="template-grid" role="radiogroup" aria-label="项目模板">
            {templatesLoading
              ? Array.from({ length: 4 }, (_, index) => (
                  <span key={index} className="template-skeleton" aria-hidden="true" />
                ))
              : templates.map((template, index) => (
                  <button
                    key={template.id}
                    type="button"
                    role="radio"
                    disabled={submitting}
                    tabIndex={template.id === templateId ? 0 : -1}
                    onKeyDown={(event) => {
                      const step = ['ArrowLeft', 'ArrowUp'].includes(event.key) ? -1
                        : ['ArrowRight', 'ArrowDown'].includes(event.key) ? 1 : 0;
                      if (!step) return;
                      event.preventDefault();
                      const next = (index + step + templates.length) % templates.length;
                      event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>(
                        '[role="radio"]'
                      )[next]?.focus();
                      setTemplateId(templates[next]!.id);
                    }}
                    aria-checked={template.id === templateId}
                    className={`template-card${template.id === templateId ? ' is-selected' : ''}`}
                    onClick={() => setTemplateId(template.id)}
                    data-testid={`template-${template.id}`}
                  >
                    <span className="template-card-head">
                      <span className="template-name">{template.name}</span>
                      {template.id === templateId ? (
                        <Icon name="check" size={15} />
                      ) : null}
                    </span>
                    <span className="template-description">{template.description}</span>
                    <span className="template-layers">
                      {template.layers.length > 0 ? (
                        template.layers.map((layer) => (
                          <span key={layer} className="layer-chip">
                            {layer}
                          </span>
                        ))
                      ) : (
                        <span className="layer-chip is-muted">自定义分层</span>
                      )}
                    </span>
                    <span className="template-note">配置模板 · 定义项目分层</span>
                  </button>
                ))}
          </div>
        </div>

        {selectedTemplate?.customLayersAllowed ? (
          <TextField
            label="自定义数据分层"
            disabled={submitting}
            placeholder="例如：RAW, CURATED, MART"
            value={layersInput}
            onChange={(event) => setLayersInput(event.target.value)}
            hint="可选。用逗号分隔，最多 8 层；仅建立配置元数据，不会执行 ETL。"
            data-testid="custom-layers-input"
          />
        ) : null}

      </form>
    </Modal>
  );
}
