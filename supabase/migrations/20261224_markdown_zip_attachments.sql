-- Accept Markdown and ZIP on bug attachments and task comments, and when restoring them from a backup.
-- Buckets keep any type an installation added itself; a bucket without a list already accepts everything.
UPDATE storage.buckets SET allowed_mime_types=allowed_mime_types
  ||ARRAY(SELECT added FROM unnest(ARRAY['text/markdown','application/zip']) added WHERE added<>ALL(allowed_mime_types))
WHERE id IN ('qa-evidence','task-comment-media') AND NOT allowed_mime_types@>ARRAY['text/markdown','application/zip'];

DO $patch$
DECLARE target text; definition text;
  old_types text:=$old$'application/pdf','text/plain'$old$;
  new_types text:=$new$'application/pdf','text/markdown','application/zip','text/plain'$new$;
BEGIN
  FOREACH target IN ARRAY ARRAY['public.livo_task_comment_upload_init(text,text,text,text,bigint)','public.livo_qa_restore(uuid,jsonb,boolean)'] LOOP
    SELECT pg_get_functiondef(target::regprocedure) INTO definition;
    IF position(new_types IN definition)=0 THEN
      IF (length(definition)-length(replace(definition,old_types,'')))/length(old_types)<>1 THEN
        RAISE EXCEPTION 'attachment_types_patch_unrecognized: %',target;
      END IF;
      EXECUTE replace(definition,old_types,new_types);
    END IF;
  END LOOP;
END;
$patch$;
