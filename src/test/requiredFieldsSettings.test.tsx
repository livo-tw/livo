import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_REQUIRED_FIELDS } from '@/context/UIContext';

const mocks = vi.hoisted(() => ({ setBuiltin: vi.fn(), saveBuiltin: vi.fn(), updateField: vi.fn(), updateLegacy: vi.fn(), legacy: [] as string[] }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/i18n', () => ({ default: { t: (key: string) => key, language: 'zh-TW' } }));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('@/context/UIContext', async importOriginal => ({ ...(await importOriginal<object>()), useUIContext: () => ({ requiredFields: DEFAULT_REQUIRED_FIELDS, saveRequiredFields: mocks.saveBuiltin, setRequiredFields: mocks.setBuiltin }) }));
vi.mock('@/context/AuthContext', () => ({ useAuthContext: () => ({ permissions: { canManageStatuses: true } }) }));
vi.mock('@/context/TaskContext', () => ({ useTaskContext: () => ({
  customFields: [
    { id: 'f-browser', projectId: 'p1', fieldName: 'Browser', fieldType: 'text', isRequired: false, sortOrder: 1, createdAt: '' },
    { id: 'f-points', projectId: 'p1', fieldName: 'Points', fieldType: 'number', isRequired: true, sortOrder: 2, createdAt: '' },
  ],
  updateCustomField: mocks.updateField,
}) }));
vi.mock('@/integrations/supabase/client', () => ({ supabase: { from: () => {
  let key = '';
  let updated: string[] | undefined;
  const chain = {
    select: () => chain,
    eq: (column: string, value: string) => { if (column === 'key') key = value; return chain; },
    update: (row: { value: string[] }) => { updated = row.value; return chain; },
    maybeSingle: async () => {
      if (updated) {
        mocks.updateLegacy({ key, value: updated });
        mocks.legacy = updated;
        return { data: { key } };
      }
      return { data: { value: key === 'required_fields' ? DEFAULT_REQUIRED_FIELDS : mocks.legacy, updated_at: '2026-12-01T00:00:00Z' } };
    },
  };
  return chain;
} } }));
import RequiredFieldsSettings from '@/components/RequiredFieldsSettings';

beforeEach(() => { vi.clearAllMocks(); mocks.legacy = []; mocks.updateField.mockResolvedValue(undefined); });

describe('required custom fields', () => {
  it('saves a change to a custom field alone, on the field itself', async () => {
    render(<RequiredFieldsSettings />);
    await waitFor(() => expect(screen.getByRole('checkbox', { name: 'Browser' })).toBeEnabled());
    expect(screen.queryByRole('button', { name: 'requiredFields.saveButton' })).toBeNull();
    expect(screen.getByRole('checkbox', { name: 'Points' })).toBeChecked();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Browser' }));
    fireEvent.click(screen.getByRole('button', { name: 'requiredFields.saveButton' }));
    await waitFor(() => expect(mocks.updateField).toHaveBeenCalledWith('f-browser', { isRequired: true }, expect.objectContaining({ projectId: 'p1' })));
    expect(mocks.updateField).toHaveBeenCalledTimes(1);
    expect(mocks.saveBuiltin).not.toHaveBeenCalled();
  });

  it('shows choices from the old setting and moves them onto the fields when saved', async () => {
    mocks.legacy = ['f-browser'];
    render(<RequiredFieldsSettings />);
    await waitFor(() => expect(screen.getByRole('checkbox', { name: 'Browser' })).toBeChecked());
    fireEvent.click(screen.getByRole('button', { name: 'requiredFields.saveButton' }));
    await waitFor(() => expect(mocks.updateField).toHaveBeenCalledWith('f-browser', { isRequired: true }, expect.objectContaining({ projectId: 'p1' })));
    await waitFor(() => expect(mocks.updateLegacy).toHaveBeenCalledWith(expect.objectContaining({ key: 'required_custom_fields', value: [] })));
  });
});
