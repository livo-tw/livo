// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { backendAccessFixture } from './backendAccessFixture';
import { performBackup, readBackupSnapshot } from '../src/functions/backup';
import { verifySnapshot } from '../src/backupSnapshot';
import { handleUpload } from '../src/storage';

function fixture(n: number, fault = '') {
  const { db, env } = backendAccessFixture();
  db.exec("DELETE FROM notifications WHERE workspace_id='access-a'");
  const insert = db.prepare("INSERT INTO notifications(workspace_id,id,recipient_id,sender_id,type,content) VALUES('access-a',?,'member','other','mention','same')");
  const ids = Array.from({ length: n }, (_, i) => String(i).padStart(6, '0'));
  db.exec('BEGIN');
  for (const id of [...ids].reverse()) insert.run(id);
  db.exec('COMMIT');
  const batch = vi.fn(async (queries: Array<{ all: () => Promise<{ success: boolean; results: unknown[] }> }>) => {
    if (fault === 'change') insert.run('extra');
    if (fault === 'disconnect') throw new Error('offline');
    db.exec('BEGIN');
    try {
      const results = [];
      for (const q of queries) results.push(await q.all());
      if (fault === 'missing') results.pop();
      if (fault === 'read') results[2].success = false;
      return results;
    } finally { db.exec('COMMIT'); }
  });
  Object.assign(env.DB, { batch });
  const put = vi.fn(async (_name: string, data: Uint8Array) => ({ size: data.length }));
  Object.assign(env, { ATTACHMENTS: { put } });
  return { db, env, ids, batch, put };
}

describe('workspace-scoped D1 backup', () => {
  it.each([0, 1, 999, 1000, 1001, 2501, 10000])('verifies %i rows against the real D1 schema inside a single transaction', async n => {
    const { db, env, ids, batch } = fixture(n);
    try {
      const { backup, totalRecords } = await readBackupSnapshot(env, 'access-a');
      expect(backup.notifications.map(row => row.id)).toEqual(ids);
      expect(backup.members.map(row => row.id)).toEqual(['admin', 'member', 'other', 'super']);
      expect(backup.json_backup_manifest[0].totalRecords).toEqual(totalRecords);
      expect(await verifySnapshot(JSON.parse(JSON.stringify(backup)))).toBe('verified');
      expect(batch).toHaveBeenCalledOnce();
    } finally { db.close(); }
  });

  it.each(['change', 'missing', 'read', 'disconnect'])('rejects %s without publishing to R2 or history', async fault => {
    const { db, env, put } = fixture(2501, fault);
    try {
      await expect(performBackup(env, 'access-a', false)).rejects.toThrow();
      expect(put).not.toHaveBeenCalled();
      expect(db.prepare("SELECT * FROM backup_history WHERE workspace_id='access-a'").all()).toEqual([]);
    } finally { db.close(); }
  });

  it.each(['member', 'admin', 'super_admin'])('refuses generic backup uploads from %s', async role => {
    const { db, env, put } = fixture(0);
    try {
      const ctx = {
        get: () => ({ member: { role, workspaceId: 'access-a' } }), env,
        json: (_: unknown, status: number) => new Response(null, { status }),
      };
      const response = await handleUpload(ctx as never, 'backups', 'prior.json');
      expect(response.status).toBe(403);
      expect(put).not.toHaveBeenCalled();
    } finally { db.close(); }
  });
});
