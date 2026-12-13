import { supabase } from '@/integrations/supabase/client';
import { DEFAULT_REQUIRED_FIELDS, type RequiredFieldsConfig } from '@/context/UIContext';
import type { Json } from '@/integrations/supabase/types';

type SettingKey = 'required_fields' | 'required_custom_fields';
type Setting = { value: Json; updated_at: string } | null;
type Active = () => boolean;

function assertActive(active: Active) {
  if (!active()) throw new Error('Settings session changed');
}

async function read(key: SettingKey): Promise<Setting> {
  const { data, error } = await supabase.from('system_settings').select('value,updated_at').eq('key', key).maybeSingle();
  if (error) throw error;
  if (data && !data.updated_at) throw new Error('Missing settings version');
  return data;
}

// Both PostgREST and the Worker support conditional UPDATE ... RETURNING.
// An empty response (including RLS filtering) is never a successful write.
async function write(key: SettingKey, previous: Setting, value: Json, active: Active) {
  assertActive(active);
  const updated_at = new Date(Math.max(Date.now(), previous ? Date.parse(previous.updated_at) + 1 : 0)).toISOString();
  const table = supabase.from('system_settings');
  const request = previous
    ? table.update({ value, updated_at }).eq('key', key).eq('updated_at', previous.updated_at)
    : table.insert({ key, value, updated_at });
  const { data, error } = await request.select('key').maybeSingle();
  if (error) throw error;
  if (data?.key !== key) throw new Error('Settings changed or write denied');
  assertActive(active);
}

function builtins(row: Setting): RequiredFieldsConfig {
  if (!row) return { ...DEFAULT_REQUIRED_FIELDS };
  const value = row.value;
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(DEFAULT_REQUIRED_FIELDS).some(k => k in value && typeof value[k] !== 'boolean')) {
    throw new Error('Invalid required fields');
  }
  return { ...DEFAULT_REQUIRED_FIELDS, ...value, title: true, project: true } as RequiredFieldsConfig;
}

function legacyIds(row: Setting): string[] {
  if (!row) return [];
  if (!Array.isArray(row.value) || !row.value.every(id => typeof id === 'string')) throw new Error('Invalid legacy fields');
  return row.value as string[];
}

export async function loadRequiredSettings() {
  const [current, legacy] = await Promise.all([read('required_fields'), read('required_custom_fields')]);
  return { builtin: builtins(current), legacy: new Set(legacyIds(legacy)) };
}

export function changedRequiredKeys(before: RequiredFieldsConfig, after: RequiredFieldsConfig) {
  return (Object.keys(DEFAULT_REQUIRED_FIELDS) as (keyof RequiredFieldsConfig)[])
    .filter(k => k !== 'title' && k !== 'project' && before[k] !== after[k]);
}

/** Merge only the edited booleans into a fresh snapshot. A second editor
 * may have changed unrelated flags. Reconcile unknown commits before retry. */
export async function persistRequiredFields(before: RequiredFieldsConfig, after: RequiredFieldsConfig, active: Active) {
  assertActive(active);
  const row = await read('required_fields');
  const latest = builtins(row);
  const changed = changedRequiredKeys(before, after);
  if (!changed.some(key => latest[key] !== after[key])) return latest;
  const merged = { ...latest };
  for (const key of changed) merged[key] = after[key];
  await write('required_fields', row, merged, active);
  const saved = await read('required_fields');
  const confirmed = builtins(saved);
  if (!saved || changed.some(key => confirmed[key] !== after[key])) throw new Error('Required fields not confirmed');
  return confirmed;
}

/** Clear only entries whose real custom field has been confirmed. Preserve
 * hidden projects, orphaned historical IDs and concurrent additions. */
export async function removeMigratedRequirements(ids: Set<string>, active: Active) {
  assertActive(active);
  const row = await read('required_custom_fields');
  const previous = legacyIds(row);
  const retained = previous.filter(id => !ids.has(id));
  if (retained.length === previous.length) return new Set(retained);
  await write('required_custom_fields', row, retained, active);
  const saved = await read('required_custom_fields');
  const confirmed = new Set(legacyIds(saved));
  if (!saved || [...ids].some(id => confirmed.has(id)) || retained.some(id => !confirmed.has(id))) {
    throw new Error('Legacy change not confirmed');
  }
  return confirmed;
}
type FieldRow = { id: string; project_id: string; is_required: boolean };
// custom_fields is present in both deployed schemas, but not in the legacy
// generated client declarations. Keep this projection local and minimal.
type FieldDatabase = { public: { Tables: { custom_fields: {
  Row: FieldRow; Insert: never; Update: Partial<FieldRow>; Relationships: [];
} }; Views: {}; Functions: {} } };
const customTable = () => (supabase as unknown as import('@supabase/supabase-js').SupabaseClient<FieldDatabase>).from('custom_fields');

export async function persistCustomRequirement(fieldId: string, projectId: string, required: boolean, active: Active) {
  const lookup = async () => {
    assertActive(active);
    const { data, error } = await customTable().select('id,project_id,is_required')
      .eq('id', fieldId).eq('project_id', projectId).maybeSingle();
    if (error) throw error;
    if (!data || typeof data.is_required !== 'boolean') throw new Error('Field unavailable');
    return data.is_required;
  };
  if (await lookup() === required) return;
  assertActive(active);
  const { data, error } = await customTable().update({ is_required: required })
    .eq('id', fieldId).eq('project_id', projectId).eq('is_required', !required).select('id').maybeSingle();
  if (error) throw error;
  if (data?.id !== fieldId || await lookup() !== required) throw new Error('Field update not confirmed');
}
