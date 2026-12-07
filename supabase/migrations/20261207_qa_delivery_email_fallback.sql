-- ISSUE notifications preferentially use Slack and select the configured
-- workspace Email transport only when Slack cannot deliver.
CREATE TABLE IF NOT EXISTS public.qa_email_fallback_receipts (
  event_key text NOT NULL,
  recipient_kind text NOT NULL CHECK (recipient_kind IN ('internal','external_qa')),
  recipient_id text NOT NULL,
  request_id bigint,
  queued_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (event_key,recipient_kind,recipient_id)
);
ALTER TABLE public.qa_email_fallback_receipts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.qa_email_fallback_receipts FROM PUBLIC,anon,authenticated;
GRANT SELECT ON TABLE public.qa_email_fallback_receipts TO service_role;

CREATE OR REPLACE FUNCTION public.livo_qa_has_slack_destination(p_config jsonb,p_member_id text)
RETURNS boolean LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE binding_count integer; trusted_count integer;
BEGIN
  IF NOT public.livo_slack_enabled() OR NOT public.livo_slack_dm_allowed(p_config,p_member_id)
    OR COALESCE(p_config->>'teamId','') !~ '^T[A-Z0-9]+$' THEN RETURN false; END IF;
  SELECT count(*), count(*) FILTER (WHERE b.platform_user_id ~ '^U[A-Z0-9]+$'
      AND public.livo_slack_binding_identity_trusted(b.id::text,p_member_id))
    INTO binding_count,trusted_count FROM public.external_account_bindings b
    WHERE b.member_id=p_member_id AND b.platform='slack' AND b.platform_team_id=p_config->>'teamId'
      AND b.is_verified IS TRUE AND b.verified_by IN ('email','admin');
  RETURN binding_count=1 AND trusted_count=1;
END;
$$;
REVOKE ALL ON FUNCTION public.livo_qa_has_slack_destination(jsonb,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.livo_qa_has_slack_destination(jsonb,text) TO service_role;

-- Email contains no title, author, description, comment, attachment or QA
-- result. The link opens the current issue behind normal app authorization.
-- A receipt records acceptance by pg_net, not acceptance by Resend.
CREATE OR REPLACE FUNCTION public.livo_qa_queue_fallback_email(p_event_key text,p_issue_id text,p_recipient_kind text,
  p_recipient_id text,p_app_base text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE to_email text; api_key text; from_address text; html text;
  external_notice uuid; queued_request bigint;
BEGIN
  IF NOT public.livo_qa_enabled() OR current_setting('livo.slack_silent',true)='true'
    OR p_event_key IS NULL OR length(p_event_key)>500 OR NOT EXISTS(
      SELECT 1 FROM public.qa_issues q JOIN public.projects p ON p.id=q.project_id AND NOT p.is_archived
      WHERE q.workspace_id='default' AND q.id=p_issue_id
    ) THEN RETURN false; END IF;

  IF p_recipient_kind='internal' THEN
    SELECT u.email INTO to_email FROM public.members m JOIN auth.users u ON u.id=m.auth_id
    WHERE m.id=p_recipient_id AND m.is_active AND m.email_identity_verified IS TRUE
      AND u.email_confirmed_at IS NOT NULL AND (u.banned_until IS NULL OR u.banned_until<=clock_timestamp())
      AND lower(btrim(m.email))=lower(btrim(u.email)) AND public.livo_qa_live_actor(u.id)=m.id
      AND NOT EXISTS(SELECT 1 FROM public.user_notification_preferences pref
        WHERE pref.user_id=m.id AND pref.email_notify_enabled IS FALSE);
  ELSIF p_recipient_kind='external_qa' AND p_event_key ~ '^qa-external-inbox:[a-fA-F0-9-]{36}$' THEN
    external_notice:=substring(p_event_key FROM length('qa-external-inbox:')+1)::uuid;
    IF NOT EXISTS(SELECT 1 FROM public.qa_external_notifications n
      WHERE n.id=external_notice AND n.account_id=p_recipient_id AND n.issue_id=p_issue_id) THEN RETURN false; END IF;
    to_email:=public.livo_qa_external_inbox_email_target(external_notice,p_recipient_id);
  ELSE
    RETURN false;
  END IF;
  IF to_email IS NULL OR length(to_email)>254 OR to_email !~ '^[^@[:space:]]+@[^@[:space:]]+$' THEN RETURN false; END IF;

  SELECT c.api_key,c.from_address INTO api_key,from_address FROM public.email_config c WHERE c.id='singleton';
  IF NULLIF(btrim(api_key),'') IS NULL OR NULLIF(btrim(from_address),'') IS NULL THEN RETURN false; END IF;

  INSERT INTO public.qa_email_fallback_receipts(event_key,recipient_kind,recipient_id)
    VALUES(p_event_key,p_recipient_kind,p_recipient_id) ON CONFLICT DO NOTHING;
  IF NOT FOUND THEN RETURN true; END IF;

  html:='<p>您有一則新的 ISSUE 通知。請登入 LIVO 查看。</p>';
  IF p_app_base ~ '^https?://[A-Za-z0-9.-]+(:[0-9]{1,5})?(/[A-Za-z0-9._~/-]*)?$'
    AND p_issue_id ~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,199}$' THEN
    html:=html||'<p><a href="'||rtrim(p_app_base,'/')||'/?qa='||p_issue_id||'">開啟 LIVO</a></p>';
  END IF;
  queued_request:=net.http_post(
    url:='https://api.resend.com/emails',
    headers:=jsonb_build_object('Authorization','Bearer '||api_key,'Content-Type','application/json',
      'Idempotency-Key','livo-qa-fallback-'||md5(jsonb_build_array(p_event_key,p_recipient_kind,p_recipient_id)::text)),
    body:=jsonb_build_object('from',from_address,'to',jsonb_build_array(to_email),'subject','LIVO ISSUE 通知','html',html)
  );
  IF queued_request IS NULL THEN RAISE EXCEPTION 'qa_email_queue_unconfirmed'; END IF;
  UPDATE public.qa_email_fallback_receipts SET request_id=queued_request
    WHERE event_key=p_event_key AND recipient_kind=p_recipient_kind AND recipient_id=p_recipient_id;
  RETURN true;
EXCEPTION WHEN OTHERS THEN
  -- An error rolls back both the pg_net enqueue and its receipt. QA writes
  -- have already entered the surrounding transaction and must still commit.
  RETURN false;
END;
$$;
REVOKE ALL ON FUNCTION public.livo_qa_queue_fallback_email(text,text,text,text,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.livo_qa_queue_fallback_email(text,text,text,text,text) TO service_role;

-- Copy the outcome of a definitive Slack failure and the Email enqueue under
-- the same owned lease. The edge sender never invokes this for uncertain posts,
-- inaccessible Issue records, revoked responsibility or a retry in flight.
CREATE OR REPLACE FUNCTION public.livo_qa_finish_email_fallback(p_id bigint,p_owner uuid,
  p_app_base text,p_status text,p_error text)
RETURNS boolean LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,public AS $$
DECLARE job public.slack_delivery_outbox%ROWTYPE; queued boolean;
BEGIN
  IF p_status NOT IN ('failed','skipped') OR p_error IN
    ('recipient_permission_denied','recipient_permission_unavailable','recipient_no_longer_responsible','delivery_result_unknown') THEN
    RETURN false;
  END IF;
  SELECT * INTO job FROM public.slack_delivery_outbox WHERE id=p_id AND lease_owner=p_owner AND status='sending'
    AND lease_expires_at>clock_timestamp() AND target_type='member' AND payload->>'recordType'='qa' FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  queued:=public.livo_qa_queue_fallback_email(job.event_key,job.payload->>'issueId','internal',job.target_id,p_app_base);
  RETURN public.livo_slack_finish_delivery(p_id,p_owner,p_status,NULL,NULL,NULL,
    CASE WHEN queued THEN 'email_fallback_queued:'||p_error ELSE p_error END,0);
END;
$$;
REVOKE ALL ON FUNCTION public.livo_qa_finish_email_fallback(bigint,uuid,text,text,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.livo_qa_finish_email_fallback(bigint,uuid,text,text,text) TO service_role;

-- Existing task/channel sends remain paused with Slack disabled. Finish a
-- previously queued private QA job using the fallback if its sender polls.
CREATE OR REPLACE FUNCTION public.livo_slack_claim_delivery(p_owner uuid)
RETURNS SETOF public.slack_delivery_outbox LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE job public.slack_delivery_outbox%ROWTYPE; slack_on boolean;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('livo-slack-delivery'));
  slack_on:=EXISTS(SELECT 1 FROM public.system_settings WHERE key='slack_delivery' AND value->'enabled'='true'::jsonb);
  UPDATE public.slack_delivery_outbox SET status='review',last_error='expired_delivery_lease',lease_owner=NULL,lease_expires_at=NULL
    WHERE status='sending' AND lease_expires_at<clock_timestamp();
  IF EXISTS(SELECT 1 FROM public.slack_delivery_outbox WHERE status='sending') THEN RETURN; END IF;
  SELECT q.* INTO job FROM public.slack_delivery_outbox q
    WHERE q.status='pending' AND q.available_at<=clock_timestamp()
    AND (slack_on OR (q.payload->>'recordType'='qa' AND q.target_type='member'))
    AND NOT EXISTS(SELECT 1 FROM public.slack_delivery_outbox blocked
      WHERE blocked.team_id=q.team_id AND blocked.task_id=q.task_id AND blocked.target_type=q.target_type
      AND blocked.target_id=q.target_id AND (blocked.status='review' OR (blocked.status='pending' AND blocked.id<q.id)))
    ORDER BY q.id FOR UPDATE SKIP LOCKED LIMIT 1;
  IF NOT FOUND THEN RETURN; END IF;
  UPDATE public.slack_delivery_outbox SET status='sending',attempts=attempts+1,lease_owner=p_owner,
    lease_expires_at=clock_timestamp()+interval '120 seconds' WHERE id=job.id RETURNING * INTO job;
  RETURN NEXT job;
END;
$$;
REVOKE ALL ON FUNCTION public.livo_slack_claim_delivery(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.livo_slack_claim_delivery(uuid) TO service_role;

SELECT public.livo_apply_active_member_gate();
NOTIFY pgrst, 'reload schema';
