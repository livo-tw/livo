import type { QaDisplaySettings } from '@/lib/qa/displaySettings';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { DEFAULT_QA_WORKFLOW } from '@/lib/qa/workflow';
import type { ProductLine, Project } from '@/types';

const mocks = vi.hoisted(() => ({
  client: {
    getDisplaySettings: async (): Promise<QaDisplaySettings> => ({ version: 1, showSeverity: true, hiddenPriorityChoices: [], hiddenBoardStates: [] }), getWorkflow: vi.fn(), get: vi.fn(), list: vi.fn(), getCoordination: vi.fn(),
  },
}));
vi.mock('react-i18next', async (importOriginal) => ({
  ...await importOriginal<typeof import('react-i18next')>(),
  useTranslation: () => ({ t: (key: string) => key }),
}));
import '@/i18n';
vi.mock('@/context/UIContext', () => ({ useUIContext: () => ({ featureToggles: { qa: true }, featureTogglesReady: true, taskDisplayMode: 'side', setTaskDisplayMode: vi.fn() }) }));
vi.mock('@/context/ProjectContext', () => ({ useProjectContext: () => ({ allProjects: [] as Project[], productLines: [] as ProductLine[], selectedProjectId: null as string | null, selectedLineId: null as string | null, setSelectedProjectId: vi.fn(), setSelectedLineId: vi.fn() }) }));
vi.mock('@/context/MemberContext', () => ({ useMemberContext: () => ({ users: [] as never[] }) }));
vi.mock('@/integrations/supabase/client', () => ({ USING_MOCK_BACKEND: true, supabase: {} }));
vi.mock('@/hooks/useQa', () => ({ useQa: () => ({ client: mocks.client, actor: { id: 'example-admin', role: 'admin' } }) }));
vi.mock('@/components/qa/QaKanban', () => ({ default: ({ reloadToken }: { reloadToken?: number }) => <output aria-label="board reloads">{reloadToken ?? 0}</output> }));
vi.mock('@/components/qa/QaIssueDetail', () => ({
  default: ({ onRefresh, onBack }: { onRefresh: () => Promise<void>; onBack: () => void }) => <div>
    <button onClick={() => void onRefresh()}>command done</button>
    <button onClick={onBack}>close bug</button>
  </div>,
  QaFailure: ({ error }: { error: { code: string } }) => <p role="alert">{error.code}</p>,
}));
vi.mock('@/components/qa/QaCreatePanel', () => ({ default: ({ onCreated }: { onCreated: (id: string) => void }) => <button onClick={() => onCreated('qa-new')}>report saved</button> }));
vi.mock('@/components/qa/QaRecordView', () => ({ default: ({ children }: { children: React.ReactNode }) => <section>{children}</section> }));
import QaWorkspace from '@/components/qa/QaWorkspace';

const detail = { issue: { id: 'qa-new', title: 'Example bug', projectId: 'p1', state: 'new' }, events: [] as never[], coordination: null as null };
beforeAll(() => { vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} }); });
afterEach(() => { cleanup(); vi.clearAllMocks(); window.history.replaceState({}, '', '/'); });

describe('QA board after work in the bug view', () => {
  it('reloads when a bug is reported, changed in the detail, and closed', async () => {
    mocks.client.getWorkflow.mockResolvedValue(DEFAULT_QA_WORKFLOW);
    mocks.client.get.mockResolvedValue(detail);
    render(<QaWorkspace />);
    const reloads = () => Number(screen.getByLabelText('board reloads').textContent);
    await waitFor(() => expect(screen.getByLabelText('board reloads')).toBeInTheDocument());
    expect(reloads()).toBe(0);

    act(() => { window.dispatchEvent(new Event('livo:qa-create')); });
    fireEvent.click(await screen.findByRole('button', { name: 'report saved' }));
    await waitFor(() => expect(reloads()).toBe(1));

    fireEvent.click(await screen.findByRole('button', { name: 'command done' }));
    await waitFor(() => expect(reloads()).toBe(2));

    fireEvent.click(screen.getByRole('button', { name: 'close bug' }));
    await waitFor(() => expect(reloads()).toBe(3));
    expect(screen.queryByRole('button', { name: 'close bug' })).toBeNull();
  });

  it('leaves a bug that somebody deleted, alone or with its project, and reads the board again', async () => {
    mocks.client.getWorkflow.mockResolvedValue(DEFAULT_QA_WORKFLOW);
    mocks.client.get.mockResolvedValue(detail);
    window.history.replaceState({}, '', '/?qa=qa-new');
    render(<QaWorkspace />);
    await screen.findByRole('button', { name: 'command done' });
    mocks.client.get.mockRejectedValue(Object.assign(new Error('gone'), { code: 'qa_not_found', status: 404 }));
    act(() => { window.dispatchEvent(new Event('livo:qa-changed')); });
    expect((await screen.findAllByRole('alert'))[0]).toHaveTextContent('qa_not_found');
    expect(screen.queryByRole('button', { name: 'command done' })).toBeNull();
    expect(Number(screen.getByLabelText('board reloads').textContent)).toBeGreaterThan(0);
  });
  it('keeps the bug on the screen when it only cannot be read for a moment', async () => {
    mocks.client.getWorkflow.mockResolvedValue(DEFAULT_QA_WORKFLOW);
    mocks.client.get.mockResolvedValue(detail);
    window.history.replaceState({}, '', '/?qa=qa-new');
    render(<QaWorkspace />);
    await screen.findByRole('button', { name: 'command done' });
    mocks.client.get.mockRejectedValue(Object.assign(new Error('busy'), { code: 'http_503', status: 503 }));
    act(() => { window.dispatchEvent(new Event('livo:qa-changed')); });
    await waitFor(() => expect(mocks.client.get).toHaveBeenCalledTimes(2));
    await act(async () => { await Promise.resolve(); });
    expect(screen.getByRole('button', { name: 'command done' })).toBeInTheDocument();
  });
});
