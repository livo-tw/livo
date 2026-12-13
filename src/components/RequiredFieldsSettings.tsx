import { useState, useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { useUIContext, type RequiredFieldsConfig } from '@/context/UIContext';
import { useAuthContext } from '@/context/AuthContext';
import { useTaskContext } from '@/context/TaskContext';
import { REQUIRED_FIELD_DEFS } from '@/lib/fieldRegistry';
import { toast } from 'sonner';
import { changedRequiredKeys, loadRequiredSettings, removeMigratedRequirements } from '@/lib/requiredFieldSettings';

interface RequiredFieldsSettingsProps {
  projectId?: string; // if provided, only show custom fields for this project
}

const RequiredFieldsSettings = ({ projectId }: RequiredFieldsSettingsProps = {}) => {
  const { currentMemberId, realMemberId, permissions } = useAuthContext();
  const canEdit = permissions.canManageStatuses;
  // Discard the old editor and invalidate pending network completions when
  // identity, visibility or edit authority changes.
  return <Editor key={JSON.stringify([realMemberId, currentMemberId, projectId, canEdit])}
    projectId={projectId} canEdit={canEdit} />;
};

function Editor({ projectId, canEdit }: RequiredFieldsSettingsProps & { canEdit: boolean }) {
  const { t } = useTranslation();
  const { requiredFields, saveRequiredFields, setRequiredFields } = useUIContext();
  const { customFields, updateCustomField } = useTaskContext();
  const [baseline, setBaseline] = useState(requiredFields);
  const [localBuiltin, setLocalBuiltin] = useState(requiredFields);
  const [legacy, setLegacy] = useState(new Set<string>());
  const [edits, setEdits] = useState(new Map<string, boolean>());
  const [status, setStatus] = useState<'loading' | 'error' | 'ready'>('loading');
  const [retry, setRetry] = useState(0);
  const [saving, setSaving] = useState(false);
  const [pending, setPending] = useState<string[]>([]);
  const generation = useRef(0);
  const busy = useRef(false);

  useEffect(() => {
    const ticket = ++generation.current;
    setStatus('loading');
    loadRequiredSettings().then(({ builtin, legacy }) => {
      if (ticket !== generation.current) return;
      setBaseline(builtin);
      setLocalBuiltin(builtin);
      setRequiredFields(builtin);
      setLegacy(legacy);
      setStatus('ready');
    }).catch(() => {
      if (ticket === generation.current) setStatus('error');
    });
    return () => { ++generation.current; };
  }, [retry, setRequiredFields]);

  const disabled = !canEdit || status !== 'ready' || saving;
  const relevantCustomFields = projectId ? customFields.filter(f => f.projectId === projectId) : customFields;
  const changedKeys = changedRequiredKeys(baseline, localBuiltin);
  const selected = (field: typeof customFields[number]) =>
    edits.get(field.id) ?? (field.isRequired || legacy.has(field.id));
  const migrating = new Set(relevantCustomFields.filter(f => legacy.has(f.id)).map(f => f.id));
  const changedCustomFields = relevantCustomFields.filter(f => f.isRequired !== selected(f) || migrating.has(f.id));
  const hasChanges = changedKeys.length > 0 || changedCustomFields.length > 0;

  const handleToggleBuiltin = (key: keyof RequiredFieldsConfig) => {
    if (disabled || key === 'title' || key === 'project') return;
    setLocalBuiltin(prev => ({ ...prev, [key]: !prev[key] }));
  };

  const handleSave = async () => {
    if (disabled || !hasChanges || busy.current) return;
    const ticket = generation.current;
    const active = () => generation.current === ticket;
    const builtinNames = REQUIRED_FIELD_DEFS.filter(f => changedKeys.some(k => k === f.key)).map(f => f.label);
    const remaining = [...builtinNames, ...changedCustomFields.map(f => f.fieldName)];
    if (migrating.size) remaining.push(t('requiredFields.legacy'));
    busy.current = true;
    setSaving(true);
    setPending([]);
    try {
      if (changedKeys.length) {
        const confirmed = await saveRequiredFields(localBuiltin, baseline, active);
        if (!active()) return;
        setBaseline(confirmed);
        setLocalBuiltin(confirmed);
        remaining.splice(0, builtinNames.length);
      }
      for (const field of changedCustomFields) {
        if (!active()) return;
        await updateCustomField(field.id, { isRequired: selected(field) }, { projectId: field.projectId, active });
        remaining.shift();
      }
      if (migrating.size) {
        if (!active()) return;
        const retained = await removeMigratedRequirements(migrating, active);
        if (!active()) return;
        setLegacy(retained);
      }
      if (!active()) return;
      setEdits(new Map());
      toast.success(t('requiredFields.saveSuccess'));
    } catch {
      if (!active()) return;
      setPending(remaining);
      toast.error(t('requiredFields.saveError'));
    } finally {
      if (active()) {
        busy.current = false;
        setSaving(false);
      }
    }
  };

  const groups = [...new Set(REQUIRED_FIELD_DEFS.map(f => f.group))];
  return (
    <div className="space-y-4">
      {status === 'loading' && <p role="status">{t('common.loading')}</p>}
      {status === 'error' && <div role="alert" className="text-sm text-destructive">
        {t('requiredFields.loadError')} <button type="button" className="underline" onClick={() => setRetry(n => n + 1)}>{t('common.retry')}</button>
      </div>}
      {groups.map(group => (
        <div key={group}>
          <h4 className="text-sm font-semibold text-muted-foreground mb-2">{group}</h4>
          <div className="grid grid-cols-2 md:grid-cols-3 gap-2">
            {REQUIRED_FIELD_DEFS.filter(f => f.group === group).map(field => {
              const fieldKey = field.key as keyof RequiredFieldsConfig;
              const isLocked = field.key === 'title' || field.key === 'project';
              const checked = localBuiltin[fieldKey] ?? false;
              return (
                <label
                  key={field.key}
                  className={`flex items-center gap-2 px-3 py-2 rounded-lg border transition-colors cursor-pointer ${
                    checked ? 'border-primary/40 bg-primary/5' : 'border-border bg-card'
                  } ${isLocked ? 'opacity-60 cursor-not-allowed' : 'hover:bg-accent'}`}
                >
                  <input
                    type="checkbox"
                    checked={checked}
                    onChange={() => handleToggleBuiltin(fieldKey)}
                    disabled={disabled || isLocked}
                    className="rounded border-border text-primary focus:ring-primary"
                  />
                  <span className="min-w-0 text-sm text-foreground">{field.label}</span>
                  {isLocked && <span className="ml-auto shrink-0 whitespace-nowrap text-[10px] text-muted-foreground">{t('requiredFields.locked')}</span>}
                </label>
              );
            })}
          </div>
        </div>
      ))}

      {relevantCustomFields.length > 0 && (
        <div>
          <h4 className="text-sm font-semibold text-muted-foreground mb-2">{t('requiredFields.customFieldsLabel')}</h4>
          <div className="grid grid-cols-2 md:grid-cols-3 gap-2">
            {relevantCustomFields.map(field => {
              const checked = selected(field);
              return (
                <label
                  key={field.id}
                  className={`flex items-center gap-2 px-3 py-2 rounded-lg border transition-colors cursor-pointer ${
                    checked ? 'border-primary/40 bg-primary/5' : 'border-border bg-card'
                  } ${!canEdit ? 'opacity-60 cursor-not-allowed' : 'hover:bg-accent'}`}
                >
                  <input
                    type="checkbox"
                    checked={checked}
                    onChange={() => setEdits(prev => new Map(prev).set(field.id, !checked))}
                    disabled={disabled}
                    className="rounded border-border text-primary focus:ring-primary"
                  />
                  <span className="text-sm text-foreground">{field.fieldName}</span>
                </label>
              );
            })}
          </div>
        </div>
      )}

      {pending.length > 0 && <p role="alert" className="text-sm text-destructive">
        {t('requiredFields.pending')} {pending.join(', ')}
      </p>}
      {canEdit && status === 'ready' && hasChanges && (
        <div className="flex justify-end pt-2">
          <button
            onClick={handleSave}
            disabled={saving}
            className="px-4 py-2 text-sm font-medium rounded-lg bg-primary text-primary-foreground hover:bg-primary/90 transition-colors disabled:opacity-50"
          >
            {saving ? t('common.saving') : t('requiredFields.saveButton')}
          </button>
        </div>
      )}
    </div>
  );
};

export default RequiredFieldsSettings;
