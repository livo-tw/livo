-- Keep the existing outbox and Slack settings checks; eligible responsibility
-- messages follow the workflow event committed by the QA command.
CREATE OR REPLACE FUNCTION public.livo_slack_capture_qa_delivery()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE cfg jsonb; issue public.qa_issues%ROWTYPE; body jsonb; item jsonb;
  event_type text; event_key text; detail text; actor text; channel text; source_channel text;
  is_mention boolean:=false; comment_id text; notification_id text;
  current_xid xid := pg_current_xact_id()::xid;
BEGIN
  SELECT value INTO cfg FROM public.system_settings WHERE key='slack_delivery';
  IF current_setting('livo.slack_silent',true)='true' OR NOT public.livo_qa_enabled() THEN RETURN NEW; END IF;
  IF TG_TABLE_NAME='notifications' THEN
    IF NEW.type<>'qa_update' OR NEW.recipient_id=NEW.sender_id THEN RETURN NEW; END IF;
    BEGIN item:=NEW.content::jsonb; EXCEPTION WHEN invalid_text_representation THEN RETURN NEW; END;
    IF item->>'kind' IS DISTINCT FROM 'qa' THEN RETURN NEW; END IF;
    SELECT * INTO issue FROM public.qa_issues WHERE id=item->>'issueId' AND workspace_id='default';
    IF NOT FOUND THEN RETURN NEW; END IF;
    actor:=NEW.sender_id; event_type:=item->>'event'; event_key:='qa-notification:'||NEW.id;
    IF current_setting('livo.qa_slack_responsibility',true)='true' AND event_type IN
      ('created','triage','update_fields','set_state','start_fix','submit_fix','record_deployment','record_verification','close','reopen')
    THEN RETURN NEW; END IF;
    -- In-app notices are writable by members. Only a committed QA action/comment
    -- from this same transaction can cause an outbound personal QA notice.
    is_mention:=event_type IN ('comment','mention') AND item->'mentioned' IS NOT DISTINCT FROM 'true'::jsonb;
    IF event_type='mention' AND NOT is_mention THEN RETURN NEW; END IF;
    IF event_type IN ('comment','mention') THEN
      SELECT c.id,c.body INTO comment_id,detail FROM public.qa_comments c
      WHERE c.workspace_id=issue.workspace_id AND c.issue_id=issue.id AND c.actor_id=actor AND c.xmin=current_xid
        AND (c.id=item->>'commentId' OR (NOT is_mention AND item->>'commentId' IS NULL))
      ORDER BY c.created_at DESC,c.id DESC LIMIT 1;
      IF is_mention THEN
        -- Only the QA command may publish this exact comment and its
        -- authorized mention recipients in the current transaction.
        IF NOT FOUND OR NOT EXISTS(
          SELECT 1 FROM public.qa_commands r WHERE r.workspace_id=issue.workspace_id AND r.issue_id=issue.id
            AND r.actor_id=actor AND r.response->>'id'=comment_id AND r.xmin=current_xid
        ) THEN RETURN NEW; END IF;
        event_type:='mention';
        event_key:='qa-comment-mention:'||comment_id;
        notification_id:=NEW.id::text;
      END IF;
    ELSE
      SELECT e.detail INTO detail FROM public.qa_events e WHERE e.issue_id=issue.id AND e.actor_id=actor AND e.type=event_type AND e.version=issue.version AND e.xmin=current_xid ORDER BY e.created_at DESC,e.id DESC LIMIT 1;
    END IF;
    IF NOT FOUND THEN RETURN NEW; END IF;
  ELSE
    IF cfg->'enabled' IS DISTINCT FROM 'true'::jsonb OR COALESCE(cfg->>'teamId','') !~ '^T[A-Z0-9]+$'
      OR NOT public.livo_slack_enabled() THEN RETURN NEW; END IF;
    SELECT * INTO issue FROM public.qa_issues WHERE id=NEW.issue_id AND workspace_id='default';
    IF NOT FOUND THEN RETURN NEW; END IF;
    actor:=NEW.actor_id;
    IF TG_TABLE_NAME='qa_events' THEN event_type:=NEW.type; detail:=NEW.detail; event_key:='qa-event:'||NEW.id;
    ELSE event_type:='comment'; detail:=NEW.body; event_key:='qa-comment:'||NEW.id; END IF;
  END IF;
  IF NOT EXISTS(SELECT 1 FROM public.projects WHERE id=issue.project_id AND NOT is_archived) THEN RETURN NEW; END IF;
  IF public.livo_slack_session() THEN source_channel:=auth.jwt()->'livo_slack_source'->>'channel'; END IF;
  IF current_setting('livo.qa_slack_team',true)=cfg->>'teamId' THEN source_channel:=NULLIF(current_setting('livo.qa_slack_channel',true),''); END IF;
  body:=jsonb_build_object('recordType','qa','kind','qa','issueId',issue.id,'projectId',issue.project_id,
    'eventType',event_type,'actorId',actor,'detail',left(COALESCE(detail,''),2000),'sourceChannelId',source_channel);
  IF TG_TABLE_NAME='notifications' THEN
    IF is_mention THEN
      body:=body||jsonb_build_object('commentId',comment_id,'notificationId',notification_id);
    END IF;
    IF public.livo_qa_has_slack_destination(cfg,NEW.recipient_id) THEN
      INSERT INTO public.slack_delivery_outbox(event_key,team_id,task_id,target_type,target_id,payload)
        VALUES(event_key,cfg->>'teamId','qa:'||issue.id,'member',NEW.recipient_id,body) ON CONFLICT DO NOTHING;
    ELSE
      PERFORM public.livo_qa_queue_fallback_email(event_key,issue.id,'internal',NEW.recipient_id,
        current_setting('livo.qa_email_app_base',true));
    END IF;
  ELSE
    FOR channel IN SELECT channel_id FROM public.livo_slack_qa_channels(issue.project_id) LOOP
      IF channel IS DISTINCT FROM source_channel THEN
        INSERT INTO public.slack_delivery_outbox(event_key,team_id,task_id,target_type,target_id,payload)
          VALUES(event_key,cfg->>'teamId','qa:'||issue.id,'channel',channel,body) ON CONFLICT DO NOTHING;
      END IF;
    END LOOP;
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.livo_slack_capture_qa_delivery() FROM PUBLIC,anon,authenticated;

-- The QA command calls this once for a fresh receipt, after attachments have
-- been linked. Before/after data and the event carry the committed workflow.
CREATE OR REPLACE FUNCTION public.livo_qa_enqueue_slack_responsibility(p_issue_id text,p_event_id text,p_before jsonb)
RETURNS void LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,public AS $$
DECLARE cfg jsonb; issue public.qa_issues%ROWTYPE; event public.qa_events%ROWTYPE; recipient record; event_key text;
  state_roles text[]:=ARRAY[]::text[]; deployed_targets text[]:=ARRAY[]::text[];
BEGIN
  SELECT value INTO cfg FROM public.system_settings WHERE key='slack_delivery';
  IF NOT public.livo_qa_enabled() OR current_setting('livo.slack_silent',true)='true' THEN RETURN; END IF;
  SELECT * INTO issue FROM public.qa_issues WHERE workspace_id='default' AND id=p_issue_id;
  IF NOT FOUND OR NOT EXISTS(SELECT 1 FROM public.projects WHERE id=issue.project_id AND NOT is_archived) THEN RETURN; END IF;
  SELECT * INTO event FROM public.qa_events WHERE workspace_id=issue.workspace_id AND id=p_event_id
    AND issue_id=issue.id AND version=issue.version AND xmin=pg_current_xact_id()::xid;
  IF NOT FOUND THEN RETURN; END IF;

  IF issue.state IS DISTINCT FROM p_before->>'state' AND
    (event.type IN ('created','triage','set_state','start_fix','close','reopen')
      OR (event.type='record_verification' AND issue.state IN ('failed','closed'))) THEN
    state_roles:=CASE issue.state
      WHEN 'new' THEN CASE WHEN issue.qa_owner_id IS NOT NULL THEN ARRAY['qaOwnerId'] ELSE ARRAY['triager'] END
      WHEN 'triaged' THEN ARRAY['assigneeId','qaOwnerId']
      WHEN 'in_progress' THEN ARRAY['assigneeId']
      WHEN 'verification' THEN ARRAY['qaOwnerId']
      WHEN 'verified' THEN ARRAY['qaOwnerId']
      WHEN 'failed' THEN ARRAY['assigneeId']
      WHEN 'closed' THEN ARRAY['reporterId']
      WHEN 'dismissed' THEN ARRAY['reporterId']
      ELSE ARRAY[]::text[] END;
  END IF;

  IF event.type='record_deployment' AND issue.data->'fixCycle'=p_before->'fixCycle' THEN
    SELECT ARRAY(
      SELECT target->>'id' FROM jsonb_array_elements(issue.data->'targets') target
      WHERE target->'required'='true'::jsonb AND target->>'deployedAt' IS NOT NULL
        AND EXISTS(SELECT 1 FROM jsonb_array_elements(p_before->'targets') previous
          WHERE previous->>'id'=target->>'id' AND previous->>'deployedAt' IS NULL)
    ) INTO deployed_targets;
  END IF;

  event_key:='qa-responsibility:'||event.id;
  FOR recipient IN
  WITH coordinator AS (
    SELECT m.id FROM public.qa_project_coordination c JOIN public.members m ON m.id=c.coordinator_id AND m.is_active
    WHERE 'triager'=ANY(state_roles) AND c.workspace_id=issue.workspace_id AND c.id=issue.project_id
  ), candidates AS (
    SELECT ownership.member_id,ownership.role,'assignment' AS reason
    FROM (VALUES (issue.assignee_id,'assigneeId'),(issue.qa_owner_id,'qaOwnerId')) ownership(member_id,role)
    WHERE event.type IN ('created','triage','update_fields')
      AND ownership.member_id IS DISTINCT FROM p_before->>ownership.role
    UNION
    SELECT ownership.member_id,ownership.role,'state'
    FROM (VALUES (issue.assignee_id,'assigneeId'),(issue.qa_owner_id,'qaOwnerId'),(issue.reporter_id,'reporterId')) ownership(member_id,role)
    WHERE ownership.role=ANY(state_roles)
    UNION
    SELECT m.id,'triager','state' FROM public.members m WHERE 'triager'=ANY(state_roles)
      AND (m.id IN (SELECT id FROM coordinator) OR (NOT EXISTS(SELECT 1 FROM coordinator) AND m.role IN ('admin','super_admin')))
    UNION
    SELECT issue.qa_owner_id,'qaOwnerId','deployment' WHERE cardinality(deployed_targets)>0
  )
  SELECT m.id, jsonb_agg(jsonb_build_object('role',candidate.role,'reason',candidate.reason)
    ORDER BY candidate.role,candidate.reason) AS rules
  FROM candidates candidate JOIN public.members m ON m.id=candidate.member_id AND m.is_active
  WHERE m.id<>event.actor_id
  GROUP BY m.id
  LOOP
    IF public.livo_qa_has_slack_destination(cfg,recipient.id) THEN
      INSERT INTO public.slack_delivery_outbox(event_key,team_id,task_id,target_type,target_id,payload)
      VALUES(event_key,cfg->>'teamId','qa:'||issue.id,'member',recipient.id,
        jsonb_build_object('recordType','qa','kind','qa','issueId',issue.id,'projectId',issue.project_id,
          'eventType',event.type,'actorId',event.actor_id,'detail',left(event.detail,2000),
          'state',issue.state,'fixCycle',issue.data->'fixCycle','deployedTargetIds',to_jsonb(deployed_targets),
          'responsibilityRules',recipient.rules))
      ON CONFLICT DO NOTHING;
    ELSE
      PERFORM public.livo_qa_queue_fallback_email(event_key,issue.id,'internal',recipient.id,
        current_setting('livo.qa_email_app_base',true));
    END IF;
  END LOOP;
END;
$$;
REVOKE ALL ON FUNCTION public.livo_qa_enqueue_slack_responsibility(text,text,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.livo_qa_enqueue_slack_responsibility(text,text,jsonb) TO service_role;
