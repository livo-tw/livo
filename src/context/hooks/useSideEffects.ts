import { useEffect, useRef } from 'react';
import { fetchBoardRows } from '@/lib/boardQueries';
import { localDayKey } from '@/lib/taskDueDate';
import { isTerminalStatus } from '@/lib/taskCompletion';
import { supabase } from '@/integrations/supabase/client';
import { generateReportContent, type AutoReportType } from '@/lib/reportGenerator';
import i18n from '@/i18n';
import type { Task, Status } from '@/types';

export function useSideEffects(
  currentMemberId: string,
  allTasks: Task[],
  statuses: Status[],
) {
  const autoReportCheckedRef = useRef(false);
  const dueSoonCheckedRef = useRef('');
  const session = useRef(0);
  useEffect(() => {
    autoReportCheckedRef.current = false;
    dueSoonCheckedRef.current = '';
    return () => { ++session.current; };
  }, [currentMemberId]);

  // Use the browser's local day on the client. The scheduled server job uses
  // its own configured business timezone. A failed dedupe read must never send.
  const day = localDayKey(new Date());
  useEffect(() => {
    if (!currentMemberId || allTasks.length === 0 || dueSoonCheckedRef.current === day) return;
    const ticket = session.current;
    const active = () => session.current === ticket && localDayKey(new Date()) === day;
    const today = new Date();
    const tomorrow = new Date(today);
    tomorrow.setDate(today.getDate() + 1);
    const tomorrowDate = localDayKey(tomorrow);
    today.setHours(0, 0, 0, 0);
    const terminalIds = new Set(statuses.filter(isTerminalStatus).map(status => status.id));
    const dueSoonTasks = allTasks.filter(t =>
      !t.completedAt && !terminalIds.has(t.statusId) && t.dueDate === tomorrowDate &&
      (t.assigneeId === currentMemberId || t.reviewerId === currentMemberId)
    );
    if (dueSoonTasks.length === 0) return;
    dueSoonCheckedRef.current = day;

    (async () => {
      const { data, error: lookupError } = await fetchBoardRows(options => supabase
        .from('notifications')
        .select('id,task_id', options)
        .eq('recipient_id', currentMemberId)
        .eq('type', 'due_soon')
        .gte('created_at', today.toISOString()));
      if (!active()) return;
      if (lookupError || !data) {
        dueSoonCheckedRef.current = '';
        return;
      }
      const alreadyNotified = new Set(data.map(n => n.task_id));
      const toNotify = dueSoonTasks.filter(t => !alreadyNotified.has(t.id));
      if (toNotify.length === 0) return;
      const rows = toNotify.map(t => ({
        recipient_id: currentMemberId,
        sender_id: currentMemberId,
        type: 'due_soon',
        task_id: t.id,
        content: i18n.t('notification.types.dueSoon') + `：${t.title}`,
        is_read: false,
      }));
      const { error } = await supabase.from('notifications').insert(rows);
      if (error) console.error('[LIVO] due-soon notification insert failed:', error.message);
    })().catch(() => { if (active()) dueSoonCheckedRef.current = ''; });
  }, [currentMemberId, allTasks, day, statuses]);

  // Auto-report generation
  useEffect(() => {
    if (!currentMemberId || allTasks.length === 0 || statuses.length === 0 || autoReportCheckedRef.current) return;
    autoReportCheckedRef.current = true;
    const ticket = session.current;
    const active = () => session.current === ticket;

    const toDateStr = (d: Date) =>
      `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

    const getWeekStart = (d: Date): Date => {
      const copy = new Date(d);
      const day = copy.getDay();
      const diff = day === 0 ? -6 : 1 - day;
      copy.setDate(copy.getDate() + diff);
      copy.setHours(0, 0, 0, 0);
      return copy;
    };

    const getWeekEnd = (d: Date): Date => {
      const start = getWeekStart(d);
      const end = new Date(start);
      end.setDate(start.getDate() + 6);
      end.setHours(23, 59, 59, 999);
      return end;
    };

    const checkAutoReports = async () => {
      const { data: configs } = await supabase
        .from('user_report_configs')
        .select('*')
        .eq('user_id', currentMemberId)
        .eq('enabled', true);

      if (!active() || !configs || configs.length === 0) return;

      const now = new Date();
      const currentHour = now.getHours();
      const currentMinute = now.getMinutes();
      const currentWeekday = now.getDay();

      for (const cfg of configs) {
        const timeReached =
          currentHour > cfg.hour ||
          (currentHour === cfg.hour && currentMinute >= cfg.minute);
        if (!timeReached) continue;

        if (cfg.report_type === 'weekly' && cfg.weekday !== currentWeekday) continue;

        const periodStart =
          cfg.report_type === 'daily'
            ? toDateStr(now)
            : toDateStr(getWeekStart(now));

        const periodEnd =
          cfg.report_type === 'daily'
            ? periodStart
            : toDateStr(getWeekEnd(now));

        if (!active()) return;
        const { data: existing, error: lookupError } = await supabase
          .from('work_reports')
          .select('id')
          .eq('user_id', currentMemberId)
          .eq('report_type', cfg.report_type)
          .eq('period_start', periodStart)
          .maybeSingle();
        if (!active()) return;
        if (lookupError || existing) continue;

        const customTemplate =
          cfg.template_key === 'custom' && cfg.custom_template
            ? (cfg.custom_template as string)
            : undefined;

        const { title, content } = generateReportContent({
          reportType: cfg.report_type as AutoReportType,
          tasks: allTasks,
          statuses,
          memberId: currentMemberId,
          customTemplate,
        });

        const { error: saveErr } = await supabase.from('work_reports').insert({
          user_id: currentMemberId,
          report_type: cfg.report_type,
          period_start: periodStart,
          period_end: periodEnd,
          title,
          content,
          is_edited: false,
          generated_at: now.toISOString(),
          updated_at: now.toISOString(),
        } as Record<string, unknown>);

        if (active() && !saveErr) {
          const reportLabel = cfg.report_type === 'daily' ? i18n.t('autoReport.dailyLabel') : i18n.t('autoReport.weeklyLabel');
          await supabase.from('notifications').insert({
            recipient_id: currentMemberId,
            sender_id: currentMemberId,
            type: 'system',
            task_id: '',
            content: `${reportLabel} - ${periodStart}`,
            is_read: false,
          } as Record<string, unknown>);
        }
      }
    };

    checkAutoReports().catch(err => console.error('[LIVO] auto-report check failed:', err));
  }, [currentMemberId, allTasks, statuses]);
}
