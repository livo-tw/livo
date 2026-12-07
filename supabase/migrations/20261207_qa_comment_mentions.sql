-- QA comments, mention notices and receipt publication share one transaction.
-- A tagged participant keeps the ordinary comment event for Slack delivery.
CREATE OR REPLACE FUNCTION public.livo_qa_commit(p_auth_id uuid,p_issue_id text,p_command_id text,
  p_payload_hash text,p_expected_version integer,p_kind text,p_data jsonb,p_event jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,public AS $$
DECLARE
  previous_guard text:=current_setting('livo.qa_assignment_enforce',true);
  previous_channel text:=current_setting('livo.qa_slack_channel',true);
  previous_team text:=current_setting('livo.qa_slack_team',true);
  previous_delivery text:=current_setting('livo.qa_slack_responsibility',true);
  previous_app_base text:=current_setting('livo.qa_email_app_base',true);
  before_issue jsonb;
  responsibility_event boolean:=p_kind IN ('create','command') AND p_event->>'type' IN
    ('created','triage','update_fields','set_state','start_fix','submit_fix','record_deployment','record_verification','close','reopen');
  external_inbox_event boolean:=p_kind IN ('create','command') AND p_event->>'type' IN
    ('created','triage','update_fields','set_state','record_deployment','record_verification','close','request_handoff');
  result jsonb;
  has_files boolean:=p_event ? 'attachmentIds';
  repeated boolean:=false;
  posted public.qa_comments%ROWTYPE;
  issue public.qa_issues%ROWTYPE;
  mentions text[]:=ARRAY[]::text[];
  requested_mentions jsonb:=COALESCE(p_event->'mentionIds','[]'::jsonb);
  participant_ids text[];
BEGIN
  -- An exception handler would create a subtransaction. Slack personal capture
  -- recognizes committed QA evidence by the row's top-level transaction ID.
  -- On error PostgreSQL also rolls back the transaction-local settings.
  PERFORM set_config('livo.qa_assignment_enforce','true',true);
  PERFORM set_config('livo.qa_email_app_base',COALESCE(p_event->>'deliveryAppBase',''),true);
  IF has_files AND (p_kind<>'command' OR NOT COALESCE(public.livo_qa_event_accepts_attachments(p_event->>'type'),false)) THEN
    RAISE EXCEPTION 'qa_invalid_event_attachments' USING ERRCODE='22023';
  END IF;
  IF p_kind='comment' OR has_files OR responsibility_event OR external_inbox_event THEN
    PERFORM pg_advisory_xact_lock(hashtext('livo-qa-feature'));
    PERFORM pg_advisory_xact_lock(hashtext('livo-qa-command:'||p_command_id));
    SELECT EXISTS(SELECT 1 FROM public.qa_commands WHERE workspace_id='default' AND id=p_command_id) INTO repeated;
  END IF;
  IF responsibility_event OR external_inbox_event THEN
    SELECT data INTO before_issue FROM public.qa_issues WHERE workspace_id='default' AND id=p_issue_id;
  END IF;
  IF responsibility_event THEN
    PERFORM set_config('livo.qa_slack_responsibility','true',true);
  END IF;
  IF p_kind='comment' THEN
    IF jsonb_typeof(requested_mentions) IS DISTINCT FROM 'array' THEN
      RAISE EXCEPTION 'qa_invalid_comment_mentions' USING ERRCODE='22023';
    END IF;
    IF jsonb_array_length(requested_mentions)>100
      OR (requested_mentions<>'[]'::jsonb AND COALESCE(btrim(p_data->>'body'),'')='')
      OR EXISTS(SELECT 1 FROM jsonb_array_elements(requested_mentions) v
        WHERE jsonb_typeof(v)<>'string' OR v#>>'{}' !~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$') THEN
      RAISE EXCEPTION 'qa_invalid_comment_mentions' USING ERRCODE='22023';
    END IF;
    -- Publish comment notices here after the base has checked the actor, the
    -- exact current issue and (for an external actor) the current project grant.
    p_event:=p_event||jsonb_build_object('recipients','[]'::jsonb);
  END IF;
  result:=public.livo_qa_commit_assignment_base(p_auth_id,p_issue_id,p_command_id,
    p_payload_hash,p_expected_version,p_kind,p_data,p_event);
  IF p_kind='comment' THEN
    PERFORM public.livo_qa_publish_comment_attachments(p_auth_id,p_issue_id,result);
    IF NOT repeated THEN
      SELECT * INTO STRICT posted FROM public.qa_comments
        WHERE workspace_id='default' AND issue_id=p_issue_id AND id=result->>'id';
      SELECT * INTO STRICT issue FROM public.qa_issues
        WHERE workspace_id=posted.workspace_id AND id=posted.issue_id;
      participant_ids:=ARRAY[issue.reporter_id,issue.assignee_id,issue.qa_owner_id];
      IF requested_mentions<>'[]'::jsonb THEN
        -- Internal QA detail is workspace-wide for authenticated active
        -- internal members. Use its existing live actor check for each
        -- recipient and require the exact issue's live project at commit.
        -- An external author can only address their projected internal roster.
        SELECT ARRAY(
          SELECT m.id FROM public.members m JOIN public.projects p ON p.id=issue.project_id AND NOT p.is_archived
          WHERE m.id<>posted.actor_id AND m.id IN (SELECT jsonb_array_elements_text(requested_mentions))
            AND CASE WHEN m.is_active AND m.auth_id IS NOT NULL
              AND (SELECT count(*) FROM public.members other WHERE other.auth_id=m.auth_id AND other.is_active)=1
              THEN public.livo_qa_live_actor(m.auth_id)=m.id ELSE false END
            AND (EXISTS(SELECT 1 FROM public.members author WHERE author.id=posted.actor_id)
              OR EXISTS(SELECT 1 FROM public.livo_qa_external_roster(p.id) roster WHERE roster.id=m.id AND roster.is_active))
          ORDER BY m.id
        ) INTO mentions;
      END IF;
      -- The base already checked the Slack identity and restored its source
      -- settings. Preserve that source metadata for ordinary comment notices.
      PERFORM set_config('livo.qa_slack_channel',CASE WHEN p_event->'slackIdentity'->>'bindingId' IS NOT NULL
        AND COALESCE(p_event->'slackSource'->>'channel','') ~ '^[CDG][A-Z0-9]+$' THEN p_event->'slackSource'->>'channel' ELSE '' END,true);
      PERFORM set_config('livo.qa_slack_team',COALESCE(p_event->'slackIdentity'->>'teamId',''),true);
      INSERT INTO public.notifications(recipient_id,sender_id,type,task_id,content)
        SELECT m.id,posted.actor_id,'qa_update',NULL,
          (jsonb_build_object('kind','qa','issueId',issue.id,'title',issue.title,'commentId',posted.id,
            'event',CASE WHEN m.id=ANY(participant_ids) THEN 'comment' ELSE 'mention' END)
            || CASE WHEN m.id=ANY(mentions) THEN '{"mentioned":true}'::jsonb ELSE '{}'::jsonb END)::text
        FROM public.members m WHERE m.id<>posted.actor_id AND m.is_active
          AND (m.id=ANY(participant_ids) OR m.id=ANY(mentions));
      PERFORM set_config('livo.qa_slack_channel',COALESCE(previous_channel,''),true);
      PERFORM set_config('livo.qa_slack_team',COALESCE(previous_team,''),true);
      PERFORM public.livo_qa_enqueue_external_inbox(p_issue_id,posted.id,NULL,true);
    END IF;
  ELSIF has_files AND NOT repeated THEN
    PERFORM public.livo_qa_publish_staged_attachments(p_auth_id,p_issue_id,NULL,p_event->>'id',
      (p_data->>'updatedAt')::timestamptz,p_event->'attachmentIds',p_event->'slackIdentity');
  END IF;
  IF responsibility_event THEN
    IF NOT repeated THEN
      PERFORM public.livo_qa_enqueue_slack_responsibility(p_issue_id,p_event->>'id',before_issue);
    END IF;
    PERFORM set_config('livo.qa_slack_responsibility',COALESCE(previous_delivery,''),true);
  END IF;
  IF external_inbox_event AND NOT repeated THEN
    PERFORM public.livo_qa_enqueue_external_inbox(p_issue_id,p_event->>'id',before_issue);
  END IF;
  PERFORM set_config('livo.qa_email_app_base',COALESCE(previous_app_base,''),true);
  PERFORM set_config('livo.qa_assignment_enforce',COALESCE(previous_guard,'false'),true);
  RETURN result;
END;
$$;
REVOKE ALL ON FUNCTION public.livo_qa_commit(uuid,text,text,text,integer,text,jsonb,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.livo_qa_commit(uuid,text,text,text,integer,text,jsonb,jsonb) TO service_role;
