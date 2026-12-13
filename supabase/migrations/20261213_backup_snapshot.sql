-- A service-only, read-only snapshot of the team JSON export. No secrets or
-- object bytes. PostgREST's max-rows cap cannot truncate a scalar JSON result.
-- A STABLE function sees one MVCC snapshot across its inventory queries.
-- Pin each ordered page to its actual tuple versions, including updates that
-- leave both the primary keys and the row count unchanged.
CREATE OR REPLACE FUNCTION public.livo_backup_snapshot(
  p_table text DEFAULT NULL, p_page integer DEFAULT 0
) RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY INVOKER
SET search_path = pg_catalog
SET row_security = off
AS $$
DECLARE
  allowed CONSTANT text[] := ARRAY[
  'release_batches', 'release_commands', 'release_events', 'release_batch_projects',
  'release_batch_tasks', 'release_outbox', 'release_slack_links', 'release_publications',
  'approval_rules', 'approval_rule_steps', 'approval_requests', 'approval_actions',
  'approval_command_receipts', 'tasks', 'members', 'projects',
  'statuses', 'sprints', 'task_deadline_history', 'task_reminder_preferences',
  'task_work_events', 'task_work_receipts', 'product_lines', 'comments',
  'task_specs', 'task_checks', 'task_todos', 'status_logs',
  'task_deployments', 'member_manuals', 'notifications', 'backup_settings',
  'activity_logs', 'task_attachments', 'user_column_configs', 'profiles',
  'qa_issues', 'qa_commands', 'qa_events', 'qa_comments',
  'qa_attachments', 'qa_slack_links', 'qa_project_coordination', 'qa_coordination_commands',
  'sprint_task_history', 'sprint_command_receipts', 'tags', 'task_tags',
  'custom_fields', 'task_custom_field_values', 'task_dependencies', 'time_entries',
  'qa_uploads'
  ];
  page_size CONSTANT integer := 500;
  t text;
  ordering text;
  predicate text;
  command text;
  result jsonb;
  inventory jsonb := '{}'::jsonb;
  private_count bigint;
BEGIN
  IF p_page IS NULL OR p_page < 0 OR (p_table IS NOT NULL AND NOT (p_table = ANY(allowed))) THEN
    RAISE EXCEPTION 'Invalid backup page' USING ERRCODE = '22023';
  END IF;
  FOREACH t IN ARRAY allowed LOOP
    CONTINUE WHEN p_table IS NOT NULL AND p_table <> t;
    ordering := CASE
      WHEN t IN ('approval_command_receipts','task_work_receipts','sprint_command_receipts') THEN 'command_id'
      WHEN t = 'release_batch_projects' THEN 'batch_id, project_id'
      WHEN t = 'release_batch_tasks' THEN 'batch_id, task_id'
      WHEN t = 'release_publications' THEN 'batch_id'
      ELSE 'id'
    END;
    predicate := CASE WHEN left(t,3) = 'qa_' OR left(t,8) = 'release_' THEN ' WHERE workspace_id = ''default''' ELSE '' END;

    -- Key order partitions the inventory and the requested page identically.
    -- tableoid/ctid/xmin are opaque physical version markers, never exported.
    command := format($q$
      SELECT (row_number() OVER (ORDER BY %1$s)-1) AS pos,
             concat_ws(':', r.tableoid, r.ctid, r.xmin) AS marker,
             %2$s AS payload
      FROM public.%3$I AS r %4$s ORDER BY %1$s
    $q$, ordering, CASE WHEN p_table IS NULL THEN 'NULL::jsonb' ELSE 'r' END, t, predicate);
    IF p_table IS NULL THEN
      EXECUTE format($q$
        SELECT jsonb_build_object('count',coalesce(sum(n),0),'pages',coalesce(jsonb_agg(digest ORDER BY page),'[]'))
        FROM (
          SELECT pos / $1 AS page, count(*) AS n,
                 encode(sha256(convert_to(string_agg(marker,',' ORDER BY pos),'UTF8')),'hex') AS digest
          FROM (%s) entries GROUP BY pos / $1
        ) parts
      $q$,command) INTO result USING page_size;
      inventory := inventory || jsonb_build_object(t,result);
    ELSE
      EXECUTE format($q$
        SELECT jsonb_build_object(
          'digest',encode(sha256(convert_to(string_agg(marker,',' ORDER BY pos),'UTF8')),'hex'),
          'rows',jsonb_agg(to_jsonb(payload) - 'cleanup_token' - 'lease_owner' ORDER BY pos))
        FROM (%s LIMIT $1 OFFSET $2) entries
      $q$,command) INTO result USING page_size, p_page::bigint * page_size;
      RETURN result;
    END IF;
  END LOOP;
  SELECT count(*) INTO private_count FROM public.task_comment_uploads
    WHERE workspace_id = 'default' AND state <> 'aborted';
  RETURN jsonb_build_object('tables',inventory,'retainedMetadata',private_count,'pageSize',page_size);
END;
$$;
REVOKE ALL ON FUNCTION public.livo_backup_snapshot(text,integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.livo_backup_snapshot(text,integer) TO service_role;
