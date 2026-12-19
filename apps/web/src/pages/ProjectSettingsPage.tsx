import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useWorkspace } from '../context/workspace';
import { formatDateTime } from '../lib/format';
import { toApiClientError, type ApiClientError } from '../lib/api';
import { Icon } from '../components/Icon';
import { Alert } from '../components/ui/Alert';
import { Badge } from '../components/ui/Badge';
import { Button } from '../components/ui/Button';
import { EmptyState } from '../components/ui/EmptyState';
import { Modal } from '../components/ui/Modal';
import { Skeleton } from '../components/ui/Skeleton';
import { TextField } from '../components/ui/TextField';

export function ProjectSettingsPage(): ReactNode {
  const {
    currentProject,
    currentLoading,
    currentError,
    updateProject,
    setProjectStatus,
    refreshCurrent
  } = useWorkspace();
  const navigate = useNavigate();
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<ApiClientError | null>(null);
  const [saved, setSaved] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [statusError, setStatusError] = useState<ApiClientError | null>(null);
  const [statusSubmitting, setStatusSubmitting] = useState(false);

  useEffect(() => {
    if (currentProject) {
      setName(currentProject.name);
      setDescription(currentProject.description ?? '');
    }
  }, [currentProject?.id, currentProject?.revision]);

  useEffect(() => {
    setSaved(false);
    setSaveError(null);
  }, [currentProject?.id]);

  if (currentLoading && !currentProject) {
    return (
      <div className="page">
        <Skeleton lines={4} />
      </div>
    );
  }

  if (!currentProject) {
    return (
      <div className="page">
        <Alert tone="danger" title="项目无法打开">
          <p>{currentError?.message ?? '项目不存在。'}</p>
        </Alert>
        <EmptyState
          icon="projects"
          title="没有可设置的项目"
          action={
            <Link to="/professional" className="btn btn-secondary btn-md">
              返回项目列表
            </Link>
          }
        />
      </div>
    );
  }

  const project = currentProject;
  const isArchived = project.status === 'archived';
  const revisionConflict = saveError?.code === 'REVISION_CONFLICT';

  const handleSave = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    if (saving || isArchived) {
      return;
    }
    setSaving(true);
    setSaveError(null);
    setSaved(false);
    try {
      await updateProject(project.id, {
        name: name.trim(),
        description: description.trim() || null,
        expectedRevision: project.revision
      });
      setSaved(true);
    } catch (error) {
      setSaveError(toApiClientError(error));
    } finally {
      setSaving(false);
    }
  };

  const toggleStatus = async (): Promise<void> => {
    setStatusSubmitting(true);
    setStatusError(null);
    try {
      await setProjectStatus(project.id, isArchived ? 'active' : 'archived', project.revision);
      setConfirmOpen(false);
      if (!isArchived) {
        navigate('/professional');
      }
    } catch (error) {
      setStatusError(toApiClientError(error));
    } finally {
      setStatusSubmitting(false);
    }
  };

  return (
    <div className="page settings-page">
      <header className="page-header">
        <div>
          <p className="eyebrow">
            <Link to={`/projects/${project.id}`} className="eyebrow-link">
              项目 / {project.name}
            </Link>{' '}
            / 设置
          </p>
          <h1>项目设置</h1>
          <div className="project-header-meta">
            <span>rev {project.revision}</span>
            <span className="project-meta-sep" aria-hidden="true" />
            <Badge tone={isArchived ? 'neutral' : 'success'}>
              {isArchived ? '已归档' : '进行中'}
            </Badge>
          </div>
        </div>
        <div className="page-actions">
          <Link to={`/projects/${project.id}`} className="btn btn-secondary btn-md">
            <Icon name="chevronLeft" size={14} />
            返回概览
          </Link>
        </div>
      </header>

      {isArchived ? (
        <Alert tone="warning" title="项目已归档">
          <p>归档项目只读。恢复后才能修改名称、描述或继续使用项目。</p>
        </Alert>
      ) : null}

      <div className="settings-grid">
        <section className="card" aria-labelledby="settings-form-title">
          <div className="card-header">
            <div className="card-title-group">
              <h2 id="settings-form-title">基本信息</h2>
              <span className="card-subtitle">使用 revision 防止覆盖他人修改</span>
            </div>
          </div>
          <div className="card-body">
            {revisionConflict ? (
              <Alert
                tone="warning"
                title="项目已被其他窗口修改"
                action={
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => {
                      setSaveError(null);
                      refreshCurrent();
                    }}
                    data-testid="reload-after-conflict"
                  >
                    重新加载
                  </Button>
                }
              >
                <p>当前表单基于旧版本，保存被拒绝。重新加载后再合并修改。</p>
              </Alert>
            ) : null}
            {saveError && !revisionConflict ? (
              <Alert tone="danger" title="保存失败">
                <p>{saveError.message}</p>
                <p className="mono text-xs">
                  code={saveError.code} · traceId={saveError.traceId}
                </p>
              </Alert>
            ) : null}
            {saved ? (
              <Alert tone="success" title="已保存">
                <p>项目信息已更新，revision 递增。</p>
              </Alert>
            ) : null}

            <form className="settings-form" onSubmit={handleSave}>
              <TextField
                label="项目名称"
                value={name}
                onChange={(event) => {
                  setName(event.target.value);
                  setSaved(false);
                }}
                maxLength={120}
                required
                disabled={isArchived || saving}
                data-testid="settings-name"
              />
              <div className="field">
                <label className="field-label" htmlFor="settings-description">
                  项目描述
                </label>
                <textarea
                  id="settings-description"
                  className="input textarea"
                  rows={5}
                  maxLength={1000}
                  value={description}
                  onChange={(event) => {
                    setDescription(event.target.value);
                    setSaved(false);
                  }}
                  disabled={isArchived || saving}
                  data-testid="settings-description"
                />
                <p className="field-message">{description.length}/1000</p>
              </div>
              <div className="settings-actions">
                <Button
                  type="submit"
                  variant="primary"
                  disabled={isArchived || saving || name.trim().length === 0}
                  data-testid="save-project-settings"
                >
                  {saving ? '保存中…' : '保存修改'}
                </Button>
                <span className="field-message">保存后 revision 将从 {project.revision} 递增。</span>
              </div>
            </form>
          </div>
        </section>

        <div className="settings-side">
          <section className="card" aria-labelledby="settings-identity-title">
            <div className="card-header">
              <h2 id="settings-identity-title">项目标识</h2>
            </div>
            <div className="card-body">
              <dl className="kv-list">
                <div>
                  <dt>项目 ID</dt>
                  <dd className="mono">{project.id}</dd>
                </div>
                <div>
                  <dt>目录名</dt>
                  <dd className="mono">{project.directoryName}</dd>
                </div>
                <div>
                  <dt>模板</dt>
                  <dd>{project.templateId}</dd>
                </div>
                <div>
                  <dt>创建时间</dt>
                  <dd>{formatDateTime(project.createdAt)}</dd>
                </div>
              </dl>
              <p className="config-note">名称与目录、ID 解耦；修改名称不会移动项目目录。</p>
            </div>
          </section>

          <section className="card" aria-labelledby="settings-lifecycle-title">
            <div className="card-header">
              <h2 id="settings-lifecycle-title">项目生命周期</h2>
            </div>
            <div className="card-body">
              <p className="body-text">
                T1 只提供归档，不执行永久删除。归档保留目录、配置、事件和备份，可随时恢复。
              </p>
              <Button
                variant={isArchived ? 'primary' : 'danger'}
                icon={<Icon name={isArchived ? 'upload' : 'archive'} size={14} />}
                onClick={() => {
                  setStatusError(null);
                  setConfirmOpen(true);
                }}
                data-testid={isArchived ? 'settings-restore-project' : 'settings-archive-project'}
              >
                {isArchived ? '恢复项目' : '归档项目'}
              </Button>
              {statusError && !confirmOpen ? (
                <Alert tone="danger" title="操作失败">
                  <p>{statusError.message}</p>
                </Alert>
              ) : null}
            </div>
          </section>
        </div>
      </div>

      <Modal
        open={confirmOpen}
        title={isArchived ? '恢复项目' : '归档项目'}
        description={
          isArchived
            ? '恢复后项目回到进行中列表。'
            : '归档后项目变为只读，不会删除任何文件或备份。'
        }
        onClose={() => setConfirmOpen(false)}
        footer={
          <>
            <Button variant="ghost" onClick={() => setConfirmOpen(false)} disabled={statusSubmitting}>
              取消
            </Button>
            <Button
              variant={isArchived ? 'primary' : 'danger'}
              onClick={() => void toggleStatus()}
              disabled={statusSubmitting}
            >
              {statusSubmitting ? '处理中…' : isArchived ? '确认恢复' : '确认归档'}
            </Button>
          </>
        }
      >
        {statusError ? (
          <Alert tone="danger" title="操作失败">
            <p>{statusError.message}</p>
            <p className="mono text-xs">
              code={statusError.code} · traceId={statusError.traceId}
            </p>
          </Alert>
        ) : null}
        <p className="body-text">
          项目：<strong>{project.name}</strong>（rev {project.revision}）
        </p>
      </Modal>
    </div>
  );
}
