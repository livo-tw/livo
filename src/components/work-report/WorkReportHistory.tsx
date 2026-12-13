import { useEffect, useState } from 'react';
import { supabase } from '@/integrations/supabase/client';
import { fromTable } from '@/lib/supabaseQuery';
import { format, parseISO } from 'date-fns';
import { Clock } from 'lucide-react';
import { ReportType, getTabLabels } from './types';
import { useTranslation } from 'react-i18next';

interface WorkReportHistoryProps {
  reportType: ReportType;
  memberId: string;
  onSelect: (periodStart: string) => void;
}

type Header = { id: string; title: string; period_start: string; is_edited: boolean; updated_at: string };
const size = 20;

async function fetchPage(memberId: string, reportType: ReportType, page: number) {
  const start = page * size;
  const rows: Header[] = [];
  let total: number | undefined;
  do {
    const { data, error, count } = await fromTable(supabase, 'work_reports')
      .select('id,title,period_start,is_edited,updated_at', { count: 'exact' })
      .eq('user_id', memberId).eq('report_type', reportType)
      .order('period_start', { ascending: false }).order('id')
      .range(start + rows.length, start + size - 1);
    if (error || !Array.isArray(data) || !Number.isSafeInteger(count) || count < 0 ||
      (total !== undefined && count !== total) || (!data.length && start + rows.length < count)) {
      throw new Error('Incomplete report history');
    }
    total = count as number;
    rows.push(...data);
  } while (rows.length < size && start + rows.length < total);
  if (new Set(rows.map(row => row.id)).size !== rows.length || rows.length !== Math.min(size, Math.max(0, total - start))) {
    throw new Error('Report history changed during read');
  }
  return { rows, total };
}

const WorkReportHistory = ({ reportType, memberId, onSelect }: WorkReportHistoryProps) => {
  const { t } = useTranslation();
  const tabLabels = getTabLabels();
  const [page, setPage] = useState(0);
  const [retry, setRetry] = useState(0);
  const [read, setRead] = useState<{ key: string; result: Awaited<ReturnType<typeof fetchPage>> | null }>();
  const key = JSON.stringify([memberId, reportType, page, retry]);
  useEffect(() => { setPage(0); }, [memberId, reportType]);
  useEffect(() => {
    if (!memberId) return;
    let active = true;
    void fetchPage(memberId, reportType, page).then(result => {
      if (!active) return;
      if (page && page * size >= result.total) setPage(0);
      else setRead({ key, result });
    }).catch(() => { if (active) setRead({ key, result: null }); });
    return () => { active = false; };
  }, [key, page, memberId, reportType]);
  if (read?.key !== key) return <p role="status">{t('common.loading')}</p>;
  if (!read.result) return <p role="alert">{t('common.loadFailed')} <button className="underline" type="button" onClick={() => setRetry(n => n + 1)}>{t('common.retry')}</button></p>;
  const { rows: history, total } = read.result;
  const pages = Math.ceil(total / size);
  return (
    <div className="bg-card border border-border rounded-xl overflow-hidden">
      <div className="px-4 py-3 border-b border-border">
        <h3 className="text-sm font-semibold text-foreground">
          {t('workReport.historyTitle', { type: tabLabels[reportType] })}
        </h3>
      </div>
      <div className="divide-y divide-border max-h-80 overflow-y-auto">
        {history.length === 0 ? (
          <div className="px-4 py-6 text-center text-sm text-muted-foreground">{t('workReport.noHistory')}</div>
        ) : (
          history.map(r => (
            <button
              key={r.id}
              onClick={() => onSelect(r.period_start)}
              className="w-full text-left px-4 py-3 hover:bg-accent transition-colors"
            >
              <div className="flex items-center justify-between">
                <span className="text-sm font-medium text-foreground">{r.title}</span>
                {r.is_edited && (
                  <span className="text-[10px] px-1.5 py-0.5 rounded-full bg-amber-100 text-amber-700 dark:bg-amber-900/30 dark:text-amber-400">
                    {t('workReport.editedBadge')}
                  </span>
                )}
              </div>
              <div className="text-xs text-muted-foreground mt-0.5 flex items-center gap-1">
                <Clock size={10} />
                {format(parseISO(r.updated_at), 'yyyy/MM/dd HH:mm')}
              </div>
            </button>
          ))
        )}
      </div>
      {pages > 1 && <div className="flex items-center justify-center gap-3 border-t border-border text-sm">
        <button type="button" disabled={!page} className="min-h-11 disabled:opacity-50" onClick={() => setPage(page - 1)}>{t('qa.previous')}</button>
        <span>{page + 1} / <button type="button" className="min-h-11 px-1 underline" disabled={page + 1 === pages} onClick={() => setPage(pages - 1)}>{pages}</button> · {total}</span>
        <button type="button" disabled={page + 1 === pages} className="min-h-11 disabled:opacity-50" onClick={() => setPage(page + 1)}>{t('qa.next')}</button>
      </div>}
    </div>
  );
};

export default WorkReportHistory;
