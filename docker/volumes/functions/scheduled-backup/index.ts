import { BACKUP_PAGE_SIZE, backupTables, finishSnapshot, type Backup } from './backupSnapshot.ts';
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.98.0";

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-supabase-client-platform, x-supabase-client-platform-version, x-supabase-client-runtime, x-supabase-client-runtime-version',
};

// Direct Slack Web API — no Lovable gateway. Self-contained to match the other
// docker/volumes/functions.
const SLACK_API = 'https://slack.com/api';

// Customer-bound bot token (slack_config) wins; SLACK_BOT_TOKEN env is fallback.
async function resolveSlackToken(supabase: any): Promise<string | undefined> {
  try {
    const { data } = await supabase
      .from('slack_config')
      .select('bot_token')
      .eq('id', 'singleton')
      .maybeSingle();
    if (data?.bot_token) return data.bot_token;
  } catch {
    // slack_config table may not exist on a pre-migration DB — fall through.
  }
  return Deno.env.get('SLACK_BOT_TOKEN') || undefined;
}

// Resolve a channel setting (name, '#name' or ID) to a channel ID.
async function resolveSlackChannelId(token: string, setting: string): Promise<string> {
  const name = setting.replace(/^#/, '');
  const resp = await fetch(
    `${SLACK_API}/conversations.list?limit=200&exclude_archived=true&types=public_channel,private_channel`,
    { method: 'GET', headers: { Authorization: `Bearer ${token}` } },
  );
  const data = await resp.json();
  if (data.ok && data.channels) {
    const found = data.channels.find((c: any) => c.name === name || c.id === setting);
    if (found) return found.id;
  }
  return setting;
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response(null, { headers: corsHeaders });
  }

  try {
    const supabase = createClient(
      Deno.env.get('SUPABASE_URL')!,
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
    );

    // Check if this is a manual trigger or scheduled
    let isManual = false;
    try {
      const body = await req.json();
      isManual = body?.manual === true;
    } catch {
      // No body or invalid JSON
    }

    // The scheduler is the only non-manual caller. Invalid JSON and missing
    // flags must never turn a personal or anonymous request into a cron job.
    const callerToken = req.headers.get('Authorization')?.match(/^Bearer\s+(\S+)$/i)?.[1];
    const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
    const deny = (error: string, status: number) => new Response(JSON.stringify({ error }), {
      status, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
    if (!serviceKey || !callerToken) return deny('Unauthorized', 401);
    if (callerToken !== serviceKey) {
      if (!isManual) return deny('Permission denied', 403);
      const { data: { user: callerAuth }, error: callerErr } = await supabase.auth.getUser(callerToken);
      if (callerErr || !callerAuth) return deny('Invalid token', 401);
      const { data: byAuth, error } = await supabase
        .from('members').select('role').eq('auth_id', callerAuth.id).eq('is_active', true).maybeSingle();
      if (error || byAuth?.role !== 'super_admin') return deny('Permission denied: super_admin role required', 403);
    }

    // If scheduled, check if backup is enabled and due
    if (!isManual) {
      const { data: settings, error: settingsErr } = await supabase
        .from('backup_settings')
        .select('*')
        .limit(1)
        .maybeSingle();

      if (settingsErr) throw new Error('Backup settings unavailable');

      if (!settings?.enabled) {
        console.log('Backup not enabled, skipping');
        return new Response(JSON.stringify({ skipped: true, reason: 'Backup not enabled' }), {
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }

      const now = new Date();
      const currentHourUTC = now.getUTCHours();
      const backupHourTW = settings.backup_hour ?? 3;
      const backupHourUTC = (backupHourTW - 8 + 24) % 24;

      console.log(`Hour check: currentUTC=${currentHourUTC}, configTW=${backupHourTW}, targetUTC=${backupHourUTC}`);

      // Only run at the configured hour (UTC)
      if (currentHourUTC !== backupHourUTC) {
        return new Response(JSON.stringify({ skipped: true, reason: `Not backup hour. Current UTC: ${currentHourUTC}, configured TW: ${backupHourTW} (UTC: ${backupHourUTC})` }), {
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }

      // Check interval - but only compare against last SCHEDULED backup (not manual)
      // Use a simpler check: if a backup was done in the last (interval_days * 24 - 2) hours, skip
      if (settings.last_backup_at) {
        const lastBackup = new Date(settings.last_backup_at);
        const diffHours = (now.getTime() - lastBackup.getTime()) / (1000 * 60 * 60);
        const minIntervalHours = Math.max((settings.interval_days || 1) * 24 - 2, 12);
        console.log(`Interval check: lastBackup=${diffHours.toFixed(1)}h ago, minInterval=${minIntervalHours}h`);
        if (diffHours < minIntervalHours) {
          return new Response(JSON.stringify({ skipped: true, reason: `Not yet due. Last: ${diffHours.toFixed(1)}h ago, interval: ${minIntervalHours}h` }), {
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          });
        }
      }

      console.log('All checks passed, proceeding with backup');
    }

    // PostgreSQL pins the expected tuple versions in a single read-only
    // snapshot. Never publish if a later page no longer matches that snapshot.
    const { data: inventory, error: readError } = await supabase.rpc('livo_backup_snapshot');
    const tables = backupTables('postgres');
    const retainedMetadata = inventory?.retainedMetadata;
    if (readError || inventory?.pageSize !== BACKUP_PAGE_SIZE || !inventory.tables ||
        Object.keys(inventory.tables).length !== tables.length ||
        !Number.isSafeInteger(retainedMetadata) || retainedMetadata < 0) {
      throw new Error('Backup inventory unavailable');
    }
    const backup: Backup = {};
    const counts: Record<string, number> = {};
    for (const table of tables) {
      const { count, pages } = inventory.tables[table] ?? {};
      if (!Number.isSafeInteger(count) || count < 0 || !Array.isArray(pages) ||
          pages.length !== Math.ceil(count / BACKUP_PAGE_SIZE)) throw new Error('Invalid inventory: ' + table);
      counts[table] = count;
      backup[table] = [];
      for (let page = 0; page < pages.length; page++) {
        const { data, error } = await supabase.rpc('livo_backup_snapshot', { p_table: table, p_page: page });
        if (error || !Array.isArray(data?.rows) || !/^[a-f0-9]{64}$/.test(pages[page]) ||
            data.digest !== pages[page] || data.rows.length !== Math.min(BACKUP_PAGE_SIZE, count - page * BACKUP_PAGE_SIZE)) {
          throw new Error('Backup page unavailable or changed: ' + table + ' / ' + (page + 1));
        }
        backup[table].push(...data.rows);
      }
    }
    backup.task_comment_backup_manifest = [{
      kind: 'task_comment_private_media', coveredByJsonBackup: false, requiresDatabaseAndPrivateStorageBackup: true,
      retainedMetadata, coverageKnown: true, privateObjectBytesExcluded: true,
      excludedTables: ['task_comment_uploads', 'task_comment_commands'],
      commandReceiptsExcluded: true, commandReceiptsNeverReplayed: true,
    }];
    const totalRecords = await finishSnapshot(backup, 'postgres', counts);
    const jsonContent = JSON.stringify(backup);
    const now = new Date();
    const filename = `backup_${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}_${String(now.getHours()).padStart(2, '0')}${String(now.getMinutes()).padStart(2, '0')}${String(now.getSeconds()).padStart(2, '0')}_${crypto.randomUUID()}.json`;

    // Upload to storage
    const { error: uploadError } = await supabase.storage
      .from('backups')
      .upload(filename, jsonContent, {
        contentType: 'application/json',
        upsert: false,
      });

    if (uploadError) {
      console.error('Upload error:', uploadError);
      return new Response(JSON.stringify({ error: 'Upload failed: ' + uploadError.message }), {
        status: 500,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    const fileSize = new Blob([jsonContent]).size;


    // Record in backup_history
    const { error: historyError } = await supabase.from('backup_history').insert({
      filename,
      file_size: fileSize,
      storage_path: filename,
    });

    if (historyError) throw new Error('Backup history unavailable');

    // Update last_backup_at only for scheduled backups (not manual)
    if (!isManual) {
      const { error, count } = await supabase
        .from('backup_settings')
        .update({ last_backup_at: now.toISOString() }, { count: 'exact' })
        .not('id', 'is', null);
      if (error || !count) throw new Error('Backup settings update failed');
    }

    // Send Slack notification if configured
    const { data: settings } = await supabase
      .from('backup_settings')
      .select('notify_channel')
      .limit(1)
      .single();

    let slackSent = false;
    const notifyChannel = (settings as any)?.notify_channel;

    if (notifyChannel) {
      // Direct Slack Web API with the customer-bound bot token (slack_config) or
      // the SLACK_BOT_TOKEN env fallback — no Lovable gateway.
      const slackToken = await resolveSlackToken(supabase);

      if (slackToken) {
        try {
          const resolvedChannel = await resolveSlackChannelId(slackToken, notifyChannel);

          const fileSizeStr = fileSize < 1024 ? `${fileSize} B`
            : fileSize < 1024 * 1024 ? `${(fileSize / 1024).toFixed(1)} KB`
            : `${(fileSize / (1024 * 1024)).toFixed(1)} MB`;

          const tableSummary = Object.entries(backup)
            .filter(([name]) => name in counts)
            .filter(([_, rows]) => rows.length > 0)
            .map(([name, rows]) => `• ${name}: ${rows.length} 筆`)
            .join('\n');

          const message = [
            `✅ *系統備份完成*`,
            ``,
            `📁 檔案：\`${filename}\``,
            `📊 總資料量：${totalRecords} 筆`,
            `💾 檔案大小：${fileSizeStr}`,
            `🕐 時間：${new Date(now.getTime() + 8 * 60 * 60 * 1000).toISOString().replace('T', ' ').split('.')[0]} (台灣時間)`,
            ``,
            `*各表格明細：*`,
            tableSummary,
          ].join('\n');

          const slackResp = await fetch(`${SLACK_API}/chat.postMessage`, {
            method: 'POST',
            headers: {
              'Authorization': `Bearer ${slackToken}`,
              'Content-Type': 'application/json; charset=utf-8',
            },
            body: JSON.stringify({
              channel: resolvedChannel,
              text: message,
              username: 'PM 系統備份',
              icon_emoji: ':floppy_disk:',
            }),
          });

          const slackData = await slackResp.json();
          if (slackData.ok) {
            slackSent = true;
            console.log('[slack] backup notification sent');
          } else {
            console.error('[slack] backup notify error:', slackData.error);
          }
        } catch (slackErr) {
          console.error('[slack] backup notification error:', slackErr);
        }
      }
    }

    return new Response(JSON.stringify({
      success: true,
      filename,
      totalRecords,
      fileSize,
      slackNotified: slackSent,
    }), {
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });

  } catch (err) {
    console.error('Backup error:', err);
    return new Response(JSON.stringify({ error: String(err) }), {
      status: 500,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  }
});
