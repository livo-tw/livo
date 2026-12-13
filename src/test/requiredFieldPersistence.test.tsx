import { useState } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { toast } from 'sonner';
import { DEFAULT_REQUIRED_FIELDS } from '@/context/UIContext';
import { useUIState } from '@/context/hooks/useUIState';
import { useTaskRelations } from '@/context/hooks/useTaskRelations';
import RequiredFieldsSettings from '@/components/RequiredFieldsSettings';
import type { CustomField } from '@/types';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/i18n', () => ({ default: { t: (key: string) => key, language: 'en' } }));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('@/context/AuthContext', () => ({ useAuthContext: () => ({ currentMemberId: actor, permissions: { canManageStatuses: actor === 'admin' } }) }));
vi.mock('@/context/UIContext', async importOriginal => ({
  ...(await importOriginal<object>()),
  useUIContext: () => useUIState(actor),
}));
vi.mock('@/context/TaskContext', () => ({ useTaskContext: () => {
  const [customFields, setCustomFields] = useState<CustomField[]>(() => fields.map(row => ({
    id: String(row.id), projectId: String(row.project_id), fieldName: String(row.id), fieldType: 'text',
    isRequired: Boolean(row.is_required), sortOrder: 0, createdAt: '',
  })));
  const relations = useTaskRelations({
    currentMemberId: actor,
    customFieldValues: [], setCustomFields, taskDependencies: [],
    setTaskDependencies: vi.fn(), setCustomFieldValues: vi.fn(), setTaskTemplates: vi.fn(),
    refreshCustomFields: vi.fn(), refreshTaskTemplates: vi.fn(),
  });
  return { customFields, ...relations };
} }));
vi.mock('@/integrations/supabase/client', () => ({ supabase: { from: (table: string) => query(table) } }));

type Row = Record<string, unknown>;
let fields: Row[], settings: Row[], actor: string, failures: Set<string>, writes: string[];
let pause: (() => Promise<void>) | undefined;
function query(table: string) {
  let values: Row | undefined;
  let insert = false;
  const filters: Row = {};
  const execute = async (): Promise<{ data?: Row | null; error?: { message: string } | null }> => {
    const rows = table === 'system_settings' ? settings : fields;
    const id = String(filters.key || filters.id || values?.key);
    if (values) {
      writes.push(id);
      await pause?.();
    }
    if (failures.has(values ? id : 'read-' + id)) return { error: { message: 'denied' }, data: null as null };
    if (values && failures.has('empty-' + id)) return { data: null, error: null };
    let row = rows.find(r => Object.entries(filters).every(([key, value]) => r[key] === value));
    if (values) {
      if (insert) {
        if (rows.some(r => r.key === values!.key)) return { error: { message: 'conflict' } };
        rows.push(row = { ...values });
      } else if (row) Object.assign(row, values);
      if (failures.has('disconnected-' + id)) throw new Error('response lost');
    }
    return { data: row ? structuredClone(row) : null, error: null };
  };
  const chain = {
    select: () => chain,
    eq: (key: string, value: unknown) => { filters[key] = value; return chain; },
    update: (value: Row) => { values = value; return chain; },
    insert: (value: Row) => { values = value; insert = true; return chain; },
    upsert: (value: Row) => { values = value; filters.key = value.key; return chain; },
    maybeSingle: execute, single: execute,
    then: (resolve: (value: unknown) => void, reject: (reason: unknown) => void) => execute().then(resolve, reject),
  };
  return chain;
}
const box = (name: string) => screen.getByRole('checkbox', { name });
const ready = () => waitFor(() => expect(box('Browser')).toBeEnabled());
const save = () => fireEvent.click(screen.getByRole('button', { name: 'requiredFields.saveButton' }));
const error = async () => { await screen.findByRole('alert'); expect(toast.success).not.toHaveBeenCalled(); };
beforeEach(() => {
  vi.clearAllMocks();
  actor = 'admin'; failures = new Set(); writes = []; pause = undefined;
  settings = [
    { key: 'required_fields', value: { ...DEFAULT_REQUIRED_FIELDS }, updated_at: '2026-12-01T00:00:00Z' },
    { key: 'required_custom_fields', value: [], updated_at: '2026-12-01T00:00:00Z' },
  ];
  fields = [
    { id: 'Browser', project_id: 'one', is_required: false },
    { id: 'Points', project_id: 'one', is_required: false },
    { id: 'Other', project_id: 'two', is_required: false },
  ];
});
afterEach(cleanup);

describe('required field persistence with the real settings and task hooks', () => {
  it.each(['required_fields', 'Browser', 'empty-Browser', 'required_custom_fields'])('keeps the draft on %s failures and only retries pending changes', async failed => {
    settings[1].value = ['Browser', 'Other'];
    failures.add(failed);
    const view = render(<RequiredFieldsSettings projectId="one" />);
    await ready();
    fireEvent.click(box('fieldRegistry.assignee'));
    fireEvent.click(box('Points'));
    save();
    await error();
    expect(box('fieldRegistry.assignee')).toBeChecked();
    expect(box('Points')).toBeChecked();
    expect(box('Browser')).toBeChecked();
    expect(screen.getByRole('alert')).toHaveTextContent(failed === 'required_fields' ? 'fieldRegistry.assignee' : failed === 'required_custom_fields' ? 'requiredFields.legacy' : 'Browser');
    expect(settings[1].value).toEqual(['Browser', 'Other']);
    failures.clear();
    save();
    await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(1));
    expect(fields.map(row => row.is_required)).toEqual([true, true, false]);
    expect(settings[1].value).toEqual(['Other']);
    expect(writes.filter(id => id === 'required_fields')).toHaveLength(failed === 'required_fields' ? 2 : 1);
    expect(writes.filter(id => id === 'Points')).toHaveLength(1);
    view.unmount();
    render(<RequiredFieldsSettings projectId="one" />);
    await ready();
    expect(box('fieldRegistry.assignee')).toBeChecked();
    expect(box('Browser')).toBeChecked();
    expect(box('Points')).toBeChecked();
  });

  it.each(['required_fields', 'Browser', 'required_custom_fields'])('reconciles a lost %s response before retrying', async key => {
    settings[1].value = ['Browser'];
    failures.add('disconnected-' + key);
    render(<RequiredFieldsSettings />);
    await ready();
    fireEvent.click(box('fieldRegistry.assignee'));
    save();
    await error();
    failures.clear();
    save();
    await waitFor(() => expect(toast.success).toHaveBeenCalledOnce());
    expect(writes.filter(id => id === key)).toHaveLength(1);
    expect(settings[0].value).toMatchObject({ assignee: true });
    expect(settings[1].value).toEqual([]);
    expect(fields[0].is_required).toBe(true);
  });

  it('never treats a failed legacy read as empty and allows a safe retry', async () => {
    failures.add('read-required_custom_fields');
    render(<RequiredFieldsSettings />);
    await error();
    expect(box('Browser')).toBeDisabled();
    expect(writes).toEqual([]);
    failures.clear();
    fireEvent.click(screen.getByRole('button', { name: 'common.retry' }));
    await ready();
  });

  it('can uncheck an old entry even when the actual field already says optional', async () => {
    settings[1].value = ['Browser', 'missing'];
    render(<RequiredFieldsSettings />);
    await ready();
    fireEvent.click(box('Browser'));
    save();
    await waitFor(() => expect(toast.success).toHaveBeenCalledOnce());
    expect(settings[1].value).toEqual(['missing']);
    expect(fields[0].is_required).toBe(false);
  });

  it('keeps a concurrent edit by a second admin when saving a different field', async () => {
    render(<RequiredFieldsSettings />);
    await ready();
    fireEvent.click(box('fieldRegistry.assignee'));
    settings[0].value = { ...DEFAULT_REQUIRED_FIELDS, notes: true };
    settings[0].updated_at = '2026-12-02T00:00:00Z';
    save();
    await waitFor(() => expect(toast.success).toHaveBeenCalledOnce());
    expect(settings[0].value).toMatchObject({ notes: true, assignee: true });
  });

  it('rejects an intervening update between read and write and keeps the draft', async () => {
    render(<RequiredFieldsSettings />);
    await ready();
    fireEvent.click(box('fieldRegistry.assignee'));
    pause = async () => { settings[0].updated_at = '2026-12-04T00:00:00Z'; settings[0].value = { ...DEFAULT_REQUIRED_FIELDS, notes: true }; };
    save();
    await error();
    expect(settings[0].value).toMatchObject({ notes: true, assignee: false });
    expect(box('fieldRegistry.assignee')).toBeChecked();
  });

  it('drops a late response after identity change and does not write remaining fields', async () => {
    const view = render(<RequiredFieldsSettings />);
    await ready();
    fireEvent.click(box('fieldRegistry.assignee'));
    fireEvent.click(box('Points'));
    let resume!: () => void;
    pause = () => new Promise<void>(resolve => { resume = resolve; });
    save();
    await waitFor(() => expect(writes).toContain('required_fields'));
    actor = 'member';
    view.rerender(<RequiredFieldsSettings />);
    await act(async () => { resume(); });
    expect(box('Browser')).toBeDisabled();
    expect(writes).toEqual(['required_fields']);
    expect(toast.success).not.toHaveBeenCalled();
  });
});
