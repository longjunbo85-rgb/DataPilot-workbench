import { Component, type ErrorInfo, type ReactNode } from 'react';

interface ErrorBoundaryProps {
  children: ReactNode;
}

interface ErrorBoundaryState {
  hasError: boolean;
  message: string;
}

export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  override state: ErrorBoundaryState = { hasError: false, message: '' };

  static getDerivedStateFromError(error: unknown): ErrorBoundaryState {
    return {
      hasError: true,
      message: error instanceof Error ? error.message : '未知渲染错误'
    };
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error('[DataPilot] 界面渲染失败', error, info.componentStack);
  }

  override render(): ReactNode {
    if (this.state.hasError) {
      return (
        <div className="fatal-screen">
          <div className="fatal-card">
            <p className="fatal-eyebrow">DataPilot · 界面异常</p>
            <h1>工作台无法渲染</h1>
            <p>界面发生了未处理的错误。刷新页面可重新加载；如果持续出现，请查看浏览器控制台与后端日志。</p>
            <pre className="fatal-message">{this.state.message}</pre>
            <button className="btn btn-primary btn-md" onClick={() => window.location.reload()}>
              重新加载
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}
