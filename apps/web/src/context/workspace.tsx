import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode
} from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import type {
  CursorPage,
  Project,
  ProjectStatus,
  ProjectTemplate
} from '@datapilot/contracts';
import {
  apiGet,
  apiPatch,
  apiPost,
  isAborted,
  toApiClientError,
  type ApiClientError
} from '../lib/api';

import { prepareSingleFile, expireFileOnNavigation } from '../lib/singleFileHandoff';
import type { ProjectGoal } from '../lib/projectGoal';

const LAST_PROJECT_KEY = 'datapilot.lastProjectId';
const MODE_KEY = 'datapilot.workspaceMode';

export type WorkspaceMode = 'light' | 'professional';

export interface CreateProjectInput {
  name: string;
  description?: string;
  templateId: string;
  layers?: string[];
  idempotencyKey: string;
}

export interface UpdateProjectInput {
  name?: string;
  description?: string | null;
  expectedRevision: number;
}

interface WorkspaceContextValue {
  projects: Project[];
  projectsLoading: boolean;
  projectsError: ApiClientError | null;
  templates: ProjectTemplate[];
  templatesLoading: boolean;
  templatesError: ApiClientError | null;
  currentProject: Project | null;
  currentProjectId: string | null;
  currentLoading: boolean;
  currentError: ApiClientError | null;
  lastProjectId: string | null;
  mode: WorkspaceMode;
  toggleMode: () => void;
  createOpen: boolean;
  openCreateDialog: () => void;
  createGoal: ProjectGoal | null;
  openCreateForGoal: (goal: ProjectGoal, file?: File | null) => void;
  closeCreateDialog: () => void;
  refreshProjects: () => void;
  refreshCurrent: () => void;
  createProject: (input: CreateProjectInput) => Promise<Project>;
  updateProject: (projectId: string, input: UpdateProjectInput) => Promise<Project>;
  setProjectStatus: (
    projectId: string,
    status: ProjectStatus,
    expectedRevision: number
  ) => Promise<Project>;
  adoptRestoredProject: (project: Project) => void;
}

const WorkspaceContext = createContext<WorkspaceContextValue | null>(null);

function readLastProjectId(): string | null {
  try {
    return window.localStorage.getItem(LAST_PROJECT_KEY);
  } catch {
    return null;
  }
}

function readMode(): WorkspaceMode {
  try {
    const old=window.localStorage.getItem(MODE_KEY);
    return old==='light' ? 'light' : 'professional';
  } catch {
    return 'light';
  }
}

function persistLastProjectId(projectId: string): void {
  try {
    window.localStorage.setItem(LAST_PROJECT_KEY, projectId);
  } catch {
    // 忽略存储不可用。
  }
}

function projectIdFromPath(pathname: string): string | null {
  const match = /^\/projects\/([^/]+)/.exec(pathname);
  return match?.[1] ?? null;
}

export function WorkspaceProvider({ children }: { children: ReactNode }): ReactNode {
  const location = useLocation();
  const navigate = useNavigate();
  const currentProjectId = projectIdFromPath(location.pathname);

  const [projects, setProjects] = useState<Project[]>([]);
  const [projectsLoading, setProjectsLoading] = useState(true);
  const [projectsError, setProjectsError] = useState<ApiClientError | null>(null);
  const [projectsToken, setProjectsToken] = useState(0);

  const [templates, setTemplates] = useState<ProjectTemplate[]>([]);
  const [templatesLoading, setTemplatesLoading] = useState(true);
  const [templatesError, setTemplatesError] = useState<ApiClientError | null>(null);

  const [currentProject, setCurrentProject] = useState<Project | null>(null);
  const [currentLoading, setCurrentLoading] = useState(false);
  const [currentError, setCurrentError] = useState<ApiClientError | null>(null);
  const [currentToken, setCurrentToken] = useState(0);
  const [lastProjectId, setLastProjectId] = useState<string | null>(readLastProjectId);
  const [mode, setMode] = useState<WorkspaceMode>(readMode);
  const [createOpen, setCreateOpen] = useState(false);
  const [createGoal, setCreateGoal] = useState<ProjectGoal | null>(null);
  const [createFile, setCreateFile] = useState<File | null>(null);
  useEffect(() => { expireFileOnNavigation(location.pathname); }, [location.pathname]);

  useEffect(() => {
    try {
      window.localStorage.setItem(MODE_KEY, mode);
    } catch {
      // 忽略存储不可用。
    }
  }, [mode]);

  const toggleMode = useCallback((): void => {
    setMode((current) => (current === 'light' ? 'professional' : 'light'));
  }, []);

  const refreshProjects = useCallback((): void => {
    setProjectsToken((value) => value + 1);
  }, []);

  const refreshCurrent = useCallback((): void => {
    setCurrentToken((value) => value + 1);
  }, []);

  const openCreateForGoal = useCallback((goal: ProjectGoal, file?: File | null): void => {
    setCreateFile(goal === 'check' ? file ?? null : null);
    setCreateGoal(goal);
    setCreateOpen(true);
  }, []);

  const openCreateDialog = useCallback((): void => {
    setCreateFile(null);
    setCreateGoal(null);
    setCreateOpen(true);
  }, []);

  const closeCreateDialog = useCallback((): void => {
    setCreateFile(null);
    setCreateGoal(null);
    setCreateOpen(false);
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    setProjectsLoading(true);
    setProjectsError(null);
    void apiGet<CursorPage<Project>>('/projects?status=active&sort=recent&limit=100', {
      signal: controller.signal
    })
      .then((result) => {
        if (!controller.signal.aborted) {
          setProjects(result.data.items);
        }
      })
      .catch((error: unknown) => {
        if (!isAborted(error)) {
          setProjectsError(toApiClientError(error));
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          setProjectsLoading(false);
        }
      });
    return () => controller.abort();
  }, [projectsToken]);

  useEffect(() => {
    const controller = new AbortController();
    setTemplatesLoading(true);
    setTemplatesError(null);
    void apiGet<{ items: ProjectTemplate[] }>('/project-templates', {
      signal: controller.signal
    })
      .then((result) => {
        if (!controller.signal.aborted) {
          setTemplates(result.data.items);
        }
      })
      .catch((error: unknown) => {
        if (!isAborted(error)) {
          setTemplatesError(toApiClientError(error));
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          setTemplatesLoading(false);
        }
      });
    return () => controller.abort();
  }, []);

  useEffect(() => {
    if (!currentProjectId) {
      setCurrentProject(null);
      setCurrentError(null);
      setCurrentLoading(false);
      return;
    }

    const controller = new AbortController();
    setCurrentLoading(true);
    setCurrentError(null);
    void apiGet<Project>(`/projects/${encodeURIComponent(currentProjectId)}`, {
      signal: controller.signal
    })
      .then(async (result) => {
        if (controller.signal.aborted) {
          return;
        }
        if (result.data?.id !== currentProjectId || !['active', 'archived'].includes(result.data.status)) {
          throw new Error('项目身份或状态无法确认，请重新选择。');
        }
        setCurrentProject(result.data);
        // Viewing history must not write a recency event or displace the last active project.
        if (result.data.status === 'archived') return;
        setLastProjectId(result.data.id);
        persistLastProjectId(result.data.id);
        try {
          const opened = await apiPost<Project>(
            `/projects/${encodeURIComponent(result.data.id)}/open`,
            {},
            { signal: controller.signal }
          );
          if (!controller.signal.aborted && opened.data?.id === currentProjectId) {
            setCurrentProject(opened.data);
          }
        } catch {
          // 打开记录失败不影响查看项目本身。
        }
      })
      .catch((error: unknown) => {
        if (!isAborted(error)) {
          setCurrentProject(null);
          setCurrentError(toApiClientError(error));
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          setCurrentLoading(false);
        }
      });

    return () => controller.abort();
  }, [currentProjectId, currentToken]);

  const createProject = useCallback(
    async (input: CreateProjectInput): Promise<Project> => {
      const response = await apiPost<Project>(
        '/projects',
        {
          name: input.name,
          description: input.description,
          templateId: input.templateId,
          layers: input.layers
        },
        { headers: { 'idempotency-key': input.idempotencyKey } }
      );
      setCurrentProject(response.data);
      setLastProjectId(response.data.id);
      persistLastProjectId(response.data.id);
      setCreateOpen(false);
      setCreateGoal(null);
      refreshProjects();
      setCreateFile(null);
      if (createFile && createGoal==='check') {
        const target=prepareSingleFile(response.data.id,createFile);
        navigate(target.pathname,{state:target.state});
      } else navigate(`/projects/${response.data.id}`, { state: createGoal ? { projectGoal: createGoal } : null });
      return response.data;
    },
    [navigate, refreshProjects, createGoal, createFile]
  );

  const updateProject = useCallback(
    async (projectId: string, input: UpdateProjectInput): Promise<Project> => {
      const response = await apiPatch<Project>(`/projects/${encodeURIComponent(projectId)}`, input);
      setCurrentProject((current) => (current?.id === projectId ? response.data : current));
      refreshProjects();
      return response.data;
    },
    [refreshProjects]
  );

  const setProjectStatus = useCallback(
    async (
      projectId: string,
      status: ProjectStatus,
      expectedRevision: number
    ): Promise<Project> => {
      const response = await apiPatch<Project>(
        `/projects/${encodeURIComponent(projectId)}/status`,
        { status, expectedRevision }
      );
      setCurrentProject((current) => (current?.id === projectId ? response.data : current));
      refreshProjects();
      return response.data;
    },
    [refreshProjects]
  );

  const adoptRestoredProject = useCallback(
    (project: Project): void => {
      setCurrentProject(project);
      setLastProjectId(project.id);
      persistLastProjectId(project.id);
      refreshProjects();
      navigate(`/projects/${project.id}`);
    },
    [navigate, refreshProjects]
  );

  const value = useMemo<WorkspaceContextValue>(
    () => ({
      projects,
      projectsLoading,
      projectsError,
      templates,
      templatesLoading,
      templatesError,
      // Never present the previous project's controls while the next project is loading.
      currentProject: currentProject?.id === currentProjectId ? currentProject : null,
      currentProjectId,
      currentLoading: currentLoading || (!!currentProjectId && currentProject?.id !== currentProjectId && !currentError),
      currentError,
      lastProjectId,
      mode,
      toggleMode,
      createOpen,
      createGoal,
      openCreateForGoal,
      closeCreateDialog,
      openCreateDialog,
      refreshProjects,
      refreshCurrent,
      createProject,
      updateProject,
      setProjectStatus,
      adoptRestoredProject
    }),
    [
      projects,
      projectsLoading,
      projectsError,
      templates,
      templatesLoading,
      templatesError,
      currentProject,
      currentProjectId,
      currentLoading,
      currentError,
      lastProjectId,
      mode,
      toggleMode,
      createOpen,
      createGoal,
      openCreateForGoal,
      openCreateDialog,
      closeCreateDialog,
      refreshProjects,
      refreshCurrent,
      createProject,
      updateProject,
      setProjectStatus,
      adoptRestoredProject
    ]
  );

  return <WorkspaceContext.Provider value={value}>{children}</WorkspaceContext.Provider>;
}

export function useWorkspace(): WorkspaceContextValue {
  const value = useContext(WorkspaceContext);
  if (!value) {
    throw new Error('useWorkspace 必须在 WorkspaceProvider 内使用');
  }
  return value;
}
