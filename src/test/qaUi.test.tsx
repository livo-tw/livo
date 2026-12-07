import type { QaDisplaySettings } from '@/lib/qa/displaySettings';
import type { QaState } from '@/lib/qa/domain';
import type { QaManualStateVisibility } from '@/lib/qa/manualStateVisibility';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
const commentPeople = vi.hoisted(() => ({ members: [] as import('@/types').User[] }));
const mocks = vi.hoisted(() => ({ enabled: false, ready: true, role: 'admin', list: vi.fn(), get: vi.fn(), versions: vi.fn(), getWorkflow: vi.fn(), getDisplaySettings: async (): Promise<QaDisplaySettings> => ({ version: 1, showSeverity: true, hiddenPriorityChoices: [], hiddenBoardStates: [] }), getManualStateVisibility: async (): Promise<QaManualStateVisibility> => ({ version: 1, hiddenStates: [] as QaState[] }), getFieldConfiguration: vi.fn(), saveWorkflow: vi.fn(), command: vi.fn(), comment: vi.fn(), useQa: vi.fn(), selected: vi.fn() }));
// Keep initialization exports available when an import graph loads the real i18n singleton.
vi.mock('react-i18next', async (importOriginal) => ({
  ...await importOriginal<typeof import('react-i18next')>(),
  useTranslation: () => ({ t: (key: string) => key }),
}));
import '@/i18n';
vi.mock('@/context/UIContext', () => ({ useUIContext: () => ({ featureToggles: { qa: mocks.enabled }, featureTogglesReady: mocks.ready, taskDisplayMode: 'modal', setTaskDisplayMode: vi.fn(), setSelectedTask: mocks.selected }) }));
vi.mock('@/context/AuthContext', async importOriginal => ({
  ...await importOriginal<typeof import('@/context/AuthContext')>(),
  useAuthContext: () => ({ currentMemberId: 'admin' }),
}));
vi.mock('@/context/MemberContext', () => ({ useMemberContext: () => ({ users: [{ id: 'admin', name: 'Admin', role: 'admin', isActive: true, jobTitle: '' }, ...commentPeople.members] }) }));
vi.mock('@/context/ProjectContext', () => ({ useProjectContext: () => ({ allProjects: [{ id: 'p1', name: 'Project', isArchived: false }], productLines: [] as import('@/types').ProductLine[], selectedProjectId: null as string | null, setSelectedProjectId: vi.fn() }) }));
vi.mock('@/context/TaskContext', () => ({ useTaskContext: () => ({ allTasks: [] as import('@/types').Task[] }) }));
vi.mock('@/hooks/useQa', () => {
  const client = { list: mocks.list, get: mocks.get, versions: mocks.versions, getWorkflow: mocks.getWorkflow, getDisplaySettings: async (): Promise<QaDisplaySettings> => ({ version: 1, showSeverity: true, hiddenPriorityChoices: [], hiddenBoardStates: [] }), getManualStateVisibility: async (): Promise<QaManualStateVisibility> => ({ version: 1, hiddenStates: [] as QaState[] }), getFieldConfiguration: mocks.getFieldConfiguration, saveWorkflow: mocks.saveWorkflow, command: mocks.command, comment: mocks.comment };
  return { useQa: () => { mocks.useQa(); return { client, actor: { id: 'admin', role: mocks.role }, enabled: mocks.enabled }; } };
});
vi.mock('@/integrations/supabase/client', () => ({ USING_MOCK_BACKEND: true, supabase: {} }));
import QaWorkspace from '@/components/qa/QaWorkspace';
import QaIssueDetail from '@/components/qa/QaIssueDetail';
import QaAttachments from '@/components/qa/QaAttachments';
import { createQaIssue, QA_STATES } from '@/lib/qa/domain';
import { DEFAULT_QA_WORKFLOW } from '@/lib/qa/workflow';
import type { QaDetail } from '@/lib/qa/domain';
import type { QaClient } from '@/lib/qa/client';
const issue = createQaIssue({ projectId: 'p1', title: 'Protected bug detail', actual: 'Broken', observedEnvironment: 'Stage' }, 'bug1', { actor: { id: 'admin', role: 'admin' }, workspaceId: 'default', now: '2026-10-02T00:00:00Z', newId: () => crypto.randomUUID(), memberIds: new Set(['admin']), projectIds: new Set(['p1']), taskIds: new Set() });
const detail: QaDetail = { issue, comments: [], events: [], attachments: [] };
beforeEach(() => { vi.clearAllMocks(); mocks.getFieldConfiguration.mockResolvedValue({ version: 1, fields: [] }); mocks.enabled = false; mocks.ready = true; mocks.role = 'admin'; window.history.replaceState({}, '', '/'); mocks.list.mockImplementation(async filters => ({ issues: (!filters.states && !filters.state) || filters.state === 'new' || filters.states?.includes('new') ? [issue] : [], total: (!filters.states && !filters.state) || filters.state === 'new' || filters.states?.includes('new') ? 1 : 0, hasMore: false })); mocks.get.mockResolvedValue(detail); mocks.getWorkflow.mockResolvedValue(structuredClone(DEFAULT_QA_WORKFLOW)); mocks.saveWorkflow.mockImplementation(async value => value); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); commentPeople.members = []; });
beforeEach(() => { mocks.versions.mockResolvedValue([]); });
describe('QA feature gate and conflict recovery', () => {
  it('shares project build suggestions across repair targets and keeps component optional', async () => {
    mocks.versions.mockResolvedValue(['known-build']);
    const client = { getDisplaySettings: async (): Promise<QaDisplaySettings> => ({ version: 1, showSeverity: true, hiddenPriorityChoices: [], hiddenBoardStates: [] }), getManualStateVisibility: async (): Promise<QaManualStateVisibility> => ({ version: 1, hiddenStates: [] as QaState[] }), getFieldConfiguration: mocks.getFieldConfiguration, versions: mocks.versions, command: mocks.command, comment: mocks.comment } as unknown as QaClient;
    const repairing = { ...issue, state: 'in_progress' as const, assigneeId: 'admin', qaOwnerId: 'admin', component: 'Wallet screen' };
    render(<QaIssueDetail detail={{ ...detail, issue: repairing }} client={client} actor={{ id: 'admin', role: 'admin' }} initialAction="submit_fix" onRefresh={vi.fn()} onBack={vi.fn()} />);
    const build = screen.getByLabelText(/qa.build/) as HTMLInputElement;
    await waitFor(() => expect(document.getElementById(build.getAttribute('list')!)?.querySelector('option[value="known-build"]')).toBeTruthy());
    const component = screen.getByLabelText(/qa.fixComponent/) as HTMLInputElement;
    expect(component.value).toBe(''); expect(component.required).toBe(false);
    fireEvent.change(build, { target: { value: 'known-build' } });
    expect((screen.getByLabelText(/qa.build/) as HTMLInputElement).value).toBe('known-build');
    fireEvent.click(screen.getByRole('button', { name: 'qa.addEnvironment' }));
    expect(screen.getAllByLabelText(/qa.build/)).toHaveLength(2);
    expect(screen.queryByLabelText('qa.versionChoose')).toBeNull();
    expect(mocks.versions).toHaveBeenCalledTimes(1);
  });
  it.each([[false, true], [true, false]])('does not mount data hooks or call endpoints when enabled=%s ready=%s', (enabled, ready) => {
    Object.assign(mocks, { enabled, ready }); render(<QaWorkspace />);
    expect(screen.getByText('qa.disabled')).toBeTruthy(); expect(mocks.useQa).not.toHaveBeenCalled(); expect(mocks.list).not.toHaveBeenCalled(); expect(mocks.get).not.toHaveBeenCalled(); expect(mocks.getWorkflow).not.toHaveBeenCalled();
  });
  it('unmounts an open detail immediately on disable without fetching it again', async () => {
    mocks.enabled = true; window.history.replaceState({}, '', '/?qa=bug1'); const view = render(<QaWorkspace />);
    expect(await screen.findByRole('heading', { name: issue.title, level: 1 })).toBeTruthy(); const calls = mocks.get.mock.calls.length;
    mocks.enabled = false; view.rerender(<QaWorkspace />);
    expect(screen.queryByRole('heading', { name: issue.title, level: 1 })).toBeNull(); expect(screen.getByText('qa.disabled')).toBeTruthy(); expect(mocks.get).toHaveBeenCalledTimes(calls);
  });
  it('routes the QA toolbar create action into a bug form instead of the task form', async () => {
    mocks.enabled = true; render(<QaWorkspace />); await screen.findByText(issue.title);
    fireEvent(window, new Event('livo:qa-create'));
    expect(screen.getByRole('heading', { name: 'qa.reportTitle' })).toBeTruthy(); expect(screen.getByLabelText(/qa.actual/)).toBeTruthy();
  });
  it('uses shared names and ordering in the board, list and detail', async () => {
    mocks.enabled = true;
    mocks.getWorkflow.mockResolvedValue({ ...DEFAULT_QA_WORKFLOW, order: [...DEFAULT_QA_WORKFLOW.order].reverse(), labels: { ...DEFAULT_QA_WORKFLOW.labels, new: 'Incoming reports' } });
    render(<QaWorkspace />); await screen.findByText(issue.title);
    const board = screen.getByLabelText('qa.board');
    expect(within(board).getAllByRole('heading', { level: 2 }).map(node => node.textContent)).toEqual([...QA_STATES].reverse().map(state => state === 'new' ? 'Incoming reports' : `qa.state.${state}`));
    fireEvent.click(screen.getByRole('button', { name: 'qa.list' }));
    const title = await screen.findByRole('heading', { name: issue.title, level: 3 });
    expect(within(title.closest('button')!).getByText('Incoming reports')).toBeTruthy();
    fireEvent.click(title); await screen.findByRole('heading', { name: issue.title, level: 1 });
    expect(screen.getAllByText('Incoming reports').length).toBeGreaterThan(0);
  });
  it('opens the owner fields from a card without a separate triage form or changing its state', async () => {
    mocks.enabled = true; render(<QaWorkspace />); await screen.findByText(issue.title);
    fireEvent.click(screen.getByRole('button', { name: 'qa.assignOwners' }));
    expect(await screen.findByRole('combobox', { name: 'qa.assignee' })).toBeTruthy();
    expect(screen.queryByRole('dialog', { name: 'qa.triage' })).toBeNull();
    expect(screen.getByText('qa.assignOwnersHint')).toBeTruthy();
    expect(mocks.command).not.toHaveBeenCalled();
  });
  it('allows administrators to rename and reorder the fixed semantic stages', async () => {
    mocks.enabled = true; render(<QaWorkspace />); await screen.findByText(issue.title);
    fireEvent.click(screen.getByRole('button', { name: 'qa.settingsTitle' }));
    fireEvent.change(screen.getAllByLabelText('qa.workflowStage')[0], { target: { value: 'Incoming reports' } });
    fireEvent.click(screen.getAllByRole('button', { name: 'qa.workflowMoveDown' })[0]);
    fireEvent.click(screen.getByRole('button', { name: 'qa.save' }));
    await waitFor(() => expect(mocks.saveWorkflow).toHaveBeenCalledWith(expect.objectContaining({ order: ['triaged', 'new', ...QA_STATES.slice(2)], labels: expect.objectContaining({ new: 'Incoming reports' }) })));
    await waitFor(() => expect(screen.queryByRole('heading', { name: 'qa.workflowTitle' })).toBeNull());
    expect(within(screen.getByLabelText('qa.board')).getAllByRole('heading', { level: 2 })[1].textContent).toBe('Incoming reports');
  });
  it('hides workflow configuration from ordinary members and aborts board requests on disable', async () => {
    mocks.enabled = true; mocks.role = 'member'; const view = render(<QaWorkspace />); await screen.findByText(issue.title);
    expect(screen.queryByRole('button', { name: 'qa.settingsTitle' })).toBeNull();
    const calls = mocks.list.mock.calls.length, signals = mocks.list.mock.calls.map(call => call[1] as AbortSignal);
    mocks.enabled = false; view.rerender(<QaWorkspace />);
    expect(screen.queryByLabelText('qa.board')).toBeNull(); expect(signals.every(signal => signal.aborted)).toBe(true); expect(mocks.list).toHaveBeenCalledTimes(calls);
  });
  it('paginates each board column without moving or omitting other stages', async () => {
    mocks.enabled = true;
    const firstPage = Array.from({ length: 20 }, (_, index) => ({ ...issue, id: `page-${index}`, title: `Report ${index}` }));
    mocks.list.mockImplementation(async filters => filters.states?.includes('new')
      ? { issues: filters.offset ? [{ ...issue, id: 'page-20', title: 'Report 20' }] : firstPage, total: 21, hasMore: !filters.offset }
      : { issues: [], total: 0, hasMore: false });
    render(<QaWorkspace />); await screen.findByText('Report 0');
    expect(mocks.list.mock.calls.flatMap(call => call[0].states).sort()).toEqual([...QA_STATES].sort());
    fireEvent.click(screen.getByRole('button', { name: 'qa.loadMore' }));
    expect(await screen.findByText('Report 20')).toBeTruthy();
    expect(screen.getByText('Report 0')).toBeTruthy();
    expect(mocks.list).toHaveBeenLastCalledWith(expect.objectContaining({ states: ['new'], offset: 20, limit: 20 }), expect.any(AbortSignal));
    expect(mocks.command).not.toHaveBeenCalled();
  });
  it('retains workflow edits when saving fails', async () => {
    mocks.enabled = true; mocks.saveWorkflow.mockRejectedValue({ status: 403, code: 'qa_forbidden' });
    render(<QaWorkspace />); await screen.findByText(issue.title);
    fireEvent.click(screen.getByRole('button', { name: 'qa.settingsTitle' }));
    fireEvent.change(screen.getAllByLabelText('qa.workflowStage')[0], { target: { value: 'Pending triage' } });
    fireEvent.click(screen.getByRole('button', { name: 'qa.save' }));
    await screen.findByRole('alert');
    expect((screen.getAllByLabelText('qa.workflowStage')[0] as HTMLInputElement).value).toBe('Pending triage');
    expect(screen.getByRole('heading', { name: 'qa.workflowTitle' })).toBeTruthy();
  });
  it('mounts the QA board on HTTP when randomUUID is unavailable', async () => {
    const nativeCrypto = globalThis.crypto;
    vi.stubGlobal('crypto', { getRandomValues: nativeCrypto.getRandomValues.bind(nativeCrypto) });
    mocks.enabled = true; render(<QaWorkspace />);
    expect(await screen.findByText(issue.title)).toBeTruthy();
  });
  it('keeps an unsent report after a conflict and after refreshing the record', async () => {
    mocks.command.mockRejectedValue({ status: 409, code: 'qa_version_conflict' }); const refresh = vi.fn().mockResolvedValue(undefined);
    const client = { getDisplaySettings: async (): Promise<QaDisplaySettings> => ({ version: 1, showSeverity: true, hiddenPriorityChoices: [], hiddenBoardStates: [] }), getManualStateVisibility: async (): Promise<QaManualStateVisibility> => ({ version: 1, hiddenStates: [] as QaState[] }), getFieldConfiguration: mocks.getFieldConfiguration, command: mocks.command, comment: mocks.comment } as unknown as QaClient;
    const props = { detail, client, actor: { id: 'admin', role: 'admin' }, onRefresh: refresh, onBack: vi.fn() };
    const view = render(<QaIssueDetail {...props} />);
    fireEvent.click(screen.getByRole('button', { name: 'qa.moreActions' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'qa.edit' }));
    const title = screen.getByLabelText(/qa.titleField/) as HTMLInputElement; fireEvent.change(title, { target: { value: 'My unsent correction' } });
    await waitFor(() => expect(screen.getByRole('button', { name: 'qa.save' })).not.toBeDisabled());
    fireEvent.click(screen.getByRole('button', { name: 'qa.save' }));
    expect(await screen.findByText('qa.conflict')).toBeTruthy(); expect(title.value).toBe('My unsent correction');
    fireEvent.click(screen.getByRole('button', { name: 'qa.refresh' })); await waitFor(() => expect(refresh).toHaveBeenCalled());
    view.rerender(<QaIssueDetail {...props} detail={{ ...detail, issue: { ...issue, version: 2, title: 'Other editor title' } }} />);
    expect((screen.getByLabelText(/qa.titleField/) as HTMLInputElement).value).toBe('My unsent correction');
  });
  it('plays a private video blob and revokes its URL when the QA detail unmounts', async () => {
    const OriginalURL = globalThis.URL, createUrl = vi.fn(() => 'blob:qa-private'), revoke = vi.fn();
    vi.stubGlobal('URL', class extends OriginalURL { static createObjectURL = createUrl; static revokeObjectURL = revoke; });
    const file = { id: 'file1', issueId: 'bug1', fileName: 'proof.mp4', mimeType: 'video/mp4', size: 10, uploadedBy: 'admin', createdAt: '2026-10-02T00:00:00Z' };
    const download = vi.fn().mockResolvedValue(new Blob(['video'], { type: 'video/mp4' }));
    const view = render(<QaAttachments issueId="bug1" attachments={[file]} client={{ download } as unknown as QaClient} onChanged={vi.fn()} onError={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'qa.view' }));
    await waitFor(() => expect(view.container.querySelector('video')?.getAttribute('src')).toBe('blob:qa-private'));
    expect(download).toHaveBeenCalledWith('file1', expect.any(AbortSignal)); view.unmount(); expect(revoke).toHaveBeenCalledWith('blob:qa-private');
  });
  it('aborts an in-flight evidence upload when its detail unmounts', () => {
    const upload = vi.fn(() => new Promise<never>(() => {}));
    const view = render(<QaAttachments issueId="bug1" attachments={[]} client={{ upload } as unknown as QaClient} onChanged={vi.fn()} onError={vi.fn()} />);
    fireEvent.change(screen.getByLabelText('qa.attach'), { target: { files: [new File(['video'], 'proof.mp4', { type: 'video/mp4' })] } });
    const signal = (upload.mock.calls[0] as unknown as [string, File, unknown, AbortSignal])[3];
    expect(signal.aborted).toBe(false); view.unmount(); expect(signal.aborted).toBe(true);
  });
});

describe('QA comment mentions', () => {
  it('offers active members in team order and retains the selected identity through edits and retry', async () => {
    const person = { name: 'Alex', avatar: 'A', role: 'member' as const, isActive: true, jobTitle: '', color: '' };
    commentPeople.members = [
      { ...person, id: 'alex-last', email: 'alex-last@example.com', sortOrder: 30 },
      { ...person, id: 'alex-first', email: 'alex-first@example.com', sortOrder: 20 },
      { ...person, id: 'alex-inactive', email: 'alex-inactive@example.com', sortOrder: 1, isActive: false },
    ];
    const comment = vi.fn().mockRejectedValueOnce(new Error('response lost')).mockResolvedValue({ id: 'stored-comment' });
    const refresh = vi.fn().mockResolvedValue(undefined);
    const client = { ...mocks, comment } as unknown as QaClient;
    render(<QaIssueDetail detail={detail} client={client} actor={{ id: 'admin', role: 'admin' }} onRefresh={refresh} onBack={vi.fn()} />);
    const field = screen.getByLabelText(/qa.commentBody/) as HTMLTextAreaElement;

    fireEvent.change(field, { target: { value: '@al', selectionStart: 3, selectionEnd: 3 } });
    const people = within(screen.getByRole('listbox', { name: 'qa.commentMentionPicker' })).getAllByRole('option');
    expect(people).toHaveLength(2);
    expect(people[0]).toHaveTextContent('alex-first');
    expect(people[1]).toHaveTextContent('alex-last');
    fireEvent.keyDown(field, { key: 'ArrowDown' });
    fireEvent.keyDown(field, { key: 'Enter' });
    expect(field.value).toBe('@Alex ');
    fireEvent.change(field, { target: { value: '@Alex to review', selectionStart: 15, selectionEnd: 15 } });
    expect(screen.queryByRole('listbox', { name: 'qa.commentMentionPicker' })).toBeNull();
    fireEvent.change(field, { target: { value: 'Ask @Alex to review', selectionStart: 4, selectionEnd: 4 } });
    fireEvent.click(screen.getByRole('button', { name: 'qa.addComment' }));

    const retry = await screen.findByRole('button', { name: 'qa.retryCommand' });
    expect(comment).toHaveBeenCalledWith(issue.id, 'Ask @Alex to review', expect.any(String), [], ['alex-last']);
    fireEvent.click(retry);
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
    expect(comment.mock.calls[1]).toEqual(comment.mock.calls[0]);
  });

  it('drops the picked ID when the tag is removed before send', async () => {
    commentPeople.members = [{ id: 'member-b', name: 'Blair', email: 'blair@example.com', role: 'member', isActive: true, jobTitle: '', avatar: 'B', color: '', sortOrder: 1 }];
    const comment = vi.fn().mockResolvedValue({ id: 'stored-comment' });
    const client = { ...mocks, comment } as unknown as QaClient;
    render(<QaIssueDetail detail={detail} client={client} actor={{ id: 'admin', role: 'admin' }} onRefresh={vi.fn()} onBack={vi.fn()} />);
    const field = screen.getByLabelText(/qa.commentBody/) as HTMLTextAreaElement;
    fireEvent.change(field, { target: { value: '@', selectionStart: 1, selectionEnd: 1 } });
    fireEvent.click(screen.getByRole('option', { name: /Blair/ }));
    expect(field.value).toBe('@Blair ');
    fireEvent.change(field, { target: { value: 'Update', selectionStart: 6, selectionEnd: 6 } });
    fireEvent.click(screen.getByRole('button', { name: 'qa.addComment' }));
    await waitFor(() => expect(comment).toHaveBeenCalledWith(issue.id, 'Update', expect.any(String), [], undefined));
  });
});

describe('QA comment attachment send recovery', () => {
  it('keeps an attachment-only draft through upload failure and retries an unknown comment with the original command and file IDs', async () => {
    vi.stubGlobal('URL',class extends URL { static createObjectURL(){return 'blob:qa-comment-fixture';} static revokeObjectURL(){} });
    const attachment={id:'comment-file1',issueId:issue.id,fileName:'proof.mp4',mimeType:'video/mp4',size:5,uploadedBy:'admin',createdAt:'2026-11-10T00:00:00Z'};
    const uploadComment=vi.fn().mockRejectedValueOnce(new Error('upload interrupted')).mockImplementation(async(_id,_file,progress,_signal,resume)=>{progress?.(100);resume.attachment=attachment;return attachment;});
    const comment=vi.fn().mockRejectedValueOnce(new Error('response lost')).mockResolvedValue({id:'new-comment',body:'',attachmentIds:[attachment.id]});
    const refresh=vi.fn().mockResolvedValue(undefined);
    const client={getDisplaySettings:mocks.getDisplaySettings,getManualStateVisibility:mocks.getManualStateVisibility,getFieldConfiguration:mocks.getFieldConfiguration,versions:mocks.versions,uploadComment,comment} as unknown as QaClient;
    render(<QaIssueDetail detail={detail} client={client} actor={{id:'admin',role:'admin'}} onRefresh={refresh} onBack={vi.fn()} />);
    const field=screen.getByLabelText(/qa.commentBody/) as HTMLTextAreaElement;
    const input=screen.getByLabelText('commentAttachments.add', { selector: 'input' });
    fireEvent.change(input,{target:{files:[new File(['video'],'proof.mp4',{type:'video/mp4'})]}});
    fireEvent.click(document.getElementById('qa-tab-comments')!);
    expect(screen.getByLabelText(/qa.commentBody/)).toBe(field);
    expect(field.required).toBe(false);
    fireEvent.click(screen.getByRole('button',{name:'qa.addComment'}));
    await waitFor(()=>expect(uploadComment).toHaveBeenCalledTimes(1));
    await waitFor(()=>expect(screen.getByRole('button',{name:'qa.addComment'})).not.toBeDisabled());
    expect(comment).not.toHaveBeenCalled();expect(screen.getByText('proof.mp4')).toBeTruthy();
    fireEvent.click(screen.getByRole('button',{name:'qa.addComment'}));
    await waitFor(()=>expect(comment).toHaveBeenCalledTimes(1));
    const first=comment.mock.calls[0];expect(first[1]).toBe('');expect(first[3]).toEqual([attachment.id]);
    fireEvent.click(await screen.findByRole('button',{name:'qa.retryCommand'}));
    await waitFor(()=>expect(refresh).toHaveBeenCalledTimes(1));
    expect(uploadComment).toHaveBeenCalledTimes(2);expect(comment.mock.calls[1]).toEqual(first);
    expect(screen.queryByText('proof.mp4')).toBeNull();
  });
});

describe('QA unknown command remains immutable through lost authorization', () => {
  it('retains the original command after response loss then 403 and recovers that receipt after authorization returns', async () => {
    vi.stubGlobal('URL',class extends URL { static createObjectURL(){return 'blob:qa-unknown-fixture';} static revokeObjectURL(){} });
    const attachment={id:'uncertain-file',issueId:issue.id,fileName:'proof.mp4',mimeType:'video/mp4',size:5,uploadedBy:'admin',createdAt:'2026-11-10T00:00:00Z'};
    const uploadComment=vi.fn(async(_id,_file,_progress,_signal,resume)=>{resume.attachment=attachment;return attachment;});
    const comment=vi.fn().mockRejectedValueOnce(new Error('response lost')).mockRejectedValueOnce(Object.assign(new Error('authorization revoked'),{status:403,code:'qa_forbidden'})).mockResolvedValue({id:'original-stored-comment',body:'Original',attachmentIds:[attachment.id]});
    const refresh=vi.fn().mockResolvedValue(undefined);
    const client={getDisplaySettings:mocks.getDisplaySettings,getManualStateVisibility:mocks.getManualStateVisibility,getFieldConfiguration:mocks.getFieldConfiguration,versions:mocks.versions,uploadComment,comment} as unknown as QaClient;
    const view=render(<QaIssueDetail detail={detail} client={client} actor={{id:'admin',role:'admin'}} onRefresh={refresh} onBack={vi.fn()} />);
    fireEvent.click(document.getElementById('qa-tab-comments')!);
    const field=screen.getByLabelText(/qa.commentBody/) as HTMLTextAreaElement;
    fireEvent.change(field,{target:{value:'Original'}});
    fireEvent.change(view.container.querySelector('input[type=file]')!,{target:{files:[new File(['video'],'proof.mp4',{type:'video/mp4'})]}});
    fireEvent.click(screen.getByRole('button',{name:'qa.addComment'}));
    const retry=await screen.findByRole('button',{name:'qa.retryCommand'});
    const first=comment.mock.calls[0];
    await waitFor(()=>expect(retry).not.toBeDisabled());fireEvent.click(retry);
    await waitFor(()=>expect(comment).toHaveBeenCalledTimes(2));
    await waitFor(()=>expect(screen.getByRole('button',{name:'qa.retryCommand'})).not.toBeDisabled());
    expect(field).toBeDisabled();expect(field.value).toBe('Original');
    expect(screen.getByRole('button',{name:'commentAttachments.remove'})).toBeDisabled();
    expect(comment.mock.calls[1]).toEqual(first);expect(uploadComment).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button',{name:'qa.retryCommand'}));
    await waitFor(()=>expect(refresh).toHaveBeenCalledTimes(1));
    expect(comment.mock.calls[2]).toEqual(first);expect(uploadComment).toHaveBeenCalledTimes(1);
  });
});
