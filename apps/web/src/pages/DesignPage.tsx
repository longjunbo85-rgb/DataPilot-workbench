import { useState, type ReactNode } from 'react';
import { ICON_NAMES, Icon } from '../components/Icon';
import { Alert } from '../components/ui/Alert';
import { Badge } from '../components/ui/Badge';
import { Button } from '../components/ui/Button';
import { Drawer } from '../components/ui/Drawer';
import { EmptyState } from '../components/ui/EmptyState';
import { Modal } from '../components/ui/Modal';
import { Skeleton } from '../components/ui/Skeleton';
import { TextField } from '../components/ui/TextField';

const COLOR_TOKENS = [
  { name: '画布', token: '--bg-canvas' },
  { name: '表面', token: '--bg-surface' },
  { name: '次级表面', token: '--bg-subtle' },
  { name: '内嵌背景', token: '--bg-inset' },
  { name: '正文', token: '--text-primary' },
  { name: '次要文字', token: '--text-secondary' },
  { name: '弱化文字', token: '--text-tertiary' },
  { name: '边框', token: '--border-default' },
  { name: '强调色', token: '--accent' },
  { name: '成功', token: '--success' },
  { name: '警告', token: '--warning' },
  { name: '危险', token: '--danger' },
  { name: '信息', token: '--info' }
];

const SPACING_TOKENS = [4, 8, 12, 16, 24, 32];
const RADIUS_TOKENS = [4, 6, 8, 10];
const SHADOW_TOKENS = [
  { name: 'xs', token: '--shadow-xs' },
  { name: 'sm', token: '--shadow-sm' },
  { name: 'md', token: '--shadow-md' },
  { name: 'lg', token: '--shadow-lg' }
];

export function DesignPage(): ReactNode {
  const [modalOpen, setModalOpen] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);

  return (
    <div className="page">
      <header className="page-header">
        <div>
          <p className="eyebrow">系统 / 设计基线</p>
          <h1>设计系统</h1>
          <p className="page-description">
            这是给开发者看的界面样板。日常核对可以跳过，切换明暗请用右上角的主题按钮。
          </p>
        </div>
        <div className="page-actions">
          <Badge tone="accent">设计基线 · T0</Badge>
        </div>
      </header>

      <details className="card"><summary style={{padding:'1rem',cursor:'pointer'}}>开发者参考：颜色、字体、间距与阴影</summary>
      <section className="card" aria-labelledby="colors-title">
        <div className="card-header">
          <div className="card-title-group">
            <h2 id="colors-title">颜色</h2>
            <span className="card-subtitle">随浅色 / 深色主题自动切换</span>
          </div>
        </div>
        <div className="card-body">
          <div className="swatch-grid">
            {COLOR_TOKENS.map((color) => (
              <div className="swatch" key={color.token}>
                <span
                  className="swatch-color"
                  style={{ background: `var(${color.token})` }}
                  aria-hidden="true"
                />
                <span className="swatch-meta">
                  <span className="swatch-name">{color.name}</span>
                  <span className="swatch-token mono">{color.token}</span>
                </span>
              </div>
            ))}
          </div>
        </div>
      </section>

      <section className="card" aria-labelledby="type-title">
        <div className="card-header">
          <div className="card-title-group">
            <h2 id="type-title">字体与层级</h2>
            <span className="card-subtitle">界面正文 13px · 数据使用等宽字体</span>
          </div>
        </div>
        <div className="card-body type-samples">
          <div className="type-row">
            <span className="type-label">页面标题 / 22</span>
            <span className="type-display">数据工程工作台</span>
          </div>
          <div className="type-row">
            <span className="type-label">区块标题 / 14</span>
            <span className="type-heading">运行状态与阶段基线</span>
          </div>
          <div className="type-row">
            <span className="type-label">正文 / 13</span>
            <span className="type-body">
              数据治理是切入点，数据工程是主体，独立验收控制成果发布。
            </span>
          </div>
          <div className="type-row">
            <span className="type-label">辅助文字 / 12</span>
            <span className="type-caption">最后检查于 20:30:00 · 每 20 秒轮询</span>
          </div>
          <div className="type-row">
            <span className="type-label">数据 / 12 Mono</span>
            <span className="mono">sha256:8f2a41be…9c0d · schema v1</span>
          </div>
        </div>
      </section>

      <div className="design-grid">
        <section className="card" aria-labelledby="space-title">
          <div className="card-header">
            <h2 id="space-title">间距与圆角</h2>
          </div>
          <div className="card-body">
            <div className="token-bars">
              {SPACING_TOKENS.map((value) => (
                <div className="token-bar-row" key={value}>
                  <span className="token-bar-label mono">{value}px</span>
                  <span className="token-bar" style={{ width: `${value * 2.5}px` }} />
                </div>
              ))}
            </div>
            <div className="radius-row">
              {RADIUS_TOKENS.map((radius) => (
                <span
                  key={radius}
                  className="radius-sample"
                  style={{ borderRadius: `${radius}px` }}
                >
                  {radius}px
                </span>
              ))}
            </div>
          </div>
        </section>

        <section className="card" aria-labelledby="shadow-title">
          <div className="card-header">
            <h2 id="shadow-title">阴影</h2>
          </div>
          <div className="card-body shadow-row">
            {SHADOW_TOKENS.map((shadow) => (
              <div
                key={shadow.token}
                className="shadow-sample"
                style={{ boxShadow: `var(${shadow.token})` }}
              >
                <span>{shadow.name}</span>
                <span className="mono">{shadow.token}</span>
              </div>
            ))}
          </div>
        </section>
      </div>

      </details>
      <section className="card" aria-labelledby="controls-title">
        <div className="card-header">
          <div className="card-title-group">
            <h2 id="controls-title">按钮与状态标签</h2>
            <span className="card-subtitle">状态同时使用文字与颜色，不只依赖色相</span>
          </div>
        </div>
        <div className="card-body component-stack">
          <div className="row">
            <Button variant="primary">主要操作</Button>
            <Button variant="secondary">次要操作</Button>
            <Button variant="ghost">幽灵按钮</Button>
            <Button variant="danger">危险操作</Button>
            <Button variant="primary" disabled>
              已禁用
            </Button>
            <Button variant="secondary" size="sm">
              小尺寸
            </Button>
          </div>
          <div className="row">
            <Badge tone="neutral">草稿</Badge>
            <Badge tone="success" dot>
              已验收
            </Badge>
            <Badge tone="warning" dot>
              待签认
            </Badge>
            <Badge tone="danger" dot>
              受阻
            </Badge>
            <Badge tone="info" dot>
              排队中
            </Badge>
            <Badge tone="accent">T0</Badge>
          </div>
        </div>
      </section>

      <section className="card" aria-labelledby="form-title">
        <div className="card-header">
          <div className="card-title-group">
            <h2 id="form-title">输入与提示</h2>
            <span className="card-subtitle">标签、说明与错误状态均与输入框关联</span>
          </div>
        </div>
        <div className="card-body">
          <div className="field-grid">
            <TextField
              label="项目名称"
              placeholder="例如：科研资助数据治理"
              hint="同一工作区内项目名称必须唯一。"
            />
            <TextField
              label="字段说明"
              defaultValue="受资助单位名称"
              hint="来自字典签认版本。"
            />
            <TextField
              label="校验失败示例"
              defaultValue="2026-02-30"
              error="日期不是真实日历日期。"
            />
            <TextField label="禁用状态" defaultValue="只读证据" disabled />
          </div>

          <div className="alert-grid">
            <Alert tone="info" title="信息提示">
              <p>试算引用待确认数据时，输出必须注明风险。</p>
            </Alert>
            <Alert tone="success" title="验收通过">
              <p>独立复算完成，金额差异为 0。</p>
            </Alert>
            <Alert tone="warning" title="业务阻塞">
              <p>金额单位尚未确认，相关指标不能发布。</p>
            </Alert>
            <Alert tone="danger" title="拒绝发布">
              <p>检测到错账差异，已拦截正式发布。</p>
            </Alert>
          </div>
        </div>
      </section>

      <section className="card" aria-labelledby="table-title">
        <div className="card-header">
          <div className="card-title-group">
            <h2 id="table-title">表格</h2>
            <span className="card-subtitle">示例数据仅用于展示样式，不代表真实资产</span>
          </div>
        </div>
        <div className="card-body card-body-flush">
          <div className="table-scroll">
            <table className="data-table">
              <caption className="sr-only">设计系统表格样式示例</caption>
              <thead>
                <tr>
                  <th scope="col">分片</th>
                  <th scope="col" className="cell-num">
                    行数
                  </th>
                  <th scope="col">内容指纹</th>
                  <th scope="col">状态</th>
                </tr>
              </thead>
              <tbody>
                <tr>
                  <th scope="row" className="mono">
                    shard-01.csv
                  </th>
                  <td className="cell-num mono">1,000</td>
                  <td className="mono">8f2a41be…9c0d</td>
                  <td>
                    <Badge tone="success" dot>
                      已接收
                    </Badge>
                  </td>
                </tr>
                <tr>
                  <th scope="row" className="mono">
                    shard-02.csv
                  </th>
                  <td className="cell-num mono">1,000</td>
                  <td className="mono">41be0a52…7ef1</td>
                  <td>
                    <Badge tone="success" dot>
                      已接收
                    </Badge>
                  </td>
                </tr>
                <tr>
                  <th scope="row" className="mono">
                    shard-03.csv
                  </th>
                  <td className="cell-num mono">—</td>
                  <td className="mono">—</td>
                  <td>
                    <Badge tone="danger" dot>
                      缺失
                    </Badge>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>
      </section>

      <div className="design-grid">
        <section className="card" aria-labelledby="empty-title">
          <div className="card-header">
            <h2 id="empty-title">空状态与加载</h2>
          </div>
          <div className="card-body">
            <EmptyState
              icon="search"
              title="没有匹配的结果"
              description="调整筛选条件或清空搜索后重试。"
            />
            <div className="skeleton-demo">
              <Skeleton lines={3} />
            </div>
          </div>
        </section>

        <section className="card" aria-labelledby="overlay-title">
          <div className="card-header">
            <h2 id="overlay-title">弹窗与抽屉</h2>
          </div>
          <div className="card-body">
            <p className="body-text">
              使用原生 dialog：打开后焦点进入，Esc 关闭，关闭后焦点返回触发按钮。
            </p>
            <div className="row">
              <Button
                variant="secondary"
                onClick={() => setModalOpen(true)}
                data-testid="open-modal"
              >
                打开弹窗
              </Button>
              <Button
                variant="secondary"
                onClick={() => setDrawerOpen(true)}
                data-testid="open-drawer"
              >
                打开抽屉
              </Button>
            </div>
          </div>
        </section>
      </div>

      <section className="card" aria-labelledby="icons-title">
        <div className="card-header">
          <div className="card-title-group">
            <h2 id="icons-title">图标</h2>
            <span className="card-subtitle">统一 20×20 视框 · 1.6 描边 · 随文字颜色</span>
          </div>
        </div>
        <div className="card-body">
          <div className="icon-grid">
            {ICON_NAMES.map((name) => (
              <span className="icon-cell" key={name}>
                <Icon name={name} size={16} />
                <span className="mono">{name}</span>
              </span>
            ))}
          </div>
        </div>
      </section>

      <section className="card" aria-labelledby="a11y-title">
        <div className="card-header">
          <h2 id="a11y-title">交互与可访问性基线</h2>
        </div>
        <div className="card-body">
          <ul className="list">
            <li>可见焦点：2px 强调色轮廓，偏移 2px；键盘 Tab 可到达全部真实操作。</li>
            <li>状态不只依赖颜色，同时提供文字标签。</li>
            <li>尊重系统“减少动效”设置，过渡时间降为 0。</li>
            <li>宽表在局部容器滚动，页面主体不产生横向溢出。</li>
            <li>弹窗与抽屉使用原生 dialog，保留 Esc、焦点陷阱与焦点恢复。</li>
          </ul>
        </div>
      </section>

      <Modal
        open={modalOpen}
        title="弹窗示例"
        description="用于确认高风险操作、预览变更或签认结果。"
        onClose={() => setModalOpen(false)}
        footer={
          <>
            <Button variant="ghost" onClick={() => setModalOpen(false)}>
              取消
            </Button>
            <Button variant="primary" onClick={() => setModalOpen(false)}>
              确认
            </Button>
          </>
        }
      >
        <p className="body-text">
          这是设计基线中的真实弹窗组件。T0 阶段没有业务确认流程，因此这里不提交任何数据。
        </p>
        <TextField label="示例输入" placeholder="仅用于样式演示" hint="不会发送到后端。" />
      </Modal>

      <Drawer
        open={drawerOpen}
        title="抽屉示例"
        description="用于资产详情、证据浏览与按需展开的辅助信息。"
        onClose={() => setDrawerOpen(false)}
        footer={
          <Button variant="secondary" onClick={() => setDrawerOpen(false)}>
            关闭
          </Button>
        }
      >
        <p className="body-text">
          右侧抽屉不会遮挡主工作区的主要操作。当前内容只是设计基线示例，不包含业务数据。
        </p>
        <dl className="kv-list">
          <div>
            <dt>用途</dt>
            <dd>资产详情 / 证据 / 配置</dd>
          </div>
          <div>
            <dt>焦点</dt>
            <dd>打开后进入抽屉，关闭后恢复</dd>
          </div>
          <div>
            <dt>阶段</dt>
            <dd>T0 设计基线</dd>
          </div>
        </dl>
      </Drawer>
    </div>
  );
}
