import { lazy, Suspense, type ReactNode } from 'react';
import { BrowserRouter, Navigate, Route, Routes } from 'react-router-dom';
import { AppShell } from './components/AppShell';
import { ErrorBoundary } from './components/ErrorBoundary';
import { HealthProvider } from './context/health';
import { WorkspaceProvider } from './context/workspace';
import { DesignPage } from './pages/DesignPage';
import { HomePage } from './pages/HomePage';
import { NotFoundPage } from './pages/NotFoundPage';
import { AssetDetailPage } from './pages/AssetDetailPage';
import { AssetsPage } from './pages/AssetsPage';
import { IngestPage } from './pages/IngestPage';
import { ProjectPage } from './pages/ProjectPage';
import { ProjectActivityPage } from './pages/ProjectActivityPage';
import { ProjectSettingsPage } from './pages/ProjectSettingsPage';
import { Skeleton } from './components/ui/Skeleton';
import { QualityPage } from './pages/QualityPage';

import { SystemPage } from './pages/SystemPage';

const StatsPinnedAsset = lazy(() => import('./pages/StatsPinnedAsset').then(m=>({default:m.StatsPinnedAsset})));
const SummaryStatsPage = lazy(() => import('./pages/SummaryStatsPage').then(m => ({default:m.SummaryStatsPage})));
const MonthlyAppendPage = lazy(() => import('./pages/MonthlyAppendPage').then(m => ({default:m.MonthlyAppendPage})));
const TableComparePage = lazy(() => import('./pages/TableComparePage').then(m => ({default:m.TableComparePage})));
const QuickCheckPage = lazy(() => import('./pages/QuickCheckPage').then(module => ({default: module.QuickCheckPage})));
const KnowledgePage = lazy(() => import('./pages/KnowledgePage').then(module => ({default: module.KnowledgePage})));
const SqlPilotPage = lazy(() => import('./pages/SqlPilotPage').then(module => ({default: module.SqlPilotPage})));

const EtlPage = lazy(() => import('./pages/EtlPage').then(module => ({default: module.EtlPage})));

const ProjectBackupsPage = lazy(() => import('./pages/ProjectBackupsPage').then(module => ({default: module.ProjectBackupsPage})));
const MetricsPage = lazy(() => import('./pages/MetricsPage').then(module => ({default: module.MetricsPage})));
const WorkflowPage = lazy(() => import('./pages/WorkflowPage').then(module => ({default: module.WorkflowPage})));
const TrainingPage = lazy(() => import('./pages/TrainingPage').then(module => ({default: module.TrainingPage})));
const ConnectorLabPage = lazy(() => import('./pages/ConnectorLabPage').then(module => ({default: module.ConnectorLabPage})));
const A07TrainingPage = lazy(() => import('./pages/A07TrainingPage').then(module => ({default:module.A07TrainingPage})));
const A08Page = lazy(() => import('./pages/A08Page').then(module => ({default: module.A08Page})));
const EngineeringWorkflowPage = lazy(() => import('./pages/EngineeringWorkflowPage').then(module => ({default: module.EngineeringWorkflowPage})));

export default function App(): ReactNode {
  return (
    <ErrorBoundary>
      <BrowserRouter>
        <WorkspaceProvider>
          <HealthProvider>
            <AppShell>
              <Suspense fallback={<div className="page" role="status" aria-label="正在加载工具"><Skeleton lines={3} /></div>}>
              <Routes>
                <Route path="/" element={<Navigate to="/professional" replace />} /><Route path="/professional" element={<HomePage />} />
                <Route path="/connector-lab" element={<ConnectorLabPage />} />
                <Route path="/training/a07" element={<A07TrainingPage />} />
                <Route path="/engineering/a08" element={<A08Page projectId={null} readOnly={false}/>} />
                <Route path="/engineering/a08/workflow" element={<EngineeringWorkflowPage/>} />
                <Route path="/projects/:projectId" element={<ProjectPage />} />
                <Route path="/projects/:projectId/settings" element={<ProjectSettingsPage />} />
                <Route path="/projects/:projectId/backups" element={<ProjectBackupsPage />} />
                <Route path="/projects/:projectId/activity" element={<ProjectActivityPage />} />
                <Route path="/projects/:projectId/assets" element={<AssetsPage />} />
                <Route path="/projects/:projectId/assets/:assetId/statistics-source" element={<StatsPinnedAsset />} />
                <Route path="/projects/:projectId/assets/statistics" element={<SummaryStatsPage />} />
                <Route path="/projects/:projectId/assets/merge" element={<MonthlyAppendPage />} />
                <Route path="/projects/:projectId/assets/compare" element={<TableComparePage />} />
                <Route path="/projects/:projectId/assets/import" element={<IngestPage />} />
                <Route path="/projects/:projectId/assets/:assetId/check" element={<QuickCheckPage />} />
                <Route path="/projects/:projectId/assets/:assetId" element={<AssetDetailPage />} />
                <Route path="/projects/:projectId/knowledge" element={<KnowledgePage />} />
                <Route path="/projects/:projectId/sql" element={<SqlPilotPage />} />
                <Route path="/projects/:projectId/etl" element={<EtlPage />} />
                <Route path="/projects/:projectId/metrics" element={<MetricsPage />} />
                <Route path="/projects/:projectId/workflows" element={<WorkflowPage />} />
                <Route path="/projects/:projectId/training" element={<TrainingPage />} />
                <Route path="/projects/:projectId/quality" element={<QualityPage />} />
                <Route path="/system" element={<SystemPage />} />
                <Route path="/design" element={<DesignPage />} />
                <Route path="*" element={<NotFoundPage />} />
              </Routes>
              </Suspense>
            </AppShell>
          </HealthProvider>
        </WorkspaceProvider>
      </BrowserRouter>
    </ErrorBoundary>
  );
}
