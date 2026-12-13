import { fireEvent, render, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import AdminBackupSection, { taskCommentRestoreIssue } from '@/components/system-admin/AdminBackupSection';
import { containsApprovalRestoreData } from '@/lib/approval/restoreGuard';

const mocks = vi.hoisted(() => ({ from: vi.fn(), invoke: vi.fn(), mutation: vi.fn(), error: vi.fn(), confirm: vi.fn(), coverage: vi.fn(), mode: '', mockBackend: true }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/integrations/supabase/client', () => ({ supabase: { from: mocks.from, functions: { invoke: mocks.invoke } }, get USING_MOCK_BACKEND() { return mocks.mockBackend; } }));
vi.mock('@/components/ConfirmDialog', () => ({ useConfirmDialog: () => ({ confirm: mocks.confirm, ConfirmDialog: (): null => null }) }));
vi.mock('@/components/UpgradePrompt', () => ({ default: (): null => null }));
vi.mock('@/lib/activityLog', () => ({ logActivity: vi.fn() }));
vi.mock('@/lib/taskCommentClient', () => ({ taskCommentClient: { coverage: mocks.coverage } }));
vi.mock('sonner', () => ({ toast: { error: mocks.error, success: vi.fn() } }));

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.mode = '';
    mocks.mockBackend = true;
    mocks.coverage.mockResolvedValue({kind:'task_comment_private_media',coveredByJsonBackup:false,requiresDatabaseAndPrivateStorageBackup:true,retainedMetadata:0,commandReceiptsExcluded:true});
    mocks.confirm.mockResolvedValue(true);
    mocks.invoke.mockImplementation(async () => ({ data: { available: !['knowledgePages','knowledgeRevisions'].includes(mocks.mode) }, error: mocks.mode==='knowledgeReadError' ? {message:'read denied'} : null }));
    mocks.from.mockImplementation((table: string) => {
      let approvalPointerQuery = false;
      const query = { select: vi.fn(), order: vi.fn(), or: vi.fn(), eq: vi.fn(), neq: vi.fn(),
        limit: vi.fn(async (): Promise<{data:unknown[];error:unknown}> => ({
          data: (table==='approval_requests' && mocks.mode==='history') || (approvalPointerQuery && mocks.mode==='pointer') || (table==='kb_pages' && mocks.mode==='knowledgePages') || (table==='kb_revisions' && mocks.mode==='knowledgeRevisions') ? [{id:'existing'}] : [],
          error: (table==='approval_requests' && mocks.mode==='historyError') || (approvalPointerQuery && mocks.mode==='pointerError') || (table==='kb_pages' && mocks.mode==='knowledgeReadError') ? {message:'read denied'} : null,
        })),
        maybeSingle: vi.fn().mockResolvedValue({data:{value:{version:1,values:['Stage','Prod']}},error:null}),
        delete: vi.fn(() => {mocks.mutation(table);return {neq:vi.fn().mockResolvedValue({error:{message:'deletion rejected'}})};}),
        insert: mocks.mutation, update: mocks.mutation, upsert: mocks.mutation };
      query.select.mockReturnValue(query); query.order.mockReturnValue(query); query.eq.mockReturnValue(query); query.neq.mockReturnValue(query);
      query.or.mockImplementation((filter: string) => { approvalPointerQuery = table === 'tasks' && filter.includes('current_approval_id'); return query; });
      return query;
    });
  });
describe('approval backup restore boundary', () => {
  it.each(['approval_requests', 'approval_actions', 'approval_rules', 'approval_steps', 'approval_events', 'approval_command_receipts'])('blocks nonempty %s', table => {
    expect(containsApprovalRestoreData({ [table]: [{ id: 'history-1' }] })).toBe(true);
  });
  it('rejects malformed approval sections and pointers even without history', () => {
    expect(containsApprovalRestoreData({ approval_requests: null })).toBe(true);
    expect(containsApprovalRestoreData({ approval_actions: {} })).toBe(true);
    expect(containsApprovalRestoreData({ tasks: [{ current_approval_id: 'request-1' }] })).toBe(true);
    expect(containsApprovalRestoreData({ tasks: [{ approval_status: 'pending_approval' }] })).toBe(true);
  });
  it('allows an ordinary requires-approval flag without approval state', () => {
    expect(containsApprovalRestoreData({ tasks: [{ requires_approval: true, current_approval_id: null, approval_status: null }], approval_requests: [], approval_actions: [] })).toBe(false);
  });

  it.each([{ approval_actions: [{ id: 'action-1' }] }, { tasks: [{ current_approval_id: 'pending-1' }] }])('stops the actual upload flow before any database writes', async backup => {
    const { container } = render(<AdminBackupSection currentMemberId="admin-1" hasFeature={() => true} backupSettings={null} setBackupSettings={vi.fn()} saveBackupSettings={vi.fn()} />);
    const input = container.querySelector('input[type="file"][accept=".json"]');
    expect(input).not.toBeNull();
    fireEvent.change(input!, { target: { files: [{ text: async () => JSON.stringify(backup) }] } });
    await waitFor(() => expect(mocks.error).toHaveBeenCalledWith(expect.stringContaining('approvalCommand.serverRestore')));
    expect(mocks.mutation).not.toHaveBeenCalled();
    expect(mocks.from.mock.calls.map(args => args[0])).toEqual(['backup_history']);
  });
  it('offers no browser restore on a real backend, only the explanation that restoring is done on the server',async()=>{
    mocks.mockBackend=false;
    const {container,queryByRole,getByText}=render(<AdminBackupSection currentMemberId="admin-1" hasFeature={()=>true} backupSettings={null} setBackupSettings={vi.fn()} saveBackupSettings={vi.fn()} />);
    expect(getByText('adminBackup.restoreServerOnly')).toBeVisible();
    expect(queryByRole('button',{name:'adminBackup.restoreButton'})).toBeNull();
    expect(container.querySelector('input[type="file"][accept=".json"]')).toBeNull();
    await waitFor(()=>expect(mocks.from.mock.calls.map(args=>args[0])).toEqual(['backup_history']));
    expect(mocks.confirm).not.toHaveBeenCalled();expect(mocks.mutation).not.toHaveBeenCalled();
  });
  it.each(['history','historyError','pointer','pointerError'])('blocks an old ordinary backup before child deletion when live state is %s', async mode => {
    mocks.mode=mode;
    const backup:Record<string,unknown[]>={tasks:[{id:'task-1',requires_approval:true}],members:[],projects:[],statuses:[],sprints:[],product_lines:[]};
    const {container}=render(<AdminBackupSection currentMemberId="admin-1" hasFeature={()=>true} backupSettings={null} setBackupSettings={vi.fn()} saveBackupSettings={vi.fn()} />);
    fireEvent.change(container.querySelector('input[type="file"]')!,{target:{files:[{text:async()=>JSON.stringify(backup)}]}});
    await waitFor(()=>expect(mocks.error).toHaveBeenCalledWith(expect.stringContaining('approvalCommand.serverRestore')));
    expect(mocks.mutation).not.toHaveBeenCalled();
    expect(mocks.from.mock.calls.map(args=>args[0])).not.toContain('comments');
  });
  it('does not delete child sections omitted by a legacy export', async () => {
    const backup = { tasks: [] as unknown[], members: [] as unknown[], projects: [] as unknown[],
      statuses: [] as unknown[], sprints: [] as unknown[], product_lines: [] as unknown[] };
    const { container } = render(<AdminBackupSection currentMemberId="admin-1" hasFeature={() => true}
      backupSettings={null} setBackupSettings={vi.fn()} saveBackupSettings={vi.fn()} />);
    fireEvent.change(container.querySelector('input[type="file"]')!, {
      target: { files: [{ text: async () => JSON.stringify(backup) }] },
    });
    await waitFor(() => expect(mocks.error).toHaveBeenCalledWith(expect.stringContaining('approvalCommand.serverRestore')));
    expect(mocks.mutation).toHaveBeenCalledExactlyOnceWith('tasks');
    expect(mocks.mutation).not.toHaveBeenCalledWith('comments');
  });

  it('stops immediately on the first deletion failure instead of continuing restore writes',async()=>{
    const backup:Record<string,unknown[]>={comments:[],tasks:[],members:[],projects:[],statuses:[],sprints:[],product_lines:[]};
    const {container}=render(<AdminBackupSection currentMemberId="admin-1" hasFeature={()=>true} backupSettings={null} setBackupSettings={vi.fn()} saveBackupSettings={vi.fn()} />);
    fireEvent.change(container.querySelector('input[type="file"]')!,{target:{files:[{text:async()=>JSON.stringify(backup)}]}});
    await waitFor(()=>expect(mocks.error).toHaveBeenCalledWith(expect.stringContaining('approvalCommand.serverRestore')));
    expect(mocks.mutation).toHaveBeenCalledExactlyOnceWith('comments');
    expect(mocks.mutation).not.toHaveBeenCalledWith('task_checks');
  });
  it.each(['knowledgePages','knowledgeRevisions','knowledgeReadError'])('protects knowledge data before an ordinary restore when %s', async mode => {
    mocks.mode=mode;
    const backup:Record<string,unknown[]>={tasks:[],members:[],projects:[],statuses:[],sprints:[],product_lines:[]};
    const {container}=render(<AdminBackupSection currentMemberId="admin-1" hasFeature={()=>true} backupSettings={null} setBackupSettings={vi.fn()} saveBackupSettings={vi.fn()} />);
    fireEvent.change(container.querySelector('input[type="file"]')!,{target:{files:[{text:async()=>JSON.stringify(backup)}]}});
    await waitFor(()=>expect(mocks.error).toHaveBeenCalledWith(expect.stringContaining('knowledgeWork.errors.knowledge_requires_server_restore')));
    expect(mocks.mutation).not.toHaveBeenCalled();
  });
  it.each([{kb_pages:[{id:'private-page'}]},{kb_revisions:null},{kb_publications:{}},
    {knowledge_import_jobs:[{id:'staging-without-page'}]},{knowledge_import_sources:[{id:'source-only'}]},
    {knowledge_import_files:[{file_key:'private-staged-file'}]},{knowledge_import_usage_reconciliations:null},
    {knowledge_import_maintenance_state:{}},{knowledge_import_cleanup_cursors:[{id:'cursor'}]}])('rejects knowledge content and malformed knowledge sections before any database writes', async knowledge => {
    const {container}=render(<AdminBackupSection currentMemberId="admin-1" hasFeature={()=>true} backupSettings={null} setBackupSettings={vi.fn()} saveBackupSettings={vi.fn()} />);
    fireEvent.change(container.querySelector('input[type="file"]')!,{target:{files:[{text:async()=>JSON.stringify({tasks:[],members:[],projects:[],statuses:[],sprints:[],product_lines:[],...knowledge})}]}});
    await waitFor(()=>expect(mocks.error).toHaveBeenCalledWith(expect.stringContaining('knowledgeWork.errors.knowledge_requires_server_restore')));
    expect(mocks.mutation).not.toHaveBeenCalled();
  });
  it.each([{data:null,error:null},{data:{available:'true'},error:null}])('rejects an invalid knowledge restore availability response before deleting',async result=>{
    mocks.invoke.mockResolvedValueOnce(result);
    const {container}=render(<AdminBackupSection currentMemberId="admin-1" hasFeature={()=>true} backupSettings={null} setBackupSettings={vi.fn()} saveBackupSettings={vi.fn()} />);
    fireEvent.change(container.querySelector('input[type="file"]')!,{target:{files:[{text:async()=>JSON.stringify({tasks:[],members:[],projects:[],statuses:[],sprints:[],product_lines:[]})}]}});
    await waitFor(()=>expect(mocks.error).toHaveBeenCalledWith(expect.stringContaining('knowledgeWork.errors.knowledge_requires_server_restore')));
    expect(mocks.mutation).not.toHaveBeenCalled();
  });
});

describe('private task-comment JSON coverage', () => {
 const zero={kind:'task_comment_private_media',coveredByJsonBackup:false,requiresDatabaseAndPrivateStorageBackup:true,retainedMetadata:0,commandReceiptsExcluded:true};
 it('allows a verified empty inventory and refuses unknown or malformed inventories',()=>{
  expect(taskCommentRestoreIssue({},zero)).toBeNull();
  for(const invalid of [null,{}, {...zero,retainedMetadata:-1},{...zero,retainedMetadata:'0'},{...zero,coveredByJsonBackup:true}])expect(taskCommentRestoreIssue({},invalid)).toBe('restoreCoverageUnknown');
  expect(taskCommentRestoreIssue({}, {...zero,retainedMetadata:1})).toBe('restoreBlockedPrivate');
 });
 it('never replays private metadata or command receipts from JSON',()=>{
  expect(taskCommentRestoreIssue({task_comment_commands:[{id:'command1'}]},zero)).toBe('restoreBlockedPrivate');
  expect(taskCommentRestoreIssue({task_comment_uploads:[{id:'private1'}]},zero)).toBe('restoreBlockedPrivate');
  expect(taskCommentRestoreIssue({task_comment_backup_manifest:[{...zero,coverageKnown:true,privateObjectBytesExcluded:true,commandReceiptsNeverReplayed:true,retainedMetadata:3}]},zero)).toBe('restoreBlockedPrivate');
  expect(taskCommentRestoreIssue({task_comment_backup_manifest:[{...zero,coverageKnown:false,privateObjectBytesExcluded:true,commandReceiptsNeverReplayed:true}]},zero)).toBe('restoreCoverageUnknown');
 });
 it.each(['retained','unknown','malformed'])('checks fresh %s coverage before any ordinary deletion',async mode=>{
  if(mode==='retained')mocks.coverage.mockResolvedValue({...zero,retainedMetadata:2});
  else if(mode==='unknown')mocks.coverage.mockRejectedValue(new Error('inventory unavailable'));
  else mocks.coverage.mockResolvedValue({...zero,retainedMetadata:null});
  const backup: Record<string, unknown[]>={tasks:[],members:[],projects:[],statuses:[],sprints:[],product_lines:[]};
  const {container}=render(<AdminBackupSection currentMemberId="admin-1" hasFeature={()=>true} backupSettings={null} setBackupSettings={vi.fn()} saveBackupSettings={vi.fn()} />);
  fireEvent.change(container.querySelector('input[type=file]')!,{target:{files:[{text:async()=>JSON.stringify(backup)}]}});
  await waitFor(()=>expect(mocks.error).toHaveBeenCalledWith(expect.stringContaining(mode==='retained'?'commentAttachments.restoreBlockedPrivate':'commentAttachments.restoreCoverageUnknown')));
  expect(mocks.coverage).toHaveBeenCalledTimes(1);expect(mocks.mutation).not.toHaveBeenCalled();
 });
});
