import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ProductLine, Project, Task, User } from '@/types';

type UiState = {
  showCreateProject: boolean;
  setShowCreateProject: (show: boolean) => void;
  editingProject: Project | null;
  setEditingProject: (project: Project | null) => void;
  currentView: string;
  setCurrentView: (view: string) => void;
  setSelectedTask: (task: Task | null) => void;
  setStandupMode: (enabled: boolean) => void;
  approvalsEnabled: boolean;
  featureTogglesReady: boolean;
  featureToggles: { qa: boolean; releases: boolean };
};
const state = vi.hoisted(() => ({
  ui: {} as UiState,
  navigated: vi.fn(), create: vi.fn(async (): Promise<string | null> => null), update: vi.fn(async (): Promise<void> => {}),
  rpc: vi.fn(async (_name: string, _params: Record<string, unknown>) => ({ data: { deleted: false, missing: false, tasks: 2, bugs: 0, pages: 0, hidden_pages: 0, releases: 0, approvals: 0, moved_approvals: 0, too_large: false }, error: null as null })), forget: vi.fn(), acquire: vi.fn(), release: vi.fn(), track: vi.fn(),
  projects: [{ id: 'example-project', lineId: 'example-line', name: 'Example project', key: 'EX', color: '#0065FF', isArchived: false }] as Project[],
  lines: [{ id: 'example-line', name: 'Example product line', icon: '', color: '#0065FF', sortOrder: 0 }] as ProductLine[],
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/hooks/use-mobile', () => ({ useIsMobile: () => true }));
vi.mock('@/hooks/useSidebarOrder', () => ({ useSidebarOrder: () => ({ lineOrder: [] as string[], projectOrder: [] as string[], loading: false, saving: false, error: null as string | null, save: async () => true }) }));
vi.mock('@/context/UIContext', () => ({ useUIContext: () => state.ui }));
vi.mock('@/context/AuthContext', () => ({ useAuthContext: () => ({ currentMemberId: 'example-member', currentMember: { role: 'admin' } as User,
  permissions: { canEditProject: true, canDeleteProject: true, canViewMemberList: false, canManageMembers: false } }) }));
vi.mock('@/context/ProjectContext', () => ({ useProjectContext: () => ({ allProjects: state.projects, productLines: state.lines,
  selectedProjectId: null as string | null, selectedLineId: null as string | null, setSelectedProjectId: vi.fn(), setSelectedLineId: vi.fn(),
  createProjectInDb: state.create, updateProjectInDb: state.update, forgetProject: state.forget }) }));
vi.mock('@/context/TaskContext', () => ({ useTaskContext: () => ({ allTasks: [] as Task[] }) }));
vi.mock('@/context/LicenseContext', () => ({ useLicense: () => ({ hasFeature: () => true }) }));
vi.mock('@/hooks/useProjectScope', () => ({ scopeChangeBlocked: () => false, sidebarEntry: () => 'scope', viewAfterScopeChange: () => 'board' }));
vi.mock('@/hooks/usePresenceLock', () => ({ usePresenceLock: () => ({ viewers: [] as never[], trackEditing: state.track,
  isLockedBy: (): string | null => null, acquireLock: state.acquire, releaseLock: state.release }) }));
vi.mock('@/components/StandupLaunchDialog', () => ({ default: (): null => null }));
vi.mock('@/components/UpgradePrompt', () => ({ default: (): null => null }));
vi.mock('@/integrations/supabase/client', () => ({ supabase: { rpc: state.rpc }, USING_MOCK_BACKEND: false }));
vi.mock('@/lib/activityLog', () => ({ logActivity: vi.fn() }));

import AppSidebar from '@/components/AppSidebar';
import CreateProjectModal from '@/components/CreateProjectModal';
import { Sheet, SheetContent, SheetTitle } from '@/components/ui/sheet';

function ProjectNavigation() {
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [showCreateProject, setShowCreateProject] = useState(false);
  const [editingProject, setEditingProject] = useState<Project | null>(null);
  state.ui = { showCreateProject, setShowCreateProject, editingProject, setEditingProject, currentView: 'board',
    setCurrentView: vi.fn(), setSelectedTask: vi.fn(), setStandupMode: vi.fn(), approvalsEnabled: false,
    featureTogglesReady: true, featureToggles: { qa: false, releases: false } };
  return <>
    <button id="livo-navigation-toggle" onClick={() => setSidebarOpen(true)}>Example navigation</button>
    <Sheet open={sidebarOpen} onOpenChange={setSidebarOpen}>
      <SheetContent side="left" aria-describedby={undefined}>
        <SheetTitle>Example sidebar</SheetTitle>
        <AppSidebar onNavigate={() => { state.navigated(); setSidebarOpen(false); }} />
      </SheetContent>
    </Sheet>
    <CreateProjectModal />
  </>;
}

const initialProjects = state.projects;
const initialLines = state.lines;

beforeEach(() => {
  state.projects = initialProjects.map(project => ({ ...project }));
  state.lines = initialLines.map(line => ({ ...line }));
  vi.clearAllMocks();
  document.body.style.pointerEvents = '';
});
afterEach(() => { cleanup(); document.body.style.pointerEvents = ''; });

describe('mobile project dialogs', () => {
  it('closes the mobile Sheet before editing, so the project name receives usable focus', async () => {
    render(<ProjectNavigation />);
    fireEvent.contextMenu(await screen.findByRole('button', { name: /Example project/ }), { clientX: 40, clientY: 120 });
    fireEvent.click(screen.getByRole('button', { name: 'common.edit' }));
    const editor = await screen.findByRole('dialog', { name: 'project.editTitle' });
    expect(state.navigated).toHaveBeenCalledOnce();
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Example sidebar' })).not.toBeInTheDocument());
    const name = within(editor).getByRole('textbox', { name: 'project.nameLabel' });
    await waitFor(() => expect(name).toHaveFocus());
    expect(getComputedStyle(name).pointerEvents).not.toBe('none');
    fireEvent.change(name, { target: { value: 'Example project edited locally' } });
    expect(name).toHaveValue('Example project edited locally');
    fireEvent.click(within(editor).getByRole('button', { name: 'common.cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'project.editTitle' })).not.toBeInTheDocument());
    expect(state.update).not.toHaveBeenCalled();
    expect(state.create).not.toHaveBeenCalled();
  });

  it('retains the sidebar after cancelling its nested delete confirmation', async () => {
    render(<ProjectNavigation />);
    fireEvent.contextMenu(await screen.findByRole('button', { name: /Example project/ }), { clientX: 40, clientY: 120 });
    fireEvent.click(screen.getByRole('button', { name: 'common.delete' }));
    const confirmation = await screen.findByRole('alertdialog');
    fireEvent.click(within(confirmation).getByRole('button', { name: 'common.cancel' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
    expect(screen.getByRole('dialog', { name: 'Example sidebar' })).toBeInTheDocument();
    expect(state.navigated).not.toHaveBeenCalled();
    // It only asked what is in the project.
    expect(state.rpc.mock.calls).toEqual([['livo_project_delete', { p_project_id: 'example-project' }]]);
    expect(state.forget).not.toHaveBeenCalled();
  });
});

it('keeps the mobile navigation usable after cancelling its nested personal ordering dialog', async () => {
  render(<ProjectNavigation />);
  fireEvent.click(screen.getByRole('button', { name: 'sidebar.orderAction' }));
  const ordering = await screen.findByRole('dialog', { name: 'sidebar.orderTitle' });
  expect(state.navigated).not.toHaveBeenCalled();
  const down = within(ordering).getAllByRole('button', { name: 'sidebar.orderMoveDown' });
  expect(down.every(button => button.hasAttribute('disabled'))).toBe(true);
  fireEvent.click(within(ordering).getByRole('button', { name: 'common.cancel' }));
  await waitFor(() => expect(screen.queryByRole('dialog', { name: 'sidebar.orderTitle' })).not.toBeInTheDocument());
  const sidebar = screen.getByRole('dialog', { name: 'Example sidebar' });
  const project = within(sidebar).getByRole('button', { name: /Example project/ });
  expect(getComputedStyle(project).pointerEvents).not.toBe('none');
  expect(state.navigated).not.toHaveBeenCalled();
});
it('preserves all-collapsed product lines when their data reloads', async () => {
  const view = render(<ProjectNavigation />);
  fireEvent.click(await screen.findByRole('button', { name: 'sidebar.collapse Example product line' }));
  expect(screen.getByRole('button', { name: 'sidebar.expand Example product line' })).toHaveAttribute('aria-expanded', 'false');
  expect(screen.queryByRole('button', { name: /Example project/ })).not.toBeInTheDocument();

  state.lines = state.lines.map(line => ({ ...line }));
  view.rerender(<ProjectNavigation />);

  const collapsed = screen.getByRole('button', { name: 'sidebar.expand Example product line' });
  expect(collapsed).toHaveAttribute('aria-expanded', 'false');
  expect(screen.queryByRole('button', { name: /Example project/ })).not.toBeInTheDocument();
  fireEvent.click(collapsed);
  expect(screen.getByRole('button', { name: /Example project/ })).toBeInTheDocument();
});

it('expands a newly added product line while existing lines remain expanded', async () => {
  const view = render(<ProjectNavigation />);
  await screen.findByRole('button', { name: 'sidebar.collapse Example product line' });
  state.lines = [...state.lines, { ...state.lines[0], id: 'new-example-line', name: 'New example product line' }];
  state.projects = [...state.projects, { ...state.projects[0], id: 'new-example-project', lineId: 'new-example-line', name: 'New example project', key: 'NEW' }];
  view.rerender(<ProjectNavigation />);

  expect(screen.getByRole('button', { name: 'sidebar.collapse Example product line' })).toHaveAttribute('aria-expanded', 'true');
  expect(screen.getByRole('button', { name: 'sidebar.collapse New example product line' })).toHaveAttribute('aria-expanded', 'true');
  expect(screen.getByRole('button', { name: /New example project/ })).toBeInTheDocument();
});
