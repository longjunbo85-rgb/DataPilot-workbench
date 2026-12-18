import type { ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { EmptyState } from '../components/ui/EmptyState';

export function NotFoundPage(): ReactNode {
  return (
    <div className="page">
      <header className="page-header">
        <div>
          <p className="eyebrow">路由</p>
          <h1>页面不存在</h1>
          <p className="page-description">当前地址没有对应的页面，或者该入口尚未开放。</p>
        </div>
      </header>
      <section className="card">
        <div className="card-body">
          <EmptyState
            icon="search"
            title="没有找到这个页面"
            description="请从工作台重新进入。未实现的业务入口不会显示为可用链接。"
            action={
              <Link to="/" className="btn btn-primary btn-md">
                返回工作台
              </Link>
            }
          />
        </div>
      </section>
    </div>
  );
}
