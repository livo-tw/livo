import { Bell } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { useQa } from '@/hooks/useQa';
import type { QaExternalInbox, QaExternalNotification } from '@/lib/qa/notifications';
import { qaButton } from './QaFields';

const INBOX_POLL_MS = 30_000;

export default function ExternalQaNotifications({ onOpenIssue }: { onOpenIssue: (id: string) => boolean }) {
  const { t } = useTranslation();
  const { client } = useQa();
  const [open, setOpen] = useState(false);
  const [pages, setPages] = useState([0]);
  const offset = pages[pages.length - 1];
  const currentOffset = useRef(offset);
  currentOffset.current = offset;
  const [inbox, setInbox] = useState<{ offset: number; data: QaExternalInbox }>();
  const [failed, setFailed] = useState(false);
  const read = useRef<AbortController>();
  const marks = useRef(new Set<AbortController>());

  const refresh = useCallback(async () => {
    read.current?.abort();
    const request = new AbortController();
    read.current = request;
    const page = currentOffset.current;
    setFailed(false);
    try {
      const data = await client.externalNotifications(page, request.signal);
      if (!request.signal.aborted) setInbox({ offset: page, data });
    } catch {
      if (!request.signal.aborted) { setInbox(undefined); setFailed(true); }
    }
  }, [client]);

  useEffect(() => { void refresh(); }, [offset, refresh]);
  useEffect(() => {
    const visibleRefresh = () => { if (!document.hidden) void refresh(); };
    const requests = marks.current;
    const timer = window.setInterval(visibleRefresh, INBOX_POLL_MS);
    window.addEventListener('focus', visibleRefresh);
    document.addEventListener('visibilitychange', visibleRefresh);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('focus', visibleRefresh);
      document.removeEventListener('visibilitychange', visibleRefresh);
      read.current?.abort();
      for (const request of requests) request.abort();
    };
  }, [refresh]);

  const clickNotification = (notice: QaExternalNotification) => {
    if (!onOpenIssue(notice.issueId)) return;
    setOpen(false);
    if (notice.isRead) return;
    const request = new AbortController();
    marks.current.add(request);
    void client.markExternalNotificationRead(notice.id, request.signal)
      .catch(() => { if (!request.signal.aborted) toast.error(t('error.operationFailed')); })
      .finally(() => {
        marks.current.delete(request);
        if (!request.signal.aborted) void refresh();
      });
  };
  const unreadCount = inbox?.data.unreadCount ?? 0;
  const page = inbox?.offset === offset ? inbox.data : undefined;
  const label = unreadCount > 0 ? t('notification.unreadCount', { count: unreadCount }) : t('notification.panelTitle');

  return <Popover open={open} onOpenChange={next => {
    setOpen(next);
    if (!next) return;
    // Open from a fresh authorized snapshot, including after a project's grants change.
    setInbox(undefined);
    if (offset === 0) void refresh();
    else setPages([0]);
  }}>
    <PopoverTrigger asChild>
      <button type="button" title={label} aria-label={label} className={`${qaButton} relative h-11 w-11 p-0 sm:h-9 sm:w-9`}>
        <Bell size={18} aria-hidden="true" />
        {unreadCount > 0 && <span aria-hidden="true" className="absolute -right-1 -top-1 rounded-full bg-primary px-1 text-[10px] leading-4 text-primary-foreground">
          {unreadCount > 99 ? '99+' : unreadCount}
        </span>}
      </button>
    </PopoverTrigger>
    <PopoverContent align="end" aria-label={t('notification.panelTitle')} className="w-80 p-0">
      <h2 className="border-b border-border px-4 py-3 text-sm font-semibold">{t('notification.panelTitle')}</h2>
      {failed ? <div className="px-4 py-3 text-sm"><p role="alert">{t('notification.loadFailed')}</p>
        <button type="button" className={`${qaButton} mt-2`} onClick={() => void refresh()}>{t('qa.retry')}</button>
      </div> : !page ? <p role="status" className="px-4 py-4 text-sm text-muted-foreground">{t('qa.loading')}</p>
        : page.notifications.length === 0 ? <p className="px-4 py-4 text-sm text-muted-foreground">{t('notification.emptyTitle')}</p>
        : <ul className="max-h-[min(23rem,calc(100dvh-11rem))] divide-y divide-border overflow-y-auto">
          {page.notifications.map(notice => <li key={notice.id}>
            <button type="button" onClick={() => clickNotification(notice)}
              className={`block min-h-14 w-full space-y-0.5 break-words px-4 py-3 text-left text-sm hover:bg-accent ${notice.isRead ? '' : 'bg-primary/5'}`}>
              <span className={notice.isRead ? 'block' : 'block font-semibold'}>{notice.title}</span>
              <span className="block text-xs text-muted-foreground">{t(`qa.externalNotice.${notice.event}`, { defaultValue: t('qa.notify.update') })}
                {notice.environments?.length ? ` · ${notice.environments.join('、')}` : ''}</span>
              <time className="block text-xs text-muted-foreground" dateTime={notice.createdAt}>{new Date(notice.createdAt).toLocaleString()}</time>
            </button>
          </li>)}
        </ul>}
      {page && (offset > 0 || page.hasMore) && <div className="flex justify-between gap-2 border-t border-border p-2">
        <button type="button" className={qaButton} disabled={offset === 0} onClick={() => setPages(previous => previous.slice(0, -1))}>{t('qa.previous')}</button>
        <button type="button" className={qaButton} disabled={!page.hasMore || !page.notifications.length}
          onClick={() => setPages(previous => [...previous, offset + page.notifications.length])}>{t('qa.next')}</button>
      </div>}
    </PopoverContent>
  </Popover>;
}
