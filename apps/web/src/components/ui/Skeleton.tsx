import type { ReactNode } from 'react';

interface SkeletonProps {
  lines?: number;
  width?: string;
}

export function Skeleton({ lines = 3, width = '100%' }: SkeletonProps): ReactNode {
  return (
    <div className="skeleton-stack" role="status"><span className="sr-only">正在本机读取内容…</span>
      {Array.from({ length: lines }, (_, index) => (
        <span
          key={index}
          className="skeleton"
          aria-hidden="true"
          style={{ width: index === lines - 1 ? '62%' : width }}
        />
      ))}
    </div>
  );
}
