import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import texts from '@/i18n/locales/zh-TW.json';
import type { Project, Task } from '@/types';

type Answer = { data: unknown; error: { message: string; code?: string } | null };
const state = vi.hoisted(() => ({ rpc: vi.fn(), tasks: [] as unknown[] }));
vi.mock('@/integrations/supabase/client', () => ({ supabase: { rpc: state.rpc }, USING_MOCK_BACKEND: false }));
vi.mock('@/context/TaskContext', () => ({ useTaskContext: () => ({ allTasks: state.tasks }) }));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string, values: Record<string, unknown> = {}) =>
  String(key.split('.').reduce<unknown>((part, name) => (part as Record<string, unknown>)?.[name], texts) ?? key).replace(/\{\{(\w+)\}\}/g, (_, name) => String(values[name])) }) }));

import DeleteProjectDialog from '@/components/project/DeleteProjectDialog';
import { deleteProject, isProjectName, lookIntoProject, type ProjectContents } from '@/lib/projectDelete';

const project: Project = { id: 'p-1', lineId: 'l-1', name: '便當訂購', key: 'FOOD', color: '#0065FF', isArchived: false };
const contents = (more: Partial<ProjectContents> = {}): ProjectContents =>
  ({ deleted: false, missing: false, tasks: 0, bugs: 0, pages: 0, hidden_pages: 0, releases: 0, approvals: 0, moved_approvals: 0, too_large: false, ...more });
const ok = (more: Partial<ProjectContents> = {}): Answer => ({ data: contents(more), error: null });
const refused = (message: string, code?: string): Answer => ({ data: null, error: { message, code } });
const answers = (...list: Answer[]) => { state.rpc.mockReset(); for (const answer of list) state.rpc.mockResolvedValueOnce(answer); };
const events = { open: vi.fn(), task: vi.fn(), deleted: vi.fn(), close: vi.fn() };
const show = () => render(<DeleteProjectDialog project={project} places={['knowledge-base', 'approvals', 'releases']}
  onOpen={events.open} onOpenTask={events.task} onDeleted={events.deleted} onClose={events.close} />);
const deleteButton = () => screen.queryByRole('button', { name: '刪除專案' });

beforeEach(() => { state.tasks = []; Object.values(events).forEach(fn => fn.mockReset()); });
afterEach(cleanup);

describe('what the server answers', () => {
  it('asks without the numbers and deletes with them', async () => {
    answers(ok({ tasks: 3, bugs: 1 }), ok({ tasks: 3, bugs: 1, deleted: true }));
    const { found } = await lookIntoProject('p-1');
    expect(await deleteProject('p-1', found!, 'note')).toEqual({ found: contents({ tasks: 3, bugs: 1, deleted: true }) });
    expect(state.rpc.mock.calls).toEqual([
      ['livo_project_delete', { p_project_id: 'p-1' }],
      ['livo_project_delete', { p_project_id: 'p-1', p_expected_tasks: 3, p_expected_bugs: 1, p_detail: 'note' }],
    ]);
  });
  it.each([
    ['the answer got lost after the project was deleted', ok({ missing: true }), { found: contents({ missing: true, deleted: true }) }],
    ['nothing was deleted', ok({ tasks: 3 }), { failure: 'failed' }],
    ['the second look gets no answer either', refused('Failed to fetch'), { failure: 'unknown' }],
  ])('looks again when the connection drops: %s', async (_name, second, expected) => {
    answers(refused('Failed to fetch'), second);
    expect(await deleteProject('p-1', contents({ tasks: 3 }), '')).toEqual(expected);
    expect(state.rpc).toHaveBeenLastCalledWith('livo_project_delete', { p_project_id: 'p-1' });
  });
  it('looks again when the request itself fails', async () => {
    state.rpc.mockReset(); state.rpc.mockRejectedValueOnce(new TypeError('offline')).mockResolvedValueOnce(ok({ missing: true }));
    expect((await deleteProject('p-1', contents(), '')).found?.deleted).toBe(true);
  });
  it.each([[refused('project_delete_forbidden'), 'forbidden'], [refused('canceling statement due to statement timeout', '57014'), 'too_large']])('tells the reasons apart', async (answer, failure) => {
    answers(answer);
    expect(await deleteProject('p-1', contents(), '')).toEqual({ failure });
    expect(state.rpc).toHaveBeenCalledOnce();
  });
  it('compares the name the way the page shows it', () => {
    for (const typed of ['春季 新品', ' 春季  新品 ', '春季\u3000新品']) expect(isProjectName(typed, '春季  新品'), typed).toBe(true);
    for (const typed of ['春季新品', '春季', '']) expect(isProjectName(typed, '春季  新品'), typed).toBe(false);
  });
});

describe('the window', () => {
  it.each([
    ['pages', { pages: 4, hidden_pages: 1 }, ['知識庫有 3 頁放在這個專案', '另外有 1 頁是你看不到的私人頁面'], '打開這個專案的知識庫', 'knowledge-base'],
    ['only hidden pages', { pages: 2, hidden_pages: 2 }, ['知識庫有 2 頁是你看不到的私人頁面'], null, null],
    ['approvals', { approvals: 2 }, ['2 張任務正在等簽核'], '打開簽核', 'approvals'],
    ['releases', { releases: 5 }, ['有 5 批發布紀錄', '可以改專案名稱'], '打開發布工作區', 'releases'],
    ['approvals of tasks that moved', { moved_approvals: 1 }, ['有 1 張任務在這個專案簽核過', '可以改專案名稱'], null, null],
    ['too large', { too_large: true }, ['請先分批刪掉一些任務'], null, null],
  ])('has no way to delete, but says why and where to go: %s', async (_name, found, expected, link, place) => {
    answers(ok({ tasks: 7, ...found }));
    show();
    for (const text of expected) expect(await screen.findByText(new RegExp(text))).toBeInTheDocument();
    expect(deleteButton()).toBeNull();
    expect(screen.queryByRole('textbox')).toBeNull();
    if (link) { fireEvent.click(screen.getByRole('button', { name: link })); expect(events.open).toHaveBeenCalledWith(place); }
    else expect(screen.getAllByRole('button').map(button => button.textContent)).toEqual(['關閉']);
    expect(state.rpc).toHaveBeenCalledOnce();
  });

  it('opens the tasks that wait for an approval', async () => {
    const task = (id: string, more: Partial<Task>) => ({ id, taskKey: `FOOD-${id}`, title: `任務 ${id}`, projectId: 'p-1', ...more }) as Task;
    state.tasks = [task('1', { approvalStatus: 'pending_approval' }), task('2', {}), task('3', { currentApprovalId: 'a' }), task('4', { projectId: 'p-2', currentApprovalId: 'b' })];
    answers(ok({ tasks: 3, approvals: 2 }));
    show();
    fireEvent.click(await screen.findByRole('button', { name: 'FOOD-3 任務 3' }));
    expect(events.task).toHaveBeenCalledWith(state.tasks[2]);
    expect(screen.queryByRole('button', { name: /FOOD-[24]/ })).toBeNull();
    expect(screen.getByRole('button', { name: /FOOD-1/ })).toBeInTheDocument();
  });

  it.each([['tasks', { tasks: 3 }, '3 張任務（包含已完成的）'], ['bugs only', { bugs: 2 }, '2 個 Bug（包含已結案的）']])('wants the name of a project with %s', async (_name, found, line) => {
    answers(ok(found), ok({ ...found, deleted: true }));
    show();
    expect(await screen.findByText(line)).toBeInTheDocument();
    expect(screen.getByText('刪除後無法復原。')).toBeInTheDocument();
    expect(deleteButton()).toBeDisabled();
    const name = screen.getByRole('textbox', { name: '請輸入專案名稱「便當訂購」：' });
    fireEvent.change(name, { target: { value: '便當' } });
    fireEvent.submit(name.closest('form')!);
    expect(deleteButton()).toBeDisabled();
    expect(state.rpc).toHaveBeenCalledOnce();
    fireEvent.change(name, { target: { value: ' 便當訂購 ' } });
    fireEvent.click(deleteButton()!);
    await waitFor(() => expect(events.deleted).toHaveBeenCalledWith('p-1'));
    expect(state.rpc.mock.calls[1][1]).toEqual({ p_project_id: 'p-1', p_expected_tasks: 0, p_expected_bugs: 0, ...('tasks' in found ? { p_expected_tasks: 3 } : { p_expected_bugs: 2 }),
      p_detail: `刪除專案「便當訂購」（FOOD）：${'tasks' in found ? 3 : 0} 張任務、${'bugs' in found ? 2 : 0} 個 Bug` });
  });

  it('asks for nothing but a click when the project is empty', async () => {
    answers(ok(), ok({ deleted: true }));
    show();
    expect(await screen.findByText('這個專案裡沒有任務，也沒有 Bug。')).toBeInTheDocument();
    expect(screen.queryByRole('textbox')).toBeNull();
    fireEvent.click(deleteButton()!);
    await waitFor(() => expect(events.deleted).toHaveBeenCalledOnce());
  });

  const confirmed = async () => {
    show();
    fireEvent.change(await screen.findByRole('textbox'), { target: { value: project.name } });
    fireEvent.click(deleteButton()!);
  };
  it('shows the new numbers and asks for the name again when something was added meanwhile', async () => {
    answers(ok({ tasks: 3 }), ok({ tasks: 4 }), ok({ tasks: 4, deleted: true }));
    await confirmed();
    expect(await screen.findByText('4 張任務（包含已完成的）')).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent('剛剛有人改了這個專案');
    expect(screen.getByRole('textbox')).toHaveValue('');
    expect(deleteButton()).toBeDisabled();
    expect(events.deleted).not.toHaveBeenCalled();
    fireEvent.change(screen.getByRole('textbox'), { target: { value: project.name } });
    fireEvent.click(deleteButton()!);
    await waitFor(() => expect(events.deleted).toHaveBeenCalledOnce());
    expect(state.rpc.mock.calls[2][1]).toMatchObject({ p_expected_tasks: 4 });
  });
  it('turns into the list of what is in the way when a page was added meanwhile', async () => {
    answers(ok({ tasks: 3 }), ok({ tasks: 3, pages: 1 }));
    await confirmed();
    expect(await screen.findByText(/知識庫有 1 頁/)).toBeInTheDocument();
    expect(deleteButton()).toBeNull();
  });
  it.each([
    [[refused('project_delete_failed'), ok({ tasks: 3 })], '刪除沒有成功，什麼都沒有刪。'],
    [[refused('canceling statement due to statement timeout', '57014')], '請先分批刪掉一些任務'],
    [[refused('project_delete_forbidden')], '只有超級管理員可以刪除專案。'],
    [[refused('Failed to fetch'), refused('Failed to fetch')], '還不確定有沒有刪掉'],
  ] as [Answer[], string][])('never shows a code when it fails', async (list, text) => {
    answers(ok({ tasks: 3 }), ...list);
    await confirmed();
    expect(await screen.findByRole('alert')).toHaveTextContent(text);
    expect(document.body.textContent).not.toMatch(/project_delete|57014|fetch|request_failed|approval_conflict|23503/);
    expect(events.deleted).not.toHaveBeenCalled();
  });
  it('passes on what the hosted service says when it refuses a change', async () => {
    const viewOnly = '沒有變更任何內容。這個工作空間目前只能查看。';
    answers(ok({ tasks: 3 }), refused(viewOnly, 'company_read_only'), ok({ tasks: 3 }));
    await confirmed();
    expect((await screen.findByRole('alert')).textContent).toBe(viewOnly);
    cleanup();
    answers(refused(viewOnly, 'company_busy'));
    show();
    expect((await screen.findByRole('alert')).textContent).toBe(viewOnly);
    expect(screen.getByRole('button', { name: '重試' })).toBeInTheDocument();
    cleanup();
    for (const [message, code] of [['permission denied for table tasks', '42501'], ['request_failed', 'request_failed'], ['Could not find the function', 'PGRST202'], ['RPC failed (HTTP 502)', undefined]] as const) {
      answers(refused(message, code)); show();
      expect(await screen.findByRole('alert')).toHaveTextContent('還沒有刪除任何東西');
      cleanup();
    }
  });
  it('checks again when it is not clear whether the project was deleted', async () => {
    answers(ok({ tasks: 3 }), refused('Failed to fetch'), refused('Failed to fetch'), ok({ missing: true }));
    await confirmed();
    fireEvent.click(await screen.findByRole('button', { name: '重試' }));
    await waitFor(() => expect(events.deleted).toHaveBeenCalledWith('p-1'));
  });
  it('deletes nothing when it cannot read what is in the project', async () => {
    answers(refused('Failed to fetch'), ok({ tasks: 1 }));
    show();
    expect(await screen.findByRole('alert')).toHaveTextContent('還沒有刪除任何東西');
    expect(deleteButton()).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '重試' }));
    expect(await screen.findByText('1 張任務（包含已完成的）')).toBeInTheDocument();
  });
  it('stays open while it deletes', async () => {
    let answer!: (value: Answer) => void;
    answers(ok({ tasks: 3 })); state.rpc.mockReturnValueOnce(new Promise(resolve => { answer = resolve; }));
    await confirmed();
    expect(screen.getByRole('button', { name: '刪除中…' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '取消' })).toBeDisabled();
    fireEvent.keyDown(screen.getByRole('alertdialog'), { key: 'Escape' });
    expect(events.close).not.toHaveBeenCalled();
    answer(ok({ tasks: 3, deleted: true }));
    await waitFor(() => expect(events.deleted).toHaveBeenCalledOnce());
  });
});
