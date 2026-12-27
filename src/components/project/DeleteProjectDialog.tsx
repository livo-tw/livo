import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Loader2 } from 'lucide-react';
import { toast } from 'sonner';
import { AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { deleteProject, isProjectName, lookIntoProject, projectBlocked, type ProjectContents, type ProjectDeleteFailure } from '@/lib/projectDelete';
import { useTaskContext } from '@/context/TaskContext';
import type { Project, Task } from '@/types';

export type ProjectPlace = 'knowledge-base' | 'approvals' | 'releases';

interface Props {
  project: Project;
  /** The pages that are switched on. Without one there is nowhere to send the person. */
  places: ProjectPlace[];
  onOpen: (place: ProjectPlace) => void;
  onOpenTask: (task: Task) => void;
  onDeleted: (projectId: string) => void;
  onClose: () => void;
}

const link = 'mt-1 block min-h-6 max-w-full break-words text-left text-primary underline underline-offset-2 [@media(pointer:coarse)]:min-h-11';

/**
 * Says what goes with the project before anything is deleted, or what stands in the way and where
 * to deal with it. The numbers come from the server: this page may not know every task or page.
 */
export default function DeleteProjectDialog({ project, places, onOpen, onOpenTask, onDeleted, onClose }: Props) {
  const { t } = useTranslation();
  const { allTasks } = useTaskContext();
  const [found, setFound] = useState<ProjectContents | null>(null);
  const [notice, setNotice] = useState<ProjectDeleteFailure | 'changed' | 'unread' | null>(null);
  const [said, setSaid] = useState<string>();
  const [typed, setTyped] = useState('');
  const [busy, setBusy] = useState(false);
  const inputId = useId();
  const open = useRef(true);
  useEffect(() => { open.current = true; return () => { open.current = false; }; }, []);

  const gone = useCallback((deleted: boolean) => {
    toast.success(t(deleted ? 'project.deleted' : 'projectDelete.missing'));
    onDeleted(project.id);
  }, [onDeleted, project.id, t]);
  const look = useCallback(async () => {
    setFound(null); setNotice(null); setSaid(undefined);
    const result = await lookIntoProject(project.id);
    if (!open.current) return;
    if (result.found?.missing) gone(false);
    else if (result.found) setFound(result.found);
    else { setNotice(result.failure === 'forbidden' ? 'forbidden' : 'unread'); setSaid(result.said); }
  }, [gone, project.id]);
  // Opening the window asks once; the callbacks of the parent may change while it is open.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { void look(); }, [project.id]);

  const blocked = !!found && projectBlocked(found);
  const full = !!found && found.tasks + found.bugs > 0;
  const ready = !!found && !blocked && (!full || isProjectName(typed, project.name));
  const submit = async () => {
    if (!found || !ready || busy) return;
    setBusy(true); setNotice(null); setSaid(undefined);
    const result = await deleteProject(project.id, found, t('projectDelete.activity', { name: project.name, key: project.key, tasks: found.tasks, bugs: found.bugs }));
    if (!open.current) return;
    setBusy(false);
    if (result.found?.deleted || result.found?.missing) return gone(result.found.deleted);
    setTyped('');
    if (result.found) { setFound(result.found); setNotice('changed'); }
    else { setNotice(result.failure); setSaid(result.said); }
  };

  const obstacles: { id: string; text: string; place?: ProjectPlace; link?: string }[] = !found ? [] : [
    ...(found.pages > found.hidden_pages ? [{ id: 'pages', text: t('projectDelete.pages', { count: found.pages - found.hidden_pages }), place: 'knowledge-base' as const, link: t('projectDelete.openPages') }] : []),
    ...(found.hidden_pages ? [{ id: 'hidden', text: t(found.pages > found.hidden_pages ? 'projectDelete.morePagesHidden' : 'projectDelete.pagesHidden', { count: found.hidden_pages }) }] : []),
    ...(found.approvals ? [{ id: 'approvals', text: t('projectDelete.approvals', { count: found.approvals }), place: 'approvals' as const, link: t('projectDelete.openApprovals') }] : []),
    ...(found.releases ? [{ id: 'releases', text: t('projectDelete.releases', { count: found.releases }), place: 'releases' as const, link: t('projectDelete.openReleases') }] : []),
    ...(found.moved_approvals ? [{ id: 'moved', text: t('projectDelete.movedApprovals', { count: found.moved_approvals }) }] : []),
    ...(found.too_large ? [{ id: 'large', text: t('projectDelete.tooLarge') }] : []),
  ];
  const never = !!found && !!(found.releases || found.moved_approvals);
  // The approvals page lists only what this person can decide, so the first few open here.
  const waiting = found?.approvals ? allTasks.filter(task => task.projectId === project.id && (task.approvalStatus === 'pending_approval' || !!task.currentApprovalId)).slice(0, 5) : [];

  return <AlertDialog open onOpenChange={next => { if (!next && !busy) onClose(); }}>
    <AlertDialogContent onEscapeKeyDown={event => { if (busy) event.preventDefault(); }}>
      <AlertDialogHeader>
        <AlertDialogTitle className="break-words">{t(!blocked ? 'projectDelete.title' : never ? 'projectDelete.neverTitle' : 'projectDelete.blockedTitle', { name: project.name })}</AlertDialogTitle>
        <AlertDialogDescription asChild>
          <div className="space-y-3 text-sm text-muted-foreground">
            {!found && !notice && <p role="status" className="flex items-center gap-2"><Loader2 size={14} className="animate-spin" aria-hidden="true" />{t('projectDelete.looking')}</p>}
            {blocked && <>
              <p>{t(never ? 'projectDelete.blockedForGood' : 'projectDelete.blocked')}</p>
              <ul className="space-y-2">{obstacles.map(item => <li key={item.id} className="rounded-md border border-border bg-muted/40 px-3 py-2 text-foreground">
                {item.text}
                {item.id === 'approvals' && waiting.map(task => <button key={task.id} type="button" className={link} onClick={() => onOpenTask(task)}>{task.taskKey} {task.title}</button>)}
                {item.place && places.includes(item.place) && <button type="button" className={link} onClick={() => onOpen(item.place!)}>{item.link}</button>}
              </li>)}</ul>
              {never && <p>{t('projectDelete.rename')}</p>}
            </>}
            {found && !blocked && <>
              {full ? <>
                <p>{t('projectDelete.takes')}</p>
                <ul className="list-disc space-y-1 pl-5 text-foreground">
                  {!!found.tasks && <li>{t('projectDelete.tasks', { count: found.tasks })}</li>}
                  {!!found.bugs && <li>{t('projectDelete.bugs', { count: found.bugs })}</li>}
                  <li>{t('projectDelete.contents')}</li>
                </ul>
              </> : <p>{t('projectDelete.empty')}</p>}
              <p className="font-medium text-destructive">{t('projectDelete.permanent')}</p>
            </>}
            {notice && <p role="alert" className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-foreground">{said ?? t(`projectDelete.notice.${notice}`)}</p>}
          </div>
        </AlertDialogDescription>
      </AlertDialogHeader>
      <form className="contents" onSubmit={event => { event.preventDefault(); void submit(); }}>
        {full && !blocked && notice !== 'unknown' && notice !== 'forbidden' && <div className="space-y-1.5">
          <label htmlFor={inputId} className="block break-words text-sm">{t('projectDelete.type', { name: project.name })}</label>
          <Input id={inputId} value={typed} disabled={busy} autoComplete="off" onChange={event => setTyped(event.target.value)} />
        </div>}
        <AlertDialogFooter>
          <AlertDialogCancel type="button" disabled={busy}>{t(blocked ? 'common.close' : 'common.cancel')}</AlertDialogCancel>
          {(notice === 'unread' || notice === 'unknown') && <Button type="button" onClick={() => void look()}>{t('common.retry')}</Button>}
          {found && !blocked && notice !== 'unknown' && notice !== 'forbidden' && <Button type="submit" variant="destructive" disabled={!ready || busy}>
            {busy && <Loader2 size={14} className="mr-2 animate-spin" aria-hidden="true" />}{t(busy ? 'projectDelete.deleting' : 'projectDelete.confirm')}
          </Button>}
        </AlertDialogFooter>
      </form>
    </AlertDialogContent>
  </AlertDialog>;
}
