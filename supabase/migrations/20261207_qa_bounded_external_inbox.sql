-- External QA has an inbox separate from member-authored general notices.
-- Only the service role can access it. External delivery goes to the inbox
-- and the common ISSUE email pipeline.
CREATE TABLE IF NOT EXISTS public.qa_external_notifications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id text NOT NULL REFERENCES public.external_qa_accounts(id) ON DELETE CASCADE,
  issue_id text NOT NULL REFERENCES public.qa_issues(id) ON DELETE CASCADE,
  project_id text NOT NULL,
  source_id text NOT NULL,
  event text NOT NULL CHECK (event IN (
    'assigned','awaiting_verification','verified','ready','handoff_requested','closed','dismissed','comment'
  )),
  environments text[] NOT NULL DEFAULT ARRAY[]::text[],
  created_at timestamptz NOT NULL DEFAULT now(),
  read_at timestamptz,
  UNIQUE(account_id,issue_id,source_id)
);
CREATE INDEX IF NOT EXISTS qa_external_notifications_recent
  ON public.qa_external_notifications(account_id,created_at DESC,id DESC);
ALTER TABLE public.qa_external_notifications ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.qa_external_notifications FROM PUBLIC,anon,authenticated;
GRANT SELECT,INSERT,UPDATE ON TABLE public.qa_external_notifications TO service_role;

-- Used only by the QA Edge Function after authenticating the GoTrue session.
-- The account and scoped issue predicates match the existing QA external detail
-- reader. If the issue changed project, the former notice is no longer readable.
CREATE OR REPLACE FUNCTION public.livo_qa_external_inbox(
  p_auth_id uuid,p_action text,p_notice_id uuid DEFAULT NULL,p_offset integer DEFAULT 0
)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,public AS $$
DECLARE caller_id text; result jsonb;
BEGIN
  IF NOT public.livo_qa_enabled() THEN RAISE EXCEPTION 'qa_disabled' USING ERRCODE='42501'; END IF;
  SELECT a.id INTO caller_id FROM public.external_qa_accounts a
    WHERE a.auth_id=p_auth_id AND a.is_active
      AND NOT EXISTS(SELECT 1 FROM public.members m WHERE m.auth_id=a.auth_id) FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'qa_forbidden' USING ERRCODE='42501'; END IF;
  IF p_action='read' THEN
    WITH authorized AS (
      SELECT n.id FROM public.qa_external_notifications n
      JOIN public.qa_issues q ON q.workspace_id='default' AND q.id=n.issue_id AND q.project_id=n.project_id
      JOIN public.external_qa_project_grants g ON g.account_id=n.account_id AND g.project_id=q.project_id
      WHERE n.account_id=caller_id AND n.id=p_notice_id
      FOR SHARE OF q,g
    )
    UPDATE public.qa_external_notifications n SET read_at=COALESCE(n.read_at,now())
      FROM authorized a WHERE n.id=a.id
      RETURNING jsonb_build_object('id',n.id,'isRead',true) INTO result;
    IF NOT FOUND THEN RAISE EXCEPTION 'qa_notification_not_found' USING ERRCODE='P0002'; END IF;
    RETURN result;
  ELSIF p_action='list' THEN
    IF p_offset IS NULL OR p_offset NOT BETWEEN 0 AND 100000 THEN
      RAISE EXCEPTION 'qa_invalid_request' USING ERRCODE='22023';
    END IF;
    WITH visible AS (
      SELECT n.id,n.issue_id,q.title,n.event,n.environments,n.created_at,n.read_at
      FROM public.qa_external_notifications n
      JOIN public.qa_issues q ON q.workspace_id='default' AND q.id=n.issue_id AND q.project_id=n.project_id
      JOIN public.external_qa_project_grants g ON g.account_id=n.account_id AND g.project_id=q.project_id
      WHERE n.account_id=caller_id
    ), page AS (
      SELECT * FROM visible ORDER BY created_at DESC,id DESC LIMIT 30 OFFSET p_offset
    )
    SELECT jsonb_build_object(
      'notifications',COALESCE((SELECT jsonb_agg(jsonb_build_object('id',p.id,'issueId',p.issue_id,
        'title',p.title,'event',p.event,'environments',p.environments,'createdAt',p.created_at,
        'isRead',p.read_at IS NOT NULL) ORDER BY p.created_at DESC,p.id DESC) FROM page p),'[]'::jsonb),
      'unreadCount',count(*) FILTER (WHERE read_at IS NULL),'hasMore',count(*)>p_offset+30
    ) INTO result FROM visible;
    RETURN result;
  END IF;
  RAISE EXCEPTION 'qa_invalid_request' USING ERRCODE='22023';
END;
$$;
REVOKE ALL ON FUNCTION public.livo_qa_external_inbox(uuid,text,uuid,integer) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.livo_qa_external_inbox(uuid,text,uuid,integer) TO service_role;

-- Related notification IDs come from the dedicated service-written inbox.
-- The bound GoTrue login supplies its current confirmed address. Recheck the
-- account and exact current grant even when this address is resolved for a retry.
CREATE OR REPLACE FUNCTION public.livo_qa_external_inbox_email_target(p_notice_id uuid,p_account_id text)
RETURNS text LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS $$
  SELECT lower(btrim(u.email))
  FROM public.qa_external_notifications n
  JOIN public.external_qa_accounts a ON a.id=n.account_id AND a.is_active
  JOIN auth.users u ON u.id=a.auth_id AND u.email_confirmed_at IS NOT NULL
    AND (u.banned_until IS NULL OR u.banned_until<=now())
  JOIN public.qa_issues q ON q.workspace_id='default' AND q.id=n.issue_id AND q.project_id=n.project_id
  JOIN public.external_qa_project_grants g ON g.account_id=a.id AND g.project_id=q.project_id
  WHERE n.id=p_notice_id AND a.id=p_account_id AND public.livo_qa_enabled()
    AND NOT EXISTS(SELECT 1 FROM public.members m WHERE m.auth_id=a.auth_id)
    AND length(btrim(u.email))<=254 AND btrim(u.email) ~ '^[^[:space:]@]+@[^[:space:]@]+[.][^[:space:]@]+$';
$$;
REVOKE ALL ON FUNCTION public.livo_qa_external_inbox_email_target(uuid,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.livo_qa_external_inbox_email_target(uuid,text) TO service_role;

-- The commit wrapper calls this after publishing command evidence, inside the
-- same transaction. A distinct inbox event can be emitted once per recipient.
CREATE OR REPLACE FUNCTION public.livo_qa_enqueue_external_inbox(
  p_issue_id text,p_source_id text,p_before jsonb,p_comment boolean DEFAULT false
)
RETURNS void LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,public AS $$
DECLARE issue public.qa_issues%ROWTYPE; source_actor text; source_type text; notice record;
  deployed_environments text[]:=ARRAY[]::text[];
BEGIN
  IF NOT public.livo_qa_enabled() THEN RETURN; END IF;
  SELECT q.* INTO issue FROM public.qa_issues q JOIN public.projects p ON p.id=q.project_id
    WHERE q.workspace_id='default' AND q.id=p_issue_id AND NOT p.is_archived;
  IF NOT FOUND THEN RETURN; END IF;
  IF p_comment THEN
    SELECT c.actor_id,'comment' INTO source_actor,source_type FROM public.qa_comments c
      WHERE c.workspace_id=issue.workspace_id AND c.issue_id=issue.id AND c.id=p_source_id
        AND c.xmin=pg_current_xact_id()::xid;
  ELSE
    SELECT e.actor_id,e.type INTO source_actor,source_type FROM public.qa_events e
      WHERE e.workspace_id=issue.workspace_id AND e.issue_id=issue.id AND e.id=p_source_id
        AND e.version=issue.version AND e.xmin=pg_current_xact_id()::xid;
  END IF;
  IF NOT FOUND THEN RETURN; END IF;
  IF source_type='record_deployment' AND issue.data->'fixCycle'=p_before->'fixCycle' THEN
    SELECT ARRAY(
      SELECT DISTINCT t->>'environment' FROM jsonb_array_elements(issue.data->'targets') t
      WHERE t->'required'='true'::jsonb AND t->>'deployedAt' IS NOT NULL
        AND EXISTS(SELECT 1 FROM jsonb_array_elements(p_before->'targets') prior
          WHERE prior->>'id'=t->>'id' AND prior->>'deployedAt' IS NULL)
      ORDER BY 1
    ) INTO deployed_environments;
  END IF;

  FOR notice IN
  WITH candidates(account_id,event,priority) AS (
    SELECT issue.qa_owner_id,'assigned',1
      WHERE source_type IN ('created','triage','update_fields') AND issue.qa_owner_id IS DISTINCT FROM p_before->>'qaOwnerId'
    UNION ALL
    SELECT issue.qa_owner_id,'ready',2 WHERE cardinality(deployed_environments)>0
    UNION ALL
    SELECT issue.qa_owner_id,CASE issue.state WHEN 'verification' THEN 'awaiting_verification' ELSE 'verified' END,3
      WHERE source_type='set_state' AND issue.state IN ('verification','verified')
        AND issue.state IS DISTINCT FROM p_before->>'state'
    UNION ALL
    SELECT issue.data->'handoff'->>'nextOwnerId','handoff_requested',4 WHERE source_type='request_handoff'
    UNION ALL
    SELECT issue.reporter_id,issue.state,5 WHERE source_type IN ('set_state','record_verification','close')
      AND issue.state IN ('closed','dismissed') AND issue.state IS DISTINCT FROM p_before->>'state'
    UNION ALL
    SELECT actor_id,'comment',6 FROM unnest(ARRAY[issue.reporter_id,issue.assignee_id,issue.qa_owner_id]) actor_id
      WHERE source_type='comment'
  )
  INSERT INTO public.qa_external_notifications(account_id,issue_id,project_id,source_id,event,environments)
    SELECT DISTINCT ON (a.id) a.id,issue.id,issue.project_id,p_source_id,c.event,
      CASE WHEN c.event='ready' THEN deployed_environments ELSE ARRAY[]::text[] END
    FROM candidates c JOIN public.external_qa_accounts a ON a.id=c.account_id AND a.is_active
    JOIN public.external_qa_project_grants g ON g.account_id=a.id AND g.project_id=issue.project_id
    WHERE a.id<>source_actor AND NOT EXISTS(SELECT 1 FROM public.members m WHERE m.auth_id=a.auth_id)
    ORDER BY a.id,c.priority
    ON CONFLICT (account_id,issue_id,source_id) DO NOTHING
    RETURNING id,account_id,issue_id
  LOOP
    PERFORM public.livo_qa_queue_fallback_email('qa-external-inbox:'||notice.id,notice.issue_id,
      'external_qa',notice.account_id,current_setting('livo.qa_email_app_base',true));
  END LOOP;
END;
$$;
REVOKE ALL ON FUNCTION public.livo_qa_enqueue_external_inbox(text,text,jsonb,boolean) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.livo_qa_enqueue_external_inbox(text,text,jsonb,boolean) TO service_role;

SELECT public.livo_apply_active_member_gate();
