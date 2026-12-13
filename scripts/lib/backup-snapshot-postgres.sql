-- psql -X -v ON_ERROR_STOP=1 -f scripts/lib/backup-snapshot-postgres.sql
-- Only on a disposable, empty PostgreSQL 15 cluster. No production data.
\set ON_ERROR_STOP on
BEGIN;
CREATE ROLE anon;
CREATE ROLE authenticated;
CREATE ROLE service_role BYPASSRLS;
CREATE ROLE member IN ROLE authenticated;
CREATE ROLE admin IN ROLE authenticated;
CREATE ROLE super_admin IN ROLE authenticated;
CREATE TABLE public.tasks(id text PRIMARY KEY, title text NOT NULL);
CREATE TABLE public.comments(id text PRIMARY KEY, task_id text REFERENCES public.tasks);
CREATE TABLE public.task_attachments(id uuid PRIMARY KEY, task_id text REFERENCES public.tasks, storage_path text NOT NULL);
CREATE TABLE public.task_comment_uploads(id text PRIMARY KEY, workspace_id text NOT NULL, state text NOT NULL);
CREATE TABLE public.release_batch_projects(batch_id text, project_id text, PRIMARY KEY(batch_id,project_id));
CREATE TABLE public.release_batch_tasks(batch_id text, task_id text, PRIMARY KEY(batch_id,task_id));
CREATE TABLE public.release_publications(batch_id text PRIMARY KEY);
CREATE TABLE public.approval_command_receipts(command_id text PRIMARY KEY);
CREATE TABLE public.task_work_receipts(command_id text PRIMARY KEY);
CREATE TABLE public.sprint_command_receipts(command_id uuid PRIMARY KEY);
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'activity_logs','approval_actions','approval_requests','approval_rule_steps','approval_rules',
    'backup_settings','member_manuals','notifications','profiles','sprints','task_deadline_history',
    'task_deployments','task_reminder_preferences','task_work_events','time_entries','user_column_configs'
  ] LOOP
    EXECUTE format('CREATE TABLE public.%I(id uuid PRIMARY KEY)',t);
  END LOOP;
  FOREACH t IN ARRAY ARRAY[
    'custom_fields','members','product_lines','projects','status_logs','statuses','task_checks',
    'task_custom_field_values','task_dependencies','task_specs','release_batches','release_commands',
    'release_events','release_outbox','release_slack_links','sprint_task_history','tags','task_tags','task_todos'
  ] LOOP
    EXECUTE format('CREATE TABLE public.%I(id text PRIMARY KEY)',t);
  END LOOP;
  FOREACH t IN ARRAY ARRAY[
    'qa_attachments','qa_commands','qa_comments','qa_coordination_commands','qa_events','qa_issues',
    'qa_project_coordination','qa_slack_links','qa_uploads'
  ] LOOP
    EXECUTE format('CREATE TABLE public.%I(id text PRIMARY KEY, workspace_id text NOT NULL)',t);
  END LOOP;
END;
$$;
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'release_batch_projects','release_batch_tasks','release_publications','release_batches',
    'release_commands','release_events','release_outbox','release_slack_links'
  ] LOOP
    EXECUTE format('ALTER TABLE public.%I ADD COLUMN workspace_id text NOT NULL DEFAULT ''default''',t);
  END LOOP;
END;
$$;
ALTER TABLE public.qa_uploads ADD COLUMN cleanup_token text;
ALTER TABLE public.release_outbox ADD COLUMN lease_owner text;
ALTER TABLE public.tasks ENABLE ROW LEVEL SECURITY;
GRANT SELECT ON ALL TABLES IN SCHEMA public TO service_role;
INSERT INTO public.tasks SELECT lpad(n::text,5,'0'),'example' FROM generate_series(1,10000) n;
INSERT INTO public.comments SELECT 'comment-' || n, lpad(n::text,5,'0') FROM generate_series(1,2501) n;
INSERT INTO public.task_attachments VALUES(gen_random_uuid(),'10000','private/example.txt');
INSERT INTO public.release_batch_projects(batch_id,project_id) SELECT 'batch', lpad(n::text,5,'0') FROM generate_series(1,1001) n;
INSERT INTO public.release_batch_projects VALUES ('other-batch','foreign-project','foreign');
INSERT INTO public.qa_uploads VALUES ('qa-upload','default','temporary');
INSERT INTO public.release_outbox VALUES ('notice','default','temporary');
INSERT INTO public.qa_issues VALUES ('own','default'), ('other','foreign');
INSERT INTO public.task_comment_uploads VALUES ('own','default','ready'), ('aborted','default','aborted'), ('other','foreign','ready');
\ir ../../supabase/migrations/20261213_backup_snapshot.sql
\ir ../../supabase/migrations/20261213_backup_snapshot.sql
DO $$
DECLARE r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon','member','admin','super_admin'] LOOP
    IF has_function_privilege(r,'public.livo_backup_snapshot(text,integer)','EXECUTE') THEN
      RAISE EXCEPTION 'unexpected execution grant for %', r;
    END IF;
  END LOOP;
END;
$$;
SET LOCAL ROLE service_role;
CREATE TEMP TABLE inventory AS SELECT public.livo_backup_snapshot() AS info;
DO $$
DECLARE
  snap jsonb := (SELECT info FROM inventory);
  item jsonb;
  page integer;
  actual integer;
  t text;
  expected integer;
BEGIN
  ASSERT (snap->>'retainedMetadata')::int = 1;
  ASSERT (snap->'tables'->'tasks'->>'count')::int = 10000;
  ASSERT (snap->'tables'->'comments'->>'count')::int = 2501;
  ASSERT (snap->'tables'->'release_batch_projects'->>'count')::int = 1001;
  ASSERT public.livo_backup_snapshot('qa_issues',0)->'rows' = '[{"id":"own","workspace_id":"default"}]'::jsonb;
  ASSERT NOT (public.livo_backup_snapshot('qa_uploads',0)->'rows'->0 ? 'cleanup_token');
  ASSERT NOT (public.livo_backup_snapshot('release_outbox',0)->'rows'->0 ? 'lease_owner');
  FOR t IN SELECT jsonb_object_keys(snap->'tables') LOOP
    expected := (snap->'tables'->t->>'count')::int;
    actual := 0;
    FOR page IN 0..jsonb_array_length(snap->'tables'->t->'pages')-1 LOOP
      item := public.livo_backup_snapshot(t,page);
      ASSERT item->>'digest' = snap->'tables'->t->'pages'->>page;
      actual := actual + jsonb_array_length(item->'rows');
    END LOOP;
    ASSERT actual = expected;
  END LOOP;
  BEGIN
    PERFORM public.livo_backup_snapshot('task_comment_uploads',0);
    RAISE EXCEPTION 'private table should have been rejected';
  EXCEPTION WHEN invalid_parameter_value THEN NULL;
  END;
END;
$$;
RESET ROLE;
-- Keep the primary key and row count unchanged. The saved digest must fail.
UPDATE public.tasks SET title='changed' WHERE id='10000';
SET LOCAL ROLE service_role;
DO $$
BEGIN
  ASSERT public.livo_backup_snapshot('tasks',19)->>'digest' <>
    (SELECT info->'tables'->'tasks'->'pages'->>19 FROM inventory);
END;
$$;
ROLLBACK;
\echo 'snapshot regression passed'
