import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { knowledgeClient as supabase } from '@/integrations/supabase/knowledgeClient';
import type { KnowledgePage, KnowledgeAttachment, KnowledgeRevision, KnowledgeComment } from '@/types/knowledge';
import { knowledgeCanFromIndex, type KnowledgeActor } from '../../worker/src/knowledgeAccess';
import { MAX_UPLOAD_BYTES } from '@/lib/uploadLimits';
import { randomUUID } from '@/lib/generateId';

const EMPTY_DETAILS = { error: null as string | null, attachments: [] as KnowledgeAttachment[], revisions: [] as KnowledgeRevision[], comments: [] as KnowledgeComment[] };

// Keep full-text search local, but fetch subsequent bodies only when a
// version changes. Membership is always determined by a fresh authorized read.
async function directory(previous: KnowledgePage[]) {
  const previousById = new Map(previous.map(p => [p.id, p]));
  const all: KnowledgePage[] = [];
  let cursor = '';
  let expected: number | null = null;
  let received = 0;
  for (;;) {
    const countOption = cursor ? undefined : { count: 'exact' as const };
    const query = previous.length
      ? supabase.from('kb_pages').select('id,version,updated_at', countOption).order('id').limit(500)
      : supabase.from('kb_pages').select('*', countOption).order('id').limit(500);
    const { data, error, count } = await (cursor ? query.gt('id', cursor) : query);
    if (error || !data) throw error || new Error('kb_load_failed');
    if (previous.length) {
      const changed = data.filter(row => {
        const old = previousById.get(row.id);
        return !old || old.version !== row.version || old.updated_at !== row.updated_at;
      });
      for (let start = 0; start < changed.length; start += 50) {
        const ids = changed.slice(start, start + 50).map(row => row.id);
        const full = await supabase.from('kb_pages').select('*').in('id', ids);
        if (full.error || !full.data || full.data.length !== ids.length) throw full.error || new Error('kb_load_failed');
        ids.forEach(id => previousById.delete(id));
        full.data.forEach(row => previousById.set(row.id, row));
      }
      for (const { id } of data) {
        const page = previousById.get(id);
        if (page) all.push(page);
      }
    } else all.push(...data as KnowledgePage[]);
    if (!cursor) expected = count ?? null;
    received += data.length;
    if (expected === null ? data.length < 500 : received === expected) break;
    if (!data.length || (expected !== null && received > expected)) throw new Error('kb_load_failed');
    const next = data[data.length - 1].id;
    if (!next || next === cursor) throw new Error('kb_load_failed');
    cursor = next;
  }
  return all.length === previous.length && all.every((p, i) => previous[i] === p) ? previous : all;
}

async function filesFor(pageId: string) {
  const files: KnowledgeAttachment[] = [];
  let cursor = '';
  let expected: number | null = null;
  let received = 0;
  for (;;) {
    const countOption = cursor ? undefined : { count: 'exact' as const };
    let query = supabase.from('kb_attachments')
      .select('id,page_id,file_name,file_size,file_type,storage_path,storage_bucket,uploaded_by,created_at', countOption)
      .eq('page_id', pageId).order('id').limit(500);
    if (cursor) query = query.gt('id', cursor);
    const { data, error, count } = await query;
    if (error || !data) throw error || new Error('kb_details_failed');
    files.push(...data);
    if (!cursor) expected = count ?? null;
    received += data.length;
    if (expected === null ? data.length < 500 : received === expected) break;
    if (!data.length || (expected !== null && received > expected)) throw new Error('kb_details_failed');
    const next = data[data.length - 1].id;
    if (!next || next === cursor) throw new Error('kb_details_failed');
    cursor = next;
  }
  return files.sort((a, b) => b.created_at.localeCompare(a.created_at) || a.id.localeCompare(b.id));
}

async function threadFor(pageId: string, previous: KnowledgeComment[]) {
  const comments: KnowledgeComment[] = [];
  const cached = new Map(previous.map(c => [c.id, c]));
  let cursor = '';
  let expected: number | null = null;
  let received = 0;
  for (;;) {
    const countOption = cursor ? undefined : { count: 'exact' as const };
    const query = previous.length
      ? supabase.from('kb_comments').select('id,updated_at', countOption).eq('page_id', pageId).order('id').limit(500)
      : supabase.from('kb_comments').select('*', countOption).eq('page_id', pageId).order('id').limit(500);
    const { data, error, count } = await (cursor ? query.gt('id', cursor) : query);
    if (error || !data) throw error || new Error('kb_details_failed');
    if (previous.length) {
      const changes: string[] = [];
      for (const row of data) {
        const old = cached.get(row.id);
        if (old && old.updated_at === row.updated_at) comments.push(old);
        else changes.push(row.id);
      }
      for (let at = 0; at < changes.length; at += 50) {
        const full = await supabase.from('kb_comments').select('*').eq('page_id', pageId).in('id', changes.slice(at, at + 50));
        if (full.error || !full.data || full.data.length !== Math.min(50, changes.length - at)) throw full.error || new Error('kb_details_failed');
        comments.push(...full.data);
      }
    } else comments.push(...data as KnowledgeComment[]);
    if (!cursor) expected = count ?? null;
    received += data.length;
    if (expected === null ? data.length < 500 : received === expected) break;
    if (!data.length || (expected !== null && received > expected)) throw new Error('kb_details_failed');
    const next = data[data.length - 1].id;
    if (!next || next === cursor) throw new Error('kb_details_failed');
    cursor = next;
  }
  return comments.sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id));
}

async function historyFor(pageId: string, previous: KnowledgeRevision[]) {
  // An immutable revision cannot change its body under the same id/version.
  if (previous.length) {
    const { data, error } = await supabase.from('kb_revisions').select('id,version')
      .eq('page_id', pageId).order('version', { ascending: false }).limit(20);
    if (error || !data) throw error || new Error('kb_details_failed');
    if (data.length === previous.length && data.every((r, i) => previous[i].id === r.id && previous[i].version === r.version)) return previous;
  }
  const { data, error } = await supabase.from('kb_revisions').select('*')
    .eq('page_id', pageId).order('version', { ascending: false }).limit(20);
  if (error || !data) throw error || new Error('kb_details_failed');
  return data;
}

/** Backend filtering is authoritative; local checks also discard stale, revoked data. */
export function useKnowledgeBase(pageId: string | null, actor: KnowledgeActor | null) {
  const identity = JSON.stringify(actor);
  // `loaded` stays false until a read for this identity has completed.
  const [snapshot, setSnapshot] = useState({ identity, pages: [] as KnowledgePage[], loaded: false });
  const [details, setDetails] = useState({ identity, pageId, ...EMPTY_DETAILS });
  const [detailRevision, retryDetails] = useState(0);
  const reloadDetails = useCallback(() => retryDetails(revision => revision + 1), []);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const generation = useRef(0);
  const cache = useRef(snapshot);
  const detailCache = useRef(details);
  const refreshDirectory = useCallback(async (includeDetails: boolean) => {
    const ticket = ++generation.current;
    try {
      const last = cache.current;
      const all = await directory(last.identity === identity ? last.pages : []);
      if (ticket === generation.current) {
        if (all !== last.pages || !last.loaded || last.identity !== identity) {
          cache.current = { identity, pages: all, loaded: true };
          setSnapshot(cache.current);
        }
        setError(null);
        if (includeDetails) reloadDetails();
      }
    } catch (failure) {
      if (ticket === generation.current) {
        cache.current = { identity, pages: [], loaded: false };
        detailCache.current = { identity, pageId: null, ...EMPTY_DETAILS };
        setSnapshot(cache.current);
        setDetails(detailCache.current);
        setError(failure instanceof Error ? failure.message : 'kb_load_failed');
      }
    } finally { if (ticket === generation.current) setLoading(false); }
  }, [identity, reloadDetails]);
  const refresh = useCallback(() => refreshDirectory(true), [refreshDirectory]);
  useEffect(() => {
    setLoading(true);
    void refresh();
    // Browsers fire focus and visibilitychange together. Coalesce the
    // same turn only, never skip a later access check on a time-based TTL.
    let queued = false;
    let alive = true;
    const reload = () => {
      if (queued || document.visibilityState === 'hidden') return;
      queued = true;
      queueMicrotask(() => { queued = false; if (alive) void refresh(); });
    };
    window.addEventListener('online', reload);
    window.addEventListener('focus', reload);
    document.addEventListener('visibilitychange', reload);
    // A revoked reader may no longer receive RLS-filtered events.
    const timer = window.setInterval(reload, 30_000);
    const channel = supabase.channel('knowledge-pages').on('postgres_changes',
      { event: '*', schema: 'public', table: 'kb_pages' }, () => { void refresh(); }).subscribe();
    return () => {
      alive = false;
      window.removeEventListener('online', reload);
      generation.current++; window.clearInterval(timer);
      window.removeEventListener('focus', reload); document.removeEventListener('visibilitychange', reload);
      void supabase.removeChannel(channel);
    };
  }, [refresh]);

  const pages = useMemo(() => {
    if (!actor || snapshot.identity !== identity) return [];
    const byId = new Map(snapshot.pages.map(page => [page.id, page]));
    return snapshot.pages.filter(page => knowledgeCanFromIndex(byId, page.id, actor, 'view'));
  }, [snapshot, identity, actor]);
  const readable = !!pageId && pages.some(p => p.id === pageId);
  useEffect(() => {
    let alive = true;
    let loadGeneration = 0;
    if (!readable || !pageId || detailCache.current.identity !== identity || detailCache.current.pageId !== pageId) {
      detailCache.current = { identity, pageId, ...EMPTY_DETAILS };
      setDetails(detailCache.current);
    }
    if (!pageId || !readable) return;
    const load = async () => {
      const ticket = ++loadGeneration;
      try {
        const previous = detailCache.current;
        const [attachments, revisions, comments] = await Promise.all([
          filesFor(pageId), historyFor(pageId, previous.revisions), threadFor(pageId, previous.comments),
        ]);
        if (alive && ticket === loadGeneration) {
          detailCache.current = { identity, pageId, error: null, attachments, revisions, comments };
          setDetails(detailCache.current);
        }
      } catch {
        if (alive && ticket === loadGeneration) {
          detailCache.current = { identity, pageId, ...EMPTY_DETAILS, error: 'kb_details_failed' };
          setDetails(detailCache.current);
          // Recheck the authoritative directory in case access changed. Do not
          // trigger another details load from the failure's own revalidation.
          void refreshDirectory(false);
        }
      }
    };
    void load();
    // Events are invalidations only: confidential rows are never broadcast.
    const channel = supabase.channel(`knowledge-details-${pageId}`)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'kb_attachments' }, () => { void load(); })
      .on('postgres_changes', { event: '*', schema: 'public', table: 'kb_revisions' }, () => { void load(); })
      .on('postgres_changes', { event: '*', schema: 'public', table: 'kb_comments' }, () => { void load(); })
      .subscribe();
    return () => { alive = false; void supabase.removeChannel(channel); };
  }, [pageId, identity, readable, detailRevision, refreshDirectory]);

  const safeDetails = readable && details.identity === identity && details.pageId === pageId ? details : EMPTY_DETAILS;
  /** Pages reflect the current actor (not a previous identity or the initial empty state). */
  const ready = snapshot.loaded && snapshot.identity === identity;
  return { pages, attachments: safeDetails.attachments, revisions: safeDetails.revisions, comments: safeDetails.comments,
    detailsError: safeDetails.error, retryDetails: reloadDetails, loading, error, ready, refresh };
}

export async function uploadKnowledgeFile(pageId: string, memberId: string, file: File) {
  if (file.size > MAX_UPLOAD_BYTES) throw new Error('kb_file_too_large');
  const suffix = file.name.split('.').pop()?.replace(/[^a-zA-Z0-9]/g, '') || 'bin';
  const id = randomUUID();
  const path = `kb/${pageId}/${id}.${suffix}`;
  const bucket = supabase.storage.from('kb-files');
  const upload = await bucket.upload(path, file);
  if (upload.error) throw upload.error;
  const storedPath = upload.data.path;
  let failure: { code?: string; message: string } | undefined;
  try {
    const result = await supabase.from('kb_attachments').insert({ id, page_id: pageId, file_name: file.name,
      file_size: file.size, file_type: file.type, storage_path: storedPath, storage_bucket: 'kb-files', uploaded_by: memberId });
    if (!result.error) return;
    failure = result.error;
  } catch {
    // A thrown transport failure can follow a committed insert.
  }

  const stored = await Promise.resolve(supabase.from('kb_attachments')
    .select('id,page_id,storage_path,storage_bucket,uploaded_by').eq('id', id).maybeSingle()).catch((): null => null);
  if (stored && !stored.error && stored.data?.id === id && stored.data.page_id === pageId &&
      stored.data.storage_path === storedPath && stored.data.storage_bucket === 'kb-files' &&
      stored.data.uploaded_by === memberId) return;

  // Only a definite database rejection and an authorized empty read prove
  // there is nothing to preserve. Retain the bytes on an ambiguous result.
  const rejected = failure && (/^(?:22|23|28|42)[A-Z0-9]{3}$/.test(failure.code ?? '') ||
    /\b(?:FOREIGN KEY|NOT NULL|CHECK) constraint failed\b/i.test(failure.message));
  if (rejected && stored && !stored.error && !stored.data) {
    await Promise.resolve(bucket.remove([storedPath])).catch(() => {});
    throw failure;
  }
  throw new Error('kb_attachment_unconfirmed');
}

export async function deleteKnowledgeFile(file: KnowledgeAttachment) {
  const bucket = file.storage_bucket || 'task-images';
  const result = await Promise.resolve(supabase.from('kb_attachments').delete().eq('id', file.id)
    .eq('page_id', file.page_id).eq('storage_path', file.storage_path)
    .select('id,page_id,storage_path,storage_bucket').single()).catch((): null => null);
  const deleted = result?.data;
  // A missing row can mean that access changed. Only a matching DELETE result
  // proves the reference was removed and allows cleanup of the stored bytes.
  if (result?.error || !deleted || deleted.id !== file.id || deleted.page_id !== file.page_id ||
      deleted.storage_path !== file.storage_path || (deleted.storage_bucket || 'task-images') !== bucket) {
    throw new Error('kb_attachment_delete_unconfirmed');
  }

  const removed = await supabase.storage.from(bucket).remove([file.storage_path]).catch((): null => null);
  // The Worker returns object paths; Supabase Storage returns deleted objects.
  const confirmed = !removed?.error && Array.isArray(removed?.data) && removed.data.some((entry: unknown) =>
    entry === file.storage_path || (!!entry && typeof entry === 'object' && 'name' in entry && entry.name === file.storage_path));
  if (!confirmed) throw new Error('kb_attachment_cleanup_unconfirmed');
}

export async function downloadKnowledgeFile(file: KnowledgeAttachment) {
  const result = await supabase.storage.from(file.storage_bucket || 'task-images').download(file.storage_path);
  if (result.error || !result.data) throw result.error || new Error('kb_failed');
  const url = URL.createObjectURL(result.data);
  const link = document.createElement('a');
  link.href = url; link.download = file.file_name; link.rel = 'noopener';
  document.body.appendChild(link); link.click(); link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}
