-- Deleting a project: with everything in it and in one transaction, or not at all.
--
-- The app used to send one request for each kind of data and the project last. When the database
-- then refused the project (it still had pages, or had been released), the tasks were gone already.
-- Now one function answers what stands in the way and, once the person has confirmed how many tasks
-- and bugs go with it, deletes. Without these numbers it changes nothing. The cloud counterpart is
-- worker/src/projectDelete.ts.
--
-- The stored files of the tasks stay on the server's disk, as they do when a single task is deleted.
-- So do those of the bugs, in a private bucket whose every read asks for the row first.

-- Deleting a task looks for its rows in each of these tables.
CREATE INDEX IF NOT EXISTS idx_tasks_project_id ON public.tasks(project_id);
CREATE INDEX IF NOT EXISTS idx_comments_task_id ON public.comments(task_id);
CREATE INDEX IF NOT EXISTS idx_task_checks_task_id ON public.task_checks(task_id);
CREATE INDEX IF NOT EXISTS idx_task_todos_task_id ON public.task_todos(task_id);
CREATE INDEX IF NOT EXISTS idx_task_deployments_task_id ON public.task_deployments(task_id);
CREATE INDEX IF NOT EXISTS idx_status_logs_task_id ON public.status_logs(task_id);
CREATE INDEX IF NOT EXISTS idx_task_work_events_task_id ON public.task_work_events(task_id);
CREATE INDEX IF NOT EXISTS idx_task_work_receipts_task_id ON public.task_work_receipts(task_id);
CREATE INDEX IF NOT EXISTS idx_task_comment_uploads_comment_id ON public.task_comment_uploads(comment_id);
CREATE INDEX IF NOT EXISTS idx_external_action_logs_target_task_id ON public.external_action_logs(target_task_id);
CREATE INDEX IF NOT EXISTS idx_release_batch_tasks_task_id ON public.release_batch_tasks(task_id);
CREATE INDEX IF NOT EXISTS idx_approval_requests_rule_id ON public.approval_requests(rule_id);

CREATE INDEX IF NOT EXISTS idx_qa_attachments_comment_id ON public.qa_attachments(comment_id);
CREATE INDEX IF NOT EXISTS idx_qa_attachments_event_id ON public.qa_attachments(event_id);

-- Of the pages that the caller cannot see, only how many there are.
CREATE OR REPLACE FUNCTION public.livo_project_delete_look(p_project_id text)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public AS $$
  SELECT jsonb_build_object(
    'deleted',false,
    'missing',NOT EXISTS(SELECT 1 FROM public.projects WHERE id=p_project_id),
    'tasks',(SELECT count(*) FROM public.tasks WHERE project_id=p_project_id),
    -- Also the closed ones. They have no other place: a bug without its project is in no list.
    'bugs',(SELECT count(*) FROM public.qa_issues WHERE project_id=p_project_id),
    'pages',(SELECT count(*) FROM public.kb_pages WHERE project_id=p_project_id),
    'hidden_pages',(SELECT count(*) FROM public.kb_pages k WHERE k.project_id=p_project_id AND public.kb_has_permission(k.id,'view') IS NOT TRUE),
    'releases',(SELECT count(*) FROM (SELECT batch_id FROM public.release_batch_projects WHERE project_id=p_project_id
      UNION SELECT r.batch_id FROM public.release_batch_tasks r JOIN public.tasks t ON t.id=r.task_id WHERE t.project_id=p_project_id) b),
    'approvals',(SELECT count(*) FROM public.tasks t WHERE t.project_id=p_project_id AND (t.current_approval_id IS NOT NULL OR t.approval_status='pending_approval'
      OR EXISTS(SELECT 1 FROM public.approval_requests r WHERE r.task_id=t.id AND r.status='pending'))),
    'moved_approvals',(SELECT count(DISTINCT r.task_id) FROM public.approval_requests r JOIN public.approval_rules a ON a.id=r.rule_id
      JOIN public.tasks t ON t.id=r.task_id WHERE a.project_id=p_project_id AND t.project_id<>p_project_id),
    'too_large',false);
$$;

CREATE OR REPLACE FUNCTION public.livo_project_delete(
  p_project_id text, p_expected_tasks integer DEFAULT NULL, p_expected_bugs integer DEFAULT NULL, p_detail text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE actor text; found_now jsonb; project public.projects%ROWTYPE; bugs text[];
BEGIN
  SELECT id INTO actor FROM public.members WHERE auth_id=auth.uid() AND is_active AND role::text='super_admin';
  IF actor IS NULL THEN RAISE EXCEPTION 'project_delete_forbidden' USING ERRCODE='42501'; END IF;
  IF COALESCE(p_project_id,'')='' OR p_expected_tasks<0 OR p_expected_bugs<0 OR length(p_detail)>1000
    OR (p_expected_tasks IS NULL)<>(p_expected_bugs IS NULL) THEN RAISE EXCEPTION 'project_delete_invalid' USING ERRCODE='22023'; END IF;
  IF p_expected_tasks IS NULL THEN RETURN public.livo_project_delete_look(p_project_id); END IF;

  -- In the order the other commands take them. Nobody adds a bug, an approval, a release or a task
  -- to the project between the look and the deletion.
  PERFORM pg_advisory_xact_lock(hashtext('livo-qa-feature'));
  PERFORM pg_advisory_xact_lock(hashtext('livo-approval-feature'));
  PERFORM pg_advisory_xact_lock(hashtext('livo-task-planning-import'));
  PERFORM pg_advisory_xact_lock(hashtext('livo-task-work-graph'));
  PERFORM 1 FROM public.members WHERE id=actor AND is_active AND role::text='super_admin' FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'project_delete_forbidden' USING ERRCODE='42501'; END IF;
  SELECT * INTO project FROM public.projects WHERE id=p_project_id FOR UPDATE;
  found_now:=public.livo_project_delete_look(p_project_id);
  IF (found_now->>'missing')::boolean OR (found_now->>'tasks')::integer<>p_expected_tasks OR (found_now->>'bugs')::integer<>p_expected_bugs
    OR (found_now->>'pages')::integer>0 OR (found_now->>'releases')::integer>0 OR (found_now->>'approvals')::integer>0
    OR (found_now->>'moved_approvals')::integer>0 THEN RETURN found_now; END IF;

  -- Bugs like livo_qa_delete, with everything that hangs on them first.
  SELECT array_agg(id) INTO bugs FROM public.qa_issues WHERE project_id=p_project_id;
  IF bugs IS NOT NULL THEN
    DELETE FROM public.qa_slack_links WHERE issue_id=ANY(bugs);
    DELETE FROM public.qa_attachments WHERE issue_id=ANY(bugs);
    DELETE FROM public.qa_uploads WHERE issue_id=ANY(bugs);
    DELETE FROM public.qa_comments WHERE issue_id=ANY(bugs);
    DELETE FROM public.qa_events WHERE issue_id=ANY(bugs);
    DELETE FROM public.qa_commands WHERE issue_id=ANY(bugs);
    DELETE FROM public.notifications WHERE type='qa_update' AND public.livo_qa_notification_issue(content)=ANY(bugs);
    DELETE FROM public.qa_issues WHERE id=ANY(bugs);
  END IF;
  -- Subtasks first: a parent that goes before them would change every one of them once more.
  -- The tasks before the project: a rule for approvals stays as long as a request used it.
  DELETE FROM public.tasks WHERE project_id=p_project_id AND parent_task_id IS NOT NULL;
  DELETE FROM public.tasks WHERE project_id=p_project_id;
  DELETE FROM public.qa_project_coordination WHERE id=p_project_id;
  DELETE FROM public.qa_coordination_commands WHERE project_id=p_project_id;
  INSERT INTO public.activity_logs(user_id,action,target_type,detail)
    VALUES(actor,'delete_project','project',COALESCE(p_detail,project.name||' ('||project.key||')'));
  DELETE FROM public.projects WHERE id=p_project_id;
  RETURN found_now||'{"deleted":true}'::jsonb;
END;
$$;

REVOKE ALL ON FUNCTION public.livo_project_delete_look(text) FROM PUBLIC,anon,authenticated;
REVOKE ALL ON FUNCTION public.livo_project_delete(text,integer,integer,text) FROM PUBLIC,anon;
GRANT EXECUTE ON FUNCTION public.livo_project_delete(text,integer,integer,text) TO authenticated;
NOTIFY pgrst, 'reload schema';
